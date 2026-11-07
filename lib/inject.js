// Functions passed to scripting.executeScript. Firefox serializes them with toString(),
// so each one must be self-contained: no imports, no references to outer variables.

/**
 * Runs inside the crawler tab (isolated content-script world).
 * mode 'fetch': fetch(opts.url) from the page context, so the request carries the tab's
 *   cookies and container exactly like a same-origin request from the site itself
 *   (Manifest V3 content-script requests use the page's origin).
 * mode 'dom': read links from the live, rendered document.
 */
export async function collectPage(opts) {
  const MAX_LINKS = 5000;
  const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const textRes = (opts.excludeText || [])
    .map((src) => {
      try {
        return new RegExp(src, 'i');
      } catch (e) {
        return null;
      }
    })
    .filter(Boolean);
  // Checked here for every anchor, so a "Logout" label is never lost to the per-URL text cap.
  const flagOf = (texts) => texts.find((t) => textRes.some((re) => re.test(t))) || '';

  const isUnsafe = (el) => {
    const method = (el.getAttribute('data-method') || el.getAttribute('data-turbo-method') || '').trim().toLowerCase();
    if (method && method !== 'get') return true;
    if (el.hasAttribute('data-confirm') || el.hasAttribute('data-turbo-confirm')) return true;
    return /confirm\s*\(/i.test(el.getAttribute('onclick') || '');
  };

  const textsOf = (el) => {
    const img = el.querySelector ? el.querySelector('img[alt]') : null;
    const all = [
      el.textContent,
      el.getAttribute('aria-label'),
      el.getAttribute('title'),
      el.getAttribute('alt'),
      img && img.getAttribute('alt'),
    ]
      .map((t) => clean(t, 120))
      .filter(Boolean);
    return [...new Set(all)].slice(0, 5);
  };

  const extract = (doc, pageUrl) => {
    let base = pageUrl;
    const baseEl = doc.querySelector('base[href]');
    if (baseEl) {
      try {
        base = new URL(baseEl.getAttribute('href'), pageUrl).href;
      } catch (e) {
        /* keep pageUrl */
      }
    }
    const links = new Map();
    const add = (rawHref, el, kind) => {
      if (rawHref == null) return;
      const raw = String(rawHref).trim();
      if (!raw) return;
      if (raw[0] === '#' && !(raw.startsWith('#/') || raw.startsWith('#!'))) return;
      if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) return;
      let abs;
      try {
        abs = new URL(raw, base).href;
      } catch (e) {
        return;
      }
      const texts = el && kind === 'a' ? textsOf(el) : [];
      const unsafe = el && kind === 'a' ? isUnsafe(el) : false;
      const flaggedText = flagOf(texts);
      const prev = links.get(abs);
      if (prev) {
        // Keep merging safety signals for known URLs even after the caps are reached.
        prev.unsafe = prev.unsafe || unsafe;
        prev.flaggedText = prev.flaggedText || flaggedText;
        for (const t of texts) if (prev.texts.length < 8 && !prev.texts.includes(t)) prev.texts.push(t);
      } else if (links.size < MAX_LINKS) {
        links.set(abs, { url: abs, texts, unsafe, flaggedText, kind });
      }
    };

    for (const el of doc.querySelectorAll('a[href], area[href]')) add(el.getAttribute('href'), el, 'a');
    for (const el of doc.querySelectorAll('iframe[src], frame[src]')) add(el.getAttribute('src'), el, 'frame');
    const refresh = doc.querySelector('meta[http-equiv="refresh" i]');
    if (refresh) {
      const m = /url\s*=\s*['"]?([^'";]+)/i.exec(refresh.getAttribute('content') || '');
      if (m) add(m[1], null, 'refresh');
    }

    let title = clean(doc.querySelector('title') && doc.querySelector('title').textContent, 300);
    if (!title) {
      const h1 = doc.querySelector('h1');
      title = clean(h1 && h1.textContent, 300);
    }
    const robots = (doc.querySelector('meta[name="robots" i]') || { getAttribute: () => '' }).getAttribute('content') || '';
    const canonicalEl = doc.querySelector('link[rel~="canonical" i][href]');
    let canonical = '';
    if (canonicalEl) {
      try {
        canonical = new URL(canonicalEl.getAttribute('href'), base).href;
      } catch (e) {
        /* ignore */
      }
    }
    return {
      title,
      links: [...links.values()],
      noindex: /noindex/i.test(robots),
      canonical,
      hasPassword: !!doc.querySelector('input[type="password" i]'),
    };
  };

  // The crawler tab may have been moved to another site (e.g. an SSO login page we also have
  // access to). Never run there: the caller brings the tab back and retries.
  if (opts.expectOrigin && location.origin !== opts.expectOrigin) {
    return { ok: false, errorKind: 'wrong-origin', error: `クロール用タブが別のサイトを表示しています (${location.origin})` };
  }

  if (opts.mode === 'dom') {
    try {
      return { ok: true, finalUrl: location.href, contentType: document.contentType || '', isHtml: true, ...extract(document, location.href) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e), errorKind: 'dom' };
    }
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await fetch(opts.url, { credentials: 'include', redirect: 'follow', signal: ctrl.signal });
    const contentType = res.headers.get('content-type') || '';
    const length = Number(res.headers.get('content-length') || 0);
    const out = {
      ok: true,
      status: res.status,
      finalUrl: res.url || opts.url,
      redirected: !!res.redirected,
      contentType,
      lastModified: res.headers.get('last-modified') || '',
      isHtml: !contentType || /^\s*(text\/html|application\/xhtml\+xml)/i.test(contentType),
      title: '',
      links: [],
    };
    if (!out.isHtml) {
      ctrl.abort();
      return out;
    }
    if (opts.maxBytes && length > opts.maxBytes) {
      ctrl.abort();
      out.tooLarge = true;
      return out;
    }
    // Read the body as a stream so the size cap holds even without Content-Length.
    const chunks = [];
    let total = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (opts.maxBytes && total > opts.maxBytes) {
          ctrl.abort();
          out.tooLarge = true;
          return out;
        }
        chunks.push(value);
      }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    // Response.text() always decodes UTF-8; honour the declared charset (Shift_JIS, EUC-JP...).
    let charset = (/charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(contentType) || [])[1];
    if (!charset) {
      const head = new TextDecoder('windows-1252').decode(bytes.subarray(0, 4096));
      charset = (/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head) || [])[1];
    }
    let text;
    try {
      text = new TextDecoder(charset || 'utf-8').decode(bytes);
    } catch (e) {
      text = new TextDecoder('utf-8').decode(bytes);
    }
    const doc = new DOMParser().parseFromString(text, 'text/html');
    return { ...out, ...extract(doc, out.finalUrl) };
  } catch (e) {
    const timeout = e && e.name === 'AbortError';
    return {
      ok: false,
      error: timeout ? 'タイムアウトしました' : `取得に失敗しました (${String((e && e.message) || e)})`,
      errorKind: timeout ? 'timeout' : 'network',
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Identifies the document currently shown. performance.timeOrigin is fixed per document, so a
 * change in it (or in the URL) means a navigation has replaced the previous document.
 */
export function probeDocument() {
  return { id: `${performance.timeOrigin}|${location.href}`, ready: document.readyState, href: location.href };
}
