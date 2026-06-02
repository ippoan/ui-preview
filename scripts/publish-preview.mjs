#!/usr/bin/env node
/**
 * CCoW 側ワークフロー配線 (Issue #1 ⑥)。
 *
 * ビルド済みの静的成果物ディレクトリ (html/css/js) を tar.gz 1 本にまとめ、
 * ui-preview の Durable Object へ**直接 PUT** し、返ってきた preview_url を出す。
 *
 *   tsx → SSR/ビルド (← 呼び出し側の責務。framework 依存)
 *        → [このスクリプト] tar.gz → DO 直 PUT → preview_url
 *
 * tar 本体は MCP (JSON) を経由させず DO へ直 PUT する (= base64 で token を
 * 膨らませない、Issue #1 の設計原則)。session を省略すると DO が新規採番する。
 *
 * 使い方:
 *   node scripts/publish-preview.mjs <dir> [--base <url>] [--session <id>] [--dry-run]
 *
 *   <dir>              配信したい静的成果物のディレクトリ (index.html を含む)
 *   --base <url>       ui-preview worker の base URL (env UI_PREVIEW_BASE でも可)
 *   --session <id>     既存 session に新版を追加 (省略時は新規採番 = /p/new)
 *   --dry-run          tar.gz を作るだけで PUT しない (中身と size を確認)
 *
 * 例:
 *   UI_PREVIEW_BASE=https://ui-preview.example.workers.dev \
 *     node scripts/publish-preview.mjs ./dist
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parseArgs(argv) {
  const opts = { dir: undefined, base: process.env.UI_PREVIEW_BASE, session: "new", dryRun: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--base") opts.base = argv[++i];
    else if (a === "--session") opts.session = argv[++i];
    else if (a === "--dry-run") opts.dryRun = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else rest.push(a);
  }
  opts.dir = rest[0];
  return opts;
}

const USAGE =
  "Usage: node scripts/publish-preview.mjs <dir> [--base <url>] [--session <id>] [--dry-run]";

/** ディレクトリを tar.gz 化して bytes を返す。tar エントリ数も数えて返す。 */
export function bundleDir(dir) {
  const st = statSync(dir);
  if (!st.isDirectory()) throw new Error(`not a directory: ${dir}`);
  const work = mkdtempSync(join(tmpdir(), "ui-preview-"));
  const tarPath = join(work, "bundle.tar.gz");
  try {
    // `-C dir .` でディレクトリ内容をルートに置く (先頭 ./ は DO 側 extract が畳む)。
    execFileSync("tar", ["-czf", tarPath, "-C", dir, "."]);
    const bytes = readFileSync(tarPath);
    const list = execFileSync("tar", ["-tzf", tarPath], { encoding: "utf8" })
      .split("\n")
      .filter((l) => l && !l.endsWith("/")); // ディレクトリエントリを除く
    return { bytes, fileCount: list.length };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.dir) {
    console.log(USAGE);
    process.exit(opts.dir ? 0 : 1);
  }

  const { bytes, fileCount } = bundleDir(opts.dir);
  console.error(`bundled ${fileCount} file(s), ${bytes.length} bytes (gzip)`);

  if (opts.dryRun) {
    console.error("--dry-run: PUT をスキップしました");
    return;
  }

  if (!opts.base) {
    console.error("error: --base <url> か env UI_PREVIEW_BASE が必要です");
    process.exit(1);
  }
  const base = opts.base.replace(/\/+$/, "");
  const url = `${base}/p/${opts.session}`;

  const res = await fetch(url, {
    method: "PUT",
    headers: { "content-type": "application/gzip" },
    body: bytes,
  });
  const text = await res.text();
  if (!res.ok) {
    console.error(`upload failed: HTTP ${res.status}`);
    console.error(text);
    process.exit(1);
  }

  const body = JSON.parse(text);
  // 人間向けには preview を stdout に、ログは stderr に分けておく。
  console.error(
    `published: session=${body.session} hash=${body.hash} ` +
      `files=${body.file_count} size=${body.size_bytes}B over_limit=${body.over_limit}`,
  );
  console.log(body.latest_url ?? body.preview_url);
}

// 直接実行されたときだけ main を走らせる (bundleDir は import して使えるように)。
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e?.stack ?? String(e));
    process.exit(1);
  });
}
