/**
 * 拡張子 → Content-Type。
 *
 * 展開ガードの一環: tar の typeflag や原本の Content-Type を信用せず、配信時に
 * 拡張子から MIME を再付与する (Issue #1「展開ガード3点: Content-Type 再付与」)。
 * 未知拡張子は `application/octet-stream` に倒す (= ブラウザが勝手に実行しない)。
 */
const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  wasm: "application/wasm",
};

export function mimeFor(path: string): string {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  const ext = path.slice(dot + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

export function isImage(contentType: string): boolean {
  return contentType.startsWith("image/");
}
