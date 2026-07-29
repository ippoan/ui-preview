/**
 * MCP transport 配線 (Issue #1 PR ④ / Issue #19 で v2 化)。
 *
 * @ippoan/mcp-cf-workers の `createWorkerMcpV2` (MCP 2026-07-28 / SDK v2、
 * legacy 2025 クライアントも同一エンドポイントで serve) にツールを登録する
 * だけの薄い 1 枚。実ロジックは `./tools` の純粋関数に置き、ここはそれを
 * MCP ツールとして公開するアダプタに徹する。
 *
 * 提供ツール:
 *   - create_preview(session?)   … DO 直 PUT 先 URL + session を発行
 *   - get_preview_stats(session) … 版メトリクス + status/suggestions[]
 *
 * v1 との差分 (Refs ippoan/mcp-cf-workers#66):
 *   - handler は module-scope で一度だけ生成 (v2 の env-memoize 設計に乗る)。
 *     per-request 情報 (リクエスト元 origin) は closure ではなく
 *     `ctx.requestInfo` (元の HTTP Request) から読む。
 *   - `registerTool` の `inputSchema` は Standard Schema — raw shape ではなく
 *     `z.object({ ... })` を渡す。
 *
 * SDK は workers-pool テスト loader と相性が悪いため、このモジュールは
 * `index.ts` から `/mcp` 到達時のみ遅延 import される (ref-files と同じく pool
 * テストでは transport を踏ませず、ロジックは `tools.ts` を直接テストする)。
 */
import { createWorkerMcpV2 } from "@ippoan/mcp-cf-workers";
import { z } from "zod";
import type { Env } from "../env";
import { createPreview, getPreviewStats, previewOrigin, PreviewToolError } from "./tools";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}
function fail(e: unknown): ToolResult {
  const message = e instanceof PreviewToolError ? e.message : String(e);
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

// module-scope で一度だけ生成 (v2 は env identity で memoize され、registerTools
// が request ごとに fresh な McpServer で呼び直される)。
const handler = createWorkerMcpV2<Env>({
  name: "ui-preview",
  version: "0.1.0",
  registerTools: (server, env, ctx) => {
    // createMcpHandler は HTTP serving で常に元 Request を ctx.requestInfo に
    // 載せる。fallback は型ナローイング用 (PREVIEW_ORIGIN 設定時は未参照)。
    const origin = previewOrigin(env, ctx.requestInfo?.url ?? "http://localhost/mcp");

    server.registerTool(
      "create_preview",
      {
        description:
          "プレビュー版のアップロード先 (DO 直 PUT URL) と session を発行する。session を省略すると新規採番。" +
          "返ってくる upload_url に tar.gz を直接 PUT する: " +
          "`curl -X PUT --data-binary @bundle.tar.gz <upload_url>`。" +
          "PUT の応答が { hash, size_bytes, file_count, over_limit, preview_url, latest_url } を返す " +
          "(tar 本体は MCP を経由させず token 浪費を避ける)。同一 session への再 PUT は新しい版を追加し latest を更新する。",
        inputSchema: z.object({ session: z.string().optional() }),
      },
      async ({ session }: { session?: string }) => {
        try {
          return ok(createPreview(env, origin, session));
        } catch (e) {
          return fail(e);
        }
      },
    );

    server.registerTool(
      "get_preview_stats",
      {
        description:
          "session の版メトリクス (size_bytes / file_count / created_at / image_bytes、session 合計・画像比率) と、" +
          "閾値判定の結果 (status: ok|warn|critical, suggestions[]: session_over_limit / image_offload / prune_versions) を返す。" +
          "status と suggestions はそのまま人間向けの改善提案に使える。",
        inputSchema: z.object({ session: z.string() }),
      },
      async ({ session }: { session: string }) => {
        try {
          return ok(await getPreviewStats(env, session));
        } catch (e) {
          return fail(e);
        }
      },
    );
  },
});

/** `/mcp` に mount する stateless ハンドラ。 */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  return handler(request, env);
}
