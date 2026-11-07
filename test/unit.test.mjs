import test from 'node:test';
import assert from 'node:assert/strict';
import { compileConfig, normalizeUrl, scopeCheck, isFileUrl, isLoginUrl, originPattern, urlMatchesAny, ConfigError, DEFAULTS } from '../lib/config.js';
import { Crawler } from '../lib/crawler.js';
import { buildTree, displayDecode, toCsv, toSitemapXml, toMarkdown, toHtml, toJson } from '../lib/exporters.js';

const O = 'https://app.example.com';

// ---------- config / URL ----------
test('normalizeUrl drops fragments, tracking params and credentials, keeps query order', () => {
  const cfg = compileConfig({ startUrl: O + '/' });
  assert.equal(normalizeUrl(`${O}/a?b=2&utm_source=x&a=1#top`, cfg), `${O}/a?b=2&a=1`);
  assert.equal(normalizeUrl(`${O}/signed?b=2&a=1&sig=abc`, cfg), `${O}/signed?b=2&a=1&sig=abc`, 'signed URLs are requested unchanged');
  assert.equal(normalizeUrl(`${O}/flag?edit`, cfg), `${O}/flag?edit`);
  assert.equal(normalizeUrl('https://user:pw@app.example.com/x', cfg), `${O}/x`);
  assert.equal(normalizeUrl(`${O}/s;jsessionid=ABC123?x=1`, cfg), `${O}/s?x=1`);
  assert.equal(normalizeUrl(`${O}/a?q=a%20b&q=c`, cfg), `${O}/a?q=a%20b&q=c`, 'keeps raw encoding and repeated keys in order');
  assert.equal(normalizeUrl(`${O}/a?utm_campaign=1`, cfg), `${O}/a`);
  assert.equal(normalizeUrl('mailto:a@b.c', cfg), null);
  assert.equal(normalizeUrl('not a url', cfg), null);
});

test('normalizeUrl keeps #/ routes only when asked', () => {
  const off = compileConfig({ startUrl: O });
  const on = compileConfig({ startUrl: O, keepHashRoutes: true });
  assert.equal(normalizeUrl(`${O}/app#/users/1`, off), `${O}/app`);
  assert.equal(normalizeUrl(`${O}/app#/users/1`, on), `${O}/app#/users/1`);
  assert.equal(normalizeUrl(`${O}/app#section`, on), `${O}/app`);
});

test('ignoreQuery removes the whole query', () => {
  const cfg = compileConfig({ startUrl: O, ignoreQuery: true });
  assert.equal(normalizeUrl(`${O}/list?page=2`, cfg), `${O}/list`);
});

test('scope: same origin and path prefix with segment boundary', () => {
  const cfg = compileConfig({ startUrl: `${O}/app/home`, pathPrefix: '/app' });
  assert.equal(scopeCheck(`${O}/app/x`, cfg), 'ok');
  assert.equal(scopeCheck(`${O}/app`, cfg), 'ok');
  assert.equal(scopeCheck(`${O}/apple`, cfg), 'prefix');
  assert.equal(scopeCheck('https://other.example.com/app/x', cfg), 'external');
  assert.equal(scopeCheck('http://app.example.com/app/x', cfg), 'external');
});

test('compileConfig validates and clamps', () => {
  assert.throws(() => compileConfig({ startUrl: 'ftp://x' }), ConfigError);
  assert.throws(() => compileConfig({ startUrl: O, excludeUrl: '(' }), /除外URLパターン/);
  assert.throws(() => compileConfig({ startUrl: `${O}/other`, pathPrefix: '/app' }), /パス制限/);
  assert.throws(() => compileConfig({ startUrl: `${O}/logout` }), /除外URLパターン/, 'cannot start from a logout URL');
  assert.throws(() => compileConfig({ startUrl: `${O}/%6Cogout` }), /除外URLパターン/);
  const cfg = compileConfig({ startUrl: O, maxPages: -5, concurrency: 99, mode: 'render' });
  assert.equal(cfg.maxPages, 1);
  assert.equal(cfg.concurrency, 1, 'render mode is single-tab');
  assert.equal(compileConfig({ startUrl: O, concurrency: 99 }).concurrency, 6);
});

test('default exclusion patterns catch logout/delete URLs but not ordinary ones', () => {
  const cfg = compileConfig({ startUrl: O });
  const hit = (u) => cfg.excludeUrl.some((re) => re.test(u));
  for (const u of ['/logout', '/users/sign_out', '/account/log-out', '/signoff', '/items/3/delete', '/x?action=delete', '/remove_item?id=1', '/mail/unsubscribe'])
    assert.ok(hit(O + u), u);
  for (const u of ['/blog/output', '/catalog', '/items/3', '/deleted-items-report', '/removals']) assert.ok(!hit(O + u), u);
  const decodedHit = (u) => !!urlMatchesAny(O + u, cfg.excludeUrl);
  for (const u of ['/%6Cogout', '/item?action=%64elete', '/x?action=%2564elete']) assert.ok(decodedHit(u), `encoded ${u}`);
  const text = (t) => cfg.excludeText.some((re) => re.test(t));
  for (const t of ['ログアウト', 'Log out', 'Sign Out', '削除', 'Delete', '退会する']) assert.ok(text(t), t);
  for (const t of ['削除済みアイテム', 'Deleted items', 'ログイン履歴', 'Blog outline']) assert.ok(!text(t), t);
});

test('file, login and origin pattern helpers', () => {
  const cfg = compileConfig({ startUrl: O });
  assert.ok(isFileUrl(`${O}/docs/manual.PDF`, cfg.fileExts));
  assert.ok(!isFileUrl(`${O}/docs/manual`, cfg.fileExts));
  assert.ok(!isFileUrl(`${O}/v1.2/`, cfg.fileExts));
  assert.ok(isLoginUrl(`${O}/users/sign_in?return=/x`, cfg.loginRe));
  assert.ok(isLoginUrl(`${O}/login`, cfg.loginRe));
  assert.ok(!isLoginUrl(`${O}/author/jane`, cfg.loginRe));
  assert.equal(originPattern('http://localhost:8080/a'), 'http://localhost/*');
});

// ---------- crawler with a fake site ----------
function page(title, links = [], extra = {}) {
  return { status: 200, contentType: 'text/html; charset=utf-8', title, links, ...extra };
}
const L = (url, text = '', more = {}) => ({ url: url.startsWith('http') ? url : O + url, texts: text ? [text] : [], unsafe: false, kind: 'a', ...more });

function fakeExecutor(site, opts = {}) {
  const requests = [];
  const state = { loggedIn: true };
  return {
    requests,
    state,
    async fetchPage(url) {
      requests.push(url);
      await new Promise((r) => setTimeout(r, 1));
      const path = url.slice(O.length) || '/';
      if (path.startsWith('/logout')) state.loggedIn = false;
      if (!state.loggedIn && !path.startsWith('/login')) {
        return { ok: true, status: 200, finalUrl: `${O}/login?next=${encodeURIComponent(path)}`, redirected: true, contentType: 'text/html', isHtml: true, title: 'Login', links: [], hasPassword: true };
      }
      const p = site[path];
      if (!p) return { ok: true, status: 404, finalUrl: url, contentType: 'text/html', isHtml: true, title: 'Not found', links: [] };
      if (p.blockedRedirect) return { ok: false, errorKind: 'blocked', blockedUrl: O + p.blockedRedirect, error: 'blocked' };
      if (p.loginOnly) return { ok: true, status: 200, finalUrl: `${O}/login`, redirected: true, contentType: 'text/html', isHtml: true, title: 'Login', links: [], hasPassword: true };
      if (p.redirect) {
        const t = site[p.redirect];
        return { ok: true, status: 200, finalUrl: O + p.redirect, redirected: true, contentType: 'text/html', isHtml: true, title: t.title, links: t.links };
      }
      if (p.fail) return { ok: false, error: 'network', errorKind: 'network' };
      return { ok: true, finalUrl: url, isHtml: /html/.test(p.contentType), ...p };
    },
    async renderPage(url) {
      const path = url.slice(O.length) || '/';
      const p = site[path];
      if (!state.loggedIn || p?.renderToLogin) return { ok: true, finalUrl: `${O}/login`, title: 'Login', links: [] };
      return { ok: true, finalUrl: url, title: p?.title || '', links: [...(p?.links || []), ...(p?.jsLinks || [])] };
    },
  };
}

const SITE = {
  '/': page('Home', [L('/projects', 'Projects'), L('/settings', 'Settings'), L('/logout', 'ログアウト'), L('/files/report.pdf', 'Report'), L('https://cdn.other.com/x', 'CDN'), L('/projects?utm_source=nav', 'Projects again')]),
  '/projects': page('Projects', [L('/projects/1', 'P1'), L('/projects/2', 'P2'), L('/'), L('/old-projects', 'Old')]),
  '/projects/1': page('Project 1', [L('/projects/1/edit', 'Edit'), L('/projects/1', '削除', { unsafe: true }), L('/projects/1/archive', '削除')]),
  '/projects/2': page('Project 2', [L('/projects/2/tasks', 'Tasks'), L('/missing', 'Broken')]),
  '/projects/1/edit': page('Edit 1'),
  '/projects/2/tasks': page('Tasks', [L('/projects/2/tasks/deep', 'Deep')]),
  '/projects/2/tasks/deep': page('Deep'),
  '/settings': page('Settings', [L('/settings/profile', 'Profile'), L('/settings/token', '', { texts: ['Sign out'] })]),
  '/settings/profile': page('Profile'),
  '/old-projects': { redirect: '/projects' },
};

test('crawls a logged-in site, never requests logout/dangerous links', async () => {
  const exec = fakeExecutor(SITE);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, concurrency: 3 }, exec);
  await c.run();
  assert.equal(c.status, 'done');
  assert.ok(!exec.requests.some((u) => /logout|archive|settings\/token/.test(u)), `requested: ${exec.requests.join(' ')}`);
  assert.equal(new Set(exec.requests).size, exec.requests.length, 'no URL is requested twice');
  const get = (p) => c.pages.get(O + p);
  assert.equal(get('/logout').state, 'excluded');
  assert.match(get('/logout').reason, /ログアウト/);
  assert.equal(get('/projects/1/archive').state, 'excluded');
  assert.equal(get('/settings/token').state, 'excluded');
  assert.equal(get('/files/report.pdf').state, 'file');
  assert.equal(get('/projects').state, 'done');
  assert.equal(get('/projects').title, 'Projects');
  assert.equal(get('/projects').inlinks, 1, 'the utm variant on the same page counts once');
  assert.equal(get('/missing').status, 404);
  assert.equal(get('/old-projects').redirectTo, O + '/projects');
  assert.equal(get('/projects/2/tasks/deep').depth, 4);
  assert.ok(c.outOfScope.has('https://cdn.other.com/x'));
  // the self-link "削除" with data-method on /projects/1 must not mark the page itself excluded
  assert.equal(get('/projects/1').state, 'done');
});

test('maxDepth stops at the limit and applyLimits continues deeper', async () => {
  const exec = fakeExecutor(SITE);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, maxDepth: 2 }, exec);
  await c.run();
  assert.equal(c.pages.get(O + '/projects/2/tasks').state, 'depth');
  assert.ok(!exec.requests.includes(O + '/projects/2/tasks'));
  assert.ok(!c.canContinue);
  c.applyLimits({ maxDepth: 10 });
  assert.ok(c.canContinue);
  await c.run();
  assert.equal(c.pages.get(O + '/projects/2/tasks/deep').state, 'done');
});

test('maxPages caps requests and leaves the rest queued for continuing', async () => {
  const exec = fakeExecutor(SITE);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, maxPages: 3, concurrency: 2 }, exec);
  await c.run();
  assert.equal(exec.requests.length, 3);
  assert.ok(c.canContinue);
  c.applyLimits({ maxPages: 100 });
  await c.run();
  assert.equal(c.counts().queued, 0);
});

test('pauses when the session is lost and resumes after re-login without losing pages', async () => {
  const site = { ...SITE, '/projects': page('Projects', [L('/projects/1'), L('/projects/2'), L('/session/end', 'Bye')]) };
  // /session/end looks harmless to the patterns, but kills the session in this fake site
  const exec = fakeExecutor(site);
  const orig = exec.fetchPage;
  exec.fetchPage = async (url) => {
    if (url.endsWith('/session/end')) exec.state.loggedIn = false;
    return orig(url);
  };
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, concurrency: 1, failLimit: 3 }, exec);
  const run = c.run();
  while (c.pauseInfo?.reason !== 'auth') await new Promise((r) => setTimeout(r, 2));
  const paused = c.pauseInfo;
  assert.equal(c.status, 'paused');
  assert.match(paused.message, /session\/end/, 'the pause message names the suspected logout URL');
  const suspect = c.pages.get(O + '/session/end');
  assert.equal(suspect.state, 'error');
  assert.equal(suspect.errorKind, 'auth-suspect');
  exec.state.loggedIn = true; // user logs in again
  c.resume();
  await run;
  assert.equal(c.status, 'done');
  assert.equal(exec.requests.filter((u) => u.endsWith('/session/end')).length, 1, 'the logout-like URL is never retried');
  assert.equal(c.pages.get(O + '/projects/2/tasks').state, 'done');
  assert.ok(![...c.pages.values()].some((r) => r.state === 'done' && /\/login/.test(r.url)), 'login page is not recorded as a page');
});

test('a page that always fails ends as error after retries, without pausing forever', async () => {
  const site = { ...SITE, '/settings/profile': { fail: true } };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, concurrency: 1, failLimit: 5 }, exec);
  await c.run();
  const rec = c.pages.get(O + '/settings/profile');
  assert.equal(rec.state, 'error');
  assert.equal(exec.requests.filter((u) => u.endsWith('/settings/profile')).length, 3);
  assert.equal(c.status, 'done');
});

test('stop, snapshot and restore keep the queue', async () => {
  const exec = fakeExecutor(SITE);
  const c = new Crawler({ startUrl: O + '/', delayMs: 5, concurrency: 1 }, exec);
  const run = c.run();
  while (exec.requests.length < 2) await new Promise((r) => setTimeout(r, 1));
  c.stop();
  await run;
  assert.equal(c.status, 'stopped');
  const snap = JSON.parse(JSON.stringify(c.snapshot()));
  const exec2 = fakeExecutor(SITE);
  const c2 = new Crawler(snap.raw, exec2, snap);
  assert.ok(c2.canContinue);
  await c2.run();
  assert.equal(c2.status, 'done');
  const all = new Set([...exec.requests, ...exec2.requests]);
  assert.equal(all.size, exec.requests.length + exec2.requests.length, 'restored crawl does not re-request finished pages');
  assert.equal(c2.pages.get(O + '/projects/2/tasks/deep').state, 'done');
});

test('render mode merges links that only exist after JavaScript runs', async () => {
  const site = { ...SITE, '/': page('Home', [L('/projects')], { jsLinks: [L('/spa-only', 'SPA')] }), '/spa-only': page('SPA page') };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, mode: 'render' }, exec);
  await c.run();
  assert.equal(c.pages.get(O + '/spa-only').state, 'done');
  assert.equal(c.pages.get(O + '/').outlinks.filter((u) => u === O + '/projects').length, 1, 'static+rendered links are not double counted');
});

test('pathPrefix and include patterns limit the crawl', async () => {
  const exec = fakeExecutor(SITE);
  const c = new Crawler({ startUrl: O + '/projects', delayMs: 0, pathPrefix: '/projects' }, exec);
  await c.run();
  assert.ok(exec.requests.every((u) => u.startsWith(O + '/projects')), exec.requests.join(' '));
  assert.ok(c.outOfScope.has(O + '/'));
  const exec2 = fakeExecutor(SITE);
  const c2 = new Crawler({ startUrl: O + '/', delayMs: 0, includeUrl: '/projects' }, exec2);
  await c2.run();
  assert.equal(c2.pages.get(O + '/settings').state, 'excluded');
});

// ---------- exporters ----------
async function crawled() {
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, fakeExecutor(SITE));
  await c.run();
  return c;
}

test('sitemap.xml lists only 2xx HTML pages, escaped', async () => {
  const c = await crawled();
  const recs = [...c.snapshot().pages, { url: `${O}/q?a=1&b=<2>`, state: 'done', status: 200, isHtml: true, lastModified: 'Tue, 03 Nov 2026 10:00:00 GMT' }];
  const xml = toSitemapXml(recs);
  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<loc>https:\/\/app\.example\.com\/projects<\/loc>/);
  assert.ok(!xml.includes('/missing'), '404 excluded');
  assert.ok(!xml.includes('/logout'), 'excluded URL not listed');
  assert.ok(!xml.includes('/old-projects'), 'redirect source not listed');
  assert.ok(!xml.includes('report.pdf'), 'files not listed');
  assert.ok(xml.includes('a=1&amp;b=&lt;2&gt;'));
  assert.ok(xml.includes('<lastmod>2026-11-03</lastmod>'));
});

test('CSV has BOM, quotes, and neutralizes formula injection', () => {
  const csv = toCsv([{ url: `${O}/x`, title: '=HYPERLINK("http://evil")', state: 'done', status: 200, depth: 1, inlinks: 2, outlinks: [], note: 'a,b' }]);
  assert.ok(csv.startsWith('﻿URL,'));
  assert.ok(csv.includes(`"'=HYPERLINK(""http://evil"")"`));
  assert.ok(csv.includes('"a,b"'));
});

test('tree, Markdown, HTML and JSON exports', async () => {
  const c = await crawled();
  const recs = c.snapshot().pages;
  const tree = buildTree(recs, O);
  assert.ok(tree.children.get('projects').children.has('1'));
  const md = toMarkdown(recs, O, { generatedAt: 'now' });
  assert.match(md, /- \[Projects\]\(<https:\/\/app\.example\.com\/projects>\) `projects`/);
  assert.match(md, /\n    - \[Project 1\]/, 'children are indented');
  assert.ok(!md.includes('old-projects'), 'redirect sources are left out of the tree');
  const html = toHtml([...recs, { url: `${O}/xss`, title: '<script>alert(1)</script>', state: 'done', status: 200, isHtml: true }], O, {});
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  const json = JSON.parse(toJson(c.snapshot()));
  assert.equal(json.origin, O);
  assert.ok(json.pages.length > 5);
  assert.ok(json.outOfScopeLinks.some((l) => l.url === 'https://cdn.other.com/x'));
});

test('defaults are frozen and complete', () => {
  assert.ok(Object.isFrozen(DEFAULTS));
  assert.equal(DEFAULTS.mode, 'fetch');
});

// ---------- regression tests from review ----------
const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 2));
  }
};

test('a link found dangerous while another worker waits on the rate limit is never requested', async () => {
  const site = {
    '/': page('Home', [L('/a', 'A'), L('/b', 'B')]),
    '/a': page('A', [L('/b', '削除')]),
    '/b': page('B'),
  };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 40, concurrency: 2 }, exec);
  await c.run();
  assert.ok(!exec.requests.includes(O + '/b'), exec.requests.join(' '));
  assert.equal(c.pages.get(O + '/b').state, 'excluded');
  assert.ok(c.isBlockedUrl(O + '/b'), 'the request guard also blocks it from now on');
});

test('encoded logout URLs are excluded and blocked', async () => {
  const site = { '/': page('Home', [L('/%6Cogout', 'Exit'), L('/item?action=%64elete', 'Go'), L('/ok', 'OK')]), '/ok': page('OK') };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  await c.run();
  assert.deepEqual(exec.requests, [O + '/', O + '/ok']);
  assert.ok(c.isBlockedUrl(O + '/%6Cogout'));
});

test('a redirect into an excluded URL (blocked by the guard) marks the source excluded, no retry, no pause', async () => {
  const site = { '/': page('Home', [L('/old', 'Old'), L('/ok', 'OK')]), '/old': { blockedRedirect: '/logout' }, '/ok': page('OK') };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  await c.run();
  const rec = c.pages.get(O + '/old');
  assert.equal(rec.state, 'excluded');
  assert.match(rec.reason, /logout/);
  assert.equal(exec.requests.filter((u) => u.endsWith('/old')).length, 1);
  assert.equal(c.status, 'done');
});

test('a logout-like URL is not retried even after an unrelated network failure', async () => {
  const site = {
    '/': page('Home', [L('/network', 'N'), L('/end', 'End'), L('/after', 'After')]),
    '/network': { fail: true },
    '/end': page('End'),
    '/after': page('After'),
  };
  const exec = fakeExecutor(site);
  const orig = exec.fetchPage;
  exec.fetchPage = async (url) => {
    if (url.endsWith('/end')) exec.state.loggedIn = false;
    return orig(url);
  };
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, concurrency: 1 }, exec);
  const run = c.run();
  await until(() => c.pauseInfo?.reason === 'auth');
  exec.state.loggedIn = true;
  c.resume();
  await run;
  assert.equal(exec.requests.filter((u) => u.endsWith('/end')).length, 1);
  assert.equal(c.pages.get(O + '/end').errorKind, 'auth-suspect');
  assert.equal(c.pages.get(O + '/after').state, 'done');
});

test('not logged in at the start: pauses (does not finish) and recovers after login', async () => {
  const exec = fakeExecutor(SITE);
  exec.state.loggedIn = false;
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  const run = c.run();
  await until(() => c.pauseInfo?.reason === 'auth');
  assert.equal(c.pages.get(O + '/').state, 'queued', 'the start page is kept for later');
  exec.state.loggedIn = true;
  c.resume();
  await run;
  assert.equal(c.status, 'done');
  assert.equal(c.pages.get(O + '/projects').state, 'done');
});

test('a page that redirects to login while the session is fine is an error, and the crawl goes on', async () => {
  const site = { ...SITE, '/settings': { loginOnly: true } };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, concurrency: 2 }, exec);
  await c.run();
  assert.equal(c.status, 'done');
  const rec = c.pages.get(O + '/settings');
  assert.equal(rec.state, 'error');
  assert.equal(rec.errorKind, 'auth-page');
  assert.equal(rec.redirectTo, '', 'a login redirect is not reported as a normal redirect');
  assert.equal(c.pages.get(O + '/projects/2/tasks/deep').state, 'done');
});

test('render-only session loss: pause, never display that page again, render the rest after login', async () => {
  const exec = fakeExecutor({ ...SITE });
  const origRender = exec.renderPage;
  const rendered = [];
  exec.renderPage = async (url) => {
    rendered.push(url);
    if (rendered.length === 3) exec.state.loggedIn = false; // displaying the 3rd page logs us out
    return origRender(url);
  };
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, mode: 'render' }, exec);
  const run = c.run();
  await until(() => c.pauseInfo?.reason === 'auth');
  const culprit = rendered[2];
  assert.ok(c.pauseInfo.message.includes(culprit), 'the pause names the page');
  assert.ok(c.isBlockedUrl(culprit), 'the guard blocks it from now on');
  exec.state.loggedIn = true;
  c.resume();
  await run;
  assert.equal(c.status, 'done');
  assert.equal(rendered.filter((u) => u === culprit).length, 1, 'never displayed again');
  const pages = [...c.pages.values()].filter((r) => r.state === 'done' && r.isHtml && r.status === 200 && !r.redirectTo);
  assert.deepEqual(pages.filter((r) => !r.rendered).map((r) => r.url), [culprit]);
});

test('render redirect to login with a live session only marks that page', async () => {
  const site = { ...SITE, '/settings': page('Settings', [L('/settings/profile')], { renderToLogin: true }) };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, mode: 'render' }, exec);
  await c.run();
  assert.equal(c.status, 'done');
  assert.match(c.pages.get(O + '/settings').renderError, /権限/);
});

test('a successful retry clears the earlier login redirect', async () => {
  const site = { '/': page('Home', [L('/b', 'B')]), '/b': page('B') };
  const exec = fakeExecutor(site);
  const orig = exec.fetchPage;
  let first = true;
  exec.fetchPage = async (url) => {
    if (url.endsWith('/b') && first) {
      first = false;
      exec.state.loggedIn = false;
      const r = await orig(url);
      return r;
    }
    return orig(url);
  };
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  const run = c.run();
  await until(() => c.pauseInfo?.reason === 'auth');
  exec.state.loggedIn = true;
  // /b is the suspect here (never retried), so requeue it by hand to emulate a retry path
  const b = c.pages.get(O + '/b');
  Object.assign(b, { state: 'queued' });
  c.queue.push(b.url);
  c.resume();
  await run;
  assert.equal(b.state, 'done');
  assert.equal(b.loginRedirect, '');
  assert.equal(b.redirectTo, '');
  assert.equal(b.lastError, '');
});

test('snapshot taken mid-request does not keep the reservation (maxPages=1 still crawls the start page)', async () => {
  const exec = fakeExecutor(SITE);
  const slow = { ...exec, fetchPage: () => new Promise(() => {}) }; // never resolves
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, maxPages: 1 }, slow);
  c.run();
  await until(() => c.pages.get(O + '/').state === 'fetching');
  const snap = JSON.parse(JSON.stringify(c.snapshot()));
  assert.equal(snap.fetched, 0);
  const c2 = new Crawler(snap.raw, exec, snap);
  await c2.run();
  assert.equal(c2.pages.get(O + '/').state, 'done');
});

test('hasRemaining sees depth-limited URLs so the UI can offer to continue', async () => {
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, maxDepth: 1 }, fakeExecutor(SITE));
  await c.run();
  assert.ok(!c.canContinue);
  assert.ok(c.hasRemaining);
});

// ---------- round 2 ----------
test('an invalid escape elsewhere does not hide an encoded logout', () => {
  const cfg = compileConfig({ startUrl: O });
  assert.ok(urlMatchesAny(`${O}/%6Cogout?x=%FF`, cfg.excludeUrl));
  assert.throws(() => compileConfig({ startUrl: `${O}/%6Cogout?x=%FF` }), /除外URLパターン/);
  assert.ok(urlMatchesAny(`${O}/items/%E5%89%8A%E9%99%A4`, [/削除/]), 'non-ASCII keywords still decode');
});

test('a dangerous label flagged in the page excludes the URL even if its texts were capped', async () => {
  const site = { '/': page('Home', [L('/end', 'Home', { texts: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], flaggedText: 'Logout' })]) };
  const exec = fakeExecutor(site);
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  await c.run();
  assert.equal(c.pages.get(O + '/end').state, 'excluded');
  assert.deepEqual(exec.requests, [O + '/']);
});

test('a suspected logout URL is blocked by the guard afterwards', async () => {
  const site = { '/': page('Home', [L('/end', 'End'), L('/x', 'X')]), '/end': page('End'), '/x': page('X') };
  const exec = fakeExecutor(site);
  const orig = exec.fetchPage;
  exec.fetchPage = async (url) => {
    if (url.endsWith('/end')) exec.state.loggedIn = false;
    return orig(url);
  };
  const c = new Crawler({ startUrl: O + '/', delayMs: 0 }, exec);
  const run = c.run();
  await until(() => c.pauseInfo?.reason === 'auth');
  assert.ok(c.isBlockedUrl(O + '/end'));
  c.stop();
  await run;
});

test('a snapshot taken while a page renders keeps that page counted', async () => {
  const exec = fakeExecutor(SITE);
  exec.renderPage = () => new Promise(() => {}); // render never finishes
  const c = new Crawler({ startUrl: O + '/', delayMs: 0, maxPages: 1, mode: 'render' }, exec);
  c.run();
  await until(() => c.pages.get(O + '/').state === 'done');
  const snap = c.snapshot();
  assert.equal(snap.fetched, 1);
  const c2 = new Crawler(snap.raw, fakeExecutor(SITE), JSON.parse(JSON.stringify(snap)));
  await c2.run();
  assert.equal([...c2.pages.values()].filter((r) => r.state === 'done').length, 1, 'maxPages=1 is not exceeded after restore');
});

// ---------- request guard (browser.webRequest mocked) ----------
test('request guard: blocks excluded URLs of any type, non-GET, maps redirect hops, strips fragments, detaches', async () => {
  const listeners = new Map();
  const ev = (name) => ({
    addListener: (fn, filter, extra) => listeners.set(name, { fn, filter, extra }),
    removeListener: (fn) => listeners.get(name)?.fn === fn && listeners.delete(name),
  });
  globalThis.browser = {
    webRequest: {
      onBeforeRequest: ev('before'),
      onBeforeRedirect: ev('redirect'),
      onCompleted: ev('completed'),
      onErrorOccurred: ev('error'),
    },
  };
  const { RequestGuard } = await import('../lib/request-guard.js');
  const cfg = compileConfig({ startUrl: O + '/' });
  const c = new Crawler({ startUrl: O + '/' }, null);
  const logs = [];
  const g = new RequestGuard({ isBlockedUrl: (u) => c.isBlockedUrl(u), blockNonGet: true, log: (l, m) => logs.push(m) });
  g.attach(7, originPattern(cfg.startUrl));
  const before = listeners.get('before');
  assert.deepEqual(before.filter, { urls: ['https://app.example.com/*'], tabId: 7 });
  assert.deepEqual(before.extra, ['blocking']);
  const check = (d) => before.fn({ requestId: '1', method: 'GET', type: 'xmlhttprequest', ...d });

  assert.deepEqual(check({ url: `${O}/projects` }), {});
  assert.deepEqual(check({ url: `${O}/logout`, type: 'image' }), { cancel: true }, '<img src=/logout>');
  assert.deepEqual(check({ url: `${O}/form`, method: 'POST', type: 'main_frame' }), { cancel: true });
  assert.deepEqual(check({ url: `${O}/%6Cogout?x=%FF` }), { cancel: true });

  // /old -> /mid -> /logout: the block is reported under the first hop, without its fragment
  listeners.get('redirect').fn({ requestId: '9', url: `${O}/old` });
  listeners.get('redirect').fn({ requestId: '9', url: `${O}/mid` });
  assert.deepEqual(before.fn({ requestId: '9', method: 'GET', type: 'xmlhttprequest', url: `${O}/logout` }), { cancel: true });
  assert.equal(g.takeBlocked(`${O}/old#/route`), `${O}/logout`);
  assert.equal(g.takeBlocked(`${O}/old`), null, 'consumed once');

  const nonGet = new RequestGuard({ isBlockedUrl: () => false, blockNonGet: false });
  nonGet.attach(8, originPattern(cfg.startUrl));
  assert.deepEqual(listeners.get('before').fn({ requestId: '2', method: 'POST', type: 'xmlhttprequest', url: `${O}/graphql` }), {}, 'POST allowed when the option is off');
  nonGet.detach();
  assert.ok(!listeners.has('before'), 'listeners removed on detach');
  assert.ok(logs.length >= 4);
  delete globalThis.browser;
});

test('display decoding keeps ASCII escapes but shows Japanese paths', () => {
  assert.equal(displayDecode('/app/%6Cogout'), '/app/%6Cogout');
  assert.equal(displayDecode('/docs/%E8%A8%AD%E5%AE%9A?q=%20'), '/docs/設定?q=%20');
  assert.equal(displayDecode('/bad/%FF'), '/bad/%FF');
});
