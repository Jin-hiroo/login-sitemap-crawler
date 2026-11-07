// Turning crawl records into a tree and export formats. Pure functions.

export const STATE_LABELS = {
  queued: '未取得',
  fetching: '取得中',
  done: '取得済み',
  error: 'エラー',
  excluded: '除外',
  file: 'ファイル',
  depth: '階層上限',
};

/** A page that belongs in sitemap.xml: fetched, 2xx HTML, not a redirect. */
export function isSitemapPage(rec) {
  return rec.state === 'done' && rec.status >= 200 && rec.status < 300 && rec.isHtml !== false && !rec.redirectTo;
}

export function statusLabel(rec) {
  if (rec.state === 'done') {
    if (rec.redirectTo) return `${rec.status ?? ''} リダイレクト`.trim();
    return String(rec.status ?? '');
  }
  return STATE_LABELS[rec.state] || rec.state;
}

/** 'ok' | 'redirect' | 'warn' | 'err' | 'muted' | 'pending' — used for colors. */
export function statusClass(rec) {
  if (rec.state === 'done') {
    if (rec.redirectTo) return 'redirect';
    if (rec.status >= 200 && rec.status < 300) return 'ok';
    if (rec.status >= 500) return 'err';
    return 'warn';
  }
  if (rec.state === 'error') return 'err';
  if (rec.state === 'excluded') return 'muted';
  if (rec.state === 'file') return 'file';
  return 'pending';
}

/** Markdown/HTML trees: real pages, files and broken links; redirect sources are left out. */
const treeExportFilter = (r) => (r.state === 'done' && !r.redirectTo) || r.state === 'file' || r.state === 'error';

export function displayTitle(rec) {
  return rec.title || rec.linkText || '';
}

/**
 * For display: decodes UTF-8 escapes (Japanese paths become readable) but keeps ASCII escapes,
 * so /app/%6Cogout stays distinguishable from /app/logout.
 */
export function displayDecode(s) {
  return String(s).replace(/(?:%[89a-f][0-9a-f])+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}
const decodeSegment = displayDecode;

/**
 * Builds a path tree: one node per path segment; query strings and #/ routes become child leaves.
 * Node: { key, name, path, recs: [], children: Map, count }
 */
export function buildTree(records, origin, filter = null) {
  const root = { key: '/', name: origin, path: '/', recs: [], children: new Map(), count: 0 };
  for (const rec of records) {
    if (filter && !filter(rec)) continue;
    let u;
    try {
      u = new URL(rec.url);
    } catch {
      continue;
    }
    const segs = u.pathname.split('/').filter(Boolean).map(decodeSegment);
    if (u.search) segs.push(decodeSegment(u.search));
    if (u.hash) segs.push(u.hash);
    let node = root;
    let path = '';
    for (const seg of segs) {
      path += '/' + seg;
      let child = node.children.get(seg);
      if (!child) {
        child = { key: path, name: seg, path, recs: [], children: new Map(), count: 0 };
        node.children.set(seg, child);
      }
      node = child;
    }
    node.recs.push(rec);
  }
  const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
  const finish = (node) => {
    node.children = new Map([...node.children.entries()].sort((a, b) => collator.compare(a[0], b[0])));
    let count = node.recs.length;
    for (const child of node.children.values()) count += finish(child);
    node.count = count;
    return count;
  };
  finish(root);
  return root;
}

// ---------- sitemap.xml ----------
const xmlEscape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

function isoDate(httpDate) {
  if (!httpDate) return '';
  const d = new Date(httpDate);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
}

export function toSitemapXml(records) {
  const pages = records.filter(isSitemapPage).sort((a, b) => (a.url < b.url ? -1 : 1));
  const body = pages
    .slice(0, 50000)
    .map((r) => {
      const lastmod = isoDate(r.lastModified);
      return `  <url>\n    <loc>${xmlEscape(r.url)}</loc>${lastmod ? `\n    <lastmod>${lastmod}</lastmod>` : ''}\n  </url>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${body}${body ? '\n' : ''}</urlset>\n`;
}

// ---------- CSV ----------
function csvCell(value) {
  let s = value == null ? '' : String(value);
  // Spreadsheet formula injection: page titles come from the crawled site.
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(records) {
  const header = ['URL', 'タイトル', '状態', 'HTTPステータス', '階層', 'リンク元', '被リンク数', '発リンク数', 'Content-Type', '最終更新', 'リダイレクト先', '備考'];
  const rows = [...records]
    .sort((a, b) => (a.url < b.url ? -1 : 1))
    .map((r) => [
      r.url,
      displayTitle(r),
      STATE_LABELS[r.state] || r.state,
      r.status ?? '',
      r.depth,
      r.parent || '',
      r.inlinks || 0,
      (r.outlinks || []).length,
      r.contentType || '',
      r.lastModified || '',
      r.redirectTo || '',
      [r.reason, r.error, r.note, r.renderError, r.noindex ? 'noindex' : '', r.tooLarge ? 'サイズ上限のため未解析' : '']
        .filter(Boolean)
        .join(' / '),
    ]);
  // BOM so Excel opens UTF-8 Japanese text correctly.
  return '﻿' + [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

// ---------- Markdown ----------
const mdEscape = (s) => String(s).replace(/([\\`*_[\]<>|])/g, '\\$1');

export function toMarkdown(records, origin, meta = {}) {
  const tree = buildTree(records, origin, treeExportFilter);
  const lines = [`# サイトマップ: ${mdEscape(origin)}`, ''];
  if (meta.generatedAt) lines.push(`作成日時: ${meta.generatedAt}  `);
  if (meta.summary) lines.push(mdEscape(meta.summary));
  lines.push('');
  const walk = (node, depth) => {
    for (const child of node.children.values()) {
      const indent = '  '.repeat(depth);
      if (child.recs.length) {
        for (const rec of child.recs) {
          const title = displayTitle(rec);
          const label = title ? `${mdEscape(title)}` : mdEscape(child.name);
          const extra = [];
          if (rec.state !== 'done' || !(rec.status >= 200 && rec.status < 300) || rec.redirectTo) extra.push(statusLabel(rec));
          lines.push(`${indent}- [${label}](<${rec.url}>) \`${mdEscape(child.name)}\`${extra.length ? ` (${mdEscape(extra.join(', '))})` : ''}`);
        }
      } else {
        lines.push(`${indent}- **${mdEscape(child.name)}/**`);
      }
      walk(child, depth + 1);
    }
  };
  for (const rec of tree.recs) {
    lines.push(`- [${mdEscape(displayTitle(rec) || '/')}](<${rec.url}>) \`/\``);
  }
  walk(tree, tree.recs.length ? 1 : 0);
  return lines.join('\n') + '\n';
}

// ---------- HTML ----------
const htmlEscape = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function toHtml(records, origin, meta = {}) {
  const tree = buildTree(records, origin, treeExportFilter);
  const item = (rec, name) => {
    const title = displayTitle(rec);
    const cls = statusClass(rec);
    const chip = cls === 'ok' ? '' : ` <span class="chip ${cls}">${htmlEscape(statusLabel(rec))}</span>`;
    return `<a href="${htmlEscape(rec.url)}">${htmlEscape(title || name)}</a> <code>${htmlEscape(name)}</code>${chip}`;
  };
  const walk = (node) => {
    let html = '';
    for (const child of node.children.values()) {
      const label = child.recs.length
        ? child.recs.map((r) => item(r, child.name)).join('<br>')
        : `<span class="dir">${htmlEscape(child.name)}/</span>`;
      if (child.children.size) {
        html += `<li><details open><summary>${label} <span class="count">${child.count}</span></summary><ul>${walk(child)}</ul></details></li>`;
      } else {
        html += `<li>${label}</li>`;
      }
    }
    return html;
  };
  const rootLabel = tree.recs.length ? tree.recs.map((r) => item(r, '/')).join('<br>') : htmlEscape(origin);
  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>サイトマップ - ${htmlEscape(origin)}</title>
<style>
:root{color-scheme:light dark;--fg:#1d232b;--muted:#5d6876;--line:#d9dee5;--bg:#fff;--accent:#0b6e75}
@media (prefers-color-scheme:dark){:root{--fg:#e6e9ee;--muted:#9aa5b3;--line:#333b46;--bg:#15191f;--accent:#5cc6cc}}
body{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Hiragino Sans","Noto Sans JP",sans-serif;color:var(--fg);background:var(--bg);margin:0;padding:24px 16px;max-width:1100px;margin-inline:auto}
h1{font-size:20px;margin:0 0 4px}.meta{color:var(--muted);margin:0 0 20px}
ul{list-style:none;padding-left:18px;margin:0;border-left:1px solid var(--line)}body>ul{border:0;padding:0}
li{margin:2px 0}summary{cursor:pointer}a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
code{font:12px ui-monospace,Menlo,monospace;color:var(--muted)}.dir{font-weight:600}.count{color:var(--muted);font-size:12px}
.chip{font-size:11px;padding:0 6px;border-radius:9px;border:1px solid var(--line);color:var(--muted)}
.chip.err{color:#c2321f;border-color:currentColor}.chip.warn{color:#a76200;border-color:currentColor}
</style></head><body>
<h1>サイトマップ: ${htmlEscape(origin)}</h1>
<p class="meta">${htmlEscape(meta.generatedAt || '')} ${htmlEscape(meta.summary || '')}</p>
<ul><li><details open><summary>${rootLabel}</summary><ul>${walk(tree)}</ul></details></li></ul>
</body></html>
`;
}

// ---------- JSON ----------
export function toJson(snapshot) {
  const pages = snapshot.pages.map((r) => ({
    url: r.url,
    title: r.title || '',
    linkText: r.linkText || '',
    state: r.state,
    status: r.status,
    depth: r.depth,
    parent: r.parent,
    inlinks: r.inlinks,
    outlinks: r.outlinks || [],
    contentType: r.contentType || '',
    lastModified: r.lastModified || '',
    redirectTo: r.redirectTo || '',
    canonical: r.canonical || '',
    noindex: !!r.noindex,
    rendered: !!r.rendered,
    reason: r.reason || '',
    error: r.error || '',
    note: [r.note, r.renderError].filter(Boolean).join(' / '),
  }));
  const settings = { ...snapshot.raw };
  return JSON.stringify(
    {
      generator: 'Login Sitemap Crawler',
      origin: (() => {
        try {
          return new URL(settings.startUrl).origin;
        } catch {
          return '';
        }
      })(),
      startedAt: snapshot.startedAt ? new Date(snapshot.startedAt).toISOString() : null,
      finishedAt: snapshot.finishedAt ? new Date(snapshot.finishedAt).toISOString() : null,
      status: snapshot.status,
      settings,
      pages,
      outOfScopeLinks: snapshot.outOfScope.map(([url, v]) => ({ url, count: v.count, reason: v.reason, firstSeenOn: v.from })),
    },
    null,
    2,
  );
}
