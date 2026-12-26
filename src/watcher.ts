/** 自動電源オフの見張り。5分ごとに判定する。 */

import { idleGraceMinutes, nextGapMinutes, type Reservation } from "./config.ts";
import { countViewerConnections, getDenpaHealth, getNextReservation } from "./denpa.ts";
import { readSettings } from "./settings.ts";
import { isDenpaUpdateRunning } from "./denpa-update.ts";
import {
  armWakeAlarm,
  clearWakeState,
  poweroffHost,
  readWakeState,
  wasWokenByRtc,
  writeWakeState,
} from "./power.ts";

/**
 * 自動電源オフしてよいかの判定材料を集める。
 * 条件: RTC起動の回である / 録画・エンコード中でない / 視聴接続がない /
 * 次の予約まで十分に間がある。分からないものは「落とさない」側に倒す。
 */
export async function checkIdleForPoweroff(): Promise<{
  canPoweroff: boolean;
  reasons: string[];
  nextReservation: Reservation | null;
}> {
  const reasons: string[] = [];
  const state = readWakeState();
  if (!wasWokenByRtc(state)) {
    reasons.push("RTCで起きた回ではないので自動電源オフしない");
  }
  if (await isDenpaUpdateRunning()) {
    reasons.push("denpaを更新中");
  }
  const health = await getDenpaHealth();
  if (health === null) {
    reasons.push("denpaに繋がらず録画・エンコード中か分からない");
  } else {
    if (health.recording > 0) reasons.push(`録画中 (${health.recording}件)`);
    if (health.encoding > 0) reasons.push(`エンコード中 (${health.encoding}件)`);
  }
  // 設定で無視する場合は、視聴接続があっても自動電源オフを止めない。
  if (!readSettings().ignoreViewersForPoweroff) {
    const viewers = countViewerConnections();
    if (viewers === null) {
      reasons.push("視聴接続を確認できない");
    } else if (viewers > 0) {
      reasons.push(`視聴接続がある (${viewers}件)`);
    }
  }
  // 録画中など既に電源オフできない理由がある間は、次の予約の検索を省く。
  // 予約検索は最大で数十回のAPI呼び出しになるため、録画中の無駄を減らす。
  if (reasons.length > 0) {
    return { canPoweroff: false, reasons, nextReservation: null };
  }
  const { reservation, denpaError } = await getNextReservation();
  if (denpaError !== null) {
    reasons.push("denpaに繋がらず次の予約が分からない");
  } else if (
    reservation !== null &&
    reservation.startAtMs - Date.now() < nextGapMinutes * 60 * 1000
  ) {
    reasons.push(`次の予約まで${nextGapMinutes}分未満`);
  }
  return { canPoweroff: reasons.length === 0, reasons, nextReservation: reservation };
}

/**
 * 見張りの1回分。5分ごとに呼ばれる。
 * 条件が揃ったら猶予の計測を始め、猶予を過ぎても揃っていたら
 * 次の起動予約を仕込んでから電源オフする。
 */
export async function runIdleWatcherOnce(): Promise<void> {
  const state = readWakeState();
  if (!wasWokenByRtc(state)) return;
  const { canPoweroff, reasons, nextReservation } = await checkIdleForPoweroff();
  if (!canPoweroff) {
    if (state !== null && state.idleSinceMs !== undefined) {
      delete state.idleSinceMs;
      writeWakeState(state);
    }
    console.log(`自動電源オフは見送り: ${reasons.join(" / ")}`);
    return;
  }
  const nowMs = Date.now();
  if (state !== null && state.idleSinceMs === undefined) {
    state.idleSinceMs = nowMs;
    writeWakeState(state);
    console.log(`自動電源オフの猶予を開始した (${idleGraceMinutes}分)`);
    return;
  }
  const idleSinceMs = state?.idleSinceMs ?? nowMs;
  if (nowMs - idleSinceMs < idleGraceMinutes * 60 * 1000) {
    console.log("自動電源オフの猶予中");
    return;
  }
  if (nextReservation !== null) {
    armWakeAlarm(nextReservation);
    poweroffHost("録画が終わり、次の起動予約を仕込んだ");
  } else {
    clearWakeState();
    poweroffHost("録画が終わり、次の予約もない");
  }
}
