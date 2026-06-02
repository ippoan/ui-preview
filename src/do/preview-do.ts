/**
 * PreviewDO — 1 session = 1 DO (Issue #1 名前空間設計)。
 *
 * 受信 → 展開 → SQLite 保存 → fetch 配信 を直列・アトミックに担う:
 *   PUT  /p/{session}              … tar.gz を直 PUT。展開して新しい版を保存し latest 更新
 *   GET  /p/{session}/{hash}/*     … 不変 URL。content hash 単位の版を配信 (immutable cache)
 *   GET  /p/{session}/latest/*     … 最新版を配信 (no-store。人間は開きっぱなしで reload)
 *   GET  /p/{session}/stats        … 版メトリクス + status/suggestions[]
 *
 * session 文字列は常に `ctx.id.toString()` を正とする (URL 上の session セグメントは
 * ルーティングにしか使わない)。これで session = DO id が崩れない。
 */
import { Env, thresholds } from "../env";
import { parseTarGz } from "../lib/tar";
import { extract, ExtractError } from "../lib/extract";
import { SqliteBlobStore } from "../lib/blob-store";
import { sha256Hex } from "../lib/hash";
import { evaluateStats, type VersionMeta } from "../lib/metrics";

// type alias にしておく (interface は SqlStorage の exec<T> が要求する
// `Record<string, SqlStorageValue>` 制約を、暗黙 index signature 不在で満たせない)。
type VersionRow = {
  hash: string;
  created_at: number;
  size_bytes: number;
  file_count: number;
  image_bytes: number;
};

export class PreviewDO {
  private readonly sql: SqlStorage;
  private readonly store: SqliteBlobStore;

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
  ) {
    this.sql = ctx.storage.sql;
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS versions(
        hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        file_count INTEGER NOT NULL,
        image_bytes INTEGER NOT NULL
      );`,
    );
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    this.store = new SqliteBlobStore(this.sql);
    this.store.init();
  }

  private get session(): string {
    return this.ctx.id.toString();
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    // `/p/{session}` の後ろ (rest) を取り出す。session セグメントの中身は使わない。
    const m = url.pathname.match(/^\/p\/[^/]+(?:\/(.*))?$/s);
    if (!m) return text("not found", 404);
    const rest = m[1] ?? "";

    if (req.method === "PUT" || req.method === "POST") {
      return this.handleUpload(req);
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return text("method not allowed", 405);
    }

    if (rest === "" ) {
      // 版指定なし → latest にリダイレクト。
      return Response.redirect(new URL(`/p/${this.session}/latest/`, url).toString(), 302);
    }
    if (rest === "stats") {
      return this.handleStats();
    }
    if (rest === "latest" || rest.startsWith("latest/")) {
      const latest = this.getLatest();
      if (!latest) return text("no version yet", 404);
      return this.serve(latest, stripPrefix(rest, "latest"), false);
    }
    // それ以外: 先頭セグメント = hash, 残り = サブパス。
    const slash = rest.indexOf("/");
    const hash = slash < 0 ? rest : rest.slice(0, slash);
    const sub = slash < 0 ? "" : rest.slice(slash + 1);
    return this.serve(hash, sub, true);
  }

  /** tar.gz 直 PUT を受けて展開・保存し、latest を更新する。 */
  private async handleUpload(req: Request): Promise<Response> {
    const th = thresholds(this.env);

    const declared = Number(req.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > th.maxTarBytes) {
      return json({ error: "tar_too_large", limit: th.maxTarBytes, declared }, 413);
    }
    if (!req.body) return json({ error: "empty_body" }, 400);

    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length > th.maxTarBytes) {
      return json({ error: "tar_too_large", limit: th.maxTarBytes, size: raw.length }, 413);
    }

    const hash = await sha256Hex(raw);

    // 冪等: 同一 hash は再展開せず latest だけ張り替える。
    const existing = this.sql
      .exec<VersionRow>("SELECT * FROM versions WHERE hash = ?", hash)
      .toArray();
    if (existing.length > 0) {
      this.setLatest(hash);
      const v = existing[0];
      return json({
        session: this.session,
        hash,
        size_bytes: v.size_bytes,
        file_count: v.file_count,
        over_limit: this.sessionTotal() > th.sessionSoftLimitBytes,
        deduped: true,
        preview_url: this.previewUrl(req, hash),
        latest_url: this.latestUrl(req),
      });
    }

    let res;
    try {
      const entries = await parseTarGz(streamOf(raw));
      res = extract(entries);
    } catch (e) {
      if (e instanceof ExtractError) {
        return json({ error: "extract_rejected", code: e.code }, 422);
      }
      return json({ error: "tar_parse_failed", detail: String((e as Error).message) }, 400);
    }

    // 受信 → 展開 → 保存を直列に。中途半端な版が見えないようにブロックする。
    await this.ctx.blockConcurrencyWhile(async () => {
      for (const f of res.files) {
        await this.store.put(`${hash}/${f.path}`, f.bytes, f.contentType);
      }
      this.sql.exec(
        "INSERT INTO versions(hash, created_at, size_bytes, file_count, image_bytes) VALUES (?, ?, ?, ?, ?)",
        hash,
        Date.now(),
        res.sizeBytes,
        res.fileCount,
        res.imageBytes,
      );
      this.setLatest(hash);
    });

    return json({
      session: this.session,
      hash,
      size_bytes: res.sizeBytes,
      file_count: res.fileCount,
      over_limit: this.sessionTotal() > th.sessionSoftLimitBytes,
      deduped: false,
      preview_url: this.previewUrl(req, hash),
      latest_url: this.latestUrl(req),
    });
  }

  private async serve(hash: string, sub: string, immutable: boolean): Promise<Response> {
    const path = sub === "" ? "index.html" : sub;
    const blob = await this.store.get(`${hash}/${path}`);
    if (!blob) return text("not found", 404);

    const headers = new Headers({
      "Content-Type": blob.contentType,
      // 拡張子由来の MIME を信頼させ、ブラウザの sniff を止める。
      "X-Content-Type-Options": "nosniff",
      // 多層防御: 親ページの sandbox iframe を経由せず /p/* を直接ブラウザで開いた
      // 場合でも opaque origin になるよう、応答自体に CSP sandbox を付ける。
      // `allow-scripts` のみ (= allow-same-origin なし) なので配信オリジンの
      // cookie/storage には触れず、デモ iframe (sandbox="allow-scripts") と隔離が揃う。
      // source 制限ディレクティブは置かない (default-src 等を入れると opaque origin
      // 下で自分の相対アセットまで弾いてしまうため) — 隔離は origin opacity で担う。
      "Content-Security-Policy": "sandbox allow-scripts",
      // 配信オリジンは認証 cookie / 秘密 binding を一切持たない (Issue #1)。
      "Cache-Control": immutable
        ? "public, max-age=31536000, immutable" // 不変 URL は積極キャッシュ
        : "no-store", // latest は stale させない
    });
    return new Response(blob.bytes, { headers });
  }

  private handleStats(): Response {
    const th = thresholds(this.env);
    const versions = this.sql
      .exec<VersionRow>("SELECT * FROM versions ORDER BY created_at DESC")
      .toArray();
    const metas: VersionMeta[] = versions.map((v) => ({
      hash: v.hash,
      created_at: v.created_at,
      size_bytes: v.size_bytes,
      file_count: v.file_count,
      image_bytes: v.image_bytes,
    }));
    const evald = evaluateStats(metas, th);
    return json({
      session: this.session,
      latest: this.getLatest(),
      versions: metas,
      thresholds: th,
      ...evald,
    });
  }

  private getLatest(): string | null {
    const rows = this.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'latest'")
      .toArray();
    return rows.length > 0 ? rows[0].value : null;
  }

  private setLatest(hash: string): void {
    this.sql.exec(
      "INSERT INTO meta(key, value) VALUES ('latest', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      hash,
    );
  }

  private sessionTotal(): number {
    const rows = this.sql
      .exec<{ total: number | null }>("SELECT SUM(size_bytes) AS total FROM versions")
      .toArray();
    return rows[0]?.total ?? 0;
  }

  private previewUrl(req: Request, hash: string): string {
    return new URL(`/p/${this.session}/${hash}/`, req.url).toString();
  }

  private latestUrl(req: Request): string {
    return new URL(`/p/${this.session}/latest/`, req.url).toString();
  }
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Response(bytes).body!;
}

function stripPrefix(rest: string, prefix: string): string {
  if (rest === prefix) return "";
  return rest.slice(prefix.length + 1); // prefix + "/"
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

function text(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
