# ui-preview

> **2026-12-26 に公開を止めた。** 下の URL はどれも届かない。`/mcp` と `PUT /p/*` に認証が無かったため。戻すときは先に認証を付ける。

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

DO が版ごとに `size_bytes` / `file_count` / `created_at` / `image_bytes` と、保存先別の
`sqlite_bytes` / `r2_bytes` を持ち、`stats` が生値 + 評価結果
(`status: ok|warn|critical` と `suggestions[]`) を返す (`src/lib/metrics.ts`)。
閾値は wrangler.toml の `[vars]` で設定可能:

| var | 既定 | 超過時の suggestion |
|---|---|---|
| `MAX_TAR_BYTES` | 25 MiB | (PUT を 413 で拒否) |
| `SESSION_SOFT_LIMIT_BYTES` | 50 MiB | `session_over_limit` (古い版を掃除 / 画像を R2 へ) |
| `IMAGE_RATIO_WARN` | 0.5 | `image_offload` (画像を R2 へ。R2 未設定時のみ) |
| `MAX_VERSIONS` | 20 | `prune_versions` (latest 以外を TTL 削除) |

`session_over_limit` (DO SQLite 圧迫) は **`sqlite_bytes` 合計**で判定する。画像を R2 へ
オフロードした分は DO storage を食わないので、`R2BlobStore` を有効化すれば soft-limit を
回避できる (下記「保存層の差し替え」)。

## MCP ツール

`POST /mcp` で MCP を提供する。`@ippoan/mcp-cf-workers` の `createWorkerMcpV2`
(MCP 2026-07-28 / SDK v2。legacy 2025 クライアントも同一エンドポイントで serve) を
使用 (`src/mcp/server.ts`)。実ロジックは `src/mcp/tools.ts`。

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

`BlobStore` 抽象 (`src/lib/blob-store.ts`) に `SqliteBlobStore` (DO の SQLite storage
直書き) と `R2BlobStore` (R2 バケット) の 2 実装がある。展開時に `routeBlob()` が
エントリ単位で振り分ける (テキスト系=SQLite / `image/*` or size 閾値超え=R2)。配信は
SQLite を先に引き、miss したら R2 にフォールバックするので URL 体系は変わらない。

R2 オフロードは **`PREVIEW_R2` binding がある時だけ**作動する (Issue #10)。DO SQLite が
画像で上限に近づく (`get_preview_stats` の `status=critical` / `session_over_limit`) まで
は defer してよく、その間は binding 無し = 全エントリ SQLite の従来挙動になる。

有効化手順:

```sh
npx wrangler r2 bucket create ui-preview-blobs   # 1. バケット作成
# 2. wrangler.toml の [[r2_buckets]] (PREVIEW_R2) のコメントを外す
npx wrangler deploy                               # 3. deploy
```

振り分けは vars で調整する:

| var | 既定 | 意味 |
|---|---|---|
| `R2_OFFLOAD_IMAGES` | `true` | `image/*` を R2 へ流す |
| `R2_OFFLOAD_OVER_BYTES` | `0` | この byte 数以上を R2 へ (0 = size 閾値無効) |

期限切れ版の R2 オブジェクトは TTL 掃除 (DO alarm) が `${hash}/` プレフィックスごと
削除する。テストは `vitest.config.ts` の miniflare `r2Buckets` が in-memory バケットを
供給して R2 経路を踏む。

## デプロイ先 / オリジン

| 面 | オリジン |
|---|---|
| control (親ページ / `PUT /p/*` / `/mcp` / `/stats`) | `https://ui-preview.ippoan.org` |
| **プレビュー配信** | `https://ui-preview.m-tama-ramu.workers.dev` (`PREVIEW_ORIGIN`) |

MCP は `https://ui-preview.ippoan.org/mcp`。`create_preview` / `PUT` の応答が返す
`preview_url` / `latest_url` は **配信オリジン (workers.dev)** を指す。

### オリジン分離について (なぜ別オリジンか)

現代フレームワーク (Nuxt / Vite / React 等) は `<script type="module">` を吐く。
module は読み込み時に origin を使うため、`sandbox` (allow-same-origin なし =
opaque origin) の iframe では同一ホストの module すら cross-origin 扱いで
**ブロックされ hydration しない**。

そこで **配信を control とは別オリジンに分ける**:

- 配信は `ui-preview.m-tama-ramu.workers.dev` (`workers.dev` は public suffix なので
  `ippoan.org` とは別の登録ドメイン = 別オリジン。追加証明書も不要)。
- 配信ホストの応答は **CSP sandbox を付けない** (`src/do/preview-do.ts` が Host で
  判定) → module が動く。
- 親ページの iframe は配信オリジンが親とクロスオリジンなら
  `sandbox="allow-scripts allow-same-origin"` で開く。iframe は自分の real origin を
  持つので module が動き、別オリジンゆえ親 DOM / cookie には届かない
  (`allow-scripts`+`allow-same-origin` が危険なのは *同一オリジン* の時だけ)。

control 面 (`ui-preview.ippoan.org`) で `/p/*` を直接開いた場合は、親と同一オリジン
なので多層防御として CSP `sandbox allow-scripts` (opaque origin) を残す。

> **より強い per-session 分離**が要るなら `{session}.ui-preview.ippoan.org` 等の
> per-session サブドメインにする手もあるが、`*.ui-preview.ippoan.org` (2 段) は
> Universal SSL の対象外で **Advanced Certificate (ACM) か Cloudflare for SaaS** が
> 要る。現状は workers.dev 別オリジンで「control からの分離」を満たす方式を採る。

### Nuxt / SPA フレームワークの注意 (deep path)

配信は `…/p/{session}/latest/` という **deep path** 配下。Nuxt/Vite 既定の
**絶対パス asset** (`/_nuxt/…`) は配信オリジンの root を指して 404 になる。静的生成時に
base をその配信パスに合わせること:

```sh
# session を先に発行 (create_preview か空 PUT) してから
NUXT_APP_BASE_URL="/p/$SESSION/latest/" npx nuxi generate
# → asset 参照が /p/$SESSION/latest/_nuxt/… になり解決する
```

(Nuxt は `app.baseURL: './'` のような相対 base を `/` に正規化するため不可。)
SSR (`.output/server`) は静的でないので非対応 — `nuxi generate` (SSG/SPA) を使う。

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
- [x] (後続) 掃除・TTL (DO alarm)
- [x] (後続) R2BlobStore (画像オフロード、Issue #10。binding 有効化までは defer)
- [ ] (後続) E2E・visual regression (別 repo / 別フェーズ、Issue #11 で out-of-scope 確定)
