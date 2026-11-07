# Login Sitemap Crawler

**A Firefox add-on that maps a website you can only see after logging in: sign in as usual, press one button, and get a sitemap of every page your account can reach, without the crawler ever clicking “Log out” or “Delete”.**

[![CI](https://github.com/Jin-hiroo/login-sitemap-crawler/actions/workflows/ci.yml/badge.svg)](https://github.com/Jin-hiroo/login-sitemap-crawler/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Firefox 140+](https://img.shields.io/badge/Firefox-140%2B-FF7139?logo=firefoxbrowser&logoColor=white)](#installation)
[![Manifest V3](https://img.shields.io/badge/WebExtension-Manifest%20V3-4B5563)](manifest.json)

[Installation](#installation) · [Usage](#usage) · [How it works](#how-it-works) · [Safety](#safety) · [Development](#development) · [Releases](https://github.com/Jin-hiroo/login-sitemap-crawler/releases)

<a href="docs/images/dashboard-tree.png"><img src="docs/images/dashboard-tree.png" alt="Dashboard after a finished crawl: counters for fetched, OK, redirect, error, excluded and file URLs, and a path tree of the site with HTTP status chips; logout and delete links appear greyed out as excluded, each with the reason"></a>

_The dashboard after crawling the bundled demo intranet (`test/e2e/server.mjs`). Each page your session can reach appears in a path tree with its title and HTTP status. The grey 除外 (“excluded”) rows are links the crawler refused to open, each with the reason: a link labelled ログアウト (“log out”), a percent-encoded `/%6Cogout`, a link that redirects into `/session/destroy`, and a `data-method="delete"` link. The UI is in Japanese._

<p>
  <a href="docs/images/dashboard-table.png"><img src="docs/images/dashboard-table.png" alt="Table view listing every URL with status, path, title, depth, inbound links and notes" height="240"></a>
  <a href="docs/images/session-paused.png"><img src="docs/images/session-paused.png" alt="Crawl paused with a yellow banner after a logout link that no pattern matched ended the session" height="240"></a>
</p>

_Left: the same crawl as a table (状態 status, パス path, タイトル title, 階層 depth, 被リンク inbound links, 備考 notes), ready to export. Right: on the demo site, a link the patterns did not know logged the session out. The crawl paused. The banner reads “You may have been logged out. Log in to the site and press 再開 (Resume). The URL opened just before, …/close-session, may be a logout URL, so it was excluded.”_

## Features

Intranets, admin panels and SaaS back offices are invisible to ordinary crawlers and to sitemap generators, because every page sits behind a login. This add-on crawls from inside your own browser session instead.

- **Uses the session you already have.** Requests run inside a background tab on the site itself, so `SameSite=Strict`/`HttpOnly` cookies, SSO sessions and Firefox containers work as they are. The add-on never reads or stores your cookies.
- **Does not log you out or delete anything.** It sends only GET requests and never submits forms. Logout and delete links are skipped by URL pattern (percent-decoded as well), by link text (ログアウト, Log out, 削除, Delete, …) and by `data-method`/`data-confirm`. A browser-level request guard on the crawler tab also blocks redirects into excluded URLs and POSTs from the crawled pages.
- **Notices when the session ends.** On a redirect to a login page, it re-checks the login state. If the session is gone, it pauses so you can log in again and resume. The URL that ended the session is never retried.
- **Finds JavaScript-made links too.** Render mode shows each page in the background tab and reads links from the live DOM, for single-page apps.
- **Shows what it found, and why it skipped things.** The tree and table show HTTP status, redirects, broken links and files, plus the reason for every exclusion. A separate list holds the out-of-scope links.
- **Exports to the format you need.** `sitemap.xml`, CSV (Excel-friendly UTF-8 with BOM, formula-safe), Markdown, a standalone HTML tree, or JSON with the full link graph.
- **Polite and resumable.** Requests are rate-limited (300 ms apart by default, 2 in parallel) and back off on HTTP 429. Crawls can be paused, stopped and continued later with higher limits.
- **Japanese sites read correctly.** Shift_JIS and EUC-JP pages are decoded from their declared charset.

## Installation

Requirements: Firefox 140 or later (140 ESR works). Node.js 20+ is needed only to build or run the tests.

The add-on is not on addons.mozilla.org yet. Choose one of these:

- **Try it in any Firefox (no build).**
  ```bash
  git clone https://github.com/Jin-hiroo/login-sitemap-crawler.git
  ```
  Open `about:debugging#/runtime/this-firefox`, choose *Load Temporary Add-on…* and pick `manifest.json` in the clone. It stays until Firefox restarts.
- **Keep it installed (Firefox Developer Edition, Nightly or unbranded builds).**
  1. In `about:config`, set `xpinstall.signatures.required` to `false`. Release and ESR Firefox ignore this pref.
  2. Download `login-sitemap-crawler-*.xpi` from the [latest release](https://github.com/Jin-hiroo/login-sitemap-crawler/releases/latest), or build it yourself with `npm install && npm run build`, which writes `web-ext-artifacts/*.zip`.
  3. Open `about:addons` → gear icon → *Install Add-on From File…* and pick the file.
- **Keep it installed in release Firefox.** Sign your own copy as an unlisted add-on with an AMO API key: `npx web-ext sign --channel unlisted --api-key … --api-secret …`.

## Usage

1. Log in to the site and open any page on it.
2. Press the toolbar button. A dashboard opens with that page as the start URL.
3. Press **クロール開始** (Start crawl). The first time for each site, Firefox asks you to allow access to it.
4. Leave the background crawler tab open while it runs. If you close it, it is reopened.
5. Export with the buttons above the results. The last result is saved, so you can reopen it from the dashboard later, raise the limits and press **続きから再開** (Continue).

<a href="docs/images/settings.png"><img src="docs/images/settings.png" alt="Crawl settings: start URL, fast or render mode, max pages, max depth, parallel requests and request interval" width="620"></a>

_Settings: 開始URL start URL; 取得方法 mode (高速 fast: parse the HTML / レンダリング render: display each page and read the live DOM); 最大ページ数 max pages; 最大階層 max depth; 同時リクエスト数 parallel requests; リクエスト間隔 interval in ms._

詳細設定 (Advanced settings) covers:

- a path prefix
- exclusion and inclusion patterns, one regular expression per line
- ignored query parameters
- the login-page pattern
- file extensions to list without downloading
- timeouts and the render wait
- the switch that blocks non-GET requests

## How it works

- Every request runs inside a background **crawler tab** on the target site, through `scripting.executeScript`. In Manifest V3 a content-script `fetch` is a same-origin request from the page itself. The crawl therefore uses exactly the session of the tab you logged in with.
- **Fast mode** fetches each page's HTML and parses its links: `a`, `area`, `iframe`/`frame` and `<meta refresh>`, honouring `<base href>`.
- **Render mode** also opens each page in the crawler tab and reads links from the live DOM. It is slower, and each page is requested twice: once for the status code, once to display it.
- The crawl stays on the start URL's origin, optionally under a path prefix. Links elsewhere are listed under 範囲外リンク (out-of-scope links) but are not requested.

## Safety

- Only GET requests are sent, and forms are never submitted.
- Logout and destructive links are skipped by default, and the skipped URLs are listed as 除外 with the reason:
  - URL patterns: `logout`, `sign_out`, `signoff`, `/delete`, `/destroy`, `/remove`, `/unsubscribe`, …
  - link text, `aria-label`, `title` and image `alt`: `ログアウト`, `Log out`, `Sign out`, a plain `削除`/`Delete`, `退会`, `unsubscribe`, …
  - links with `data-method` (other than GET), `data-turbo-method`, `data-confirm`, `data-turbo-confirm`, or `onclick="confirm(...)"`.

  Once a URL is flagged by any link, it is never requested, even if another link points to it. Patterns are also matched against the percent-decoded URL, so `/%6Cogout` counts as `/logout`.
- **Request guard.** A `webRequest` blocking listener watches only the crawler tab. It cancels any request to an excluded URL, including a redirect hop (a link to `/old` that redirects to `/logout` never reaches `/logout`) and navigations or fetches made by the page's own scripts. By default it also cancels every non-GET request the crawled pages make, such as auto-submitted forms or `POST`s. If render mode shows no data on a GraphQL/POST-driven app, turn that off in the advanced settings. Excluded URLs are blocked for every request type, so an image named `delete.png` will not load in the crawler tab. Your other tabs are not affected.
- Files such as `.pdf`, `.zip` and images are recorded without being downloaded.
- **Session loss.** When a request is redirected to a login page (path matching the login pattern, or a page with a password field) or returns 401, the crawl holds and fetches the start URL again to check the login state:
  - If you are still logged in, that page just needs other rights. It is recorded as an error and the crawl continues.
  - If the session is gone, the crawl pauses. Log in again in any tab and press 再開. The URL that first hit the login page may itself be a logout link the patterns did not know, so it is never retried and the pause message names it. Other affected pages are retried after you resume.
  - If the start page itself needs a login, the crawl pauses before doing anything else.

  Repeated network errors (3 in a row by default) also pause the crawl.
- Requests are rate-limited (default 300 ms between requests, 2 in parallel). The interval doubles automatically on HTTP 429.

## Exports

| Format | Contents |
| --- | --- |
| sitemap.xml | 2xx HTML pages that are not redirects; `lastmod` from `Last-Modified` |
| CSV | Every URL with title, state, HTTP status, depth, referrer, link counts and notes. UTF-8 with BOM for Excel; formula-like cells are neutralised |
| Markdown / HTML | Path tree with page titles; broken links and files marked |
| JSON | Everything, including the link graph, out-of-scope links and the settings used |

## Limitations

- Same origin only. Subdomains need a separate crawl each.
- The request guard sees only requests to the crawled site, because the add-on asks for access to that site alone. In render mode, a crawled page that auto-submits a form to another site is not stopped. Rendering a page does what visiting it would do.
- Links that only exist as JavaScript click handlers (no `href`) are not found.
- Some logouts cannot be detected: a URL that matches no pattern and redirects somewhere other than a login page.
- Render mode runs in a background tab. Firefox throttles timers there to at least 1 s, so keep the render wait at 1000 ms or more.
- Private windows work only if the add-on is allowed to run in them.
- Firefox container support (the crawler tab opens in your tab's container) is implemented but not covered by the automated tests.

### Permissions

| Permission | Used for |
| --- | --- |
| Access to the crawled site | Requested per site when you start a crawl |
| `scripting`, `activeTab` | Running the crawler in its tab, and reading the current tab's URL when you press the button |
| `webRequest`, `webRequestBlocking` | The request guard on the crawler tab only |
| `cookies` | Opening the crawler tab in the same container as your tab. Cookies themselves are never read |
| `storage` | Settings and the last result, stored locally |

## Development

```bash
npm install
npm test          # unit tests (Node, no browser)
npm run e2e       # end-to-end test in real Firefox (Developer Edition by default; FIREFOX_BIN=… to override, HEADFUL=1 to watch)
npm run lint      # web-ext lint
npm run build     # web-ext-artifacts/*.zip
```

The end-to-end test starts a local site with a `SameSite=Strict` session cookie, logs in through Selenium, and runs the add-on in fast mode, render mode and a session-loss scenario. It then checks the results. On the server side it checks that no excluded URL was ever requested (direct, percent-encoded, or as a redirect target) and that no POST arrived.

Code layout:

| File | Role |
| --- | --- |
| `lib/config.js` | Settings and URL normalisation |
| `lib/crawler.js` | Crawl engine; no browser APIs, unit-tested in Node |
| `lib/inject.js` | Functions that run in the crawler tab |
| `lib/tab-executor.js` | The crawler tab |
| `lib/request-guard.js` | The `webRequest` guard |
| `lib/exporters.js` | Tree and export formats |
| `dashboard.*` | UI |
| `background.js` | Toolbar button |

Issues and pull requests are welcome. Please run `npm test` (and `npm run e2e` if you have Firefox) before opening a PR.

## License

[MIT](LICENSE)
