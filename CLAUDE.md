# CLAUDE.md

DO ベースの静的 UI プレビュー配信基盤 (tar.gz 直 PUT → 展開 → SQLite 保存 → 別オリジン配信)。

このリポジトリで Claude Code セッションを動かす時の作業ガイド。共通項は
[ippoan/claude-md](https://github.com/ippoan/claude-md) の `CLAUDE.md.template` に従う。

詳細 (アーキテクチャ・構成・gotcha) は `ui-preview-map` skill を参照。

## 設計上の制約

- **`src/lib/extract.ts` の展開ガード 3 点 (path traversal 拒否 / MIME 拒否 / 特殊エントリ拒否)
  を緩めない。** セキュリティ要件のため削除・省略禁止。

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

---

_共通項を直すときは [`ippoan/claude-md`](https://github.com/ippoan/claude-md) の
`CLAUDE.md.template` を更新して全 consumer repo に propagate すること。_
