// Last line of defence for the crawler tab, enforced by the browser itself:
// - cancels requests to excluded URLs, including redirect hops (a link to /old that redirects to
//   /logout never reaches /logout) and URLs the page's own scripts navigate or fetch to;
// - optionally cancels every non-GET request the crawled pages make (auto-submitted forms, POSTs).
// Only the crawler tab is watched (webRequest tabId filter); the user's own tabs are untouched.

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const MAX_ENTRIES = 1000;
// Requests never carry the fragment, so blocked entries are keyed without it.
const key = (url) => String(url).split('#')[0];

export class RequestGuard {
  /**
   * @param {object} o
   * @param {(url:string) => boolean} o.isBlockedUrl
   * @param {boolean} o.blockNonGet
   * @param {(level:string, message:string, url?:string) => void} o.log
   */
  constructor({ isBlockedUrl, blockNonGet, log = () => {} }) {
    this.isBlockedUrl = isBlockedUrl;
    this.blockNonGet = blockNonGet;
    this.log = log;
    this.tabId = null;
    this.firstUrl = new Map(); // requestId -> URL of the first hop
    this.blocked = new Map(); // first-hop URL -> blocked URL
    this._listeners = [];
  }

  attach(tabId, urlPattern) {
    this.detach();
    this.tabId = tabId;
    const filter = { urls: [urlPattern], tabId };
    const on = (event, fn, extra) => {
      if (extra) event.addListener(fn, filter, extra);
      else event.addListener(fn, filter);
      this._listeners.push([event, fn]);
    };
    on(browser.webRequest.onBeforeRequest, (d) => this._check(d), ['blocking']);
    on(browser.webRequest.onBeforeRedirect, (d) => {
      if (!this.firstUrl.has(d.requestId)) this._remember(this.firstUrl, d.requestId, d.url);
    });
    const forget = (d) => this.firstUrl.delete(d.requestId);
    on(browser.webRequest.onCompleted, forget);
    on(browser.webRequest.onErrorOccurred, forget);
  }

  detach() {
    for (const [event, fn] of this._listeners) {
      try {
        event.removeListener(fn);
      } catch {
        /* page is unloading */
      }
    }
    this._listeners = [];
    this.tabId = null;
  }

  _remember(map, k, value) {
    map.set(k, value);
    if (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
  }

  _check(d) {
    let reason = '';
    if (this.blockNonGet && !SAFE_METHODS.has(d.method)) reason = `${d.method} の送信`;
    // Every request type: <img src="/logout"> logs out just as well as a link does.
    else if (this.isBlockedUrl(d.url)) reason = '除外対象のURL';
    if (!reason) return {};
    const first = this.firstUrl.get(d.requestId) || d.url;
    this._remember(this.blocked, key(first), d.url);
    this.log('warn', `クロール用タブからのリクエストを遮断しました（${reason}）`, d.url);
    return { cancel: true };
  }

  /** The URL that was blocked while loading `url` (itself or a redirect hop), consumed once. */
  takeBlocked(url) {
    const hit = this.blocked.get(key(url));
    if (hit) this.blocked.delete(key(url));
    return hit || null;
  }

  peekBlocked(url) {
    return this.blocked.get(key(url)) || null;
  }
}
