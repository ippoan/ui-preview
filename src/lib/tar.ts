/**
 * 最小 tar リーダ。CCoW 側で `tar -czf` した成果物 (html/css/js/画像) を
 * DO 内で展開するために使う。
 *
 * Workers は `DecompressionStream("gzip")` を標準で持つので body をそれに通して
 * tar バイトを得る。プレビュー成果物は低 MB 想定 (multi-GB は扱わない)。
 *
 * パーサは typeflag を保持して返す — symlink / device 等の特殊エントリの「拒否」を
 * 呼び出し側 (extract) で判定させるため (Issue #1「展開ガード3点: symlink・特殊
 * エントリ拒否」)。GNU long-name (`L`) だけはここで解決する。
 */
export interface TarEntry {
  name: string;
  /** USTAR typeflag。'0'/'\0'/'' = 通常ファイル, '5' = ディレクトリ, '2' = symlink 等。 */
  typeflag: string;
  bytes: Uint8Array;
}

const BLOCK = 512;

function readCString(buf: Uint8Array, off: number, max: number): string {
  let end = off;
  const limit = off + max;
  while (end < limit && buf[end] !== 0) end++;
  return new TextDecoder("utf-8").decode(buf.subarray(off, end));
}

function isAllZero(buf: Uint8Array, off: number, len: number): boolean {
  for (let i = 0; i < len; i++) if (buf[off + i] !== 0) return false;
  return true;
}

/** gzip 解凍 + tar パース。 */
export async function parseTarGz(body: ReadableStream<Uint8Array>): Promise<TarEntry[]> {
  const decompressed = body.pipeThrough(new DecompressionStream("gzip"));
  const ab = await new Response(decompressed).arrayBuffer();
  return parseTar(new Uint8Array(ab));
}

/** バイト列から直接 (テスト用に gzip なしの tar も読めるよう公開)。 */
export function parseTar(data: Uint8Array): TarEntry[] {
  const entries: TarEntry[] = [];
  let off = 0;
  let pendingLongName: string | null = null;

  while (off + BLOCK <= data.length) {
    // 終端マーカは zero block 2 連だが、小さい tar では 1 block 欠けることもある
    // ので 1 つの zero block を EOF とみなす。
    if (isAllZero(data, off, BLOCK)) break;

    const sizeStr = readCString(data, off + 124, 12).trim();
    const size = sizeStr === "" ? 0 : Number.parseInt(sizeStr, 8);
    if (!Number.isFinite(size) || size < 0) {
      throw new Error(`tar_bad_size:${sizeStr}`);
    }
    const typeflag = String.fromCharCode(data[off + 156] || 0);
    let name = readCString(data, off, 100);
    // ustar prefix (offset 345, 155 B) があれば name と連結する。
    const prefix = readCString(data, off + 345, 155);
    if (prefix.length > 0) name = `${prefix}/${name}`;

    off += BLOCK;
    const dataPadded = Math.ceil(size / BLOCK) * BLOCK;

    if (typeflag === "L") {
      // GNU long name: data block 自体が次エントリの名前 (NUL 終端)。
      const raw = data.subarray(off, off + size);
      let end = raw.length;
      while (end > 0 && raw[end - 1] === 0) end--;
      pendingLongName = new TextDecoder("utf-8").decode(raw.subarray(0, end));
      off += dataPadded;
      continue;
    }

    const effectiveName = pendingLongName ?? name;
    pendingLongName = null;

    // data block をコピーして返す (呼び出し側が data の寿命を越えて持てるように)。
    const slice = data.subarray(off, off + size);
    const copy = new Uint8Array(slice.length);
    copy.set(slice);
    entries.push({ name: effectiveName, typeflag, bytes: copy });

    off += dataPadded;
  }
  return entries;
}
