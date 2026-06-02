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
