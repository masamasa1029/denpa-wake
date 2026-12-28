/** RTCアラーム・電源オフ・起動予約の記録まわり。 */

import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import {
  dryRun,
  stateFilePath,
  wakeLeadMinutes,
  type Reservation,
  type WakeState,
} from "./config.ts";
import { formatJst } from "./page.ts";

/**
 * この機械が起動した時刻 (UNIXミリ秒) を /proc/stat の btime から読む。
 * コンテナ内でもホストの起動時刻が入っている。
 */
export function readBootTimeMs(): number | null {
  try {
    const procStat = readFileSync("/proc/stat", "utf8");
    const match = procStat.match(/^btime (\d+)$/m);
    return match ? Number(match[1]) * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * 保存済みの起動予約の記録を読む。無ければ null。
 */
export function readWakeState(): WakeState | null {
  try {
    if (!existsSync(stateFilePath)) return null;
    return JSON.parse(readFileSync(stateFilePath, "utf8")) as WakeState;
  } catch {
    return null;
  }
}

/** 起動予約の記録を保存する。 */
export function writeWakeState(state: WakeState): void {
  writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
}

/** 起動予約の記録を消す。 */
export function clearWakeState(): void {
  rmSync(stateFilePath, { force: true });
}

/**
 * 今回の起動がRTCアラームによるものかを判定する。
 * 起動時刻が起床予定の2分前から15分後までの間ならRTC起動とみなす。
 * 起床予定より前に手動で起こした回は、自動電源オフの対象にならない。
 */
export function wasWokenByRtc(state: WakeState | null): boolean {
  if (state === null) return false;
  const bootTimeMs = readBootTimeMs();
  if (bootTimeMs === null) return false;
  // 途中で起きる回もRTC起動として扱い、自動電源オフの連鎖で
  // 次のアラームを仕込み直せるようにする。
  const alarmAtMs = state.alarmAtMs ?? state.wakeAtMs;
  return (
    bootTimeMs >= alarmAtMs - 2 * 60 * 1000 &&
    bootTimeMs <= alarmAtMs + 15 * 60 * 1000
  );
}

/**
 * RTCアラームを仕込む。dry-run時は実行せず記録だけ。
 * 仕込んだあと /sys/class/rtc/rtc0/wakealarm を読み戻して照合する
 * (読めない環境では照合を省略する)。
 */
export function setRtcAlarm(wakeAtMs: number): void {
  const wakeAtSeconds = Math.floor(wakeAtMs / 1000);
  if (dryRun) {
    console.log(`[dry-run] rtcwake -m no -t ${wakeAtSeconds} を実行するはずだった`);
    return;
  }
  execFileSync("rtcwake", ["-m", "no", "-t", String(wakeAtSeconds)], {
    stdio: "pipe",
  });
  try {
    const readBack = Number(
      readFileSync("/sys/class/rtc/rtc0/wakealarm", "utf8").trim(),
    );
    // RTC側で1秒ずれることがあるため、2秒までの差は許す。
    if (Math.abs(readBack - wakeAtSeconds) > 2) {
      throw new Error(
        `RTCアラームの読み戻しが合わない (仕込み ${wakeAtSeconds} / 読み戻し ${readBack})`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("読み戻し")) throw error;
    console.log("wakealarm を読めなかったので照合は省略した");
  }
  console.log(`RTCアラームを仕込んだ: ${formatJst(wakeAtMs)} 起床予定`);
}

/**
 * 今RTCに有効なアラーム時刻 (UNIXミリ秒) を読む。
 * 解除されている・読めないときは null。
 * 記録 (state.json) だけでは、起動を挟んで解除されたことに気づけない。
 */
export function readRtcWakealarmMs(): number | null {
  try {
    const text = readFileSync("/sys/class/rtc/rtc0/wakealarm", "utf8").trim();
    if (text === "") return null;
    const seconds = Number(text);
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

/** RTCアラームを取り消す。dry-run時は記録だけ。 */
export function clearRtcAlarm(): void {
  if (dryRun) {
    console.log("[dry-run] rtcwake -m disable を実行するはずだった");
    return;
  }
  execFileSync("rtcwake", ["-m", "disable"], { stdio: "pipe" });
  console.log("RTCアラームを取り消した");
}

/**
 * ホストの電源を切る。コンテナ内からは、ホストのD-Bus経由で
 * systemd (logind) に電源オフを頼む。dry-run時は記録だけ。
 * 応答を返してから切れるよう、少し遅らせて実行する。
 * logReason はログに残す理由で、処理の分岐には使わない。
 */
export function poweroffHost(logReason: string): void {
  if (dryRun) {
    console.log(`[dry-run] 電源オフするはずだった (${logReason})`);
    return;
  }
  console.log(`電源オフする (${logReason})`);
  setTimeout(() => {
    execFile(
      "dbus-send",
      [
        "--system",
        "--print-reply",
        "--dest=org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager.PowerOff",
        "boolean:false",
      ],
      (error, stdout, stderr) => {
        if (error) {
          console.error(`電源オフに失敗した: ${stderr || error.message}`);
        }
      },
    );
  }, 3000);
}

/**
 * 起動予約を仕込む。記録を残してからRTCアラームを入れる。
 * 電源オフは呼び出し側が決める (手動ボタンは落とす、連鎖の仕込みも落とす)。
 */
export function armWakeAlarm(reservation: Reservation): WakeState {
  const wakeAtMs = reservation.startAtMs - wakeLeadMinutes * 60 * 1000;
  if (wakeAtMs <= Date.now() + 2 * 60 * 1000) {
    throw new Error("予約開始が近すぎて、起動予約を仕込む意味がない");
  }
  // RTCアラームは24時間より先だと1日ずれて効かない機種がある
  // (2026-12-28 athlon-pc実測: 47時間先に仕込んだら起きなかった)。
  // 起床まで23時間を超える場合は、23時間以内の刻みで途中に
  // 一度起きるアラームを入れ、その起動で仕込み直す。
  const nowMs = Date.now();
  const maxAlarmSpanMs = 23 * 60 * 60 * 1000;
  const segmentCount = Math.max(1, Math.ceil((wakeAtMs - nowMs) / maxAlarmSpanMs));
  const alarmAtMs = nowMs + Math.floor((wakeAtMs - nowMs) / segmentCount);
  const state: WakeState = {
    reservation,
    wakeAtMs,
    alarmAtMs,
    armedAtMs: nowMs,
    dryRun,
  };
  if (alarmAtMs < wakeAtMs) {
    console.log(
      `起床まで23時間を超えるため、まず ${formatJst(alarmAtMs)} に起きて仕込み直す`,
    );
  }
  setRtcAlarm(alarmAtMs);
  writeWakeState(state);
  return state;
}

/**
 * 起動時に、仕込み済みの起動予約がまだ先なら仕込み直す。
 * 仕込んだあとに手動で起動を挟むと、RTCアラームの起床有効化が
 * 解除されて時刻だけ残る機種がある (2026-12-29 athlon-pc実測)。
 * 起動のたびに仕込み直せば、そのあとどう電源を落としても起きる。
 */
export function rearmWakeAlarmOnStartup(): void {
  const state = readWakeState();
  if (state === null) return;
  if (state.wakeAtMs <= Date.now() + 2 * 60 * 1000) return;
  try {
    armWakeAlarm(state.reservation);
    console.log("起動時に起動予約を仕込み直した");
  } catch (error) {
    console.error(
      `起動時の仕込み直しに失敗した: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
