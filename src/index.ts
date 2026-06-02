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
 * 親ページ: sandbox iframe で preview を隔離表示する (Issue #1 PR ⑤ の最小実証)。
 * `sandbox="allow-scripts"` のみ — `allow-same-origin` を付けないので iframe は
 * opaque origin になり、中のスクリプトから親の cookie / localStorage に触れない。
 * `?session=...` を付けるとその session の latest を読み込む。
 */
function demoPage(url: URL, env: Env): Response {
  const session = url.searchParams.get("session");
  const origin = env.PREVIEW_ORIGIN && env.PREVIEW_ORIGIN !== "" ? env.PREVIEW_ORIGIN : "";
  const src = session ? `${origin}/p/${encodeURIComponent(session)}/latest/` : "";

  const body = session
    ? `<iframe class="frame" sandbox="allow-scripts" src="${escapeAttr(src)}"></iframe>`
    : `<div class="hint">
         <p>静的 UI プレビュー配信基盤。tar.gz を <code>PUT /p/new</code> へ送ると
            <code>{ session, hash }</code> が返ります。</p>
         <p><code>?session=&lt;id&gt;</code> を付けて開くと、その session の最新版を
            sandbox iframe (allow-same-origin なし = opaque origin) で表示します。</p>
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
    .frame { display: block; width: 100%; height: calc(100vh - 42px); border: 0; }
    .hint { padding: 24px; max-width: 720px; }
    code { font-family: ui-monospace, monospace; background: #8881; padding: 1px 4px; border-radius: 3px; }
  </style>
</head>
<body>
  <header>
    <h1>ui-preview</h1>
    ${session ? `<span class="sess">session: ${escapeHtml(session)} · latest</span>` : ""}
  </header>
  ${body}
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

function escapeAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
