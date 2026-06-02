/**
 * ui-preview Worker エントリ。
 *
 * 役割は薄い: request を session (= DO id) で振り分けて PreviewDO に委譲するだけ。
 * 実体 (受信 / 展開 / 保存 / 配信 / メトリクス) はすべて DO 側にある。
 *
 *   POST /mcp              … MCP ツール (create_preview / get_preview_stats)
 *   PUT  /p/new            … 新規 session を採番して 1 版目を保存
 *   PUT  /p/{session}      … 既存 session に新しい版を追加
 *   GET  /p/{session}/...  … 版を配信 / latest / stats
 *   GET  /                 … sandbox iframe デモ (親ページ)
 *   GET  /health           … ヘルスチェック
 */
import { Env } from "./env";

export { PreviewDO } from "./do/preview-do";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/" || path === "") return demoPage(url, env);
    if (path === "/mcp") {
      // MCP SDK (+ ajv) は重く workers-pool テスト loader とも相性が悪いので、
      // /mcp が叩かれた時だけ遅延ロードする (ホットパス・非 MCP テストに乗せない)。
      const { handleMcp } = await import("./mcp/server");
      return handleMcp(req, env);
    }
    if (path === "/health") {
      return new Response(JSON.stringify({ ok: true }), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      });
    }

    const m = path.match(/^\/p\/([^/]+)(?:\/.*)?$/s);
    if (!m) return new Response("not found", { status: 404 });
    const session = m[1];

    let stub: DurableObjectStub;
    if (session === "new") {
      // 新規 session を採番。DO 側は ctx.id.toString() を session 文字列として使う。
      const id = env.PREVIEW_DO.newUniqueId();
      stub = env.PREVIEW_DO.get(id);
    } else {
      let id: DurableObjectId;
      try {
        id = env.PREVIEW_DO.idFromString(session);
      } catch {
        return new Response("bad session id", { status: 400 });
      }
      stub = env.PREVIEW_DO.get(id);
    }
    return stub.fetch(req);
  },
};

/**
 * 親ページ: iframe で preview を表示する。`?session=...` で latest を読み込む。
 *
 * 隔離方針:
 *  - 配信オリジン (PREVIEW_ORIGIN) が親とクロスオリジンなら、iframe は
 *    `allow-scripts allow-same-origin`。iframe は自分の real origin を持つので
 *    `<script type="module">` が動き (Nuxt/Vite/React 等が hydration する)、
 *    別オリジンゆえ親 DOM/cookie には届かない (cross-origin なら sandbox 破り不可)。
 *  - 同一オリジンに退化した場合 (PREVIEW_ORIGIN 未設定など) は安全側で
 *    `allow-scripts` のみ (opaque origin)。この場合 module は動かない。
 */
function demoPage(url: URL, env: Env): Response {
  const raw = url.searchParams.get("session");
  // session は DO id (64 桁 hex) のみ許可。これ以外は無効扱い (XSS 対策: 後段で
  // inline <script> に値を差し込むため、ここで形式を厳格に絞る)。
  const session = raw && /^[0-9a-f]{64}$/i.test(raw) ? raw.toLowerCase() : null;
  const origin = env.PREVIEW_ORIGIN && env.PREVIEW_ORIGIN !== "" ? env.PREVIEW_ORIGIN.replace(/\/+$/, "") : "";
  const src = session ? `${origin}/p/${session}/latest/` : "";
  // 配信オリジンが親 (このページのホスト) と別なら allow-same-origin を許可してよい。
  let crossOrigin = false;
  try {
    crossOrigin = origin !== "" && new URL(origin).host !== url.host;
  } catch {
    crossOrigin = false;
  }
  const sandbox = crossOrigin ? "allow-scripts allow-same-origin" : "allow-scripts";

  // ライブ自動リロード: 親 (control 同一オリジン) が DO へ WebSocket を張り、publish 時に
  // push される latest hash で iframe を貼り替える (polling より request 激減・即時)。
  // WS が張れない/切れた時だけ /p/{session}/stats の 3 秒 polling にフォールバックする。
  // iframe は別オリジンなので contentWindow.reload() 不可 → src 差し替えで更新。
  const liveScript = session
    ? `<script>
(function () {
  var f = document.getElementById('pv');
  var badge = document.getElementById('live');
  var session = ${jsStr(session)};
  var base = ${jsStr(src)};
  var statsUrl = '/p/' + session + '/stats';
  var cur = null, pollTimer = null;
  function setBadge(t) { if (badge) badge.textContent = t; }
  function applyLatest(h) {
    if (h && cur && h !== cur) {
      f.src = base + (base.indexOf('?') < 0 ? '?' : '&') + 'v=' + encodeURIComponent(h);
      setBadge('↻ ' + new Date().toLocaleTimeString() + ' に更新');
    }
    cur = h;
  }
  function startPolling() {
    if (pollTimer) return;
    pollTimer = setInterval(async function () {
      try {
        var r = await fetch(statsUrl, { cache: 'no-store' });
        if (r.ok) applyLatest((await r.json()).latest);
      } catch (e) {}
    }, 3000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  function connect() {
    var ws;
    try { ws = new WebSocket((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + '/p/' + session + '/ws'); }
    catch (e) { startPolling(); return; }
    ws.onopen = function () { stopPolling(); setBadge('● live'); };
    ws.onmessage = function (ev) {
      try { var m = JSON.parse(ev.data); if (m.type === 'latest') applyLatest(m.hash); else if (m.type === 'gone') setBadge('× 期限切れ (削除)'); } catch (e) {}
    };
    ws.onclose = function () { setBadge('… 再接続'); startPolling(); setTimeout(connect, 4000); };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }
  connect();
})();
</script>`
    : "";

  const body = session
    ? `<iframe id="pv" class="frame" sandbox="${sandbox}" src="${escapeAttr(src)}"></iframe>`
    : `<div class="hint">
         <p>静的 UI プレビュー配信基盤。tar.gz を <code>PUT /p/new</code> へ送ると
            <code>{ session, hash }</code> が返ります。</p>
         <p><code>?session=&lt;id&gt;</code> を付けて開くと、その session の最新版を
            iframe で表示します (配信は別オリジン <code>${escapeHtml(origin || "(同一オリジン)")}</code>)。</p>
       </div>`;

  const html = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ui-preview</title>
  <style>
    :root { color-scheme: light dark; }
    body { margin: 0; font: 14px/1.6 system-ui, sans-serif; }
    header { padding: 8px 16px; border-bottom: 1px solid #8884; display: flex; gap: 12px; align-items: baseline; }
    header h1 { font-size: 14px; margin: 0; }
    header .sess { opacity: .6; font-family: ui-monospace, monospace; font-size: 12px; }
    header .live { margin-left: auto; font-size: 12px; color: #00875a; font-variant-numeric: tabular-nums; }
    .frame { display: block; width: 100%; height: calc(100vh - 42px); border: 0; }
    .hint { padding: 24px; max-width: 720px; }
    code { font-family: ui-monospace, monospace; background: #8881; padding: 1px 4px; border-radius: 3px; }
  </style>
</head>
<body>
  <header>
    <h1>ui-preview</h1>
    ${session ? `<span class="sess">session: ${escapeHtml(session)} · latest</span>` : ""}
    ${session ? `<span class="live" id="live">● live</span>` : ""}
  </header>
  ${body}
  ${liveScript}
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * 値を inline <script> に安全に埋め込む。JSON.stringify は `</script>` を
 * エスケープしないので、`<` を `<` に置換して script ブレイクアウトを防ぐ
 * (session は呼び出し側で 64 桁 hex に検証済みだが、多層防御として常に通す)。
 */
function jsStr(s: string): string {
  return JSON.stringify(s).replace(/</g, "\\u003c");
}

function escapeAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
