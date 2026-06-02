import { describe, it, expect } from "vitest";
import { env, SELF } from "cloudflare:test";
import { createPreview, getPreviewStats, previewOrigin, PreviewToolError } from "../src/mcp/tools";
import { buildTarGz, file } from "./helpers/tar";
import type { Env } from "../src/env";

// MCP の SDK 配線 (server.ts) は ajv の JSON-module require で workers-pool
// loader を壊すため、ここではツールの純粋ロジック (tools.ts) を実 DO 相手に
// 直接テストする (ref-files と同じ方針)。
const E = env as unknown as Env;
const ORIGIN = "https://ui-preview.test";

describe("MCP tools (create_preview / get_preview_stats)", () => {
  it("createPreview が session と DO 直 PUT URL を発行する", () => {
    const data = createPreview(E, ORIGIN);
    expect(data.session).toMatch(/^[0-9a-f]+$/);
    expect(data.upload_url).toBe(`${ORIGIN}/p/${data.session}`);
    expect(data.latest_url).toBe(`${ORIGIN}/p/${data.session}/latest/`);
    expect(data.stats_url).toBe(`${ORIGIN}/p/${data.session}/stats`);
  });

  it("createPreview に既存 session を渡すとそれを再利用する", () => {
    const first = createPreview(E, ORIGIN);
    const reused = createPreview(E, ORIGIN, first.session);
    expect(reused.session).toBe(first.session);
  });

  it("createPreview は不正な session id を弾く", () => {
    expect(() => createPreview(E, ORIGIN, "not-hex")).toThrow(PreviewToolError);
  });

  it("createPreview → upload_url に PUT → getPreviewStats で見える (E2E)", async () => {
    const created = createPreview(E, ORIGIN);

    const gz = await buildTarGz([file("index.html", "<h1>mcp</h1>")]);
    const put = await SELF.fetch(created.upload_url, { method: "PUT", body: gz });
    expect(put.status).toBe(200);
    const putBody = (await put.json()) as { session: string; file_count: number };
    expect(putBody.session).toBe(created.session);
    expect(putBody.file_count).toBe(1);

    const stats = (await getPreviewStats(E, created.session)) as {
      session: string;
      version_count: number;
      status: string;
      suggestions: unknown[];
    };
    expect(stats.session).toBe(created.session);
    expect(stats.version_count).toBe(1);
    expect(stats.status).toBe("ok");
    expect(Array.isArray(stats.suggestions)).toBe(true);
  });

  it("getPreviewStats は不正 / 空 session を弾く", async () => {
    await expect(getPreviewStats(E, "not-hex")).rejects.toThrow(/invalid session id/);
    await expect(getPreviewStats(E, "")).rejects.toThrow(/session is required/);
  });

  it("previewOrigin は PREVIEW_ORIGIN 優先、無ければリクエスト元", () => {
    const noPo = { ...E, PREVIEW_ORIGIN: "" } as Env;
    expect(previewOrigin(noPo, "https://req.test/mcp")).toBe("https://req.test");
    const withOrigin = { ...E, PREVIEW_ORIGIN: "https://preview.example/" } as Env;
    expect(previewOrigin(withOrigin, "https://req.test/mcp")).toBe("https://preview.example");
  });
});
