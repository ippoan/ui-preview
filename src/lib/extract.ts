/**
 * 展開ガード3点 (Issue #1 PR ③):
 *   1. path traversal 除去  — `../` / 絶対パス / NUL / `\` を含むエントリを拒否
 *   2. Content-Type 再付与   — 拡張子から MIME を引き直す (mime.ts)
 *   3. symlink・特殊エントリ拒否 — 通常ファイル / ディレクトリ以外は拒否
 *
 * 「skip して素通し」ではなく「拒否 (throw)」する。悪性 tar が prefix 外に
 * 書けないことをテストで明示的に保証するため。
 */
import type { TarEntry } from "./tar";
import { mimeFor, isImage } from "./mime";

export interface ExtractedFile {
  /** 正規化済みの相対パス (先頭スラッシュ無し、`..` 無し)。 */
  path: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface ExtractResult {
  files: ExtractedFile[];
  sizeBytes: number;
  fileCount: number;
  imageBytes: number;
}

export class ExtractError extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "ExtractError";
  }
}

// 拒否対象の typeflag → 理由。1=hardlink 2=symlink 3=chardev 4=blockdev 6=fifo
const REJECT_TYPEFLAGS: Record<string, string> = {
  "1": "hardlink",
  "2": "symlink",
  "3": "chardev",
  "4": "blockdev",
  "6": "fifo",
};

/** tar エントリ名を安全な相対パスに正規化する。危険なら ExtractError。 */
export function normalizeEntryPath(raw: string): string {
  if (raw.includes("\0")) throw new ExtractError("path_nul");
  if (raw.includes("\\")) throw new ExtractError("path_backslash");
  // 先頭の `./` を畳む。
  let p = raw;
  while (p.startsWith("./")) p = p.slice(2);
  if (p.startsWith("/")) throw new ExtractError("path_absolute");
  // 末尾スラッシュ (ディレクトリ表記) を落とす。
  p = p.replace(/\/+$/, "");
  if (p === "" || p === ".") throw new ExtractError("path_empty");
  const segs = p.split("/");
  for (const s of segs) {
    if (s === "" || s === "." || s === "..") throw new ExtractError("path_traversal");
  }
  return segs.join("/");
}

export function extract(entries: TarEntry[]): ExtractResult {
  const files: ExtractedFile[] = [];
  const byPath = new Map<string, number>(); // path → files index (後勝ち重複排除)
  let imageBytes = 0;

  for (const e of entries) {
    const tf = e.typeflag;
    if (tf === "5") continue; // ディレクトリ: ファイルごとに mkdir-p 相当で扱うので無視
    if (tf === "x" || tf === "g") continue; // pax メタデータ: 無視

    const reason = REJECT_TYPEFLAGS[tf];
    if (reason) throw new ExtractError(`reject_${reason}`);
    if (!(tf === "0" || tf === "\0" || tf === "")) {
      throw new ExtractError(`reject_typeflag_${tf.charCodeAt(0)}`);
    }

    const path = normalizeEntryPath(e.name);
    const contentType = mimeFor(path);
    const file: ExtractedFile = { path, contentType, bytes: e.bytes };

    const existing = byPath.get(path);
    if (existing !== undefined) {
      files[existing] = file; // 同一パスは後勝ち
    } else {
      byPath.set(path, files.length);
      files.push(file);
    }
  }

  let sizeBytes = 0;
  for (const f of files) {
    sizeBytes += f.bytes.length;
    if (isImage(f.contentType)) imageBytes += f.bytes.length;
  }

  return { files, sizeBytes, fileCount: files.length, imageBytes };
}
