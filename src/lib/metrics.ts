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
  /** この版のうち DO SQLite に入っている byte 数 (Issue #10)。 */
  sqlite_bytes: number;
  /** この版のうち R2 にオフロードされた byte 数 (Issue #10)。 */
  r2_bytes: number;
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
  /** session 合計のうち DO SQLite に入っている byte 数。soft-limit 判定の基準。 */
  sqlite_bytes: number;
  /** session 合計のうち R2 にオフロードされた byte 数。 */
  r2_bytes: number;
  status: "ok" | "warn" | "critical";
  suggestions: Suggestion[];
}

export function evaluateStats(versions: VersionMeta[], th: Thresholds): StatsEval {
  let total = 0;
  let imageBytes = 0;
  let sqliteBytes = 0;
  let r2Bytes = 0;
  for (const v of versions) {
    total += v.size_bytes;
    imageBytes += v.image_bytes;
    sqliteBytes += v.sqlite_bytes;
    r2Bytes += v.r2_bytes;
  }
  const count = versions.length;
  const imageRatio = total > 0 ? imageBytes / total : 0;

  const suggestions: Suggestion[] = [];

  // DO SQLite に入っている合計が上限超過 → 古い版を掃除。2 倍超で critical に昇格。
  // R2 へオフロードした分は DO storage を食わないので soft-limit は sqlite_bytes で判定する
  // (R2 オフロードの主目的 = SQLite 上限回避なので、画像を R2 に逃がせばこの警告は出ない)。
  if (sqliteBytes > th.sessionSoftLimitBytes) {
    const critical = sqliteBytes > th.sessionSoftLimitBytes * 2;
    suggestions.push({
      code: "session_over_limit",
      severity: critical ? "critical" : "warn",
      message: `DO SQLite 合計 ${sqliteBytes} B が上限 ${th.sessionSoftLimitBytes} B を超過。古い版を掃除するか画像を R2 へオフロードしてください。`,
    });
  }

  // 画像バイト比率が高い かつ まだ R2 へ流れていない (r2_bytes==0) → R2 オフロードを促す。
  // 既に R2 へ流れている (PREVIEW_R2 設定 + 振り分け作動済み) なら催促しない。
  if (imageBytes > 0 && imageRatio > th.imageRatioWarn && r2Bytes === 0) {
    suggestions.push({
      code: "image_offload",
      severity: "warn",
      message: `画像バイト比率 ${(imageRatio * 100).toFixed(0)}% が高い。PREVIEW_R2 を設定して画像を R2 へオフロードしてください。`,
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
    sqlite_bytes: sqliteBytes,
    r2_bytes: r2Bytes,
    status,
    suggestions,
  };
}
