/** denpaのAPI連携。予約・録画状態の読み取りだけ。 */

import { readdirSync, readFileSync, readlinkSync } from "node:fs";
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
  /** 現在のdenpaのバージョン (例: v2.84.0)。古いdenpaでは無いことがある。 */
  version?: string;
  /** 更新があるときだけ入る。無ければ null。 */
  update?: { version: string; url?: string } | null;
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
    const found = earliest as Reservation | null;
    if (found !== null && found.startAtMs < nowMs + oneDayMs) break;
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
  if (useMockReservation) {
    return { ok: true, version: "v0.0.0-mock", update: null, recording: 0, encoding: 0 };
  }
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
 * denpaはDockerのポート転送の内側にいるため、ホスト側のssでは
 * 接続が見えない (2026-12-21 denpa-host実測)。代わりに、ホストの
 * PID名前空間 (composeの pid: host) から各プロセスの
 * /proc/<pid>/net/tcp{,6} を読み、3000番 (16進 0BB8) への
 * 確立済み接続 (状態 01) を数える。同じネットワーク名前空間は
 * 1回だけ読む。判定できなければ null (不明)。
 */
export function countViewerConnections(): number | null {
  try {
    // DENPA_BASE_URLのホストIPv4を、/proc/net/tcpの16進表記
    // (バイト逆順) に直す。例: 192.168.1.10 -> 0A01A8C0。
    const hostIpHex = new URL(denpaBaseUrl).hostname
      .split(".")
      .map((octet) => Number(octet).toString(16).padStart(2, "0"))
      .reverse()
      .join("")
      .toUpperCase();
    // denpa-wake自身がdenpa APIへ張っている接続の送信元ポート。
    // 自分のプロセスの接続表 (/proc/self/net/tcp{,6}) で、相手が
    // 3000番の確立済み接続のローカルポートを集める。denpa側の
    // 接続表では相手ポートとして同じ値が見えるので、Docker
    // ブリッジ経由でも自分の接続だけを除外できる。
    const ownConnectionPorts = new Set<string>();
    for (const tableName of ["tcp", "tcp6"]) {
      let table: string;
      try {
        table = readFileSync(`/proc/self/net/${tableName}`, "utf8");
      } catch {
        continue;
      }
      for (const line of table.split("\n").slice(1)) {
        const columns = line.trim().split(/\s+/);
        if (columns.length < 4 || columns[3] !== "01") continue;
        if (!columns[2].endsWith(":0BB8")) continue;
        ownConnectionPorts.add(columns[1].split(":")[1]);
      }
    }
    const seenNamespaces = new Set<string>();
    let count = 0;
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      let namespace: string;
      try {
        namespace = readlinkSync(`/proc/${entry}/ns/net`);
      } catch {
        continue;
      }
      if (seenNamespaces.has(namespace)) continue;
      seenNamespaces.add(namespace);
      for (const tableName of ["tcp", "tcp6"]) {
        let table: string;
        try {
          table = readFileSync(`/proc/${entry}/net/${tableName}`, "utf8");
        } catch {
          continue;
        }
        for (const line of table.split("\n").slice(1)) {
          const columns = line.trim().split(/\s+/);
          if (columns.length < 4 || columns[3] !== "01") continue;
          const localAddress = columns[1];
          const peerAddress = columns[2];
          if (!localAddress.endsWith(":0BB8")) continue;
          // ループバックからの接続は視聴ではない。
          // tcp: 0100007F = 127.0.0.1、tcp6: ...0001 = ::1。
          const peerIp = peerAddress.split(":")[0];
          if (peerIp === "0100007F" || peerIp.endsWith("000000000000000000000001")) continue;
          // denpa-wake自身がdenpa APIを呼んだ接続は、相手が
          // denpaのホストIP (DENPA_BASE_URLのホスト) になるので除く。
          if (peerIp.endsWith(hostIpHex)) continue;
          // Dockerのポート転送を経由した接続は、denpaコンテナ内では
          // 相手がブリッジのゲートウェイ (172.16.0.0/12) に見える。
          // denpa-wake自身のAPI接続もこれに当たるが、genkan等の
          // リバースプロキシ経由の視聴も同じ範囲から来るため、
          // ブリッジ範囲は全部除かず、自分の送信元ポートと一致する
          // 接続だけ除く (2026-12-26 athlon-pc実測: genkanからは
          // 172.18.0.2 の複数ポートで接続が見えた)。
          const peerIpv4Hex =
            peerIp.length === 8
              ? peerIp
              : peerIp.length === 32 && peerIp.slice(16, 24) === "FFFF0000"
                ? peerIp.slice(24)
                : null;
          if (peerIpv4Hex !== null) {
            const firstOctet = Number.parseInt(peerIpv4Hex.slice(6, 8), 16);
            const secondOctet = Number.parseInt(peerIpv4Hex.slice(4, 6), 16);
            const peerPort = peerAddress.split(":")[1];
            if (
              firstOctet === 172 &&
              secondOctet >= 16 &&
              secondOctet <= 31 &&
              ownConnectionPorts.has(peerPort)
            ) {
              continue;
            }
          }
          count++;
        }
      }
    }
    return count;
  } catch {
    return null;
  }
}
