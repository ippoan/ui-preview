/**
 * MCP ツールの純粋ロジック (Issue #1 PR ④)。
 *
 * MCP SDK / transport から切り離してここに置くことで、workers-pool テストでは
 * SDK (ajv が JSON module を require して pool loader を壊す) を読み込まずに
 * 実 DO 相手にロジックを検証できる。SDK 配線は `server.ts` 側の薄い 1 枚。
 */
import type { Env } from "./../env";

export class PreviewToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PreviewToolError";
  }
}

export interface CreatePreviewData {
  session: string;
  upload_url: string;
  latest_url: string;
  stats_url: string;
  hint: string;
}

/** MCP が広告する配信オリジン。PREVIEW_ORIGIN 優先、無ければリクエスト元。 */
export function previewOrigin(env: Env, requestUrl: string): string {
  if (env.PREVIEW_ORIGIN && env.PREVIEW_ORIGIN !== "") return env.PREVIEW_ORIGIN.replace(/\/+$/, "");
  return new URL(requestUrl).origin;
}

/**
 * session (= DO 直 PUT 先) を発行する。session 省略で新規採番。
 * tar 本体は MCP を経由させず upload_url へ直 PUT させる (token 浪費回避)。
 * hash / size_bytes / file_count / over_limit は PUT 応答が返す。
 */
export function createPreview(env: Env, origin: string, session?: string): CreatePreviewData {
  let sess: string;
  if (session !== undefined) {
    try {
      env.PREVIEW_DO.idFromString(session);
    } catch {
      throw new PreviewToolError("invalid session id");
    }
    sess = session;
  } else {
    sess = env.PREVIEW_DO.newUniqueId().toString();
  }
  return {
    session: sess,
    upload_url: `${origin}/p/${sess}`,
    latest_url: `${origin}/p/${sess}/latest/`,
    stats_url: `${origin}/p/${sess}/stats`,
    hint: "curl -X PUT --data-binary @bundle.tar.gz <upload_url>",
  };
}

/** session の版メトリクス + status/suggestions[] を DO から取得する。 */
export async function getPreviewStats(env: Env, session: string): Promise<unknown> {
  if (typeof session !== "string" || session === "") throw new PreviewToolError("session is required");
  let id: DurableObjectId;
  try {
    id = env.PREVIEW_DO.idFromString(session);
  } catch {
    throw new PreviewToolError("invalid session id");
  }
  const stub = env.PREVIEW_DO.get(id);
  const res = await stub.fetch(new Request(`https://preview/p/${session}/stats`));
  const body = await res.json();
  if (res.status >= 400) throw new PreviewToolError(JSON.stringify(body));
  return body;
}
