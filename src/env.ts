/**
 * Worker / DO の binding と、メトリクス駆動の閾値。
 *
 * 閾値は wrangler.toml の [vars] で渡し、ここで数値化する。ハードコードしない
 * (Issue #1「閾値はハードコードせず設定可能に」)。
 */
export interface Env {
  PREVIEW_DO: DurableObjectNamespace;

  // 画像/閾値超えエントリのオフロード先 (Issue #10)。binding 未設定なら R2 オフロードは
  // 無効で全エントリが DO SQLite に入る (= 従来挙動。閾値到達まで R2 を生やさず defer 可)。
  PREVIEW_R2?: R2Bucket;

  // ─── 閾値 (文字列 vars。未設定なら下の default) ───
  MAX_TAR_BYTES?: string;
  SESSION_SOFT_LIMIT_BYTES?: string;
  MAX_VERSIONS?: string;
  IMAGE_RATIO_WARN?: string;
  VERSION_TTL_SECONDS?: string;

  // ─── R2 オフロード振り分け (Issue #10) ───
  // image/* を R2 へ流すか ("true"/"false"、既定 true)。PREVIEW_R2 未設定時は無視。
  R2_OFFLOAD_IMAGES?: string;
  // この byte 数以上のエントリを R2 へ流す (0/空 = 無効)。
  R2_OFFLOAD_OVER_BYTES?: string;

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
  /** `image/*` を R2 へオフロードするか (PREVIEW_R2 設定時のみ有効)。 */
  offloadImages: boolean;
  /** この byte 数以上のエントリを R2 へオフロードする (0 = 無効)。 */
  offloadOverBytes: number;
}

const DEFAULTS: Thresholds = {
  maxTarBytes: 25 * 1024 * 1024,
  sessionSoftLimitBytes: 50 * 1024 * 1024,
  maxVersions: 20,
  imageRatioWarn: 0.5,
  ttlSeconds: 600, // 10 分
  offloadImages: true,
  offloadOverBytes: 0,
};

function num(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// 0 を許容する数値 (閾値 0 = 無効を表現できるよう num と分ける)。
function numZero(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function bool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  return raw === "true" || raw === "1";
}

export function thresholds(env: Env): Thresholds {
  return {
    maxTarBytes: num(env.MAX_TAR_BYTES, DEFAULTS.maxTarBytes),
    sessionSoftLimitBytes: num(env.SESSION_SOFT_LIMIT_BYTES, DEFAULTS.sessionSoftLimitBytes),
    maxVersions: num(env.MAX_VERSIONS, DEFAULTS.maxVersions),
    imageRatioWarn: num(env.IMAGE_RATIO_WARN, DEFAULTS.imageRatioWarn),
    ttlSeconds: num(env.VERSION_TTL_SECONDS, DEFAULTS.ttlSeconds),
    offloadImages: bool(env.R2_OFFLOAD_IMAGES, DEFAULTS.offloadImages),
    offloadOverBytes: numZero(env.R2_OFFLOAD_OVER_BYTES, DEFAULTS.offloadOverBytes),
  };
}
