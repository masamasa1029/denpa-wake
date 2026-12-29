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
 *   DENPA_UPDATE_USER  : denpa更新をホスト上で実行するユーザー名。
 *                        denpaを入れたユーザー。空なら更新機能は無効
 *   DENPA_UPDATE_HOME  : 更新実行ユーザーのホーム (既定 /home/<ユーザー名>)
 */

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { denpaBaseUrl, dryRun, listenPort, rtcTestEnabled, wakeLeadMinutes } from "./config.ts";
import {
  countViewerConnections,
  getDenpaHealth,
  getNextReservation,
  getRecordingProgramNames,
} from "./denpa.ts";
import {
  armWakeAlarm,
  clearRtcAlarm,
  clearWakeState,
  poweroffHost,
  readRtcWakealarmMs,
  readWakeState,
  rearmWakeAlarmOnStartup,
  setRtcAlarm,
  wasWokenByRtc,
} from "./power.ts";
import { checkIdleForPoweroff, runIdleWatcherOnce } from "./watcher.ts";
import {
  getDenpaUpdateStatus,
  isDenpaUpdateRunning,
  startDenpaUpdate,
} from "./denpa-update.ts";
import { readSettings, writeSettings } from "./settings.ts";
import { formatJst, renderPage } from "./page.ts";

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
      // 画面表示は記録ではなくRTC側の実アラームに合わせる。
      const rtcWakealarmMs = dryRun ? null : readRtcWakealarmMs();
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
        // 起床時刻を過ぎた記録は役目を終えているので、仕込み済みとして出さない。
        // 記録自体はRTC起動判定と自動電源オフの連鎖のために残す。
        armed:
          state === null || state.wakeAtMs <= Date.now()
            ? null
            : {
                wakeAtMs: state.wakeAtMs,
                wakeText: formatJst(state.wakeAtMs),
                alarmAtMs: state.alarmAtMs ?? state.wakeAtMs,
                alarmText: formatJst(state.alarmAtMs ?? state.wakeAtMs),
                // 記録とRTC側の実アラームが合っているか。
                // 起動を挟んで解除されると false になる。
                // dry-run時は判定しない。
                rtcAlarmMatches: dryRun
                  ? null
                  : rtcWakealarmMs !== null &&
                    Math.abs(rtcWakealarmMs - (state.alarmAtMs ?? state.wakeAtMs)) <= 2000,
                dryRun: state.dryRun,
              },
        // RTC側に実際に入っている未来のアラーム。記録と無関係にそのまま出す。
        rtcAlarm:
          rtcWakealarmMs === null || rtcWakealarmMs <= Date.now()
            ? null
            : { wakeAtMs: rtcWakealarmMs, wakeText: formatJst(rtcWakealarmMs) },
        wokenByRtc: wasWokenByRtc(state),
        settings: readSettings(),
        denpaVersion: health?.version ?? null,
        denpaUpdateAvailableVersion: health?.update?.version ?? null,
        denpaUpdate: await getDenpaUpdateStatus(),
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
      // 電源オフだけ。録画・エンコード中とdenpa更新中は切らない。
      if (await isDenpaUpdateRunning()) {
        sendJson(response, 409, {
          message: "denpaを更新中なので電源は切れません",
        });
        return;
      }
      const health = await getDenpaHealth();
      if (health !== null && (health.recording > 0 || health.encoding > 0)) {
        sendJson(response, 409, {
          message: `録画・エンコード中なので電源は切れません (録画${health.recording}件・エンコード${health.encoding}件)`,
        });
        return;
      }
      const state = readWakeState();
      // poweroffHost は3秒遅らせて実行するので、先に呼んでから応答しても
      // 応答が届く前に電源が落ちることはない。文面も「開始しました」と言える。
      poweroffHost("手動ボタンで電源オフ");
      sendJson(response, 200, {
        message: dryRun
          ? "電源オフするはずでした（dry-runなので落ちません）"
          : state !== null
            ? `電源オフの処理を開始しました（${formatJst(state.wakeAtMs)} 起床予定）`
            : "電源オフの処理を開始しました（起動予約なし）",
      });
      return;
    }
    if (request.method === "POST" && request.url === "/api/denpa-update") {
      // denpa本体の更新。録画・エンコード・視聴中と、次の予約が近いときは
      // 実行しない。分からないものは「実行しない」側に倒す。
      if (dryRun) {
        sendJson(response, 409, {
          message: "dry-run中なのでdenpaの更新は実行しません",
        });
        return;
      }
      const health = await getDenpaHealth();
      if (health === null) {
        sendJson(response, 409, {
          message: "denpaに繋がらず録画・エンコード中か分からないので更新しません",
        });
        return;
      }
      if (!health.update?.version) {
        sendJson(response, 409, {
          message: health.version
            ? `denpa ${health.version} への更新はありません`
            : "denpaへの更新はありません",
        });
        return;
      }
      if (health.recording > 0 || health.encoding > 0) {
        sendJson(response, 409, {
          message: `録画・エンコード中なので更新しません (録画${health.recording}件・エンコード${health.encoding}件)`,
        });
        return;
      }
      const viewers = countViewerConnections();
      if (viewers === null) {
        sendJson(response, 409, {
          message: "視聴接続を確認できないので更新しません",
        });
        return;
      }
      if (viewers > 0) {
        sendJson(response, 409, {
          message: `視聴接続があるので更新しません (${viewers}件)`,
        });
        return;
      }
      const { reservation, denpaError } = await getNextReservation();
      if (denpaError !== null) {
        sendJson(response, 409, {
          message: `denpaに繋がらず次の予約が分からないので更新しません: ${denpaError}`,
        });
        return;
      }
      if (
        reservation !== null &&
        reservation.startAtMs - Date.now() < 60 * 60 * 1000
      ) {
        sendJson(response, 409, {
          message: `次の予約 (${formatJst(reservation.startAtMs)}開始) が60分以内なので更新しません`,
        });
        return;
      }
      await startDenpaUpdate();
      sendJson(response, 200, {
        message: "denpaの更新を開始しました。終わるまで画面の状態表示で確認できます",
      });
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
    if (request.method === "POST" && request.url === "/api/settings") {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        ignoreViewersForPoweroff?: unknown;
      };
      const settings = {
        ignoreViewersForPoweroff: body.ignoreViewersForPoweroff === true,
      };
      writeSettings(settings);
      sendJson(response, 200, { settings });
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

// 仕込み済みの起動予約がまだ先なら仕込み直す (手動起動を挟んでも起きるように)。
rearmWakeAlarmOnStartup();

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
