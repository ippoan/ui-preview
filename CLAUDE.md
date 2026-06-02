# CLAUDE.md

DO ベースの静的 UI プレビュー配信基盤 (tar.gz 直 PUT → 展開 → SQLite 保存 → 別オリジン配信)。

このリポジトリで Claude Code セッションを動かす時の作業ガイド。共通項は
[ippoan/claude-md](https://github.com/ippoan/claude-md) の `CLAUDE.md.template` に従う。

## まず読むもの

- [`README.md`](./README.md) — エンドポイント / 展開ガード / メトリクス / 開発手順
- [Issue #1](https://github.com/ippoan/ui-preview/issues/1) — 設計の全体像・判断の経緯・PR 分割

## 構成

| path | 役割 |
|---|---|
| `src/index.ts` | Worker エントリ。session (=DO id) で振り分けて `PreviewDO` に委譲 + iframe デモ親ページ |
| `src/do/preview-do.ts` | `PreviewDO`。受信→展開→保存→配信→stats を直列・アトミックに |
| `src/lib/tar.ts` | 最小 tar リーダ (typeflag 保持) |
| `src/lib/extract.ts` | 展開ガード3点 (traversal/MIME/特殊エントリ拒否) |
| `src/lib/blob-store.ts` | `BlobStore` 抽象 + `SqliteBlobStore` (R2 差し替えポイント) |
| `src/lib/metrics.ts` | `evaluateStats` (status/suggestions[]) |
| `src/mcp/tools.ts` | MCP ツールの純粋ロジック (pool で実 DO テスト) |
| `src/mcp/server.ts` | `createWorkerMcp` 配線 (`/mcp` 到達時のみ遅延 import) |
| `src/env.ts` | binding + 閾値 (vars から数値化) |
| `scripts/publish-preview.mjs` | CCoW 側: 静的成果物 → tar.gz → DO 直 PUT → preview_url |

`@ippoan/mcp-cf-workers` は GitHub Packages 公開 (public でも npm read に token 要)。
CI は `npm_scope: '@ippoan'` で install。ローカルは PAT か clone の file: link。

## ビルド / テスト

PR を出す前に手元で green に:

```sh
npm run typecheck
npm test
```

CI (`.github/workflows/ci.yml`) は `main` への PR ごとに ci-workflows の
`frontend-ci.yml` (project_type: worker) で同じことを回す。

## GitHub 自動化 (重要)

- **`main` に直 push しない。** PR を作る。
- PR / commit は `Refs #N` を使う (`Closes/Fixes/Resolves` は禁止 — auto-close 防止)。
- `mcp__github__enable_pr_auto_merge` を reflex で呼ばない (user 明示指示時のみ)。
- PR 作成後は同じ turn で `mcp__github__subscribe_pr_activity` を呼び CI を watch する。

詳細は [`ippoan/claude-md`](https://github.com/ippoan/claude-md) の template を参照。

---

_共通項を直すときは [`ippoan/claude-md`](https://github.com/ippoan/claude-md) の
`CLAUDE.md.template` を更新して全 consumer repo に propagate すること。_
