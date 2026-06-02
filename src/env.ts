/**
 * Worker / DO の binding と、メトリクス駆動の閾値。
 *
 * 閾値は wrangler.toml の [vars] で渡し、ここで数値化する。ハードコードしない
 * (Issue #1「閾値はハードコードせず設定可能に」)。
 */
export interface Env {
  PREVIEW_DO: DurableObjectNamespace;

  // ─── 閾値 (文字列 vars。未設定なら下の default) ───
  MAX_TAR_BYTES?: string;
  SESSION_SOFT_LIMIT_BYTES?: string;
  MAX_VERSIONS?: string;
  IMAGE_RATIO_WARN?: string;
  VERSION_TTL_SECONDS?: string;

  // 親ページ (iframe デモ) が preview を読み込むオリジン。空 = 同一オリジン。
  PREVIEW_ORIGIN?: string;
}

export interface Thresholds {
  /** DO 直 PUT 1 本あたりの tar.gz 上限 (bytes)。 */
  maxTarBytes: number;
  /** session 合計サイズのソフト上限 (bytes)。 */
  sessionSoftLimitBytes: number;
  /** 保持版数のソフト上限。 */
  maxVersions: number;
  /** 画像バイト比率の警告閾値 (0..1)。 */
  imageRatioWarn: number;
  /** 版の TTL (秒)。最後の publish からこの秒数経過した版を alarm で削除する。 */
  ttlSeconds: number;
}

const DEFAULTS: Thresholds = {
  maxTarBytes: 25 * 1024 * 1024,
  sessionSoftLimitBytes: 50 * 1024 * 1024,
  maxVersions: 20,
  imageRatioWarn: 0.5,
  ttlSeconds: 600, // 10 分
};

function num(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function thresholds(env: Env): Thresholds {
  return {
    maxTarBytes: num(env.MAX_TAR_BYTES, DEFAULTS.maxTarBytes),
    sessionSoftLimitBytes: num(env.SESSION_SOFT_LIMIT_BYTES, DEFAULTS.sessionSoftLimitBytes),
    maxVersions: num(env.MAX_VERSIONS, DEFAULTS.maxVersions),
    imageRatioWarn: num(env.IMAGE_RATIO_WARN, DEFAULTS.imageRatioWarn),
    ttlSeconds: num(env.VERSION_TTL_SECONDS, DEFAULTS.ttlSeconds),
  };
}
