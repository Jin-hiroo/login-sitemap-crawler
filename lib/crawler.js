// Crawl engine. Browser access goes through an injected executor so the engine runs under Node tests:
//   executor.fetchPage(url, cfg)  -> collectPage('fetch') result, or { ok:false, errorKind:'blocked', blockedUrl }
//   executor.renderPage(url, cfg) -> collectPage('dom') result (render mode only)

import { compileConfig, normalizeUrl, scopeCheck, isFileUrl, isLoginUrl, urlMatchesAny } from './config.js';

export const SNAPSHOT_VERSION = 1;
const MAX_ATTEMPTS = 3;
const MAX_LOG = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Crawler {
  constructor(rawConfig, executor, snapshot = null) {
    this.cfg = compileConfig(rawConfig);
    this.exec = executor;
    this.pages = new Map(); // normalized URL -> record
    this.queue = [];
    this.outOfScope = new Map(); // URL -> { count, reason, from }
    this.log = [];
    this.status = 'idle'; // idle | running | paused | stopping | stopped | done
    this.pauseInfo = null;
    this.fetched = 0; // requests reserved or made against maxPages
    this.consecutiveFailures = 0; // network/timeout/script errors in a row
    this.inFlight = new Set(); // URLs claimed by a worker (waiting for the rate limit, or being fetched)
    this.startedAt = null;
    this.finishedAt = null;
    this.elapsedMs = 0;
    this._runStartedAt = null;
    this._nextAt = 0;
    this._waiters = [];
    this._listeners = new Set();
    this._seq = 0;
    this._sessionCheck = null; // { trigger, promise } while a login-state check is running
    if (snapshot) this._restore(snapshot);
    else this._add(this.cfg.startUrl, 0, null, 'queued');
  }

  // ---------- events ----------
  on(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }
  _emit(type, data) {
    for (const fn of this._listeners) {
      try {
        fn(type, data);
      } catch (e) {
        console.error(e);
      }
    }
  }
  _log(level, message, url = '') {
    const entry = { t: Date.now(), level, message, url };
    this.log.push(entry);
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
    this._emit('log', entry);
  }
  /** Public log entry point (used by the executor). */
  addLog(level, message, url = '') {
    this._log(level, message, url);
  }
  _notify() {
    const w = this._waiters;
    this._waiters = [];
    for (const r of w) r();
  }
  _wait() {
    return new Promise((r) => this._waiters.push(r));
  }

  // ---------- control ----------
  get canContinue() {
    return this.status !== 'running' && this.status !== 'stopping' && this.queue.some((u) => this.pages.get(u)?.state === 'queued');
  }

  /** Queued URLs, or URLs held back by the depth limit (which a larger maxDepth would release). */
  get hasRemaining() {
    for (const rec of this.pages.values()) if (rec.state === 'queued' || rec.state === 'depth') return true;
    return false;
  }

  /** Starts, or continues after done/stopped/restored. Resolves when the run ends (not when paused). */
  async run() {
    if (this.status === 'running' || this.status === 'stopping') return;
    if (this.status === 'paused') return this.resume();
    this.status = 'running';
    this.pauseInfo = null;
    this.consecutiveFailures = 0;
    this.startedAt ??= Date.now();
    this._runStartedAt = Date.now();
    this.finishedAt = null;
    this._emit('status', this.status);
    const workers = Array.from({ length: this.cfg.concurrency }, () => this._worker());
    await Promise.all(workers);
    this.elapsedMs += Date.now() - this._runStartedAt;
    this._runStartedAt = null;
    this.finishedAt = Date.now();
    const stopped = this.status === 'stopping';
    this.status = stopped ? 'stopped' : 'done';
    if (!stopped) {
      const left = this.queue.filter((u) => this.pages.get(u)?.state === 'queued').length;
      if (left) this._log('info', `最大ページ数 (${this.cfg.maxPages}) に達したため、未取得のURLが ${left} 件残っています。`);
    }
    this._emit('status', this.status);
    this._emit('done', this.status);
  }

  _setPause(reason, message) {
    if (this.status !== 'running' && this.status !== 'paused') return false;
    this.status = 'paused';
    this.pauseInfo = { reason, message };
    this._log(reason === 'user' || reason === 'checking' ? 'info' : 'warn', message);
    this._emit('status', this.status);
    this._emit('paused', this.pauseInfo);
    this._notify();
    return true;
  }

  pause(reason = 'user', message = '一時停止しました。') {
    if (this.status !== 'running') return;
    this._setPause(reason, message);
  }

  resume() {
    if (this.status !== 'paused') return;
    this.status = 'running';
    this.pauseInfo = null;
    this.consecutiveFailures = 0;
    this._log('info', '再開しました。');
    this._emit('status', this.status);
    this._notify();
  }

  stop() {
    if (this.status !== 'running' && this.status !== 'paused') return;
    this.status = 'stopping';
    this._emit('status', this.status);
    this._notify();
  }

  /** Apply edited limits (max pages/depth, delay) before continuing a finished crawl. */
  applyLimits(raw) {
    const keys = ['maxPages', 'maxDepth', 'concurrency', 'delayMs', 'timeoutMs', 'renderWaitMs', 'failLimit'];
    const picked = Object.fromEntries(keys.filter((k) => k in raw).map((k) => [k, raw[k]]));
    const next = compileConfig({ ...this.cfg.raw, ...picked });
    for (const k of keys) this.cfg[k] = next[k];
    this.cfg.raw = { ...this.cfg.raw, ...picked };
    for (const rec of this.pages.values()) {
      if (rec.state === 'depth' && rec.depth <= this.cfg.maxDepth) {
        rec.state = 'queued';
        this.queue.push(rec.url);
      }
    }
  }

  get elapsed() {
    return this.elapsedMs + (this._runStartedAt ? Date.now() - this._runStartedAt : 0);
  }

  /**
   * Used by the request guard in the crawler tab: URLs matching the exclusion patterns (also in
   * percent-decoded form) and URLs excluded because a link to them looked dangerous.
   */
  isBlockedUrl(url) {
    if (urlMatchesAny(url, this.cfg.excludeUrl)) return true;
    const key = normalizeUrl(url, this.cfg);
    return !!(key && this.pages.get(key)?.dangerous);
  }

  // ---------- worker loop ----------
  async _worker() {
    for (;;) {
      if (this.status === 'stopping') return;
      if (this.status === 'paused') {
        await this._wait();
        continue;
      }
      if (this.fetched >= this.cfg.maxPages) return;
      const rec = this._dequeue();
      if (!rec) {
        if (this.inFlight.size === 0) return;
        await this._wait();
        continue;
      }
      // Claim the URL but leave it 'queued' while it waits for the rate limit, so a dangerous link
      // found in the meantime can still exclude it (or a redirect can fill it) before anything is sent.
      this.fetched++;
      this.inFlight.add(rec.url);
      try {
        await this._throttle();
        if (rec.state !== 'queued') {
          this.fetched--;
          continue;
        }
        if (this.status !== 'running') {
          this.fetched--;
          this.queue.unshift(rec.url);
          continue;
        }
        rec.state = 'fetching';
        this._emit('progress');
        await this._crawlOne(rec);
      } catch (e) {
        this._failure(rec, `内部エラー: ${e && e.message ? e.message : e}`, 'exception');
      } finally {
        this.inFlight.delete(rec.url);
        this._notify();
        this._emit('progress');
      }
    }
  }

  _dequeue() {
    while (this.queue.length) {
      const url = this.queue.shift();
      const rec = this.pages.get(url);
      if (rec && rec.state === 'queued') return rec;
    }
    return null;
  }

  async _throttle() {
    const now = Date.now();
    const at = Math.max(now, this._nextAt);
    this._nextAt = at + this.cfg.delayMs;
    if (at > now) await sleep(at - now);
  }

  _isLoginRedirect(fromUrl, finalUrl, hasPassword) {
    const re = this.cfg.loginRe;
    return finalUrl !== fromUrl && !isLoginUrl(fromUrl, re) && (isLoginUrl(finalUrl, re) || !!hasPassword);
  }

  async _crawlOne(rec) {
    const cfg = this.cfg;
    const r = await this.exec.fetchPage(rec.url, cfg);
    if (r && r.errorKind === 'blocked') {
      // The request guard cancelled it: the URL redirected to an excluded URL (e.g. a logout).
      Object.assign(rec, {
        state: 'excluded',
        dangerous: true,
        reason: r.blockedUrl && r.blockedUrl !== rec.url ? `除外対象へのリダイレクトを遮断: ${r.blockedUrl}` : '除外対象のため遮断',
      });
      this._log('warn', rec.reason, rec.url);
      return;
    }
    if (!r || !r.ok) return this._failure(rec, (r && r.error) || '不明なエラー', (r && r.errorKind) || 'unknown');

    const finalUrl = normalizeUrl(r.finalUrl || rec.url, cfg) || rec.url;
    const redirected = finalUrl !== rec.url;
    if (this._isLoginRedirect(rec.url, finalUrl, r.hasPassword)) {
      return this._authFailure(rec, 'ログインページへリダイレクトされました', finalUrl);
    }
    if (r.status === 401) return this._authFailure(rec, 'HTTP 401 (認証が必要)', '');
    if (r.status === 429) {
      this.cfg.delayMs = Math.min(Math.max(this.cfg.delayMs * 2, 1000), 30000);
      this._log('warn', `HTTP 429 (リクエスト過多)。間隔を ${this.cfg.delayMs}ms に広げます。`, rec.url);
      return this._failure(rec, 'HTTP 429 (リクエスト過多)', 'rate', false);
    }

    this.consecutiveFailures = 0;
    Object.assign(rec, {
      state: 'done',
      status: r.status,
      contentType: r.contentType || '',
      lastModified: r.lastModified || '',
      isHtml: !!r.isHtml,
      title: r.title || rec.title || '',
      noindex: !!r.noindex,
      canonical: r.canonical ? normalizeUrl(r.canonical, cfg) || '' : '',
      tooLarge: !!r.tooLarge,
      redirectTo: '',
      loginRedirect: '',
      error: '',
      errorKind: '',
      lastError: '',
      fetchedAt: Date.now(),
    });

    // The body belongs to the final URL. Attach its links there, and record that URL as a page too.
    let owner = rec;
    if (redirected) {
      rec.redirectTo = finalUrl;
      owner = null;
      if (scopeCheck(finalUrl, cfg) !== 'ok') {
        rec.note = 'クロール範囲外へリダイレクト';
      } else {
        const target = this.pages.get(finalUrl) || this._add(finalUrl, rec.depth, rec.url, 'done');
        const fillable = target.state === 'queued' || target.state === 'depth' || (target.state === 'done' && !target.fetchedAt);
        if (fillable) {
          Object.assign(target, {
            state: 'done',
            status: r.status,
            contentType: rec.contentType,
            lastModified: rec.lastModified,
            isHtml: rec.isHtml,
            title: rec.title,
            noindex: rec.noindex,
            canonical: rec.canonical,
            tooLarge: rec.tooLarge,
            fetchedAt: rec.fetchedAt,
            note: 'リダイレクト経由で取得',
          });
          owner = target;
        }
        // Otherwise the target was already crawled, is claimed by a worker, or is excluded.
      }
    }

    if (owner && r.isHtml) {
      this._processLinks(owner, r.links || []);
      if (cfg.mode === 'render' && r.status >= 200 && r.status < 300 && !r.tooLarge) await this._render(owner);
    }
  }

  async _render(owner) {
    const cfg = this.cfg;
    const d = await this.exec.renderPage(owner.url, cfg);
    if (d && d.errorKind === 'blocked') {
      owner.renderError = `表示中に除外対象へのリクエストを遮断しました: ${d.blockedUrl || ''}`;
      this._log('warn', owner.renderError, owner.url);
      return;
    }
    const landed = d && d.ok ? normalizeUrl(d.finalUrl || owner.url, cfg) || owner.url : '';
    const toLogin = d && d.ok && this._isLoginRedirect(owner.url, landed, false);
    if (d && d.ok && !toLogin) {
      owner.rendered = true;
      owner.renderError = '';
      if (!owner.title && d.title) owner.title = d.title;
      this._processLinks(owner, d.links || []);
      return;
    }
    if (toLogin || (d && d.errorKind === 'offorigin')) {
      // The page sent the tab to a login screen (possibly on an SSO site). Find out whether the
      // session is gone; if it is, crawl this page again after the user logs back in.
      const { alive, first } = await this._checkSession(owner.url);
      if (!alive) {
        if (first) {
          // Displaying this page may itself have logged us out (its scripts, a redirect...).
          // Keep the fetched result, but never display or request it again.
          owner.dangerous = true;
          owner.renderError = 'このページを表示した直後にログイン状態が失われました。ログアウトを起こすページの可能性があるため再表示しません。';
          this._log('warn', owner.renderError, owner.url);
          this._pauseForLogin(owner.url);
        } else {
          owner.state = 'queued';
          this.fetched--;
          this.queue.push(owner.url);
          this._pauseForLogin('');
        }
        return;
      }
      owner.renderError = toLogin ? '表示するとログインページへ移動しました（このページの権限がない可能性）' : (d && d.error) || '表示に失敗しました';
    } else {
      owner.renderError = (d && d.error) || '表示に失敗しました';
    }
    this._log('warn', `レンダリング失敗: ${owner.renderError}`, owner.url);
  }

  /**
   * Fetch the start URL (which worked before) to tell "this page needs other rights" from
   * "the session is gone". Concurrent callers share one check; the first caller is the trigger.
   * New requests are held (pause reason 'checking') while it runs.
   */
  _checkSession(triggerUrl) {
    if (!this._sessionCheck) {
      // Never override a pause the user made; only hold the workers if they are running.
      const pausedHere = this.status === 'running' && this._setPause('checking', 'ログイン状態を確認しています…');
      const check = { trigger: triggerUrl, pausedHere };
      check.promise = (async () => {
        let alive = false;
        try {
          const r = await this.exec.fetchPage(this.cfg.startUrl, this.cfg);
          if (r && r.ok && r.status < 400) {
            const final = normalizeUrl(r.finalUrl || this.cfg.startUrl, this.cfg) || this.cfg.startUrl;
            alive = !this._isLoginRedirect(this.cfg.startUrl, final, r.hasPassword);
          }
        } catch {
          alive = false;
        }
        this._sessionCheck = null;
        if (alive && check.pausedHere && this.status === 'paused' && this.pauseInfo?.reason === 'checking') {
          this._log('info', 'ログイン状態は有効でした。続行します。');
          this.resume();
        }
        return alive;
      })();
      this._sessionCheck = check;
    }
    const check = this._sessionCheck;
    return check.promise.then((alive) => ({ alive, first: check.trigger === triggerUrl }));
  }

  async _authFailure(rec, message, loginUrl) {
    rec.lastError = message;
    rec.loginRedirect = loginUrl;
    if (rec.url === this.cfg.startUrl) {
      // The start page itself needs a login: not logged in (or no longer).
      this._requeue(rec);
      this._log('warn', message, rec.url);
      this._pauseForLogin('');
      return;
    }
    const { alive, first } = await this._checkSession(rec.url);
    if (alive) {
      Object.assign(rec, {
        state: 'error',
        errorKind: 'auth-page',
        error: `${message}。ログイン状態は有効なため、このページを閲覧する権限がない可能性があります。`,
      });
      this._log('warn', rec.error, rec.url);
      return;
    }
    if (first) {
      // First victim of a session loss. Either the session just expired, or this very URL logged
      // us out (logout endpoints usually redirect to the login page). Retrying it could log the user
      // out again after they sign back in, so it is never retried.
      Object.assign(rec, {
        state: 'error',
        errorKind: 'auth-suspect',
        dangerous: true, // the request guard blocks it too, e.g. when another URL redirects there
        error: 'このURLを開いた直後にログイン状態が失われました。ログアウト用URLの可能性があるため再試行しません。',
      });
      this._log('warn', rec.error, rec.url);
      this._pauseForLogin(rec.url);
      return;
    }
    this._requeue(rec);
    this._log('warn', `${message}（ログイン後に再試行します）`, rec.url);
    this._pauseForLogin('');
  }

  _pauseForLogin(suspect) {
    if (this.pauseInfo?.reason === 'auth' && !suspect) return; // keep the message that names the suspect
    let message = 'ログインが切れているか、ログインしていない可能性があります。対象サイトにログインしてから「再開」を押してください。';
    if (suspect) message += ` 直前に開いた ${suspect} はログアウト用URLの可能性があるため除外しました。`;
    this._setPause('auth', message);
  }

  _requeue(rec) {
    rec.state = 'queued';
    this.fetched--;
    this.queue.push(rec.url);
  }

  /** Records a failed attempt; retries later (end of queue) and pauses after repeated consecutive failures. */
  _failure(rec, message, kind, count = true) {
    rec.attempts = (rec.attempts || 0) + 1;
    rec.lastError = message;
    const retry = kind !== 'exception' && rec.attempts < MAX_ATTEMPTS;
    if (retry) {
      this._requeue(rec);
    } else {
      rec.state = 'error';
      rec.error = message;
      rec.errorKind = kind;
    }
    this._log('warn', retry ? `${message}（後で再試行します）` : message, rec.url);
    if (count) this._countFailure();
  }

  _countFailure() {
    this.consecutiveFailures++;
    if (this.status === 'running' && this.consecutiveFailures >= this.cfg.failLimit) {
      this._setPause('errors', '連続して取得に失敗しました。接続やログイン状態を確認してから「再開」を押してください。');
    }
  }

  _dangerReason(link) {
    const cfg = this.cfg;
    if (cfg.skipUnsafeLinks && link.unsafe) return '危険な操作のリンク (data-method / confirm)';
    if (link.flaggedText) return `リンクテキストが除外対象: 「${String(link.flaggedText).slice(0, 40)}」`;
    for (const re of cfg.excludeText) {
      for (const t of link.texts || []) if (re.test(t)) return `リンクテキストが除外対象: 「${t.slice(0, 40)}」`;
    }
    return '';
  }

  /** { reason, dangerous }: dangerous ones are also blocked by the request guard. */
  _urlExclusion(url) {
    const cfg = this.cfg;
    const re = urlMatchesAny(url, cfg.excludeUrl);
    if (re) return { reason: `除外URLパターンに一致: ${re.source}`, dangerous: true };
    if (cfg.includeUrl.length && !urlMatchesAny(url, cfg.includeUrl)) return { reason: '対象URLパターンに一致しない', dangerous: false };
    return null;
  }

  _processLinks(owner, links) {
    const cfg = this.cfg;
    // owner.outlinks persists across the static and rendered passes, so each target counts once per page.
    const out = new Set(owner.outlinks || []);
    const inScope = [];
    // Pass 1: dangerous links (logout, delete...) exclude their URL for good, even if another
    // link on the same page points to it without the warning text.
    const danger = new Map();
    for (const link of links) {
      const url = normalizeUrl(link.url, cfg);
      if (!url || url === owner.url) continue;
      const scope = scopeCheck(url, cfg);
      if (scope !== 'ok') {
        const prev = this.outOfScope.get(url);
        if (prev) prev.count++;
        else this.outOfScope.set(url, { count: 1, reason: scope, from: owner.url });
        continue;
      }
      const reason = this._dangerReason(link);
      if (reason && !danger.has(url)) danger.set(url, reason);
      inScope.push({ url, link });
    }
    for (const [url, reason] of danger) this._exclude(url, reason, owner);

    // Pass 2: register every in-scope target and queue the crawlable ones.
    for (const { url, link } of inScope) {
      if (out.has(url)) continue;
      out.add(url);
      let rec = this.pages.get(url);
      if (rec) {
        rec.inlinks++;
        if (!rec.linkText && link.texts?.[0]) rec.linkText = link.texts[0];
        continue;
      }
      const depth = owner.depth + 1;
      const exclusion = this._urlExclusion(url);
      let state = 'queued';
      if (exclusion) state = 'excluded';
      else if (isFileUrl(url, cfg.fileExts)) state = 'file';
      else if (depth > cfg.maxDepth) state = 'depth';
      rec = this._add(url, depth, owner.url, state);
      rec.inlinks = 1;
      rec.linkText = link.texts?.[0] || '';
      if (exclusion) Object.assign(rec, { reason: exclusion.reason, dangerous: exclusion.dangerous });
    }
    owner.outlinks = [...out];
  }

  _exclude(url, reason, owner) {
    let rec = this.pages.get(url);
    if (!rec) {
      rec = this._add(url, owner.depth + 1, owner.url, 'excluded');
      Object.assign(rec, { reason, dangerous: true });
      return;
    }
    // Too late only if a request was already sent ('fetching'/'done'); the request guard still
    // blocks any later request to it.
    rec.dangerous = true;
    if (rec.state === 'queued' || rec.state === 'depth') {
      rec.state = 'excluded';
      rec.reason = reason;
    }
  }

  _add(url, depth, parent, state) {
    const rec = {
      id: ++this._seq,
      url,
      depth,
      parent,
      state,
      status: null,
      title: '',
      linkText: '',
      inlinks: 0,
      outlinks: [],
      contentType: '',
      lastModified: '',
      redirectTo: '',
      loginRedirect: '',
      dangerous: false,
      reason: '',
      error: '',
      note: '',
    };
    this.pages.set(url, rec);
    if (state === 'queued') {
      this.queue.push(url);
      this._notify();
    }
    return rec;
  }

  // ---------- reporting ----------
  counts() {
    const c = { total: this.pages.size, done: 0, queued: 0, fetching: 0, error: 0, excluded: 0, file: 0, depth: 0, ok: 0, http4xx: 0, http5xx: 0, redirect: 0 };
    for (const rec of this.pages.values()) {
      c[rec.state] = (c[rec.state] || 0) + 1;
      if (rec.state === 'done') {
        if (rec.redirectTo) c.redirect++;
        else if (rec.status >= 200 && rec.status < 300) c.ok++;
        else if (rec.status >= 400 && rec.status < 500) c.http4xx++;
        else if (rec.status >= 500) c.http5xx++;
      }
    }
    c.outOfScope = this.outOfScope.size;
    c.fetched = this.fetched;
    return c;
  }

  snapshot() {
    return {
      version: SNAPSHOT_VERSION,
      savedAt: Date.now(),
      raw: this.cfg.raw,
      status: this.status === 'running' || this.status === 'stopping' ? 'paused' : this.status,
      pauseInfo: this.pauseInfo,
      // claimed or in-flight URLs come back as queued on restore, so their reservation is not kept
      // (a page being rendered is already 'done' and keeps its count)
      fetched: Math.max(0, this.fetched - [...this.inFlight].filter((u) => ['queued', 'fetching'].includes(this.pages.get(u)?.state)).length),
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      elapsedMs: this.elapsed,
      seq: this._seq,
      pages: [...this.pages.values()].map((rec) => ({ ...rec, state: rec.state === 'fetching' ? 'queued' : rec.state })),
      queue: this.queue.filter((u) => this.pages.get(u)?.state === 'queued'),
      outOfScope: [...this.outOfScope],
      log: this.log.slice(-200),
    };
  }

  _restore(s) {
    if (!s || s.version !== SNAPSHOT_VERSION) throw new Error('保存データの形式が対応していません。');
    this._seq = s.seq || 0;
    for (const saved of s.pages || []) {
      const rec = { ...saved };
      if (rec.state === 'fetching') rec.state = 'queued';
      this.pages.set(rec.url, rec);
    }
    const queued = new Set(s.queue || []);
    for (const rec of this.pages.values()) if (rec.state === 'queued') queued.add(rec.url);
    this.queue = [...queued];
    this.outOfScope = new Map(s.outOfScope || []);
    this.log = s.log || [];
    this.fetched = s.fetched || 0;
    this.startedAt = s.startedAt || null;
    this.finishedAt = s.finishedAt || null;
    this.elapsedMs = s.elapsedMs || 0;
    this.status = s.status === 'done' ? 'done' : 'stopped';
    this.pauseInfo = s.pauseInfo || null;
  }
}
