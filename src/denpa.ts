/** denpaのAPI連携。予約・録画状態の読み取りだけ。 */

import { execFileSync } from "node:child_process";
import { denpaBaseUrl, useMockReservation, type Reservation } from "./config.ts";

/** denpaの番組表APIの応答のうち、ここで使う部分だけ。 */
export interface DenpaProgramsResponse {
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
export interface DenpaHealth {
  ok: boolean;
  recording: number;
  encoding: number;
}

/**
 * denpaのAPIを1回呼んでJSONを返す。失敗したら例外を投げる。
 */
export async function fetchDenpaJson(path: string): Promise<unknown> {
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
export async function findNextReservationFromDenpa(): Promise<Reservation | null> {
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
export function makeMockReservation(): Reservation {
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
export async function getNextReservation(): Promise<{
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
export async function getDenpaHealth(): Promise<DenpaHealth | null> {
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
export async function getRecordingProgramNames(): Promise<string[]> {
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
export function countViewerConnections(): number | null {
  try {
    const output = execFileSync(
      "ss",
      ["-tn", "state", "established", "( sport = :3000 )"],
      { encoding: "utf8" },
    );
    let count = 0;
    for (const line of output.split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      // stateで絞るとssは状態列を出さないため、列は
      // 「Recv-Q Send-Q ローカル 相手」の4列になる。列番号を決め打ちせず、
      // ローカル側 (末尾が :3000) の次の列を相手として読む。
      const localIndex = columns.findIndex((column) => column.endsWith(":3000"));
      if (localIndex < 0 || localIndex + 1 >= columns.length) continue;
      const peerAddress = columns[localIndex + 1];
      if (peerAddress.startsWith("127.") || peerAddress.startsWith("[::1]")) continue;
      // denpa-wake自身がLAN側IP宛てにdenpa APIを呼ぶと、相手が
      // 自機のIPになる接続が残ることがある。それは視聴ではないので除く。
      const localIp = columns[localIndex].replace(/:3000$/, "");
      const peerIp = peerAddress.replace(/:\d+$/, "");
      if (peerIp === localIp) continue;
      count++;
    }
    return count;
  } catch {
    return null;
  }
}
