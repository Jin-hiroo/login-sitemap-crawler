// Settings, validation and URL helpers. Pure functions: no browser APIs, so they run under Node tests too.

export const DEFAULTS = Object.freeze({
  startUrl: '',
  pathPrefix: '',
  mode: 'fetch', // 'fetch' | 'render'
  maxPages: 500,
  maxDepth: 10,
  concurrency: 2,
  delayMs: 300,
  timeoutMs: 20000,
  renderWaitMs: 1500,
  ignoreQuery: false,
  keepHashRoutes: false,
  skipUnsafeLinks: true,
  blockNonGet: true,
  closeWorkerTab: true,
  failLimit: 3,
  maxBytes: 5 * 1024 * 1024,
  // One regular expression per line, case-insensitive, tested against the normalized URL.
  excludeUrl: [
    '(log|sign)[-_]?(out|off)',
    '[/?&_=-](delete|destroy|remove|unsubscribe|withdraw)([/?&_=.-]|$)',
  ].join('\n'),
  // One regular expression per line, tested against the link text, aria-label, title and image alt.
  excludeText: [
    'ログアウト|サインアウト|ログオフ',
    '\\blog ?(out|off)\\b|\\bsign ?(out|off)\\b',
    '^(削除|削除する|delete|remove|destroy)$',
    '退会|配信停止|unsubscribe',
  ].join('\n'),
  includeUrl: '',
  // Tested against path + query when a request was redirected.
  loginPattern: '(^|[/_.-])(log-?in|log_in|sign-?in|sign_in|sso|saml|oauth2?|auth|authenticate|session/new)([/?._-]|$)',
  // Query parameters dropped during normalization. A trailing * matches a prefix.
  ignoredParams: 'utm_*\nfbclid\ngclid\nyclid\nmsclkid\n_ga\n_gl\nmc_cid\nmc_eid\nphpsessid\njsessionid',
  // Links with these extensions are listed as files and never requested.
  fileExts:
    'pdf zip gz tgz bz2 xz rar 7z tar doc docx xls xlsx xlsm ppt pptx odt ods odp csv tsv rtf ' +
    'jpg jpeg png gif webp avif svg ico bmp tif tiff heic mp3 mp4 m4a m4v mov avi wmv webm mkv wav ogg flac ' +
    'exe dmg msi pkg apk ipa iso bin img css js mjs map json xml rss atom woff woff2 ttf otf eot',
});

const LIMITS = {
  maxPages: [1, 100000],
  maxDepth: [0, 100],
  concurrency: [1, 6],
  delayMs: [0, 60000],
  timeoutMs: [1000, 120000],
  renderWaitMs: [0, 30000],
  failLimit: [1, 50],
};

export class ConfigError extends Error {
  constructor(errors) {
    super(errors.join('\n'));
    this.errors = errors;
  }
}

function lines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
}

function compilePatternList(text, label, errors) {
  const out = [];
  for (const src of lines(text)) {
    try {
      out.push(new RegExp(src, 'i'));
    } catch (e) {
      errors.push(`${label}の正規表現が不正です: ${src}`);
    }
  }
  return out;
}

export function compileParamMatchers(text) {
  return lines(text.replace(/[ ,]+/g, '\n')).map((p) => {
    const key = p.toLowerCase();
    if (key.endsWith('*')) {
      const prefix = key.slice(0, -1);
      return (k) => k.startsWith(prefix);
    }
    return (k) => k === key;
  });
}

function clampInt(value, [min, max], fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizePrefix(prefix) {
  let p = String(prefix || '').trim();
  if (!p || p === '/') return '';
  if (!p.startsWith('/')) p = '/' + p;
  return p;
}

export function pathInPrefix(pathname, prefix) {
  if (!prefix) return true;
  if (prefix.endsWith('/')) return pathname.startsWith(prefix);
  return pathname === prefix || pathname.startsWith(prefix + '/');
}

/** Merge raw settings over DEFAULTS and compile them. Throws ConfigError with Japanese messages. */
export function compileConfig(rawInput) {
  const raw = { ...DEFAULTS, ...(rawInput || {}) };
  const errors = [];
  let start = null;
  try {
    start = new URL(String(raw.startUrl || '').trim());
    if (start.protocol !== 'http:' && start.protocol !== 'https:') {
      errors.push('開始URLは http:// か https:// で始まる必要があります。');
      start = null;
    }
  } catch {
    errors.push('開始URLが正しくありません。');
  }

  const cfg = {
    raw,
    mode: raw.mode === 'render' ? 'render' : 'fetch',
    pathPrefix: normalizePrefix(raw.pathPrefix),
    ignoreQuery: !!raw.ignoreQuery,
    keepHashRoutes: !!raw.keepHashRoutes,
    skipUnsafeLinks: raw.skipUnsafeLinks !== false,
    blockNonGet: raw.blockNonGet !== false,
    closeWorkerTab: raw.closeWorkerTab !== false,
    maxBytes: Number(raw.maxBytes) > 0 ? Number(raw.maxBytes) : DEFAULTS.maxBytes,
    excludeUrl: compilePatternList(raw.excludeUrl, '除外URLパターン', errors),
    excludeText: compilePatternList(raw.excludeText, '除外リンクテキスト', errors),
    includeUrl: compilePatternList(raw.includeUrl, '対象URLパターン', errors),
    loginRe: null,
    paramMatchers: compileParamMatchers(String(raw.ignoredParams || '')),
    fileExts: new Set(lines(String(raw.fileExts || '').replace(/[ ,.]+/g, '\n')).map((s) => s.toLowerCase())),
  };
  for (const [key, range] of Object.entries(LIMITS)) cfg[key] = clampInt(raw[key], range, DEFAULTS[key]);
  if (cfg.mode === 'render') cfg.concurrency = 1;

  try {
    cfg.loginRe = raw.loginPattern ? new RegExp(raw.loginPattern, 'i') : null;
  } catch {
    errors.push('ログインページ判定パターンの正規表現が不正です。');
  }

  if (start) {
    cfg.origin = start.origin;
    cfg.startUrl = normalizeUrl(start.href, cfg);
    if (!pathInPrefix(start.pathname, cfg.pathPrefix)) {
      errors.push(`開始URLのパス (${start.pathname}) がパス制限 (${cfg.pathPrefix}) の外にあります。`);
    }
    const hit = urlMatchesAny(cfg.startUrl || start.href, cfg.excludeUrl);
    if (hit) errors.push(`開始URLが除外URLパターン (${hit.source}) に一致します。ログアウト用などのURLから開始することはできません。`);
  }
  if (errors.length) throw new ConfigError(errors);
  return cfg;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

/**
 * Canonical form used as the identity of a page, and the URL that is requested.
 * Drops the fragment (unless it is a #/ or #! route and keepHashRoutes is on), credentials,
 * ;jsessionid path parameters and ignored query parameters. The kept query pairs stay in their
 * original order and encoding: reordering would break signed URLs.
 */
export function normalizeUrl(input, opts = {}) {
  let u;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  u.username = '';
  u.password = '';
  if (/;jsessionid=/i.test(u.pathname)) u.pathname = u.pathname.replace(/;jsessionid=[^/]*/gi, '');

  if (opts.ignoreQuery) {
    u.search = '';
  } else if (u.search) {
    const matchers = opts.paramMatchers || [];
    const pairs = u.search.slice(1).split('&');
    const kept = pairs.filter((pair) => pair && !matchers.some((m) => m(safeDecode(pair.split('=')[0]).toLowerCase())));
    if (kept.length !== pairs.length) u.search = kept.length ? '?' + kept.join('&') : '';
  }

  const hash = u.hash;
  if (!(opts.keepHashRoutes && (hash.startsWith('#/') || hash.startsWith('#!')))) u.hash = '';
  return u.href;
}

// Decodes only %00-%7F escapes. Never throws, so one invalid escape elsewhere (%FF) cannot hide
// an encoded keyword such as /%6Cogout.
const asciiDecode = (s) => s.replace(/%([0-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));

/**
 * First pattern that matches the URL as written or percent-decoded, else null.
 * Servers decode /%6Cogout to /logout (and %2564 twice to d), so the patterns must see those forms.
 */
export function urlMatchesAny(url, patterns) {
  if (!patterns || !patterns.length) return null;
  const once = asciiDecode(url);
  const variants = new Set([url, once, asciiDecode(once)]);
  for (const v of [...variants]) {
    try {
      variants.add(decodeURIComponent(v)); // non-ASCII keywords such as 削除
    } catch {
      /* invalid UTF-8 escape: the ASCII-decoded forms above still apply */
    }
  }
  for (const re of patterns) for (const v of variants) if (re.test(v)) return re;
  return null;
}

/** Same origin as the start URL and inside the path prefix. */
export function scopeCheck(url, cfg) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'invalid';
  }
  if (u.origin !== cfg.origin) return 'external';
  if (!pathInPrefix(u.pathname, cfg.pathPrefix)) return 'prefix';
  return 'ok';
}

export function isFileUrl(url, fileExts) {
  try {
    const last = new URL(url).pathname.split('/').pop() || '';
    const dot = last.lastIndexOf('.');
    if (dot <= 0) return false;
    return fileExts.has(last.slice(dot + 1).toLowerCase());
  } catch {
    return false;
  }
}

export function isLoginUrl(url, loginRe) {
  if (!loginRe) return false;
  try {
    const u = new URL(url);
    return loginRe.test(u.pathname + u.search + u.hash);
  } catch {
    return false;
  }
}

/** Match pattern for permissions.request. Firefox match patterns ignore the port. */
export function originPattern(url) {
  const u = new URL(url);
  return `${u.protocol}//${u.hostname}/*`;
}
