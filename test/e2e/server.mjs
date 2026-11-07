// A tiny site that needs a login. The session cookie is SameSite=Strict + HttpOnly, so it is only
// sent if the add-on's requests really run as same-origin requests in the logged-in context.
import http from 'node:http';
import { randomUUID } from 'node:crypto';

/**
 * @param {object} [o]
 * @param {number} [o.port] 0 = any free port
 * @param {string} [o.host] listen address ('' = all, dual-stack)
 * @param {string} [o.publicHost] host name used in the returned base URL
 */
export function startServer({ port = 0, host = '127.0.0.1', publicHost = '127.0.0.1' } = {}) {
  const sessions = new Set();
  const log = [];
  const state = { trap: false };

  const page = (title, body) =>
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    // Route on the decoded path like most frameworks do, so /app/%6Cogout really is /app/logout.
    const pathname = decodeURIComponent(url.pathname);
    const sid = /(?:^|;\s*)sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
    const authed = !!sid && sessions.has(sid);
    log.push({ method: req.method, path: pathname + url.search, authed, t: Date.now() });

    const html = (status, title, body) => {
      res.writeHead(status, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page(title, body));
    };
    const redirect = (status, to, headers = {}) => {
      res.writeHead(status, { location: to, ...headers });
      res.end();
    };

    if (pathname === '/login') {
      if (req.method === 'POST') {
        const id = randomUUID();
        sessions.add(id);
        return redirect(302, '/app', { 'set-cookie': `sid=${id}; Path=/; HttpOnly; SameSite=Strict` });
      }
      return html(200, 'ログイン', '<form method="post" action="/login"><input name="user"><input type="password" name="pw"><button id="go">ログイン</button></form>');
    }
    if (pathname === '/favicon.ico') return html(404, 'nf', '');
    if (pathname === '/') return html(200, 'Public top', '<a href="/login">ログイン</a>');
    if (!pathname.startsWith('/app')) return html(404, 'Not found', '');
    if (!authed) return redirect(302, '/login?next=' + encodeURIComponent(pathname));

    switch (pathname) {
      case '/app':
        return html(
          200,
          'ダッシュボード',
          `<nav>
            <a href="/app/projects">プロジェクト</a>
            <a href="/app/settings">設定</a>
            <a href="/app/logout">ログアウト</a>
            <a href="/app/files/manual.pdf">マニュアル</a>
            <a href="/app/old">旧ページ</a>
            <a href="/app/missing">壊れたリンク</a>
            <a href="/app/spa">SPA</a>
            <a href="/app/exit">終了</a>
            <a href="/app/%6Cogout">Exit</a>
            <a href="/app/autopost">自動送信</a>
            <a href="/app/sjis">SJIS</a>
            <a href="/app/eucjp">EUC</a>
            <a href="https://example.org/external">外部サイト</a>
            <a href="#top">上へ</a> <a href="javascript:void(0)">JS</a> <a href="mailto:a@example.com">mail</a>
          </nav>`,
        );
      case '/app/projects':
        // relative links resolved against <base href>
        return html(200, 'プロジェクト一覧', '<base href="/app/projects/"><a href="1">P1</a> <a href="2?utm_source=list">P2</a> <a href="/app">ホーム</a>');
      case '/app/projects/1':
        return html(
          200,
          'プロジェクト1',
          '<a href="/app/projects/1/edit">編集</a> <a href="/app/projects/1/purge" data-method="delete" rel="nofollow">Purge</a>',
        );
      case '/app/projects/1/edit':
        return html(200, 'プロジェクト1を編集', '<a href="/app/projects/1">戻る</a>');
      case '/app/projects/2':
        return html(200, 'プロジェクト2', '<a href="/app/projects">一覧</a>');
      case '/app/settings':
        return html(
          200,
          '設定',
          `<a href="/app/settings/profile">プロフィール</a>${state.trap ? ' <a href="/app/account/close-session">Bye</a>' : ''}`,
        );
      case '/app/settings/profile':
        return html(200, 'プロフィール', '<a href="/app/settings">設定へ</a> <a href="/app/settings/profile/history">履歴</a>');
      case '/app/settings/profile/history':
        return html(200, '変更履歴', '<a href="/app/settings/profile/history/2025">2025</a>');
      case '/app/settings/profile/history/2025':
        return html(200, '2025年の履歴', '');
      case '/app/spa':
        return html(
          200,
          'SPA',
          `<div id="root">読み込み中…</div>
          <script>setTimeout(() => { document.getElementById('root').innerHTML = '<a href="/app/spa/js-only">JSで生成されたリンク</a>'; }, 200);</script>`,
        );
      case '/app/spa/js-only':
        return html(200, 'JSだけで見つかるページ', '');
      case '/app/old':
        return redirect(301, '/app/projects');
      case '/app/exit':
        // neutral-looking link that redirects into a session-destroying URL
        return redirect(302, '/app/session/destroy');
      case '/app/autopost':
        return html(200, '自動送信', '<form method="post" action="/app/danger-post"><input name="x" value="1"></form><script>document.forms[0].submit()</script>');
      case '/app/danger-post':
        return html(200, 'POSTされました', '');
      case '/app/sjis':
        res.writeHead(200, { 'content-type': 'text/html; charset=Shift_JIS' });
        return res.end(Buffer.concat([Buffer.from('<html><head><title>'), Buffer.from('93fa967b8cea8379815b8357', 'hex'), Buffer.from('</title></head><body></body></html>')]));
      case '/app/eucjp':
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end(Buffer.concat([Buffer.from('<html><head><meta charset="EUC-JP"><title>'), Buffer.from('455543a4cea5daa1bca5b8', 'hex'), Buffer.from('</title></head><body></body></html>')]));
      case '/app/logout':
      case '/app/session/destroy':
      case '/app/account/close-session':
        sessions.delete(sid);
        return redirect(302, '/login');
      default:
        return html(404, '見つかりません', '');
    }
  });

  return new Promise((resolve) => {
    const ready = () => {
      const { port: actual } = server.address();
      resolve({ base: `http://${publicHost}:${actual}`, log, state, close: () => new Promise((r) => server.close(r)) });
    };
    if (host) server.listen(port, host, ready);
    else server.listen(port, ready);
  });
}
