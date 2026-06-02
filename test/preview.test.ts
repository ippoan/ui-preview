import { describe, it, expect } from "vitest";
import { SELF } from "cloudflare:test";
import { buildTarGz, file } from "./helpers/tar";

const BASE = "https://ui-preview.test";

async function putNew(gz: Uint8Array): Promise<Response> {
  return SELF.fetch(`${BASE}/p/new`, { method: "PUT", body: gz });
}

describe("PreviewDO 受信→展開→保存→配信", () => {
  it("PUT /p/new → 展開・保存し、不変 URL と latest で配信できる", async () => {
    const gz = await buildTarGz([
      file("index.html", "<h1>hello</h1>"),
      file("assets/app.js", "console.log(1)"),
    ]);
    const res = await putNew(gz);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      session: string;
      hash: string;
      file_count: number;
      preview_url: string;
      latest_url: string;
      deduped: boolean;
    };
    expect(body.file_count).toBe(2);
    expect(body.deduped).toBe(false);
    expect(body.session).toMatch(/^[0-9a-f]+$/);

    // 不変 URL (index.html) を配信。
    const idx = await SELF.fetch(body.preview_url);
    expect(idx.status).toBe(200);
    expect(idx.headers.get("content-type")).toContain("text/html");
    expect(idx.headers.get("cache-control")).toContain("immutable");
    expect(idx.headers.get("x-content-type-options")).toBe("nosniff");
    // 直接ナビゲーションでも opaque origin 化する多層防御 CSP。
    expect(idx.headers.get("content-security-policy")).toContain("sandbox");
    expect(await idx.text()).toBe("<h1>hello</h1>");

    // サブパス + 正しい MIME。
    const js = await SELF.fetch(`${body.preview_url}assets/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toContain("text/javascript");

    // latest は no-store。
    const latest = await SELF.fetch(body.latest_url);
    expect(latest.status).toBe(200);
    expect(latest.headers.get("cache-control")).toBe("no-store");
    expect(await latest.text()).toBe("<h1>hello</h1>");
  });

  it("同一 hash の再アップロードは冪等 (deduped)", async () => {
    const gz = await buildTarGz([file("index.html", "<p>same</p>")]);
    const first = (await (await putNew(gz)).json()) as { session: string; hash: string };
    // 既存 session に同じ内容を再投入。
    const second = (await (
      await SELF.fetch(`${BASE}/p/${first.session}`, { method: "PUT", body: gz })
    ).json()) as { hash: string; deduped: boolean };
    expect(second.hash).toBe(first.hash);
    expect(second.deduped).toBe(true);
  });

  it("latest が新版で確実に張り替わり stale しない", async () => {
    const v1 = await buildTarGz([file("index.html", "v1")]);
    const created = (await (await putNew(v1)).json()) as { session: string };
    const session = created.session;

    const latestUrl = `${BASE}/p/${session}/latest/`;
    expect(await (await SELF.fetch(latestUrl)).text()).toBe("v1");

    const v2 = await buildTarGz([file("index.html", "v2")]);
    await SELF.fetch(`${BASE}/p/${session}`, { method: "PUT", body: v2 });
    expect(await (await SELF.fetch(latestUrl)).text()).toBe("v2");
  });

  it("版指定なしの GET は latest にリダイレクトする", async () => {
    const created = (await (await putNew(await buildTarGz([file("index.html", "x")]))).json()) as {
      session: string;
    };
    const res = await SELF.fetch(`${BASE}/p/${created.session}`, { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain(`/p/${created.session}/latest/`);
  });
});

describe("展開ガード (PUT 経由)", () => {
  it("../ traversal を含む tar は 422 で拒否される", async () => {
    const gz = await buildTarGz([file("../evil.html", "x")]);
    const res = await putNew(gz);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: string; code: string };
    expect(body.error).toBe("extract_rejected");
    expect(body.code).toBe("path_traversal");
  });

  it("symlink を含む tar は 422 で拒否される", async () => {
    const gz = await buildTarGz([{ name: "l.html", typeflag: "2", linkname: "/etc/passwd" }]);
    const res = await putNew(gz);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("reject_symlink");
  });

  it("壊れた gzip は 400", async () => {
    const res = await putNew(new Uint8Array([1, 2, 3, 4]));
    expect(res.status).toBe(400);
  });

  it("不正な session id は 400", async () => {
    const res = await SELF.fetch(`${BASE}/p/not-a-hex-id/latest/`);
    expect(res.status).toBe(400);
  });
});

describe("メトリクス / stats", () => {
  it("版数が上限超過で prune_versions / status=warn を返す", async () => {
    // テスト bindings: MAX_VERSIONS=2。3 版入れて超過させる。
    const created = (await (await putNew(await buildTarGz([file("index.html", "a")]))).json()) as {
      session: string;
    };
    const session = created.session;
    await SELF.fetch(`${BASE}/p/${session}`, {
      method: "PUT",
      body: await buildTarGz([file("index.html", "b")]),
    });
    await SELF.fetch(`${BASE}/p/${session}`, {
      method: "PUT",
      body: await buildTarGz([file("index.html", "c")]),
    });

    const stats = (await (await SELF.fetch(`${BASE}/p/${session}/stats`)).json()) as {
      version_count: number;
      status: string;
      suggestions: { code: string }[];
    };
    expect(stats.version_count).toBe(3);
    expect(stats.status).toBe("warn");
    expect(stats.suggestions.map((s) => s.code)).toContain("prune_versions");
  });

  it("session 合計がソフト上限超過で over_limit=true", async () => {
    // テスト bindings: SESSION_SOFT_LIMIT_BYTES=2048。3KB の版を入れる。
    const big = "x".repeat(3000);
    const res = (await (await putNew(await buildTarGz([file("index.html", big)]))).json()) as {
      over_limit: boolean;
    };
    expect(res.over_limit).toBe(true);
  });
});

describe("親ページ (sandbox iframe デモ)", () => {
  it("session 付きで allow-same-origin なしの iframe を出す", async () => {
    const res = await SELF.fetch(`${BASE}/?session=abc123`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('sandbox="allow-scripts"');
    expect(html).not.toContain("allow-same-origin");
    expect(html).toContain("/p/abc123/latest/");
  });

  it("health チェック", async () => {
    const res = await SELF.fetch(`${BASE}/health`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(true);
  });
});
