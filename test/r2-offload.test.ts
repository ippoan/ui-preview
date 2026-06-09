import { describe, it, expect } from "vitest";
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { buildTarGz, file, bin } from "./helpers/tar";
import { routeBlob } from "../src/lib/blob-store";
import type { Env } from "../src/env";

const BASE = "https://ui-preview.test";

/** distinguishable な擬似 PNG (中身の妥当性は配信に不要)。 */
function fakePng(size: number): Uint8Array {
  const b = new Uint8Array(size).fill(0xab);
  b.set([0x89, 0x50, 0x4e, 0x47], 0); // \x89PNG マジック
  return b;
}

describe("routeBlob 振り分け (純粋ロジック)", () => {
  const policy = { offloadImages: true, offloadOverBytes: 0 };

  it("image/* は R2 へ", () => {
    expect(routeBlob("image/png", 10, policy)).toBe("r2");
    expect(routeBlob("image/webp", 1, policy)).toBe("r2");
  });

  it("テキスト/その他は SQLite に残す", () => {
    expect(routeBlob("text/html; charset=utf-8", 10_000, policy)).toBe("sqlite");
    expect(routeBlob("application/javascript", 1, policy)).toBe("sqlite");
  });

  it("offloadImages=false なら画像も SQLite", () => {
    expect(routeBlob("image/png", 10, { offloadImages: false, offloadOverBytes: 0 })).toBe("sqlite");
  });

  it("size 閾値超えは種類を問わず R2 へ (offloadOverBytes 有効時)", () => {
    const p = { offloadImages: false, offloadOverBytes: 1000 };
    expect(routeBlob("text/css", 1000, p)).toBe("r2"); // >= 閾値
    expect(routeBlob("text/css", 999, p)).toBe("sqlite");
    expect(routeBlob("text/css", 1, { offloadImages: false, offloadOverBytes: 0 })).toBe("sqlite"); // 0 = 無効
  });
});

describe("R2 オフロード E2E (PUT → 振り分け → 配信 → stats)", () => {
  it("画像は R2、テキストは SQLite に入り両系統から配信できる", async () => {
    const png = fakePng(1000);
    const gz = await buildTarGz([file("index.html", "<h1>hi</h1>"), bin("logo.png", png)]);
    const created = (await (
      await SELF.fetch(`${BASE}/p/new`, { method: "PUT", body: gz })
    ).json()) as { session: string; hash: string; preview_url: string };

    // テキストは SQLite から配信。
    const idx = await SELF.fetch(`${created.preview_url}index.html`);
    expect(idx.status).toBe(200);
    expect(idx.headers.get("content-type")).toContain("text/html");
    expect(await idx.text()).toBe("<h1>hi</h1>");

    // 画像は SQLite miss → R2 フォールバックで配信。
    const img = await SELF.fetch(`${created.preview_url}logo.png`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("cache-control")).toContain("immutable");
    expect(new Uint8Array(await img.arrayBuffer()).length).toBe(1000);

    // R2 バケットには画像 key だけが入り、テキスト key は入っていない。
    const bucket = (env as unknown as Env).PREVIEW_R2!;
    const listed = await bucket.list({ prefix: `${created.hash}/` });
    const keys = listed.objects.map((o) => o.key);
    expect(keys).toContain(`${created.hash}/logo.png`);
    expect(keys).not.toContain(`${created.hash}/index.html`);

    // stats が sqlite_bytes / r2_bytes を分けて報告する。
    const stats = (await (await SELF.fetch(`${BASE}/p/${created.session}/stats`)).json()) as {
      sqlite_bytes: number;
      r2_bytes: number;
      total_bytes: number;
      image_bytes: number;
      versions: { sqlite_bytes: number; r2_bytes: number }[];
    };
    expect(stats.r2_bytes).toBe(1000);
    expect(stats.sqlite_bytes).toBe("<h1>hi</h1>".length);
    expect(stats.total_bytes).toBe(1000 + "<h1>hi</h1>".length);
    expect(stats.image_bytes).toBe(1000);
    expect(stats.versions[0].r2_bytes).toBe(1000);
    expect(stats.versions[0].sqlite_bytes).toBe("<h1>hi</h1>".length);
  });

  it("画像を R2 に逃がせば DO SQLite soft-limit (session_over_limit) は出ない", async () => {
    // テスト bindings: SESSION_SOFT_LIMIT_BYTES=2048。3KB の画像は R2 へ行くので
    // sqlite_bytes は小さいまま → over_limit=false / session_over_limit 提案なし。
    const png = fakePng(3000);
    const gz = await buildTarGz([file("index.html", "<p>x</p>"), bin("big.png", png)]);
    const put = (await (
      await SELF.fetch(`${BASE}/p/new`, { method: "PUT", body: gz })
    ).json()) as { session: string; over_limit: boolean };
    expect(put.over_limit).toBe(false);

    const stats = (await (await SELF.fetch(`${BASE}/p/${put.session}/stats`)).json()) as {
      status: string;
      suggestions: { code: string }[];
    };
    expect(stats.suggestions.map((s) => s.code)).not.toContain("session_over_limit");
    // image_offload も R2 へ流れている (r2_bytes>0) ので催促しない。
    expect(stats.suggestions.map((s) => s.code)).not.toContain("image_offload");
  });
});

describe("R2 オフロード分の TTL 掃除", () => {
  it("版が期限切れになると alarm が R2 オブジェクトも消す", async () => {
    const png = fakePng(800);
    const gz = await buildTarGz([file("index.html", "x"), bin("logo.png", png)]);
    const created = (await (
      await SELF.fetch(`${BASE}/p/new`, { method: "PUT", body: gz })
    ).json()) as { session: string; hash: string };

    const e = env as unknown as Env;
    const bucket = e.PREVIEW_R2!;
    // 掃除前は R2 に画像がある。
    expect((await bucket.list({ prefix: `${created.hash}/` })).objects.length).toBe(1);

    const stub = e.PREVIEW_DO.get(e.PREVIEW_DO.idFromString(created.session)) as unknown as {
      sql: SqlStorage;
      alarm: () => Promise<void>;
    };
    await (runInDurableObject as any)(stub, async (instance: any) => {
      // created_at を過去にして TTL 切れにし、alarm を走らせる。
      instance.sql.exec("UPDATE versions SET created_at = 1");
      await instance.alarm();
    });

    // SQLite 版も R2 オブジェクトも消えている。
    expect((await bucket.list({ prefix: `${created.hash}/` })).objects.length).toBe(0);
    const latest = await SELF.fetch(`${BASE}/p/${created.session}/latest/`);
    expect(latest.status).toBe(404);
  });
});
