/**
 * テスト用 USTAR tar ライタ。展開ガード検証のため、symlink / 絶対パス /
 * `../` traversal など「悪性」エントリも意図的に作れるようにしてある。
 */
const BLOCK = 512;
const enc = new TextEncoder();

export interface WriteEntry {
  name: string;
  /** 通常ファイルは省略可。symlink なら "2" など。 */
  typeflag?: string;
  /** symlink/hardlink のリンク先 (任意)。 */
  linkname?: string;
  bytes?: Uint8Array;
}

function writeAscii(buf: Uint8Array, off: number, max: number, s: string): void {
  const b = enc.encode(s);
  buf.set(b.subarray(0, Math.min(b.length, max)), off);
}

function writeOctal(buf: Uint8Array, off: number, width: number, value: number): void {
  const s = value.toString(8).padStart(width - 1, "0");
  writeAscii(buf, off, width - 1, s);
  buf[off + width - 1] = 0;
}

function header(e: WriteEntry, size: number): Uint8Array {
  const h = new Uint8Array(BLOCK);
  writeAscii(h, 0, 100, e.name);
  writeOctal(h, 100, 8, 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, Math.floor(Date.now() / 1000));
  h[156] = (e.typeflag ?? "0").charCodeAt(0);
  if (e.linkname) writeAscii(h, 157, 100, e.linkname);
  writeAscii(h, 257, 6, "ustar\0");
  h[263] = 0x30;
  h[264] = 0x30;
  // checksum: 計算中はスペース埋め。
  for (let i = 148; i < 156; i++) h[i] = 0x20;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  writeAscii(h, 148, 6, sum.toString(8).padStart(6, "0"));
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

export function buildTar(entries: WriteEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const e of entries) {
    const body = e.bytes ?? new Uint8Array(0);
    const size = e.typeflag === "2" || e.typeflag === "5" ? 0 : body.length;
    parts.push(header(e, size));
    if (size > 0) {
      const padded = new Uint8Array(Math.ceil(size / BLOCK) * BLOCK);
      padded.set(body);
      parts.push(padded);
    }
  }
  parts.push(new Uint8Array(BLOCK * 2)); // 終端 zero block 2 連
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const cs = new Response(bytes).body!.pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(cs).arrayBuffer());
}

export async function buildTarGz(entries: WriteEntry[]): Promise<Uint8Array> {
  return gzip(buildTar(entries));
}

export function file(name: string, content: string): WriteEntry {
  return { name, bytes: enc.encode(content) };
}

/** バイナリ (画像など) エントリ。R2 オフロード振り分けの検証用。 */
export function bin(name: string, bytes: Uint8Array): WriteEntry {
  return { name, bytes };
}
