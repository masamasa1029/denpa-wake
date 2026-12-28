/** 設定と型。環境変数の読み取りはここだけ。 */

export const listenPort = Number(process.env.PORT ?? "8317");
export const denpaBaseUrl = (process.env.DENPA_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
export const stateFilePath = process.env.DENPA_WAKE_STATE ?? "./state.json";
export const settingsFilePath = process.env.DENPA_WAKE_SETTINGS ?? "./settings.json";
export const dryRun = process.env.DRY_RUN !== "0";
export const useMockReservation = process.env.MOCK_RESERVATION === "1";
export const rtcTestEnabled = process.env.RTC_TEST === "1";
export const wakeLeadMinutes = Number(process.env.WAKE_LEAD_MINUTES ?? "10");
export const idleGraceMinutes = Number(process.env.IDLE_GRACE_MINUTES ?? "15");
export const nextGapMinutes = Number(process.env.NEXT_GAP_MINUTES ?? "70");
/**
 * denpa更新をホスト上で実行するユーザー名。denpaを入れたユーザー
 * (dockerグループに入っていること) を指定する。空なら更新機能は無効。
 */
export const denpaUpdateUser = (process.env.DENPA_UPDATE_USER ?? "").trim();
/** 更新実行ユーザーのホーム。既定は /home/<ユーザー名>。 */
/** system bus のソケット。試験時に差し替えられるよう環境変数で変えられる。 */
export const dbusSystemBusSocketPath =
  process.env.DENPA_WAKE_DBUS_SOCKET ?? "/run/dbus/system_bus_socket";
export const denpaUpdateHome =
  (process.env.DENPA_UPDATE_HOME ?? "").trim() ||
  (denpaUpdateUser !== "" ? `/home/${denpaUpdateUser}` : "");

/** 録画予約1件分。時刻はUNIXミリ秒。 */
export interface Reservation {
  programName: string;
  serviceName: string;
  startAtMs: number;
  endAtMs: number;
}

/** 起動予約を仕込んだときの記録。次回起動時にRTC起動か判定するために残す。 */
export interface WakeState {
  reservation: Reservation;
  wakeAtMs: number;
  /**
   * 実際にRTCアラームへ入れた時刻。起床まで23時間を超える場合は
   * 途中で一度起きて仕込み直すため、wakeAtMsより前になる。
   * 古い記録には無いので、その場合はwakeAtMsと同じ扱い。
   */
  alarmAtMs?: number;
  armedAtMs: number;
  dryRun: boolean;
  /** 自動電源オフ条件が揃い始めた時刻。猶予の計測用。 */
  idleSinceMs?: number;
}
