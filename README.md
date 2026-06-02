# ui-preview

DO ベースの静的 UI プレビュー配信基盤。CCoW / 手書きで生成した UI (tsx) を SSR して
できた静的成果物 (html/css/js) を、人間が **目視で確認** するためのプレビュー配信を
Cloudflare Durable Object (DO) 単体で完結させる。R2 / Workflow は初期は持たない。

> 設計の全体像と判断の経緯は [Issue #1](https://github.com/ippoan/ui-preview/issues/1) を参照。

## 全体フロー

```
CCoW(信頼境界) で tsx → SSR → 静的成果物(html/css/js)
   ↓ tar.gz 1本にまとめる
   ↓ DO へ直接 PUT (presigned/R2/Workflow なし)
   ↓ DO 内で展開(ガード付き) → SQLite storage に保存
   ↓ DO の fetch() が配信 (本体と別オリジン / 認証 cookie・秘密 binding なし)
   ↓ 親ページ: sandbox iframe (allow-scripts / allow-same-origin なし) で表示
```

## エンドポイント

| メソッド / パス | 役割 |
|---|---|
| `PUT /p/new` | 新規 session を採番して 1 版目を保存。`{ session, hash, size_bytes, file_count, over_limit, preview_url, latest_url }` を返す |
| `PUT /p/{session}` | 既存 session に新しい版を追加 |
| `GET /p/{session}/{hash}/...` | 不変 URL。content hash 単位の版を配信 (`immutable` cache) |
| `GET /p/{session}/latest/...` | 最新版を配信 (`no-store`。人間は開きっぱなしで reload) |
| `GET /p/{session}/stats` | 版メトリクス + `status` / `suggestions[]` |
| `POST /mcp` | MCP ツール (`create_preview` / `get_preview_stats`) |
| `GET /?session={id}` | sandbox iframe で latest を隔離表示する親ページ (デモ) |
| `GET /health` | ヘルスチェック |

- `session` = DO id (`PUT /p/new` がサーバ発行)。CCoW の session id には依存しない。
- `hash` = tar.gz 生バイトの SHA-256。同一 hash の再 PUT は冪等 (再展開せず latest だけ張り替え)。
- `session` はキャッシュキーにしない。不変 URL `/{hash}/` を積極キャッシュ、`/latest/` は
  `no-store` で stale 回避。

## 展開ガード3点

DO 内 (`src/lib/extract.ts`) で展開時に強制する:

1. **path traversal 除去** — `../` / 絶対パス / NUL / `\` を含むエントリを拒否 (422)
2. **Content-Type 再付与** — tar の値を信じず拡張子から MIME を引き直す (`src/lib/mime.ts`)
3. **symlink・特殊エントリ拒否** — 通常ファイル / ディレクトリ以外 (symlink/hardlink/device/fifo) を拒否

## メトリクス駆動の改善提案

DO が版ごとに `size_bytes` / `file_count` / `created_at` / `image_bytes` を持ち、
`stats` が生値 + 評価結果 (`status: ok|warn|critical` と `suggestions[]`) を返す
(`src/lib/metrics.ts`)。閾値は wrangler.toml の `[vars]` で設定可能:

| var | 既定 | 超過時の suggestion |
|---|---|---|
| `MAX_TAR_BYTES` | 25 MiB | (PUT を 413 で拒否) |
| `SESSION_SOFT_LIMIT_BYTES` | 50 MiB | `session_over_limit` (古い版を掃除) |
| `IMAGE_RATIO_WARN` | 0.5 | `image_offload` (画像を R2 へ) |
| `MAX_VERSIONS` | 20 | `prune_versions` (latest 以外を TTL 削除) |

## MCP ツール

`POST /mcp` で MCP (stateless Streamable HTTP) を提供する。`@ippoan/mcp-cf-workers`
の `createWorkerMcp` を使用 (`src/mcp/server.ts`)。実ロジックは `src/mcp/tools.ts`。

- `create_preview(session?)` — DO 直 PUT 先 (`upload_url`) と `session` を発行。
  `session` 省略で新規採番。返ってきた `upload_url` に tar.gz を直 PUT する
  (`curl -X PUT --data-binary @bundle.tar.gz <upload_url>`)。`hash` / `size_bytes` /
  `file_count` / `over_limit` / `preview_url` は **PUT の応答**が返す (tar 本体は
  MCP を経由させず token 浪費を避ける)。
- `get_preview_stats(session)` — 版メトリクス + `status` / `suggestions[]`。

> SDK (+ ajv) は workers-pool のテスト loader と相性が悪いため、`/mcp` transport は
> `index.ts` から到達時のみ遅延 import され、テストは `src/mcp/tools.ts` を実 DO
> 相手に直接検証する (ref-files-worker と同じ方針)。

## CCoW から publish する

`scripts/publish-preview.mjs` が「ビルド済み静的成果物 → tar.gz → DO 直 PUT →
preview_url」を担う (Issue #1 ⑥)。`tsx → SSR/ビルド` の部分は framework 依存なので
呼び出し側の責務。

```sh
# 1. CCoW (Node) で tsx を SSR / ビルドして静的成果物を ./dist に出す (例)
#    React なら renderToStaticMarkup、Nuxt/Vite なら通常の build 等。
node ssr-build.mjs            # → ./dist/index.html, ./dist/assets/*

# 2. tar.gz にして DO へ直 PUT し、preview_url (latest) を得る
UI_PREVIEW_BASE=https://ui-preview.ippoan.org \
  npm run publish-preview -- ./dist
# stdout に latest_url、stderr に session/hash/size を出す。
# 既存 session に新版を足すなら --session <id>。中身確認だけなら --dry-run。
```

人間はその `latest_url` を sandbox iframe (親ページ `/?session=<id>`) で開きっぱなしに
し、再 publish のたびにリロードして目視確認する。

## 保存層の差し替え

`BlobStore` 抽象 (`src/lib/blob-store.ts`) を最初から 1 枚噛ませてある。v1 は
`SqliteBlobStore` (DO の SQLite storage 直書き) のみ。後付けで `R2BlobStore` を足し、
展開時にエントリ単位で振り分ければ (テキスト系=SQLite / `image/*`=R2) 画像だけ R2 へ流せる。

## デプロイ先 / オリジン

custom domain `https://ui-preview.ippoan.org` で配信する (`wrangler.toml` の
`[[routes]]`。ref-files.ippoan.org と同じ ippoan.org ゾーン)。MCP は
`https://ui-preview.ippoan.org/mcp`。

### オリジン分離について

配信は本体と別オリジンにするのが設計意図 (cookie/storage 分離)。隔離は二層:

1. プレビュー配信応答に `Content-Security-Policy: sandbox allow-scripts` を付与
   (`src/do/preview-do.ts`) → 直接ナビゲーションでも opaque origin 化。
2. 親ページは `sandbox="allow-scripts"` (allow-same-origin なし) の iframe で読む。

`ippoan.org` サブドメインは public suffix ではないため `Domain=.ippoan.org`
cookie が *.ippoan.org 間で共有され得るが、上記 1 によりプレビュー内スクリプトは
opaque origin で cookie を一切セット/参照できない。より強い分離が要るなら独立した
登録ドメイン (別 registrable domain) か `workers.dev` (public suffix) に置く。

## 開発

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # vitest (workerd 上で DO 経由まで実行)
npm run dev         # wrangler dev
```

## ロードマップ (Issue #1 PR 分割)

- [x] ① repo 初期化 + DO 骨組み + 別オリジン疎通
- [x] ② DO 本体: 受信→展開→SQLite 保存→fetch 配信
- [x] ③ 展開ガード3点
- [x] (部分) ⑤ sandbox iframe 埋め込みデモ
- [x] ④ MCP ツール: `create_preview` / `get_preview_stats`
- [x] ⑥ CCoW 側ワークフロー配線 (tsx→SSR→tar→DO PUT→preview_url)
- [ ] (後続) R2BlobStore / 掃除・TTL / E2E・visual regression
