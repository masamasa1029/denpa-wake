/**
 * denpa-wake 仮版サーバー
 *
 * 用語ガイド:
 *   denpa        : テレビ録画サーバー (danything/denpa)。予約と録画を持つ。
 *   RTCアラーム  : マザーボードの時計に仕込む起動予約。電源オフ (S5) からでも
 *                  時刻になると電源が入る。Linuxでは rtcwake コマンドで仕込む。
 *   起動予約     : 次の録画予約の開始10分前にRTCアラームを仕込むこと。
 *   仮データ     : denpaに繋がらないときに画面確認用に出すサンプル予約。
 *   dry-run      : 実際に電源操作をせず、やるはずだった内容だけ記録する方式。
 *
 * できること (仮版):
 *   - denpaのAPIから次の録画予約を探してWeb画面に出す
 *   - ボタンで起動予約を仕込む (仮版はdry-runで、電源は落とさない)
 *   - RTCで起きた回かどうかと、自動電源オフしてよいかの判定材料を出す
 *
 * 環境変数:
 *   PORT             : 待ち受けポート (既定 8317)
 *   DENPA_BASE_URL   : denpaのURL (既定 http://127.0.0.1:3000)
 *   DENPA_WAKE_STATE : 状態ファイルの置き場 (既定 ./state.json)
 *   MOCK_RESERVATION : 1なら常に仮データを使う
 */

import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const listenPort = Number(process.env.PORT ?? "8317");
const denpaBaseUrl = (process.env.DENPA_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const stateFilePath = process.env.DENPA_WAKE_STATE ?? "./state.json";
const useMockReservation = process.env.MOCK_RESERVATION === "1";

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

/** denpaの録画一覧APIの応答のうち、ここで使う部分だけ。 */
interface DenpaRecording {
  name: string;
  recording: boolean;
  endAt: number;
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
 * 画面確認用の仮予約。明日の23:00開始の番組を想定する。
 */
function makeMockReservation(): Reservation {
  const start = new Date();
  start.setDate(start.getDate() + 1);
  start.setHours(23, 0, 0, 0);
  return {
    programName: "仮データの番組 第1話",
    serviceName: "仮テレビ",
    startAtMs: start.getTime(),
    endAtMs: start.getTime() + 30 * 60 * 1000,
  };
}

/**
 * 次の予約と、その取得元 (denpa実データか仮データか) を返す。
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
      reservation: makeMockReservation(),
      source: "mock",
      denpaError: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * いま録画中かどうかをdenpaに聞く。繋がらなければ null (不明)。
 */
async function isRecordingNow(): Promise<boolean | null> {
  if (useMockReservation) return false;
  try {
    const recordings = (await fetchDenpaJson("/api/recordings?limit=20")) as DenpaRecording[];
    return recordings.some((recording) => recording.recording);
  } catch {
    return null;
  }
}

/**
 * ffmpegが動いているか (エンコード中か) をホスト側で見る。
 * denpaのエンコードはコンテナ内のffmpegだが、ホストのプロセス一覧には見える。
 */
function isFfmpegRunning(): boolean {
  try {
    execFileSync("pgrep", ["-x", "ffmpeg"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * この機械が起動した時刻 (UNIXミリ秒) を /proc/stat の btime から読む。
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

/**
 * 今回の起動がRTCアラームによるものかを判定する。
 * 起動時刻が仕込んだ起床予定の前後15分以内ならRTC起動とみなす。
 * 手動で起こした場合は予定とずれるので、自動電源オフの対象にならない。
 */
function wasWokenByRtc(state: WakeState | null): boolean {
  if (state === null) return false;
  const bootTimeMs = readBootTimeMs();
  if (bootTimeMs === null) return false;
  return Math.abs(bootTimeMs - state.wakeAtMs) <= 15 * 60 * 1000;
}

/**
 * 起動予約を仕込む。仮版はdry-runで、実際に実行するはずのコマンドを記録するだけ。
 * 本番ではここで `sudo rtcwake -m no -t <起床時刻のUNIX秒>` を実行してから
 * `systemctl poweroff` する想定。
 */
function armWakeAlarm(reservation: Reservation): WakeState {
  const wakeAtMs = reservation.startAtMs - 10 * 60 * 1000;
  if (wakeAtMs <= Date.now() + 2 * 60 * 1000) {
    throw new Error("予約開始が近すぎて、起動予約を仕込む意味がない");
  }
  const state: WakeState = {
    reservation,
    wakeAtMs,
    armedAtMs: Date.now(),
    dryRun: true,
  };
  writeFileSync(stateFilePath, JSON.stringify(state, null, 2));
  const wakeAtSeconds = Math.floor(wakeAtMs / 1000);
  console.log(
    `[dry-run] sudo rtcwake -m no -t ${wakeAtSeconds} を実行して電源オフするはずだった`,
  );
  return state;
}

/**
 * 自動電源オフしてよいかの判定材料を集める。
 * 本番ではsystemd timerから5分ごとに同じ判定をして、条件が揃ったら
 * 次の起動予約を仕込んでから電源オフする。
 */
async function checkIdleForPoweroff(): Promise<{
  canPoweroff: boolean;
  reasons: string[];
}> {
  const reasons: string[] = [];
  const state = readWakeState();
  if (!wasWokenByRtc(state)) {
    reasons.push("RTCで起きた回ではないので自動電源オフしない");
  }
  const recording = await isRecordingNow();
  if (recording === true) reasons.push("録画中");
  if (recording === null) reasons.push("denpaに繋がらず録画中か分からない");
  if (isFfmpegRunning()) reasons.push("ffmpegが動いている (エンコード中かも)");
  const { reservation } = await getNextReservation();
  if (reservation !== null && reservation.startAtMs - Date.now() < 60 * 60 * 1000) {
    reasons.push("次の予約まで1時間未満");
  }
  return { canPoweroff: reasons.length === 0, reasons };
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

/** Web画面のHTML。ボタン1つと状態表示だけの最小構成。 */
function renderPage(): string {
  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>denpa-wake 仮版</title>
<style>
  body { font-family: sans-serif; margin: 2rem auto; max-width: 34rem; padding: 0 1rem; }
  .card { border: 1px solid #ccc; border-radius: 12px; padding: 1.2rem; }
  .badge { display: inline-block; padding: 0.1rem 0.6rem; border-radius: 999px; background: #ffe9a8; font-size: 0.85rem; }
  button { font-size: 1.1rem; padding: 0.8rem 1.4rem; border-radius: 10px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }
  button:disabled { background: #999; }
  .muted { color: #666; font-size: 0.9rem; }
</style>
</head>
<body>
<h1>denpa-wake <span class="badge">仮版・dry-run</span></h1>
<div class="card" id="status">読み込み中…</div>
<p><button id="arm" disabled>起動予約して電源オフ</button></p>
<p class="muted">仮版では実際に電源は落ちません。仕込むはずだった内容を記録するだけです。</p>
<script>
async function refresh() {
  const response = await fetch("/api/status");
  const data = await response.json();
  const box = document.getElementById("status");
  const button = document.getElementById("arm");
  if (!data.reservation) {
    box.innerHTML = "次の録画予約が見つかりませんでした。";
    button.disabled = true;
    return;
  }
  box.innerHTML =
    "<p>次の予約: <strong>" + data.reservation.programName + "</strong></p>" +
    "<p>" + data.reservation.serviceName + " / " + data.reservation.startText + " 開始</p>" +
    "<p>起動予約: " + data.wakeText + " に起きるよう仕込みます</p>" +
    "<p class='muted'>取得元: " + (data.source === "denpa" ? "denpa実データ" : "仮データ") +
    (data.denpaError ? "（denpaに繋がらない: " + data.denpaError + "）" : "") + "</p>" +
    (data.armed ? "<p>仕込み済み: " + data.armed.wakeText + " 起床予定</p>" : "");
  button.disabled = false;
}
document.getElementById("arm").addEventListener("click", async () => {
  if (!confirm("起動予約を仕込んで電源オフしますか？（仮版はdry-runです）")) return;
  const response = await fetch("/api/arm", { method: "POST" });
  const data = await response.json();
  alert(data.message);
  refresh();
});
refresh();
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
      const state = readWakeState();
      sendJson(response, 200, {
        reservation:
          reservation === null
            ? null
            : { ...reservation, startText: formatJst(reservation.startAtMs) },
        wakeText:
          reservation === null ? null : formatJst(reservation.startAtMs - 10 * 60 * 1000),
        source,
        denpaError,
        armed:
          state === null
            ? null
            : { wakeAtMs: state.wakeAtMs, wakeText: formatJst(state.wakeAtMs), dryRun: state.dryRun },
        wokenByRtc: wasWokenByRtc(state),
      });
      return;
    }
    if (request.method === "POST" && request.url === "/api/arm") {
      const { reservation, source } = await getNextReservation();
      if (reservation === null) {
        sendJson(response, 400, { message: "次の録画予約が無いので仕込めません" });
        return;
      }
      const state = armWakeAlarm(reservation);
      sendJson(response, 200, {
        message: `${formatJst(state.wakeAtMs)} に起きるよう起動予約を仕込みました（仮版dry-run・取得元: ${source === "denpa" ? "denpa実データ" : "仮データ"}）`,
        wakeAtMs: state.wakeAtMs,
      });
      return;
    }
    if (request.method === "GET" && request.url === "/api/idle-check") {
      sendJson(response, 200, await checkIdleForPoweroff());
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
  console.log(`denpa-wake 仮版: http://0.0.0.0:${listenPort}/ (denpa: ${denpaBaseUrl})`);
});
