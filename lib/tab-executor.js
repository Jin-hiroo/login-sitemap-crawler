// Executor backed by a background "crawler tab" on the target site.
// All requests run inside that tab, so they use the same cookies, container and
// same-origin context as the tab where the user logged in.

import { collectPage, probeDocument } from './inject.js';
import { originPattern } from './config.js';
import { RequestGuard } from './request-guard.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withoutHash = (url) => String(url).split('#')[0];
const textSources = (cfg) => (cfg.excludeText || []).map((re) => re.source);

export class TabExecutor {
  /**
   * @param {object} o
   * @param {object} o.cfg compiled config (startUrl, origin, timeoutMs, renderWaitMs, maxBytes)
   * @param {number|null} o.windowId window to open the crawler tab in
   * @param {string|null} o.cookieStoreId container of the logged-in tab
   * @param {(level:string, message:string, url?:string) => void} o.log
   * @param {(url:string) => boolean} o.isBlockedUrl URLs the crawler tab must never load
   */
  constructor({ cfg, windowId = null, cookieStoreId = null, log = () => {}, isBlockedUrl = () => false }) {
    this.cfg = cfg;
    this.windowId = windowId;
    this.cookieStoreId = cookieStoreId;
    this.log = log;
    this.guard = new RequestGuard({ isBlockedUrl, blockNonGet: cfg.blockNonGet, log });
    this.tabId = null;
    this._creating = null;
    this._recovering = null;
  }

  async ensureTab() {
    if (this._creating) return this._creating; // still loading the start page
    if (this.tabId != null) {
      try {
        await browser.tabs.get(this.tabId);
        return this.tabId;
      } catch {
        this.tabId = null;
        this.log('warn', 'クロール用タブが閉じられたため、開き直します。');
      }
    }
    if (!this._creating) this._creating = this._createTab().finally(() => (this._creating = null));
    return this._creating;
  }

  async _createTab() {
    // Open it blank first so the request guard is in place before the site loads.
    const props = { url: 'about:blank', active: false };
    if (this.cookieStoreId && this.cookieStoreId !== 'firefox-default') props.cookieStoreId = this.cookieStoreId;
    if (this.windowId != null) props.windowId = this.windowId;
    let tab;
    try {
      tab = await browser.tabs.create(props);
    } catch (e) {
      if (props.windowId == null) throw new Error(`クロール用タブを開けません: ${e.message || e}`);
      delete props.windowId; // the original window may have been closed
      try {
        tab = await browser.tabs.create(props);
      } catch (e2) {
        throw new Error(`クロール用タブを開けません: ${e2.message || e2}`);
      }
    }
    this.tabId = tab.id;
    try {
      await browser.tabs.update(tab.id, { autoDiscardable: false });
    } catch {
      /* not supported everywhere */
    }
    this.guard.attach(tab.id, originPattern(this.cfg.startUrl));
    this.log('info', 'クロール用のタブをバックグラウンドで開きました。クロール中は閉じないでください。');
    const r = await this._navigate(tab.id, this.cfg.startUrl);
    if (!r.ok) {
      throw new Error(
        r.errorKind === 'offorigin'
          ? '開始URLを開くと別のサイト（ログイン画面など）へ移動しました。対象サイトにログインしてから開始してください。'
          : `クロール用タブで開始URLを開けませんでした: ${r.error}`,
      );
    }
    return tab.id;
  }

  /**
   * Polls the tab until a fully loaded document on the target origin is showing whose id differs
   * from `previousId` (i.e. the navigation has replaced the old document).
   */
  async _waitForDocument(tabId, previousId, timeoutMs, targetUrl = '') {
    const deadline = Date.now() + timeoutMs;
    let failingSince = null;
    while (Date.now() < deadline) {
      await sleep(150);
      // The guard cancelled the navigation (or one of its redirects): the old document stays.
      const blocked = targetUrl && this.guard.peekBlocked(targetUrl);
      if (blocked) return { ok: false, errorKind: 'blocked', blockedUrl: blocked, error: `遮断しました: ${blocked}` };
      let tab;
      try {
        tab = await browser.tabs.get(tabId);
      } catch {
        return { ok: false, errorKind: 'tab-closed', error: 'クロール用タブが閉じられました' };
      }
      try {
        const [res] = await browser.scripting.executeScript({ target: { tabId }, func: probeDocument });
        const v = res && res.result;
        if (!v) throw new Error('no result');
        failingSince = null;
        if (v.id !== previousId && v.ready === 'complete') {
          if (new URL(v.href).origin !== this.cfg.origin) {
            return { ok: false, errorKind: 'offorigin', error: `クロール範囲外のページに移動しました (${v.href})`, href: v.href };
          }
          return { ok: true, href: v.href };
        }
      } catch {
        // No access: still loading about:blank, or the tab ended up on another site (e.g. an SSO login page).
        if (tab.status === 'complete') {
          failingSince ??= Date.now();
          if (Date.now() - failingSince > 3000) {
            return { ok: false, errorKind: 'offorigin', error: 'クロール範囲外のページ（別サイトのログイン画面など）に移動しました' };
          }
        }
      }
    }
    return { ok: false, errorKind: 'timeout', error: 'ページの読み込みがタイムアウトしました' };
  }

  async _navigate(tabId, url) {
    let previousId = null;
    try {
      const [res] = await browser.scripting.executeScript({ target: { tabId }, func: probeDocument });
      previousId = res?.result?.id ?? null;
    } catch {
      /* current document is not ours; the probe cannot read it either, so no false positive */
    }
    this.guard.takeBlocked(url); // forget stale entries for this URL
    await browser.tabs.update(tabId, { url });
    const r = await this._waitForDocument(tabId, previousId, this.cfg.timeoutMs, url);
    if (r.errorKind === 'blocked') this.guard.takeBlocked(url);
    return r;
  }

  /** Bring the crawler tab back to the start URL (e.g. the page navigated itself away). */
  _recover() {
    if (!this._recovering) {
      this._recovering = (async () => {
        try {
          const tabId = await this.ensureTab();
          const r = await this._navigate(tabId, this.cfg.startUrl);
          if (!r.ok) this.log('warn', `クロール用タブを開始URLに戻せませんでした: ${r.error}`);
        } catch (e) {
          this.log('warn', String(e.message || e));
        }
      })().finally(() => (this._recovering = null));
    }
    return this._recovering;
  }

  async fetchPage(url, cfg = this.cfg) {
    let lastError = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      let tabId;
      try {
        tabId = await this.ensureTab();
      } catch (e) {
        return { ok: false, error: String(e.message || e), errorKind: 'tab' };
      }
      try {
        this.guard.takeBlocked(url);
        const [res] = await browser.scripting.executeScript({
          target: { tabId },
          func: collectPage,
          args: [{ mode: 'fetch', url, timeoutMs: cfg.timeoutMs, maxBytes: cfg.maxBytes, expectOrigin: cfg.origin, excludeText: textSources(cfg) }],
        });
        const r = res && res.result;
        if (r && r.errorKind !== 'wrong-origin') {
          if (!r.ok) {
            // A cancelled request surfaces as a network error; tell the engine what was blocked.
            const blocked = this.guard.takeBlocked(url);
            if (blocked) return { ok: false, errorKind: 'blocked', blockedUrl: blocked, error: `遮断しました: ${blocked}` };
          }
          return r;
        }
        lastError = r ? r.error : res && res.error ? String(res.error.message || res.error) : '結果が空です';
      } catch (e) {
        lastError = String(e.message || e);
      }
      if (attempt === 0) await this._recover();
    }
    return { ok: false, error: `クロール用タブでスクリプトを実行できません (${lastError})`, errorKind: 'inject' };
  }

  async renderPage(url, cfg = this.cfg) {
    let tabId;
    try {
      tabId = await this.ensureTab();
    } catch (e) {
      return { ok: false, error: String(e.message || e), errorKind: 'tab' };
    }
    let current = '';
    try {
      current = (await browser.tabs.get(tabId)).url || '';
    } catch {
      /* ignore */
    }
    if (current !== url) {
      if (current && withoutHash(current) === withoutHash(url)) {
        // Hash-route change in a single-page app: same document, no load event.
        await browser.tabs.update(tabId, { url });
      } else {
        const nav = await this._navigate(tabId, url);
        if (!nav.ok) return nav;
      }
      await sleep(cfg.renderWaitMs);
    }
    let lastError = '';
    for (let i = 0; i < 2; i++) {
      try {
        const [res] = await browser.scripting.executeScript({ target: { tabId }, func: collectPage, args: [{ mode: 'dom', expectOrigin: cfg.origin, excludeText: textSources(cfg) }] });
        const r = res && res.result;
        if (r && r.errorKind === 'wrong-origin') return { ok: false, errorKind: 'offorigin', error: r.error };
        if (r) return r;
        lastError = res && res.error ? String(res.error.message || res.error) : '結果が空です';
      } catch (e) {
        lastError = String(e.message || e);
      }
      await sleep(500);
    }
    return { ok: false, error: `表示したページを読み取れません (${lastError})`, errorKind: 'offorigin' };
  }

  async close() {
    const id = this.tabId;
    this.tabId = null;
    this.guard.detach();
    if (id != null) {
      try {
        await browser.tabs.remove(id);
      } catch {
        /* already closed */
      }
    }
  }
}
