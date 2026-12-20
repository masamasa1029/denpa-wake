/**
 * denpa-wake サーバー
 *
 * 用語ガイド:
 *   denpa        : テレビ録画サーバー (danything/denpa)。予約と録画を持つ。
 *   RTCアラーム  : マザーボードの時計に仕込む起動予約。電源オフ (S5) からでも
 *                  時刻になると電源が入る。Linuxでは rtcwake コマンドで仕込む。
 *   起動予約     : 次の録画予約の開始前にRTCアラームを仕込むこと。
 *   仮データ     : 画面確認用のサンプル予約。明示的に有効化したときだけ使う。
 *   dry-run      : 実際に電源操作をせず、やるはずだった内容だけ記録する方式。
 *                  既定はdry-runで、DRY_RUN=0 を明示したときだけ本番動作になる。
 *
 * できること:
 *   - denpaのAPIから次の録画予約を探してWeb画面に出す
 *   - ボタンで起動予約を仕込む。電源オフは別ボタン (dry-run時は記録だけ)
 *   - RTCで起きた回だけ、録画・エンコード・視聴が終わって次の予約まで
 *     間があるときに自動で電源オフする。次回分も仕込むので連鎖する。
 *     手動で起こした回は落とさない。
 *
 * 環境変数:
 *   PORT               : 待ち受けポート (既定 8317)
 *   DENPA_BASE_URL     : denpaのURL。認証の都合でLAN側IPが要ることがある
 *   DENPA_WAKE_STATE   : 状態ファイルの置き場 (既定 ./state.json)
 *   DRY_RUN            : 0のときだけ実際に電源操作する (既定はdry-run)
 *   MOCK_RESERVATION   : 1なら常に仮データを使う
 *   MOCK_START_MINUTES : 仮データの予約開始までの分数 (既定は明日の23:00)
 *   RTC_TEST           : 1ならRTCアラームの読み書き試験用APIを有効にする
 *   WAKE_LEAD_MINUTES  : 予約開始の何分前に起こすか (既定 10)
 *   IDLE_GRACE_MINUTES : 自動電源オフ前の猶予 (既定 15)
 *   NEXT_GAP_MINUTES   : 次の予約がこの分数未満なら落とさない (既定 70)
 */

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";

const listenPort = Number(process.env.PORT ?? "8317");
const denpaBaseUrl = (process.env.DENPA_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const stateFilePath = process.env.DENPA_WAKE_STATE ?? "./state.json";
const dryRun = process.env.DRY_RUN !== "0";
const useMockReservation = process.env.MOCK_RESERVATION === "1";
const rtcTestEnabled = process.env.RTC_TEST === "1";
const wakeLeadMinutes = Number(process.env.WAKE_LEAD_MINUTES ?? "10");
const idleGraceMinutes = Number(process.env.IDLE_GRACE_MINUTES ?? "15");
const nextGapMinutes = Number(process.env.NEXT_GAP_MINUTES ?? "70");

/** 録画予約1件分。時刻はUNIXミリ秒。 */
interface Reservation {
  programName: string;
  serviceName: string;
  startAtMs: number;
  endAtMs: number;
}

/** 起動予約を仕込んだときの記録。次回起動時にRTC起動か判定するために残す。 */
interface WakeState {
  reservation: Reservation;
  wakeAtMs: number;
  armedAtMs: number;
  dryRun: boolean;
  /** 自動電源オフ条件が揃い始めた時刻。猶予の計測用。 */
  idleSinceMs?: number;
}

/** denpaの番組表APIの応答のうち、ここで使う部分だけ。 */
interface DenpaProgramsResponse {
  services: Array<{
    name: string;
    programs: Array<{
      name: string;
      startAt: number;
      endAt: number;
      reservation: { state: string } | null;
    }>;
  }>;
}

/** denpaの状態API (/api/health) の応答のうち、ここで使う部分だけ。 */
interface DenpaHealth {
  ok: boolean;
  recording: number;
  encoding: number;
}

/**
 * denpaのAPIを1回呼んでJSONを返す。失敗したら例外を投げる。
 */
async function fetchDenpaJson(path: string): Promise<unknown> {
  const response = await fetch(`${denpaBaseUrl}${path}`, {
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    throw new Error(`denpa API ${path} が ${response.status} を返した`);
  }
  return response.json();
}

/**
 * 次の録画予約を探す。
 *
 * denpaの番組表APIは1回で24時間分までしか返さないので、
 * 地上波 (GR)・BS・CSを7日分、24時間ずつ区切って聞く。
 * 予約状態が scheduled (録る予定) のものだけを対象にする。
 * conflict (チューナー不足で録らない) や skipped (録画しない) は除く。
 */
async function findNextReservationFromDenpa(): Promise<Reservation | null> {
  const nowMs = Date.now();
  const oneDayMs = 24 * 60 * 60 * 1000;
  let earliest: Reservation | null = null;

  for (const broadcastType of ["GR", "BS", "CS"]) {
    for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
      const fromMs = nowMs + dayOffset * oneDayMs;
      const toMs = fromMs + oneDayMs;
      const data = (await fetchDenpaJson(
        `/api/programs?type=${broadcastType}&from=${fromMs}&to=${toMs}`,
      )) as DenpaProgramsResponse;
      for (const service of data.services) {
        for (const program of service.programs) {
          if (program.reservation?.state !== "scheduled") continue;
          if (program.startAt <= nowMs) continue;
          if (earliest === null || program.startAt < earliest.startAtMs) {
            earliest = {
              programName: program.name,
              serviceName: service.name,
              startAtMs: program.startAt,
              endAtMs: program.endAt,
            };
          }
        }
      }
      // 最初の24時間で見つかれば、それより早い予約は無いので打ち切る。
      if (earliest !== null && dayOffset === 0) break;
    }
    if (earliest !== null && earliest.startAtMs < nowMs + oneDayMs) break;
  }
  return earliest;
}

/**
 * 画面確認用の仮予約。既定は明日の23:00開始。
 * MOCK_START_MINUTES を指定すると「今からその分数後」開始になる
 * (電源オフとRTC起動の通し試験用)。
 */
function makeMockReservation(): Reservation {
  const mockStartMinutes = process.env.MOCK_START_MINUTES;
  let startMs: number;
  if (mockStartMinutes !== undefined && mockStartMinutes !== "") {
    startMs = Date.now() + Number(mockStartMinutes) * 60 * 1000;
  } else {
    const start = new Date();
    start.setDate(start.getDate() + 1);
    start.setHours(23, 0, 0, 0);
    startMs = start.getTime();
  }
  return {
    programName: "仮データの番組 第1話",
    serviceName: "仮テレビ",
    startAtMs: startMs,
    endAtMs: startMs + 30 * 60 * 1000,
  };
}

/**
 * 次の予約と、その取得元 (denpa実データか仮データか) を返す。
 * denpaに繋がらないときは仮データへ逃げず、予約なし + エラーとして返す。
 * 仮の予約で本当に電源を落とす事故を防ぐため。
 */
async function getNextReservation(): Promise<{
  reservation: Reservation | null;
  source: "denpa" | "mock";
  denpaError: string | null;
}> {
  if (useMockReservation) {
    return { reservation: makeMockReservation(), source: "mock", denpaError: null };
  }
  try {
    const reservation = await findNextReservationFromDenpa();
    return { reservation, source: "denpa", denpaError: null };
  } catch (error) {
    return {
      reservation: null,
      source: "denpa",
      denpaError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * denpaの録画・エンコード件数を聞く。繋がらなければ null (不明)。
 */
async function getDenpaHealth(): Promise<DenpaHealth | null> {
  if (useMockReservation) return { ok: true, recording: 0, encoding: 0 };
  try {
    return (await fetchDenpaJson("/api/health")) as DenpaHealth;
  } catch {
    return null;
  }
}

/**
 * いま録画中の番組名の一覧を denpa の録画一覧から取る。
 * 取れなければ空配列 (件数表示は health 側で別に出る)。
 */
async function getRecordingProgramNames(): Promise<string[]> {
  if (useMockReservation) return [];
  try {
    const recordings = (await fetchDenpaJson("/api/recordings?limit=20")) as Array<{
      name?: string;
      title?: string;
      recording?: boolean;
    }>;
    return recordings
      .filter((recording) => recording.recording === true)
      .map((recording) => recording.name ?? recording.title ?? "(番組名不明)");
  } catch {
    return [];
  }
}

/**
 * denpaへの視聴接続があるかを見る。
 * ホストのネットワーク名前空間で動く前提で、3000番への確立済み接続のうち
 * 自分自身以外からのものを数える。判定できなければ null (不明)。
 */
function countViewerConnections(): number | null {
  try {
    const output = execFileSync(
      "ss",
      ["-tn", "state", "established", "( sport = :3000 )"],
      { encoding: "utf8" },
    );
    let count = 0;
    for (const line of output.split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 5) continue;
      const peerAddress = columns[4];
      if (peerAddress.startsWith("127.") || peerAddress.startsWith("[::1]")) continue;
      count++;
    }
    return count;
  } catch {
    return null;
  }
}

/**
 * この機械が起動した時刻 (UNIXミリ秒) を /proc/stat の btime から読む。
 * コンテナ内でもホストの起動時刻が入っている。
 */
function readBootTimeMs(): number | null {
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
function readWakeState(): WakeState | null {
  try {
    if (!existsSync(stateFilePath)) return null;
    return JSON.parse(readFileSync(stateFilePath, "utf8")) as WakeState;
  } catch {
    return null;
  }
}

/** 起動予約の記録を保存する。 */
function writeWakeState(state: WakeState): void {
  writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
}

/** 起動予約の記録を消す。 */
function clearWakeState(): void {
  rmSync(stateFilePath, { force: true });
}

/**
 * 今回の起動がRTCアラームによるものかを判定する。
 * 起動時刻が起床予定の2分前から15分後までの間ならRTC起動とみなす。
 * 起床予定より前に手動で起こした回は、自動電源オフの対象にならない。
 */
function wasWokenByRtc(state: WakeState | null): boolean {
  if (state === null) return false;
  const bootTimeMs = readBootTimeMs();
  if (bootTimeMs === null) return false;
  return (
    bootTimeMs >= state.wakeAtMs - 2 * 60 * 1000 &&
    bootTimeMs <= state.wakeAtMs + 15 * 60 * 1000
  );
}

/**
 * RTCアラームを仕込む。dry-run時は実行せず記録だけ。
 * 仕込んだあと /sys/class/rtc/rtc0/wakealarm を読み戻して照合する
 * (読めない環境では照合を省略する)。
 */
function setRtcAlarm(wakeAtMs: number): void {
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
    if (readBack !== wakeAtSeconds) {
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

/** RTCアラームを取り消す。dry-run時は記録だけ。 */
function clearRtcAlarm(): void {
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
 */
function poweroffHost(reason: string): void {
  if (dryRun) {
    console.log(`[dry-run] 電源オフするはずだった (${reason})`);
    return;
  }
  console.log(`電源オフする (${reason})`);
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
function armWakeAlarm(reservation: Reservation): WakeState {
  const wakeAtMs = reservation.startAtMs - wakeLeadMinutes * 60 * 1000;
  if (wakeAtMs <= Date.now() + 2 * 60 * 1000) {
    throw new Error("予約開始が近すぎて、起動予約を仕込む意味がない");
  }
  const state: WakeState = {
    reservation,
    wakeAtMs,
    armedAtMs: Date.now(),
    dryRun,
  };
  setRtcAlarm(wakeAtMs);
  writeWakeState(state);
  return state;
}

/**
 * 自動電源オフしてよいかの判定材料を集める。
 * 条件: RTC起動の回である / 録画・エンコード中でない / 視聴接続がない /
 * 次の予約まで十分に間がある。分からないものは「落とさない」側に倒す。
 */
async function checkIdleForPoweroff(): Promise<{
  canPoweroff: boolean;
  reasons: string[];
  nextReservation: Reservation | null;
}> {
  const reasons: string[] = [];
  const state = readWakeState();
  if (!wasWokenByRtc(state)) {
    reasons.push("RTCで起きた回ではないので自動電源オフしない");
  }
  const health = await getDenpaHealth();
  if (health === null) {
    reasons.push("denpaに繋がらず録画・エンコード中か分からない");
  } else {
    if (health.recording > 0) reasons.push(`録画中 (${health.recording}件)`);
    if (health.encoding > 0) reasons.push(`エンコード中 (${health.encoding}件)`);
  }
  const viewers = countViewerConnections();
  if (viewers === null) {
    reasons.push("視聴接続を確認できない");
  } else if (viewers > 0) {
    reasons.push(`視聴接続がある (${viewers}件)`);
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
async function runIdleWatcherOnce(): Promise<void> {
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

/** 画面に時刻を日本時間で出すための整形。 */
function formatJst(ms: number): string {
  return new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms));
}

/** Web画面のHTML。ボタンと状態表示だけの最小構成。 */
function renderPage(): string {
  const modeBadge = dryRun ? "dry-run" : "本番";
  const modeNote = dryRun
    ? "dry-runでは実際に電源は落ちません。仕込むはずだった内容を記録するだけです。"
    : "起動予約の仕込みと電源オフは別ボタンです。仕込んでから電源オフしてください。";
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>denpa-wake</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'%3E%3Crect width='100' height='100' rx='20' fill='%232563eb'/%3E%3Ccircle cx='50' cy='54' r='30' fill='none' stroke='white' stroke-width='8'/%3E%3Cpath d='M50 38 V54 L64 62' fill='none' stroke='white' stroke-width='8' stroke-linecap='round'/%3E%3Cpath d='M32 16 L50 30 L68 16' fill='none' stroke='white' stroke-width='8' stroke-linecap='round'/%3E%3C/svg%3E">
<style>
  body { font-family: sans-serif; margin: 2rem auto; max-width: 34rem; padding: 0 1rem; }
  .card { border: 1px solid #ccc; border-radius: 12px; padding: 1.2rem; }
  .badge { display: inline-block; padding: 0.1rem 0.6rem; border-radius: 999px; background: ${dryRun ? "#ffe9a8" : "#c8f0c8"}; font-size: 0.85rem; }
  button { font-size: 1.1rem; padding: 0.8rem 1.4rem; border-radius: 10px; border: 0; background: #2563eb; color: #fff; cursor: pointer; margin-right: 0.6rem; }
  button.secondary { background: #e0e7ff; color: #1e3a8a; font-size: 0.95rem; padding: 0.6rem 1rem; }
  button:disabled { background: #ddd; color: #999; cursor: not-allowed; }
  .muted { color: #666; font-size: 0.9rem; }
</style>
</head>
<body>
<h1>denpa-wake <span class="badge">${modeBadge}</span></h1>
<div class="card" id="status">読み込み中…</div>
<p>
  <button id="arm" disabled>起動予約を仕込む</button>
  <button id="poweroff">電源オフ</button>
  <button id="disarm" class="secondary">起動予約を取り消す</button>
</p>
<p class="muted">${modeNote}</p>
<script>
let refreshTimer = null;
let refreshFailureCount = 0;
async function refresh() {
  let data;
  try {
    const response = await fetch("/api/status");
    data = await response.json();
    refreshFailureCount = 0;
  } catch (error) {
    // 電源オフ後は応答が返らない。2回続けて失敗したら更新を止めて表示を切り替える。
    refreshFailureCount += 1;
    if (refreshFailureCount >= 2) {
      document.getElementById("status").innerHTML =
        "<p>接続できません。電源が切れているか、再起動中かもしれません。</p>" +
        "<p class='muted'>起きたらページを再読み込みしてください。</p>";
      for (const buttonId of ["arm", "poweroff", "disarm"]) {
        document.getElementById(buttonId).disabled = true;
      }
      if (refreshTimer !== null) clearInterval(refreshTimer);
    }
    return;
  }
  const box = document.getElementById("status");
  const button = document.getElementById("arm");
  let html = "";
  if (!data.reservation) {
    html += "<p>次の録画予約が見つかりませんでした。</p>";
    button.disabled = true;
  } else {
    html +=
      "<p>次の予約: <strong>" + data.reservation.programName + "</strong></p>" +
      "<p>" + data.reservation.serviceName + " / " + data.reservation.startText +
      " 〜 " + data.reservation.endText + "</p>" +
      "<p>起動予約: " + data.wakeText + " に起きるよう仕込みます</p>";
    button.disabled = false;
  }
  const activity = [];
  if (data.recordingCount === null) activity.push("録画・エンコード状態不明");
  else {
    if (data.recordingCount > 0) {
      activity.push(
        "録画中 " + data.recordingCount + "件" +
        (data.recordingNames && data.recordingNames.length > 0
          ? "（" + data.recordingNames.join("、") + "）"
          : ""),
      );
    }
    if (data.encodingCount > 0) activity.push("エンコード中 " + data.encodingCount + "件");
  }
  if (data.viewerCount !== null && data.viewerCount > 0) {
    activity.push("視聴接続 " + data.viewerCount + "件");
  }
  html += "<p>状態: " + (activity.length > 0 ? activity.join(" / ") : "待機中") + "</p>";
  html += "<p class='muted'>取得元: " + (data.source === "denpa" ? "denpa実データ" : "仮データ") +
    (data.denpaError ? "（denpaに繋がらない: " + data.denpaError + "）" : "") + "</p>";
  if (data.armed) {
    html += "<p>仕込み済み: " + data.armed.wakeText + " 起床予定</p>";
  }
  document.getElementById("disarm").disabled = !data.armed;
  box.innerHTML = html;
}
document.getElementById("arm").addEventListener("click", async () => {
  if (!confirm("起動予約を仕込みますか？（電源は切れません）")) return;
  const response = await fetch("/api/arm", { method: "POST" });
  const data = await response.json();
  alert(data.message);
  refresh();
});
document.getElementById("poweroff").addEventListener("click", async () => {
  const statusResponse = await fetch("/api/status");
  const status = await statusResponse.json();
  const warning = status.armed
    ? status.armed.wakeText + " に起きる起動予約が仕込み済みです。電源を切りますか？"
    : "起動予約が仕込まれていません。このまま電源を切ると次の予約に起きられません。切りますか？";
  if (!confirm(warning)) return;
  const response = await fetch("/api/poweroff", { method: "POST" });
  const data = await response.json();
  alert(data.message);
  refresh();
});
document.getElementById("disarm").addEventListener("click", async () => {
  if (!confirm("起動予約を取り消しますか？")) return;
  const response = await fetch("/api/disarm", { method: "POST" });
  const data = await response.json();
  alert(data.message);
  refresh();
});
refresh();
refreshTimer = setInterval(refresh, 30000);
</script>
</body>
</html>`;
}

/** JSON応答を返す小道具。 */
function sendJson(response: import("node:http").ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(renderPage());
      return;
    }
    if (request.method === "GET" && request.url === "/api/status") {
      const { reservation, source, denpaError } = await getNextReservation();
      const health = await getDenpaHealth();
      const recordingNames =
        health !== null && health.recording > 0 ? await getRecordingProgramNames() : [];
      const state = readWakeState();
      sendJson(response, 200, {
        reservation:
          reservation === null
            ? null
            : {
                ...reservation,
                startText: formatJst(reservation.startAtMs),
                endText: formatJst(reservation.endAtMs),
              },
        wakeText:
          reservation === null
            ? null
            : formatJst(reservation.startAtMs - wakeLeadMinutes * 60 * 1000),
        source,
        denpaError,
        dryRun,
        recordingCount: health === null ? null : health.recording,
        recordingNames,
        encodingCount: health === null ? null : health.encoding,
        viewerCount: countViewerConnections(),
        armed:
          state === null
            ? null
            : { wakeAtMs: state.wakeAtMs, wakeText: formatJst(state.wakeAtMs), dryRun: state.dryRun },
        wokenByRtc: wasWokenByRtc(state),
      });
      return;
    }
    if (request.method === "POST" && request.url === "/api/arm") {
      // 起動予約の仕込みだけ。電源オフは /api/poweroff で別に行う。
      const { reservation, source, denpaError } = await getNextReservation();
      if (reservation === null) {
        sendJson(response, 400, {
          message: denpaError
            ? `denpaに繋がらないので仕込めません: ${denpaError}`
            : "次の録画予約が無いので仕込めません",
        });
        return;
      }
      const state = armWakeAlarm(reservation);
      sendJson(response, 200, {
        message:
          `${formatJst(state.wakeAtMs)} に起きるよう起動予約を仕込みました` +
          (dryRun ? "（dry-run）" : "") +
          `（取得元: ${source === "denpa" ? "denpa実データ" : "仮データ"}）`,
        wakeAtMs: state.wakeAtMs,
      });
      return;
    }
    if (request.method === "POST" && request.url === "/api/poweroff") {
      // 電源オフだけ。録画・エンコード中は切らない。
      const health = await getDenpaHealth();
      if (health !== null && (health.recording > 0 || health.encoding > 0)) {
        sendJson(response, 409, {
          message: `録画・エンコード中なので電源は切れません (録画${health.recording}件・エンコード${health.encoding}件)`,
        });
        return;
      }
      const state = readWakeState();
      sendJson(response, 200, {
        message: dryRun
          ? "電源オフするはずでした（dry-runなので落ちません）"
          : state !== null
            ? `${formatJst(state.wakeAtMs)} 起床予定で電源を切ります`
            : "起動予約なしで電源を切ります",
      });
      poweroffHost("手動ボタンで電源オフ");
      return;
    }
    if (request.method === "POST" && request.url === "/api/disarm") {
      clearRtcAlarm();
      clearWakeState();
      sendJson(response, 200, {
        message: dryRun
          ? "起動予約を取り消しました（dry-run）"
          : "起動予約を取り消しました",
      });
      return;
    }
    if (request.method === "GET" && request.url === "/api/idle-check") {
      const { canPoweroff, reasons } = await checkIdleForPoweroff();
      sendJson(response, 200, { canPoweroff, reasons });
      return;
    }
    if (rtcTestEnabled && request.method === "POST" && request.url === "/api/rtc-test") {
      // 試験用: 5分後のアラームを仕込んで読み戻し、すぐ取り消す。電源は切らない。
      const testWakeAtMs = Date.now() + 5 * 60 * 1000;
      const wasDryRun = dryRun;
      if (wasDryRun) {
        sendJson(response, 200, {
          message: "dry-run中なのでRTCには触れていません。DRY_RUN=0で試してください",
        });
        return;
      }
      setRtcAlarm(testWakeAtMs);
      const readBack = readFileSync("/sys/class/rtc/rtc0/wakealarm", "utf8").trim();
      clearRtcAlarm();
      sendJson(response, 200, {
        message: `RTCアラームの仕込みと取り消しに成功 (読み戻し: ${readBack})`,
      });
      return;
    }
    sendJson(response, 404, { message: "not found" });
  } catch (error) {
    sendJson(response, 500, {
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(listenPort, "0.0.0.0", () => {
  console.log(
    `denpa-wake: http://0.0.0.0:${listenPort}/ (denpa: ${denpaBaseUrl}, ${dryRun ? "dry-run" : "本番"})`,
  );
});

// 自動電源オフの見張り。5分ごとに判定する。
setInterval(() => {
  runIdleWatcherOnce().catch((error) => {
    console.error(`見張りでエラー: ${error instanceof Error ? error.message : String(error)}`);
  });
}, 5 * 60 * 1000);
