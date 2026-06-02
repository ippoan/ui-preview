/**
 * メトリクス駆動の改善提案 (Issue #1「運用の肝」)。
 *
 * DO が版ごとに持つ生メトリクスを入力に、肥大判定と改善提案を構造化して返す。
 * 人間任せにせず status + suggestions[] を機械的に生成し、CCoW/Claude 側は
 * これをそのまま人間向け提案文に使える。閾値はハードコードしない。
 */
import type { Thresholds } from "../env";

export interface VersionMeta {
  hash: string;
  created_at: number;
  size_bytes: number;
  file_count: number;
  image_bytes: number;
}

export type Severity = "warn" | "critical";

export interface Suggestion {
  code: string;
  severity: Severity;
  message: string;
}

export interface StatsEval {
  total_bytes: number;
  version_count: number;
  image_bytes: number;
  image_ratio: number;
  status: "ok" | "warn" | "critical";
  suggestions: Suggestion[];
}

export function evaluateStats(versions: VersionMeta[], th: Thresholds): StatsEval {
  let total = 0;
  let imageBytes = 0;
  for (const v of versions) {
    total += v.size_bytes;
    imageBytes += v.image_bytes;
  }
  const count = versions.length;
  const imageRatio = total > 0 ? imageBytes / total : 0;

  const suggestions: Suggestion[] = [];

  // session 合計 > 上限 → 古い版を掃除。2 倍超で critical に昇格。
  if (total > th.sessionSoftLimitBytes) {
    const critical = total > th.sessionSoftLimitBytes * 2;
    suggestions.push({
      code: "session_over_limit",
      severity: critical ? "critical" : "warn",
      message: `session 合計 ${total} B が上限 ${th.sessionSoftLimitBytes} B を超過。古い版を掃除してください。`,
    });
  }

  // 画像バイト比率が高い → 画像を R2 へオフロード (BlobStore 差し替え)。
  if (imageBytes > 0 && imageRatio > th.imageRatioWarn) {
    suggestions.push({
      code: "image_offload",
      severity: "warn",
      message: `画像バイト比率 ${(imageRatio * 100).toFixed(0)}% が高い。画像を R2 へオフロード (BlobStore 差し替え) を検討してください。`,
    });
  }

  // 版数過多 → latest 以外を TTL 削除。2 倍超で critical。
  if (count > th.maxVersions) {
    const critical = count > th.maxVersions * 2;
    suggestions.push({
      code: "prune_versions",
      severity: critical ? "critical" : "warn",
      message: `版数 ${count} が上限 ${th.maxVersions} を超過。latest 以外を TTL 削除してください。`,
    });
  }

  let status: StatsEval["status"] = "ok";
  if (suggestions.some((s) => s.severity === "critical")) status = "critical";
  else if (suggestions.length > 0) status = "warn";

  return {
    total_bytes: total,
    version_count: count,
    image_bytes: imageBytes,
    image_ratio: imageRatio,
    status,
    suggestions,
  };
}
