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
import { SqliteBlobStore, R2BlobStore, routeBlob, type OffloadPolicy } from "../lib/blob-store";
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
  sqlite_bytes: number;
  r2_bytes: number;
};

export class PreviewDO {
  private readonly sql: SqlStorage;
  private readonly store: SqliteBlobStore;
  /** 画像/閾値超えのオフロード先。binding 未設定なら null (全エントリ SQLite)。 */
  private readonly r2: R2BlobStore | null;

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
        image_bytes INTEGER NOT NULL,
        sqlite_bytes INTEGER NOT NULL DEFAULT 0,
        r2_bytes INTEGER NOT NULL DEFAULT 0
      );`,
    );
    this.migrateVersionColumns();
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    this.store = new SqliteBlobStore(this.sql);
    this.store.init();
    this.r2 = env.PREVIEW_R2 ? new R2BlobStore(env.PREVIEW_R2) : null;
  }

  /** 既存 DO の versions テーブルに sqlite_bytes / r2_bytes 列を後付けする (Issue #10)。 */
  private migrateVersionColumns(): void {
    const cols = this.sql
      .exec<{ name: string }>("PRAGMA table_info(versions)")
      .toArray()
      .map((r) => r.name);
    if (!cols.includes("sqlite_bytes")) {
      this.sql.exec("ALTER TABLE versions ADD COLUMN sqlite_bytes INTEGER NOT NULL DEFAULT 0");
      // R2 導入前の版は全て SQLite 居住だったので size_bytes を backfill する。
      this.sql.exec("UPDATE versions SET sqlite_bytes = size_bytes");
    }
    if (!cols.includes("r2_bytes")) {
      this.sql.exec("ALTER TABLE versions ADD COLUMN r2_bytes INTEGER NOT NULL DEFAULT 0");
    }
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
    // ライブ更新の WebSocket (親ページが latest 変化を push で受ける)。polling より
    // request が圧倒的に少なく即時。Hibernatable WS なのでアイドル中は課金されない。
    if (rest === "ws" && req.headers.get("Upgrade") === "websocket") {
      return this.handleWs();
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      return text("method not allowed", 405);
    }

    // この request が「配信オリジン」(PREVIEW_ORIGIN のホスト) に来ているか。
    // 配信ホストなら module を動かすため CSP sandbox を外す (隔離は別オリジンで担保)。
    // control / custom domain (= 親ページと同一オリジン) なら CSP sandbox を残す。
    const onDelivery = this.isDeliveryHost(url);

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
      // 既存 session でも閲覧時に掃除 alarm を仕込み直す (TTL を効かせ続ける)。
      await this.ensureAlarm();
      return this.serve(latest, stripPrefix(rest, "latest"), false, onDelivery);
    }
    // それ以外: 先頭セグメント = hash, 残り = サブパス。
    const slash = rest.indexOf("/");
    const hash = slash < 0 ? rest : rest.slice(0, slash);
    const sub = slash < 0 ? "" : rest.slice(slash + 1);
    return this.serve(hash, sub, true, onDelivery);
  }

  /** request の host が PREVIEW_ORIGIN (配信オリジン) のホストと一致するか。 */
  private isDeliveryHost(url: URL): boolean {
    const po = this.env.PREVIEW_ORIGIN;
    if (!po || po === "") return false;
    try {
      return new URL(po).host === url.host;
    } catch {
      return false;
    }
  }

  /** 配信オリジンの base URL (PREVIEW_ORIGIN 優先、無ければ request 元)。 */
  private deliveryBase(req: Request): string {
    const po = this.env.PREVIEW_ORIGIN;
    if (po && po !== "") return po.replace(/\/+$/, "");
    return new URL(req.url).origin;
  }

  // ─── ライブ更新 WebSocket (Hibernatable) ───────────────────────────────────

  /** WS upgrade を受け、接続直後に現在の latest を 1 回送る (client の基準値)。 */
  private async handleWs(): Promise<Response> {
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server); // hibernation 管理下に置く
    const latest = this.getLatest();
    if (latest) server.send(JSON.stringify({ type: "latest", hash: latest }));
    await this.ensureAlarm(); // 閲覧中も TTL を効かせる
    return new Response(null, { status: 101, webSocket: client });
  }

  /** 接続中の全 WS に push する。 */
  private broadcast(payload: unknown): void {
    const msg = JSON.stringify(payload);
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(msg);
      } catch {
        /* 切断済みは無視 */
      }
    }
  }

  // hibernation API: 受信はしない (push 専用) が、lifecycle handler は定義しておく。
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") {
      try {
        ws.send("pong");
      } catch {
        /* noop */
      }
    }
  }
  async webSocketClose(): Promise<void> {
    /* per-socket state は持たないので掃除不要 */
  }
  async webSocketError(): Promise<void> {
    /* noop */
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
      await this.ensureAlarm();
      this.broadcast({ type: "latest", hash });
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

    // 展開した各エントリを SQLite / R2 に振り分ける (R2 binding が無ければ全て SQLite)。
    const policy: OffloadPolicy = {
      offloadImages: th.offloadImages,
      offloadOverBytes: th.offloadOverBytes,
    };
    let sqliteBytes = 0;
    let r2Bytes = 0;

    // 受信 → 展開 → 保存を直列に。中途半端な版が見えないようにブロックする。
    await this.ctx.blockConcurrencyWhile(async () => {
      for (const f of res.files) {
        const key = `${hash}/${f.path}`;
        const dest = this.r2 ? routeBlob(f.contentType, f.bytes.length, policy) : "sqlite";
        if (dest === "r2" && this.r2) {
          await this.r2.put(key, f.bytes, f.contentType);
          r2Bytes += f.bytes.length;
        } else {
          await this.store.put(key, f.bytes, f.contentType);
          sqliteBytes += f.bytes.length;
        }
      }
      this.sql.exec(
        "INSERT INTO versions(hash, created_at, size_bytes, file_count, image_bytes, sqlite_bytes, r2_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)",
        hash,
        Date.now(),
        res.sizeBytes,
        res.fileCount,
        res.imageBytes,
        sqliteBytes,
        r2Bytes,
      );
      this.setLatest(hash);
    });
    await this.ensureAlarm();
    this.broadcast({ type: "latest", hash });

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

  private async serve(
    hash: string,
    sub: string,
    immutable: boolean,
    onDelivery: boolean,
  ): Promise<Response> {
    const path = sub === "" ? "index.html" : sub;
    const key = `${hash}/${path}`;
    // SQLite を先に引き、無ければ R2 にフォールバック (オフロードした画像等)。
    // テキスト/小物は SQLite hit で速く、R2 を引くのは miss した時だけ。
    const blob = (await this.store.get(key)) ?? (this.r2 ? await this.r2.get(key) : null);
    if (!blob) return text("not found", 404);

    const headers = new Headers({
      "Content-Type": blob.contentType,
      // 拡張子由来の MIME を信頼させ、ブラウザの sniff を止める。
      "X-Content-Type-Options": "nosniff",
      // 配信オリジンは認証 cookie / 秘密 binding を一切持たない (Issue #1)。
      "Cache-Control": immutable
        ? "public, max-age=31536000, immutable" // 不変 URL は積極キャッシュ
        : "no-store", // latest は stale させない
    });
    if (!onDelivery) {
      // control / custom domain (親ページと同一オリジン) で直接開かれた場合の多層防御:
      // 応答自体を opaque origin 化して、配信オリジンの cookie/storage に触れさせない。
      // `allow-scripts` のみ (allow-same-origin なし)。source 制限は置かない
      // (default-src 等は opaque origin 下で相対アセットまで弾くため)。
      //
      // 配信オリジン (PREVIEW_ORIGIN のホスト) では CSP sandbox を付けない: opaque
      // origin だと `<script type="module">` が読み込めず現代フレームワークが
      // hydration しないため。隔離は「親と別オリジンである事」で担保し、iframe は
      // allow-scripts allow-same-origin で開く (cross-origin なら sandbox 破り不可)。
      headers.set("Content-Security-Policy", "sandbox allow-scripts");
    }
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
      sqlite_bytes: v.sqlite_bytes,
      r2_bytes: v.r2_bytes,
    }));
    const evald = evaluateStats(metas, th);
    return json({
      session: this.session,
      latest: this.getLatest(),
      ttl_seconds: th.ttlSeconds,
      versions: metas,
      thresholds: th,
      ...evald,
    });
  }

  // ─── TTL 掃除 (Issue #1「掃除 / TTL」) ─────────────────────────────────────
  // 最後の publish から ttlSeconds 経過したら版を消す。版は created_at 昇順に
  // 期限切れになるので、alarm で期限切れ分をまとめて削除し、残りがあれば次の
  // 期限に再スケジュールする。全部消えたら session は空 (404) になる。

  private ttlMs(): number {
    return thresholds(this.env).ttlSeconds * 1000;
  }

  /** 掃除 alarm が未設定なら、現時点 + TTL に設定する。 */
  private async ensureAlarm(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + this.ttlMs());
    }
  }

  /** DO alarm: 期限切れの版を掃除し、残があれば次の期限に再スケジュール。 */
  async alarm(): Promise<void> {
    const now = Date.now();
    // R2 オフロード分も版ごと消すため、SQLite を消す前に期限切れ hash を控える。
    const expiring = this.r2
      ? this.sql
          .exec<{ hash: string }>("SELECT hash FROM versions WHERE created_at < ?", now - this.ttlMs())
          .toArray()
      : [];
    this.pruneExpired(now);
    if (this.r2) {
      for (const { hash } of expiring) {
        await this.r2.deletePrefix(`${hash}/`);
      }
    }
    const rem = this.sql
      .exec<{ m: number | null }>("SELECT MIN(created_at) AS m FROM versions")
      .toArray();
    const minCreated = rem[0]?.m;
    if (minCreated != null) {
      await this.ctx.storage.setAlarm(minCreated + this.ttlMs());
    } else {
      // 全版が期限切れで消えた → 閲覧中の WS に通知。
      this.broadcast({ type: "gone" });
    }
  }

  /** created_at < (now - TTL) の版とその blob を削除し、latest を補正する。返り値=削除数。 */
  pruneExpired(nowMs: number): number {
    const cutoff = nowMs - this.ttlMs();
    const expired = this.sql
      .exec<{ hash: string }>("SELECT hash FROM versions WHERE created_at < ?", cutoff)
      .toArray();
    for (const { hash } of expired) {
      // key プレフィックス `${hash}/` を範囲削除する。workerd の DO SQLite は LIKE の
      // パターン長制限が小さく 64 桁 hash + `/%` が "pattern too complex" になるため、
      // LIKE ではなく範囲比較を使う ('/' = 0x2F の次の文字が '0' = 0x30)。
      this.sql.exec("DELETE FROM blobs WHERE key >= ? AND key < ?", `${hash}/`, `${hash}0`);
      this.sql.exec("DELETE FROM versions WHERE hash = ?", hash);
    }
    // latest が消えていたら、残りの最新版に張り替える (無ければ latest を消す)。
    const latest = this.getLatest();
    if (latest && expired.some((e) => e.hash === latest)) {
      const newest = this.sql
        .exec<{ hash: string }>("SELECT hash FROM versions ORDER BY created_at DESC LIMIT 1")
        .toArray();
      if (newest.length > 0) this.setLatest(newest[0].hash);
      else this.sql.exec("DELETE FROM meta WHERE key = 'latest'");
    }
    return expired.length;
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

  /** DO SQLite に居住する合計 byte 数。over_limit / soft-limit は DO 圧迫 = これで測る。 */
  private sessionTotal(): number {
    const rows = this.sql
      .exec<{ total: number | null }>("SELECT SUM(sqlite_bytes) AS total FROM versions")
      .toArray();
    return rows[0]?.total ?? 0;
  }

  private previewUrl(req: Request, hash: string): string {
    return `${this.deliveryBase(req)}/p/${this.session}/${hash}/`;
  }

  private latestUrl(req: Request): string {
    return `${this.deliveryBase(req)}/p/${this.session}/latest/`;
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
