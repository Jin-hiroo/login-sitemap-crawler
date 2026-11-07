import { DEFAULTS, compileConfig, originPattern } from './lib/config.js';
import { Crawler } from './lib/crawler.js';
import { TabExecutor } from './lib/tab-executor.js';
import { buildTree, statusLabel, statusClass, displayTitle, displayDecode, toSitemapXml, toCsv, toMarkdown, toHtml, toJson } from './lib/exporters.js';

// ---------- helpers ----------
const $ = (id) => document.getElementById(id);
function h(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('data-') || k.startsWith('aria-')) e.setAttribute(k, v);
    else e[k] = v;
  }
  for (const c of children) if (c != null && c !== false) e.append(c);
  return e;
}
const fmtElapsed = (ms) => {
  const s = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${ss}` : `${mm}:${ss}`;
};
const fmtTime = (t) => new Date(t).toLocaleTimeString('ja-JP', { hour12: false });
const pathOf = (url) => {
  try {
    const u = new URL(url);
    return displayDecode(u.pathname + u.search + u.hash);
  } catch {
    return url;
  }
};

const NUMBER_FIELDS = ['maxPages', 'maxDepth', 'concurrency', 'delayMs', 'timeoutMs', 'renderWaitMs', 'failLimit'];
const TEXT_FIELDS = ['startUrl', 'pathPrefix', 'excludeUrl', 'excludeText', 'includeUrl', 'ignoredParams', 'loginPattern', 'fileExts'];
const CHECK_FIELDS = ['ignoreQuery', 'keepHashRoutes', 'skipUnsafeLinks', 'blockNonGet', 'closeWorkerTab'];
const ADVANCED_FIELDS = ['pathPrefix', 'timeoutMs', 'renderWaitMs', 'failLimit', 'excludeUrl', 'excludeText', 'includeUrl', 'ignoredParams', 'loginPattern', 'fileExts', ...CHECK_FIELDS];
const STATUS_TEXT = { idle: '待機中', running: '実行中', paused: '一時停止中', stopping: '停止しています…', stopped: '停止', done: '完了' };

const params = new URLSearchParams(location.search);
const context = {
  windowId: params.has('windowId') ? Number(params.get('windowId')) : null,
  cookieStoreId: params.get('cookieStoreId') || null,
};

let crawler = null;
let executor = null;
let detach = null;
let busy = false; // creating the crawler tab
let activeCookieStoreId = context.cookieStoreId;
const ui = { view: 'tree', sort: { key: 'path', dir: 'asc' }, treeOpen: new Map() };

// ---------- form ----------
function readForm() {
  const raw = {};
  for (const k of TEXT_FIELDS) raw[k] = $(k).value.trim();
  for (const k of NUMBER_FIELDS) raw[k] = Number($(k).value);
  for (const k of CHECK_FIELDS) raw[k] = $(k).checked;
  raw.mode = document.querySelector('input[name="mode"]:checked')?.value || 'fetch';
  return raw;
}

function writeForm(raw) {
  const v = { ...DEFAULTS, ...raw };
  for (const k of TEXT_FIELDS) $(k).value = v[k] ?? '';
  for (const k of NUMBER_FIELDS) $(k).value = v[k];
  for (const k of CHECK_FIELDS) $(k).checked = !!v[k];
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === (v.mode === 'render' ? 'render' : 'fetch');
  updateScopeHint();
}

function updateScopeHint() {
  const hint = $('scopeHint');
  try {
    const u = new URL($('startUrl').value.trim());
    const prefix = $('pathPrefix').value.trim();
    const parts = [`対象: ${u.origin}${prefix && prefix !== '/' ? prefix : ''} 内のページ（同じオリジンのみ）`];
    if (activeCookieStoreId && activeCookieStoreId !== 'firefox-default') parts.push('コンテナタブのログイン状態を使用します');
    hint.textContent = parts.join('　・　');
  } catch {
    hint.textContent = 'ログイン済みのページを開いた状態でツールバーのボタンを押すと、そのページのURLが入ります。';
  }
}

function showErrors(errors) {
  $('formErrors').textContent = errors.join('\n');
}

async function saveSettings(raw) {
  const { startUrl, ...rest } = raw;
  try {
    await browser.storage.local.set({ settings: rest });
  } catch (e) {
    console.warn(e);
  }
}

// ---------- banner ----------
function showBanner(kind, text) {
  $('banner').dataset.kind = kind;
  $('bannerText').textContent = text;
  $('banner').hidden = false;
}
function hideBanner() {
  $('banner').hidden = true;
}

// ---------- crawl lifecycle ----------
function attach(c) {
  if (detach) detach();
  crawler = c;
  ui.treeOpen.clear();
  detach = c.on((type, data) => {
    if (type === 'paused' && data.reason !== 'user') {
      showBanner('warn', data.message);
      saveNow();
    }
    if (type === 'status' && data === 'running') hideBanner();
    if (type === 'done') onDone(data);
    scheduleRender(type === 'status' || type === 'done' || type === 'paused');
    scheduleSave();
  });
}

async function disposeExecutor() {
  if (executor) {
    const e = executor;
    executor = null;
    await e.close();
  }
}

async function currentWindowId() {
  if (context.windowId != null) return context.windowId;
  try {
    return (await browser.windows.getCurrent()).id;
  } catch {
    return null;
  }
}

/** Opens the crawler tab (if needed) and runs `c` until it finishes. */
async function runCrawl(c, cookieStoreId) {
  if (crawler !== c) attach(c);
  activeCookieStoreId = cookieStoreId;
  hideBanner();
  $('savedCard').hidden = true;
  if (!executor) {
    busy = true;
    render(true);
    executor = new TabExecutor({
      cfg: c.cfg,
      windowId: await currentWindowId(),
      cookieStoreId,
      log: (level, message, url) => c.addLog(level, message, url),
      isBlockedUrl: (url) => c.isBlockedUrl(url),
    });
    try {
      await executor.ensureTab();
    } catch (e) {
      c.addLog('error', e.message);
      showBanner('error', e.message);
      await disposeExecutor();
      busy = false;
      render(true);
      return;
    }
    busy = false;
  }
  c.exec = executor;
  document.title = 'クロール中 - サイトマップ作成';
  await c.run();
}

function onDone(status) {
  saveNow();
  const c = crawler;
  const counts = c.counts();
  document.title = 'サイトマップ作成';
  if (status === 'done') {
    const left = counts.queued ? `（上限のため未取得 ${counts.queued} 件）` : '';
    showBanner('ok', `完了しました。正常なページ ${counts.ok} 件、エラー ${counts.error + counts.http4xx + counts.http5xx} 件${left}。`);
  } else {
    showBanner('warn', '停止しました。「続きから再開」で再開できます。');
  }
  if (c.cfg.closeWorkerTab) disposeExecutor();
}

function requestOrigin(url) {
  // Must be called synchronously inside a user-input handler.
  return browser.permissions.request({ origins: [originPattern(url)] });
}

function onStart(e) {
  e.preventDefault();
  if (busy || (crawler && ['running', 'paused', 'stopping'].includes(crawler.status))) return;
  const raw = readForm();
  let cfg;
  try {
    cfg = compileConfig(raw);
  } catch (err) {
    showErrors(err.errors || [String(err.message || err)]);
    return;
  }
  showErrors([]);
  requestOrigin(cfg.startUrl)
    .then(async (granted) => {
      if (!granted) {
        showErrors([`${new URL(cfg.startUrl).host} へのアクセスが許可されなかったため開始できません。`]);
        return;
      }
      if (crawler && crawler.pages.size > 1 && !confirm('表示中の結果を破棄して、新しくクロールを始めますか？')) return;
      await saveSettings(raw);
      await disposeExecutor();
      await runCrawl(new Crawler(raw, null), context.cookieStoreId);
    })
    .catch((err) => showErrors([String(err.message || err)]));
}

function onResume() {
  if (!crawler || busy) return;
  if (crawler.status === 'paused') {
    hideBanner();
    crawler.resume();
    return;
  }
  if (!crawler.hasRemaining) return;
  const c = crawler;
  const raw = readForm();
  requestOrigin(c.cfg.startUrl)
    .then(async (granted) => {
      if (!granted) {
        showErrors(['サイトへのアクセスが許可されなかったため再開できません。']);
        return;
      }
      c.applyLimits(raw);
      if (!c.canContinue) {
        showBanner('warn', `残りは階層上限 (${c.cfg.maxDepth}) より深いURLだけです。「最大階層」を増やしてから再開してください。`);
        render(true);
        return;
      }
      if (c.fetched >= c.cfg.maxPages) {
        showBanner('warn', `最大ページ数 (${c.cfg.maxPages}) に達しています。「最大ページ数」を増やしてから再開してください。`);
        render(true);
        return;
      }
      await runCrawl(c, activeCookieStoreId);
    })
    .catch((err) => showErrors([String(err.message || err)]));
}

// ---------- persistence ----------
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 8000);
}
async function saveNow() {
  if (!crawler) return;
  try {
    await browser.storage.local.set({ lastCrawl: { snapshot: crawler.snapshot(), context: { cookieStoreId: activeCookieStoreId } } });
  } catch (e) {
    console.warn('保存に失敗しました', e);
  }
}

function showSaved(saved) {
  const s = saved.snapshot;
  let origin = '';
  try {
    origin = new URL(s.raw.startUrl).origin;
  } catch {
    /* ignore */
  }
  const done = s.pages.filter((p) => p.state === 'done').length;
  const queued = s.pages.filter((p) => p.state === 'queued').length;
  const when = new Date(s.savedAt).toLocaleString('ja-JP');
  const status = s.status === 'done' ? '完了' : '途中で停止';
  $('savedSummary').textContent = `${origin} ・ ${when} ・ 取得 ${done} 件${queued ? `・未取得 ${queued} 件` : ''} ・ ${status}`;
  $('savedCard').hidden = false;
  $('savedOpen').onclick = () => {
    if (busy || (crawler && ['running', 'paused', 'stopping'].includes(crawler.status))) return;
    try {
      const c = new Crawler(s.raw, null, s);
      disposeExecutor();
      attach(c);
      activeCookieStoreId = saved.context?.cookieStoreId ?? null;
      writeForm(s.raw);
      $('savedCard').hidden = true;
      hideBanner();
      render(true);
    } catch (e) {
      showBanner('error', String(e.message || e));
    }
  };
  $('savedDelete').onclick = async () => {
    await browser.storage.local.remove('lastCrawl');
    $('savedCard').hidden = true;
  };
}

// ---------- rendering ----------
let renderTimer = null;
let lastHeavyRender = 0;
function scheduleRender(force = false) {
  if (force) {
    clearTimeout(renderTimer);
    renderTimer = null;
    render(true);
    return;
  }
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render(false);
  }, 250);
}

function render(full = false) {
  renderControls();
  renderStats();
  const now = Date.now();
  if (full || !crawler || crawler.status !== 'running' || now - lastHeavyRender > 2000) {
    lastHeavyRender = now;
    renderView();
  }
}

function renderControls() {
  const status = busy ? 'running' : crawler?.status || 'idle';
  const pill = $('statusPill');
  pill.dataset.state = status === 'stopping' ? 'paused' : status;
  pill.textContent = busy ? '準備中…' : STATUS_TEXT[status] || status;
  const active = busy || ['running', 'paused', 'stopping'].includes(status);
  $('startBtn').disabled = active;
  $('pauseBtn').disabled = busy || status !== 'running';
  $('stopBtn').disabled = busy || !(status === 'running' || status === 'paused');
  const resumable = !!crawler && (status === 'done' || status === 'stopped') && crawler.hasRemaining;
  $('resumeBtn').disabled = busy || !(status === 'paused' || resumable);
  $('resumeBtn').textContent = resumable ? '続きから再開' : '再開';
  $('startUrl').disabled = active;
  for (const r of document.querySelectorAll('input[name="mode"]')) r.disabled = active;
}

function renderStats() {
  const c = crawler?.counts();
  $('sFetched').textContent = c ? c.done + c.error : 0;
  $('sQueued').textContent = c ? c.queued + c.fetching : 0;
  $('sOk').textContent = c ? c.ok : 0;
  $('sRedirect').textContent = c ? c.redirect : 0;
  $('sErr').textContent = c ? c.error + c.http4xx + c.http5xx : 0;
  $('sExcluded').textContent = c ? c.excluded : 0;
  $('sFiles').textContent = c ? c.file : 0;
  $('sElapsed').textContent = fmtElapsed(crawler ? crawler.elapsed : 0);
  let ratio = 0;
  if (c) {
    if (crawler.status === 'done') ratio = 1;
    else {
      const denom = Math.min(crawler.cfg.maxPages, c.done + c.error + c.queued + c.fetching);
      ratio = denom ? Math.min(1, (c.done + c.error) / denom) : 0;
    }
  }
  $('progressBar').style.width = `${Math.round(ratio * 100)}%`;
  const line = $('currentLine');
  if (busy) line.textContent = 'クロール用タブを準備しています…';
  else if (crawler?.status === 'running') line.textContent = crawler.inFlight.size ? `取得中: ${[...crawler.inFlight].map(pathOf).join('  ')}` : '';
  else if (crawler?.status === 'paused') line.textContent = crawler.pauseInfo?.message || '';
  else line.textContent = '';
}

function matchesState(rec, f) {
  if (!f) return true;
  const cls = statusClass(rec);
  switch (f) {
    case 'ok':
      return cls === 'ok';
    case 'redirect':
      return cls === 'redirect';
    case 'problem':
      return cls === 'err' || cls === 'warn';
    case 'excluded':
      return rec.state === 'excluded';
    case 'file':
      return rec.state === 'file';
    case 'pending':
      return rec.state === 'queued' || rec.state === 'fetching' || rec.state === 'depth';
    default:
      return true;
  }
}

function filteredRecords() {
  if (!crawler) return [];
  const text = $('filterText').value.trim().toLowerCase();
  const state = $('filterState').value;
  const out = [];
  for (const rec of crawler.pages.values()) {
    if (!matchesState(rec, state)) continue;
    if (text && !`${rec.url} ${pathOf(rec.url)} ${rec.title} ${rec.linkText}`.toLowerCase().includes(text)) continue;
    out.push(rec);
  }
  return out;
}

const filtersActive = () => !!($('filterText').value.trim() || $('filterState').value);

function renderView() {
  for (const v of ['tree', 'table', 'external', 'log']) $(`view-${v}`).hidden = v !== ui.view;
  if (ui.view === 'tree') renderTree();
  else if (ui.view === 'table') renderTable();
  else if (ui.view === 'external') renderExternal();
  else renderLog();
}

function emptyNote(text) {
  return h('p', { class: 'empty', text });
}

function chip(rec) {
  return h('span', { class: `chip ${statusClass(rec)}`, text: statusLabel(rec) });
}

function pageLink(url, text) {
  return h('a', { href: url, text, title: url, 'data-open': '1', rel: 'noreferrer' });
}

function note(rec) {
  if (rec.redirectTo) return `→ ${pathOf(rec.redirectTo)}`;
  return rec.reason || rec.error || rec.lastError || rec.renderError || rec.note || '';
}

function recRow(rec, name) {
  const dim = rec.state === 'excluded' || rec.state === 'queued' || rec.state === 'depth';
  const row = h('span', { class: `node${dim ? ' dim' : ''}` }, chip(rec));
  const title = displayTitle(rec);
  row.append(pageLink(rec.url, title || name));
  if (title) row.append(h('span', { class: 'seg', text: name }));
  const why = note(rec);
  if (why) row.append(h('span', { class: 'why', text: why }));
  return row;
}

const TREE_LIMIT = 5000;
function renderTree() {
  const box = $('view-tree');
  if (!crawler) return box.replaceChildren(emptyNote('まだ結果がありません。ログイン済みの状態で「クロール開始」を押してください。'));
  const recs = filteredRecords();
  if (!recs.length) return box.replaceChildren(emptyNote(filtersActive() ? '条件に一致するページはありません。' : 'まだ結果がありません。'));
  const tree = buildTree(recs.slice(0, TREE_LIMIT), crawler.cfg.origin);
  const forceOpen = filtersActive();

  const item = (node, depth) => {
    const label = h('span', { class: 'node-wrap' });
    if (node.recs.length) for (const rec of node.recs) label.append(recRow(rec, node === tree ? '/' : node.name), ' ');
    else label.append(h('span', { class: 'node' }, h('span', { class: 'dir', text: depth === 0 ? node.name : `${node.name}/` })));
    if (!node.children.size) return h('li', { class: 'leaf' }, label);
    label.append(h('span', { class: 'count', text: `${node.count - node.recs.length}件`, title: '配下のURL数' }));
    const det = h('details', {}, h('summary', {}, label));
    const remembered = ui.treeOpen.get(node.key);
    det.open = forceOpen || (remembered ?? depth < 4);
    det.addEventListener('toggle', () => {
      if (!forceOpen) ui.treeOpen.set(node.key, det.open);
    });
    const ul = h('ul');
    for (const child of node.children.values()) ul.append(item(child, depth + 1));
    det.append(ul);
    return h('li', {}, det);
  };

  const root = h('ul', { class: 'tree' }, item(tree, 0));
  const parts = [root];
  if (recs.length > TREE_LIMIT) parts.push(h('p', { class: 'note', text: `表示は先頭 ${TREE_LIMIT} 件までです（全 ${recs.length} 件）。書き出しには全件が含まれます。` }));
  box.replaceChildren(...parts);
}

const TABLE_LIMIT = 3000;
const SORTERS = {
  state: (r) => statusLabel(r),
  path: (r) => r.url,
  title: (r) => displayTitle(r),
  depth: (r) => r.depth,
  inlinks: (r) => r.inlinks || 0,
};
function renderTable() {
  const box = $('view-table');
  if (!crawler) return box.replaceChildren(emptyNote('まだ結果がありません。'));
  const recs = filteredRecords();
  const { key, dir } = ui.sort;
  const get = SORTERS[key] || SORTERS.path;
  const collator = new Intl.Collator('ja', { numeric: true });
  recs.sort((a, b) => {
    const x = get(a);
    const y = get(b);
    const c = typeof x === 'number' && typeof y === 'number' ? x - y : collator.compare(String(x), String(y));
    return dir === 'asc' ? c : -c;
  });
  const head = h('tr');
  for (const [k, label] of [['state', '状態'], ['path', 'パス'], ['title', 'タイトル'], ['depth', '階層'], ['inlinks', '被リンク'], [null, '備考']]) {
    const th = h('th', { text: label, scope: 'col' });
    if (k) {
      if (k === key) th.dataset.dir = dir;
      th.addEventListener('click', () => {
        ui.sort = { key: k, dir: ui.sort.key === k && ui.sort.dir === 'asc' ? 'desc' : 'asc' };
        renderTable();
      });
    } else th.style.cursor = 'default';
    head.append(th);
  }
  const body = h('tbody');
  for (const rec of recs.slice(0, TABLE_LIMIT)) {
    const dim = rec.state === 'excluded' || rec.state === 'queued' || rec.state === 'depth';
    body.append(
      h(
        'tr',
        { class: dim ? 'dim' : '' },
        h('td', {}, chip(rec)),
        h('td', { class: 'path' }, pageLink(rec.url, pathOf(rec.url))),
        h('td', { text: displayTitle(rec) }),
        h('td', { class: 'num', text: String(rec.depth) }),
        h('td', { class: 'num', text: String(rec.inlinks || 0) }),
        h('td', { class: 'memo', text: note(rec) }),
      ),
    );
  }
  const parts = [h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' }, h('thead', {}, head), body))];
  if (!recs.length) parts.push(emptyNote('条件に一致するページはありません。'));
  if (recs.length > TABLE_LIMIT) parts.push(h('p', { class: 'note', text: `表示は先頭 ${TABLE_LIMIT} 件までです（全 ${recs.length} 件）。書き出しには全件が含まれます。` }));
  box.replaceChildren(...parts);
}

function renderExternal() {
  const box = $('view-external');
  if (!crawler || !crawler.outOfScope.size) return box.replaceChildren(emptyNote('範囲外へのリンクはまだありません。'));
  const text = $('filterText').value.trim().toLowerCase();
  const rows = [...crawler.outOfScope].filter(([url]) => !text || url.toLowerCase().includes(text)).sort((a, b) => b[1].count - a[1].count);
  const body = h('tbody');
  for (const [url, v] of rows.slice(0, TABLE_LIMIT)) {
    body.append(
      h(
        'tr',
        {},
        h('td', { class: 'path' }, h('a', { href: url, text: url, target: '_blank', rel: 'noreferrer' })),
        h('td', { text: v.reason === 'prefix' ? 'パス制限外' : '別オリジン' }),
        h('td', { class: 'num', text: String(v.count) }),
        h('td', { class: 'path' }, pageLink(v.from, pathOf(v.from))),
      ),
    );
  }
  const head = h('tr', {}, ...['URL', '理由', 'リンク数', '最初に見つけたページ'].map((t) => h('th', { text: t, scope: 'col', style: 'cursor:default' })));
  box.replaceChildren(
    h('p', { class: 'note', text: 'クロール範囲外のため取得していないリンクです。JSON書き出しに含まれます。' }),
    h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' }, h('thead', {}, head), body)),
  );
}

function renderLog() {
  const box = $('view-log');
  if (!crawler || !crawler.log.length) return box.replaceChildren(emptyNote('ログはまだありません。'));
  const list = h('div', { class: 'log' });
  for (const e of [...crawler.log].reverse().slice(0, 300)) {
    list.append(
      h(
        'div',
        {},
        h('span', { class: 't', text: fmtTime(e.t) }),
        h('span', { class: e.level }, e.message, e.url ? h('span', { class: 'u', text: `  ${e.url}` }) : null),
      ),
    );
  }
  box.replaceChildren(list);
}

// ---------- export ----------
function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function summaryText() {
  const c = crawler.counts();
  return `取得 ${c.done + c.error} 件 / 正常 ${c.ok} 件 / リダイレクト ${c.redirect} 件 / エラー ${c.error + c.http4xx + c.http5xx} 件 / 除外 ${c.excluded} 件 / ファイル ${c.file} 件`;
}

async function onExport(e) {
  const btn = e.target.closest('button[data-export]');
  if (!btn) return;
  if (!crawler) {
    showBanner('warn', '書き出す結果がありません。');
    return;
  }
  const snap = crawler.snapshot();
  const origin = crawler.cfg.origin;
  const meta = { generatedAt: new Date().toLocaleString('ja-JP'), summary: summaryText() };
  const d = new Date();
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const base = `sitemap_${new URL(origin).host.replace(/[^a-z0-9.-]/gi, '_')}_${stamp}`;
  switch (btn.dataset.export) {
    case 'xml':
      return download(`${base}.xml`, toSitemapXml(snap.pages), 'application/xml');
    case 'csv':
      return download(`${base}.csv`, toCsv(snap.pages), 'text/csv;charset=utf-8');
    case 'md':
      return download(`${base}.md`, toMarkdown(snap.pages, origin, meta), 'text/markdown;charset=utf-8');
    case 'html':
      return download(`${base}.html`, toHtml(snap.pages, origin, meta), 'text/html;charset=utf-8');
    case 'json':
      return download(`${base}.json`, toJson(snap), 'application/json');
    case 'copy-md': {
      try {
        await navigator.clipboard.writeText(toMarkdown(snap.pages, origin, meta));
        const old = btn.textContent;
        btn.textContent = 'コピーしました';
        setTimeout(() => (btn.textContent = old), 1500);
      } catch (err) {
        showBanner('error', `コピーできませんでした: ${err.message || err}`);
      }
    }
  }
}

// ---------- events ----------
function bind() {
  $('form').addEventListener('submit', onStart);
  $('pauseBtn').addEventListener('click', () => crawler?.pause('user', '一時停止しました。'));
  $('resumeBtn').addEventListener('click', onResume);
  $('stopBtn').addEventListener('click', () => crawler?.stop());
  $('bannerClose').addEventListener('click', hideBanner);
  $('startUrl').addEventListener('input', updateScopeHint);
  $('pathPrefix').addEventListener('input', updateScopeHint);
  $('resetBtn').addEventListener('click', () => {
    const cur = readForm();
    for (const k of ADVANCED_FIELDS) cur[k] = DEFAULTS[k];
    writeForm(cur);
  });
  for (const tab of document.querySelectorAll('.tabs [role="tab"]')) {
    tab.addEventListener('click', () => {
      ui.view = tab.dataset.view;
      for (const t of document.querySelectorAll('.tabs [role="tab"]')) t.setAttribute('aria-selected', String(t === tab));
      renderView();
    });
  }
  let filterTimer = null;
  $('filterText').addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(renderView, 200);
  });
  $('filterState').addEventListener('change', renderView);
  document.querySelector('.exports').addEventListener('click', onExport);

  // Open result links in the same container as the logged-in tab.
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[data-open]');
    if (!a || e.button !== 0) return;
    e.preventDefault();
    const props = { url: a.href, active: !(e.ctrlKey || e.metaKey) };
    if (activeCookieStoreId && activeCookieStoreId !== 'firefox-default') props.cookieStoreId = activeCookieStoreId;
    browser.tabs.create(props).catch(() => window.open(a.href, '_blank', 'noopener'));
  });

  setInterval(() => {
    if (crawler?.status === 'running') $('sElapsed').textContent = fmtElapsed(crawler.elapsed);
  }, 1000);

  window.addEventListener('beforeunload', (e) => {
    if (crawler && ['running', 'paused'].includes(crawler.status)) {
      saveNow();
      e.preventDefault();
      e.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => {
    if (executor) executor.close();
  });
}

async function init() {
  bind();
  let stored = {};
  try {
    stored = await browser.storage.local.get(['settings', 'lastCrawl']);
  } catch (e) {
    console.warn(e);
  }
  writeForm({ ...DEFAULTS, ...(stored.settings || {}), startUrl: params.get('url') || '' });
  if (stored.lastCrawl?.snapshot) showSaved(stored.lastCrawl);
  render(true);
  document.body.dataset.ready = '1';
}

init();
