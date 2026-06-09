/**
 * 保存層の差し替えポイント (Issue #1「保存層の差し替え設計」)。
 *
 * v1 は SqliteBlobStore (DO の SQLite storage 直書き) のみ。後付けで
 * R2BlobStore を足し、tar 展開時にエントリ単位で振り分ければ
 * (テキスト系=SQLite / image/* や閾値超え=R2)、画像だけ自然に R2 へ流れて
 * 他は DO のまま共存できる。その差し替えを最初から 1 枚噛ませておく。
 */
export interface BlobStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null>;
}

/** blob の保存先。stats で sqlite_bytes / r2_bytes に按分するための識別子。 */
export type BlobLocation = "sqlite" | "r2";

/** エントリ振り分けの方針 (Content-Type / size 閾値)。env から数値化して渡す。 */
export interface OffloadPolicy {
  /** `image/*` を R2 へ流す。 */
  offloadImages: boolean;
  /** この byte 数以上のエントリを R2 へ流す (0 = 無効)。 */
  offloadOverBytes: number;
}

/**
 * 1 エントリを SQLite と R2 のどちらに置くか決める純粋関数。
 *
 * R2 が無効 (binding 未設定) の呼び出し側は常に "sqlite" を使うので、ここは
 * 「R2 が使える前提での振り分け規則」だけを表す。image/* または閾値超えを R2 へ、
 * それ以外は SQLite に残す (テキスト/小物は DO 内に置いて配信を速く保つ)。
 */
export function routeBlob(contentType: string, size: number, policy: OffloadPolicy): BlobLocation {
  if (policy.offloadImages && contentType.startsWith("image/")) return "r2";
  if (policy.offloadOverBytes > 0 && size >= policy.offloadOverBytes) return "r2";
  return "sqlite";
}

/**
 * R2 バケットに置く BlobStore。key = `${hash}/${path}` (SqliteBlobStore と同じ key 空間)。
 *
 * DO SQLite の storage 上限を画像で食い潰さないためのオフロード先 (Issue #10)。
 * content-type は httpMetadata に持たせ、配信時に読み戻す (拡張子から再付与済みの
 * 値をそのまま使うので sniff は起きない)。
 */
export class R2BlobStore implements BlobStore {
  constructor(
    private readonly bucket: R2Bucket,
    private readonly prefix = "",
  ) {}

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    await this.bucket.put(this.prefix + key, bytes, { httpMetadata: { contentType } });
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const obj = await this.bucket.get(this.prefix + key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const contentType = obj.httpMetadata?.contentType ?? "application/octet-stream";
    return { bytes, contentType };
  }

  /** logical prefix (`${hash}/` 等) 配下の全オブジェクトを削除する (TTL 掃除で版ごと消す用)。 */
  async deletePrefix(logicalPrefix: string): Promise<void> {
    const full = this.prefix + logicalPrefix;
    let cursor: string | undefined;
    do {
      const listed = await this.bucket.list({ prefix: full, cursor });
      if (listed.objects.length > 0) {
        await this.bucket.delete(listed.objects.map((o) => o.key));
      }
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
}

/** DO の SQLite storage に直書きする BlobStore。key = `${hash}/${path}`。 */
export class SqliteBlobStore implements BlobStore {
  constructor(private readonly sql: SqlStorage) {}

  init(): void {
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS blobs(
        key TEXT PRIMARY KEY,
        content_type TEXT NOT NULL,
        body BLOB NOT NULL,
        size INTEGER NOT NULL
      );`,
    );
  }

  async put(key: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.sql.exec(
      "INSERT OR REPLACE INTO blobs(key, content_type, body, size) VALUES (?, ?, ?, ?)",
      key,
      contentType,
      bytes,
      bytes.length,
    );
  }

  async get(key: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
    const rows = this.sql
      .exec<{ content_type: string; body: ArrayBuffer }>(
        "SELECT content_type, body FROM blobs WHERE key = ?",
        key,
      )
      .toArray();
    if (rows.length === 0) return null;
    const row = rows[0];
    return { bytes: new Uint8Array(row.body), contentType: row.content_type };
  }
}
