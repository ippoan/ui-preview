/**
 * MCP transport 配線 (Issue #1 PR ④)。
 *
 * @ippoan/mcp-cf-workers の `createWorkerMcp` (stateless Streamable HTTP) に
 * ツールを登録するだけの薄い 1 枚。実ロジックは `./tools` の純粋関数に置き、
 * ここはそれを MCP ツールとして公開するアダプタに徹する。
 *
 * 提供ツール:
 *   - create_preview(session?)   … DO 直 PUT 先 URL + session を発行
 *   - get_preview_stats(session) … 版メトリクス + status/suggestions[]
 *
 * SDK (+ ajv) は workers-pool テスト loader と相性が悪いため、このモジュールは
 * `index.ts` から `/mcp` 到達時のみ遅延 import される (ref-files と同じく pool
 * テストでは transport を踏ませず、ロジックは `tools.ts` を直接テストする)。
 */
import { createWorkerMcp } from "@ippoan/mcp-cf-workers";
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

/** `/mcp` に mount する stateless ハンドラ。 */
export async function handleMcp(request: Request, env: Env): Promise<Response> {
  const origin = previewOrigin(env, request.url);

  const handler = createWorkerMcp<Env>({
    name: "ui-preview",
    version: "0.1.0",
    registerTools: (server) => {
      server.registerTool(
        "create_preview",
        {
          description:
            "プレビュー版のアップロード先 (DO 直 PUT URL) と session を発行する。session を省略すると新規採番。" +
            "返ってくる upload_url に tar.gz を直接 PUT する: " +
            "`curl -X PUT --data-binary @bundle.tar.gz <upload_url>`。" +
            "PUT の応答が { hash, size_bytes, file_count, over_limit, preview_url, latest_url } を返す " +
            "(tar 本体は MCP を経由させず token 浪費を避ける)。同一 session への再 PUT は新しい版を追加し latest を更新する。",
          inputSchema: { session: z.string().optional() },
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
          inputSchema: { session: z.string() },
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

  return handler(request, env);
}
