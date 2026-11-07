// End-to-end test in a real Firefox: log in to a local site, run the add-on, check what it found
// and, from the server's point of view, what it requested.
//   FIREFOX_BIN=/path/to/firefox node test/e2e/run.mjs   (HEADFUL=1 to watch)
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Builder, By, until } from 'selenium-webdriver';
import firefox from 'selenium-webdriver/firefox.js';
import { startServer } from './server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const FIREFOX = process.env.FIREFOX_BIN || '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox';
const ADDON_ID = 'login-sitemap-crawler@jin-hiroo.github.io';
const UUID = '6f1f3c3e-9d3a-4b8e-9a51-1d7a3c0e2b10';

function buildXpi() {
  const out = mkdtempSync(path.join(tmpdir(), 'lsm-xpi-'));
  execFileSync(
    path.join(ROOT, 'node_modules/.bin/web-ext'),
    ['build', '--source-dir', ROOT, '--artifacts-dir', out, '--overwrite-dest', '--ignore-files', 'test', 'test/**', 'node_modules/**', 'package*.json', 'web-ext-artifacts/**', 'docs', 'docs/**', 'README.md'],
    { stdio: 'pipe' },
  );
  const file = readdirSync(out).find((f) => f.endsWith('.zip'));
  return { file: path.join(out, file), dir: out };
}

const site = await startServer();
const xpi = buildXpi();
const options = new firefox.Options()
  .setBinary(FIREFOX)
  .setPreference('extensions.webextensions.uuids', JSON.stringify({ [ADDON_ID]: UUID }))
  // grant optional host permissions without the doorhanger (the request itself still needs a user gesture)
  .setPreference('extensions.webextOptionalPermissionPrompts', false);
if (!process.env.HEADFUL) options.addArguments('-headless');

// --allow-system-access lets WebDriver navigate a tab to the add-on's moz-extension:// dashboard
const service = new firefox.ServiceBuilder().addArguments('--allow-system-access');
const driver = await new Builder().forBrowser('firefox').setFirefoxOptions(options).setFirefoxService(service).build();
let failed = false;
try {
  await driver.installAddon(xpi.file, true);
  const START = `${site.base}/app`;

  const login = async () => {
    await driver.get(`${site.base}/login`);
    await driver.findElement(By.name('user')).sendKeys('user');
    await driver.findElement(By.name('pw')).sendKeys('pw');
    await driver.findElement(By.id('go')).click();
    await driver.wait(until.urlIs(`${site.base}/app`), 5000);
  };
  const openDashboard = async () => {
    await driver.get(`moz-extension://${UUID}/dashboard.html?url=${encodeURIComponent(START)}`);
    await driver.wait(until.elementLocated(By.css('body[data-ready="1"]')), 10000);
    await driver.executeScript(() => {
      const set = (id, v) => {
        const el = document.getElementById(id);
        el.value = v;
        el.dispatchEvent(new Event('input'));
      };
      set('delayMs', '20');
      set('renderWaitMs', '1500'); // background tabs clamp page timers to >= 1 s
    });
  };
  const pill = async () => driver.findElement(By.id('statusPill')).getText();
  const waitPill = async (text, timeout = 90000) => {
    await driver.wait(async () => (await pill()) === text, timeout, `status did not become ${text} (now: ${await pill()})`);
  };
  const readTable = async () => {
    await driver.findElement(By.css('[data-view="table"]')).click();
    return driver.executeScript(() =>
      Object.fromEntries(
        [...document.querySelectorAll('#view-table tbody tr')].map((tr) => [
          // key by the raw (still percent-encoded) path; the visible text is decoded
          ((u) => u.pathname + u.search)(new URL(tr.children[1].querySelector('a').href)),
          { state: tr.children[0].textContent, title: tr.children[2].textContent, memo: tr.children[5].textContent },
        ]),
      ),
    );
  };
  const requested = (p, from = 0) => site.log.slice(from).filter((e) => e.path === p);

  // ---------- 1. fetch mode ----------
  await login();
  await openDashboard();
  let mark = site.log.length;
  await driver.findElement(By.id('startBtn')).click();
  await waitPill('完了');
  let rows = await readTable();
  console.log('fetch mode rows:', Object.keys(rows).length);
  for (const p of ['/app', '/app/projects', '/app/projects/1', '/app/projects/2', '/app/projects/1/edit', '/app/settings', '/app/settings/profile', '/app/spa'])
    assert.equal(rows[p]?.state, '200', `${p} should be crawled: ${JSON.stringify(rows[p])}`);
  assert.equal(rows['/app'].title, 'ダッシュボード');
  assert.equal(rows['/app/old'].state, '200 リダイレクト');
  assert.equal(rows['/app/missing'].state, '404');
  assert.equal(rows['/app/files/manual.pdf'].state, 'ファイル');
  assert.equal(rows['/app/logout'].state, '除外');
  assert.match(rows['/app/logout'].memo, /ログアウト|除外URL/);
  assert.equal(rows['/app/projects/1/purge'].state, '除外');
  assert.ok(!rows['/app/spa/js-only'], 'fetch mode cannot see JS-generated links');
  assert.equal(rows['/app/exit']?.state, '除外', `redirect into a destroying URL is blocked: ${JSON.stringify(rows['/app/exit'])}`);
  assert.match(rows['/app/exit'].memo, /session\/destroy/);
  assert.equal(rows['/app/%6Cogout']?.state, '除外', `encoded logout is excluded: ${JSON.stringify(Object.keys(rows))}`);
  assert.equal(rows['/app/sjis']?.title, '日本語ページ', 'Shift_JIS from the Content-Type header');
  assert.equal(rows['/app/eucjp']?.title, 'EUCのページ', 'EUC-JP from <meta charset>');
  assert.ok(!Object.keys(rows).some((p) => p.includes('utm_source')), 'tracking params are stripped');
  const run1 = site.log.slice(mark);
  assert.equal(requested('/app/logout', mark).length, 0, 'logout (also /app/%6Cogout) must never be requested');
  assert.equal(requested('/app/session/destroy', mark).length, 0, 'the redirect target was blocked by the guard');
  assert.equal(requested('/app/projects/1/purge', mark).length, 0, 'data-method=delete link must never be requested');
  assert.equal(requested('/app/files/manual.pdf', mark).length, 0, 'files are not downloaded');
  assert.ok(run1.every((e) => e.authed), `every request carried the SameSite=Strict session: ${JSON.stringify(run1.filter((e) => !e.authed))}`);
  const seen = new Map();
  for (const e of run1) seen.set(e.path, (seen.get(e.path) || 0) + 1);
  // /app: crawler tab load + crawl; /app/projects: also reached by following the /app/old redirect
  const dupes = [...seen].filter(([p, n]) => n > 1 && p !== '/app' && p !== '/app/projects');
  assert.deepEqual(dupes, [], 'no page requested twice');
  if (process.env.SCREENSHOT_DIR) {
    const { writeFileSync } = await import('node:fs');
    await driver.manage().window().setRect({ width: 1280, height: 1500 });
    for (const view of ['tree', 'table']) {
      await driver.findElement(By.css(`[data-view="${view}"]`)).click();
      await driver.executeScript(() => window.scrollTo(0, 0));
      writeFileSync(path.join(process.env.SCREENSHOT_DIR, `dashboard-${view}.png`), await driver.takeScreenshot(), 'base64');
    }
  }
  // external links are listed
  await driver.findElement(By.css('[data-view="external"]')).click();
  assert.match(await driver.findElement(By.id('view-external')).getText(), /example\.org\/external/);
  console.log('✔ fetch mode');

  // ---------- 2. render mode ----------
  await openDashboard();
  await driver.findElement(By.css('input[name="mode"][value="render"]')).click();
  mark = site.log.length;
  await driver.findElement(By.id('startBtn')).click();
  await waitPill('完了', 120000);
  rows = await readTable();
  assert.equal(rows['/app/spa/js-only']?.state, '200', `render mode finds JS-generated links: ${JSON.stringify(rows['/app/spa'])}`);
  assert.equal(rows['/app/projects/2']?.state, '200');
  assert.equal(requested('/app/logout', mark).length, 0);
  assert.equal(requested('/app/session/destroy', mark).length, 0);
  assert.ok(rows['/app/autopost'], 'the auto-posting page itself is listed');
  assert.equal(site.log.slice(mark).filter((e) => e.method !== 'GET').length, 0, `no POST from the crawled pages: ${JSON.stringify(site.log.slice(mark).filter((e) => e.method !== 'GET'))}`);
  assert.ok(site.log.slice(mark).every((e) => e.authed));
  await driver.findElement(By.css('[data-view="log"]')).click();
  assert.match(await driver.findElement(By.id('view-log')).getText(), /POST の送信/, 'the guard (not luck) stopped the auto-submitted form');
  console.log('✔ render mode');

  // ---------- 3. a logout URL the patterns do not know: pause, re-login, resume ----------
  site.state.trap = true;
  await openDashboard();
  const dashboard = await driver.getWindowHandle();
  mark = site.log.length;
  await driver.findElement(By.id('startBtn')).click();
  // the first pause is the short login-state check; wait for the final one that names the URL
  const bannerText = async () => driver.findElement(By.id('bannerText')).getText();
  await driver.wait(async () => /close-session/.test(await bannerText()), 60000, 'auth pause banner');
  assert.equal(await pill(), '一時停止中');
  const banner = await bannerText();
  assert.match(banner, /ログインが切れている/);
  assert.match(banner, /close-session/, `banner names the suspected logout URL: ${banner}`);
  await driver.switchTo().newWindow('tab');
  await login();
  await driver.close();
  await driver.switchTo().window(dashboard);
  await driver.findElement(By.id('resumeBtn')).click();
  await waitPill('完了');
  rows = await readTable();
  assert.equal(requested('/app/account/close-session', mark).length, 1, 'the logout-like URL is requested only once');
  assert.equal(rows['/app/account/close-session'].state, 'エラー');
  assert.equal(rows['/app/settings/profile/history/2025']?.state, '200', 'pages after the session loss are crawled after resuming');
  console.log('✔ session loss → pause → re-login → resume');

  // ---------- 4. saved result survives a reload ----------
  await openDashboard();
  await driver.wait(until.elementIsVisible(driver.findElement(By.id('savedCard'))), 5000);
  await driver.findElement(By.id('savedOpen')).click();
  rows = await readTable();
  assert.equal(rows['/app/settings/profile/history/2025']?.state, '200');
  console.log('✔ saved result restored');
  console.log('\nE2E: all checks passed');
} catch (e) {
  failed = true;
  console.error(e);
  try {
    console.error('server log tail:', site.log.slice(-12).map((e) => `${e.method} ${e.path} ${e.authed ? '' : '(no session)'}`).join('\n'));
    await driver.findElement(By.css('[data-view="log"]')).click().catch(() => {});
    console.error(
      'dashboard state:',
      await driver.executeScript(() => ({
        url: location.href,
        errors: document.getElementById('formErrors')?.innerText,
        banner: document.getElementById('banner')?.hidden ? '' : document.getElementById('bannerText')?.innerText,
        log: document.getElementById('view-log')?.innerText,
      })),
    );
  } catch {}
} finally {
  await driver.quit();
  await site.close();
  rmSync(xpi.dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
