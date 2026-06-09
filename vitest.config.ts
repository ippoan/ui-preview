import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

/**
 * vitest を workerd 上 (@cloudflare/vitest-pool-workers) で動かす。
 * wrangler.toml をそのまま読ませて DO binding / migration / vars を共有し、
 * テスト用に閾値だけ小さい値で上書きする (status / suggestions の遷移を
 * 大きな tar を作らずに検証できるように)。
 */
export default defineWorkersConfig({
  test: {
    coverage: {
      // v8 coverage は vitest-pool-workers (workerd isolate) と相性が悪い。
      // istanbul はソースレベル instrument なので workerd 内まで通る。
      provider: "istanbul",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "./coverage",
      include: ["src/**/*.ts"],
      // src/env.ts は型/設定のみ。src/mcp/server.ts は MCP SDK 配線で、SDK が
      // ajv の JSON-module require で workers-pool loader を壊すため pool では
      // 踏めない (ロジックは src/mcp/tools.ts を直接テスト)。
      exclude: ["src/env.ts", "src/mcp/server.ts"],
    },
    poolOptions: {
      workers: {
        // SQLite-backed DO の per-test 隔離ストレージは sqlite-shm/wal の
        // stack-frame pop に失敗する既知問題があるため無効化する
        // (https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/#isolated-storage)。
        // 各テストは `PUT /p/new` で毎回ユニークな session (DO id) を採番するので、
        // テスト間で storage を共有しても干渉しない。
        isolatedStorage: false,
        wrangler: { configPath: "./wrangler.toml" },
        miniflare: {
          compatibilityDate: "2025-05-01",
          compatibilityFlags: ["nodejs_compat"],
          // R2 オフロード (Issue #10) を検証するため in-memory バケットを供給する。
          // wrangler.toml では [[r2_buckets]] を defer でコメントアウトしているので、
          // テスト側だけ binding を与えて R2 経路を踏ませる。
          r2Buckets: ["PREVIEW_R2"],
          // 閾値を小さくして suggestions / status を安く発火させる。
          bindings: {
            MAX_TAR_BYTES: "1048576",
            SESSION_SOFT_LIMIT_BYTES: "2048",
            MAX_VERSIONS: "2",
            IMAGE_RATIO_WARN: "0.5",
            // 別オリジン配信のテスト用に control (ui-preview.test) と異なる配信ホスト。
            PREVIEW_ORIGIN: "https://delivery.test",
            // 振り分け: image/* は R2 へ、それ以外は SQLite。size 閾値は無効 (0)。
            R2_OFFLOAD_IMAGES: "true",
            R2_OFFLOAD_OVER_BYTES: "0",
          },
        },
      },
    },
  },
});
