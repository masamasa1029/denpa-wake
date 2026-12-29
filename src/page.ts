/** Web画面のHTML生成。 */

import { dryRun } from "./config.ts";

/** 画面に時刻を日本時間で出すための整形。 */
export function formatJst(ms: number): string {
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
export function renderPage(): string {
  const modeBadge = dryRun ? "dry-run" : "本番";
  const modeNote = dryRun
    ? "dry-runでは実際に電源は落ちません。仕込むはずだった内容を記録するだけです。"
    : "";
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
  .buttons { display: flex; flex-wrap: wrap; gap: 0.6rem; align-items: center; }
  button { font-size: 1.1rem; padding: 0.8rem 1.4rem; border-radius: 10px; border: 0; background: #2563eb; color: #fff; cursor: pointer; }
  button.secondary { background: #e0e7ff; color: #1e3a8a; font-size: 0.95rem; padding: 0.6rem 1rem; }
  button:disabled { background: #ddd; color: #999; cursor: not-allowed; }
  .muted { color: #666; font-size: 0.9rem; }
</style>
</head>
<body>
<h1>denpa-wake <span class="badge">${modeBadge}</span></h1>
<div class="card" id="status">読み込み中…</div>
<p class="buttons">
  <button id="arm" disabled>起動予約を仕込む</button>
  <button id="poweroff">電源オフ</button>
  <button id="disarm" class="secondary">起動予約を取り消す</button>
  <button id="denpa-update" class="secondary">denpaを更新</button>
</p>
<p><label><input type="checkbox" id="ignore-viewers">
自動電源オフ時に視聴接続を無視する</label></p>
<p class="muted">${modeNote}</p>
<script>
let refreshTimer = null;
let refreshFailureCount = 0;
let latestStatus = null;
async function refresh() {
  let data;
  try {
    const response = await fetch("/api/status");
    data = await response.json();
    latestStatus = data;
    refreshFailureCount = 0;
  } catch (error) {
    // 電源オフ後は応答が返らない。2回続けて失敗したら更新を止めて表示を切り替える。
    refreshFailureCount += 1;
    if (refreshFailureCount >= 2) {
      document.getElementById("status").innerHTML =
        "<p>接続できません。電源が切れているか、再起動中かもしれません。</p>" +
        "<p class='muted'>起きたらページを再読み込みしてください。</p>";
      for (const buttonId of ["arm", "poweroff", "disarm", "denpa-update"]) {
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
  // 表示は記録ではなくRTC側の実アラームに合わせる。
  if (data.armed && data.armed.rtcAlarmMatches !== false) {
    html += "<p>仕込み済み: " + data.armed.wakeText + " 起床予定</p>";
  } else if (data.armed) {
    html += "<p>仕込み記録: " + data.armed.wakeText + " 起床予定" +
      "（RTC側のアラームは" +
      (data.rtcAlarm ? data.rtcAlarm.wakeText : "入っていません") +
      "。仕込み直してください）</p>";
  } else if (data.rtcAlarm) {
    html += "<p>RTCアラーム: " + data.rtcAlarm.wakeText +
      " 起床予定（仕込み記録はありません）</p>";
  }
  document.getElementById("disarm").disabled = !data.armed && !data.rtcAlarm;
  const updateButton = document.getElementById("denpa-update");
  const denpaUpdateRunning = data.denpaUpdate && data.denpaUpdate.state === "running";
  if (data.denpaVersion) {
    // 更新の途中で新しい版が起動すると health は先に最新版を返す。
    // install.sh が終わるまでは「最新」と言わず更新中として出す。
    html += denpaUpdateRunning
      ? "<p>denpa: 更新中です（現在 " + data.denpaVersion + "）</p>"
      : data.denpaUpdateAvailableVersion
        ? "<p>denpa: " + data.denpaVersion + " → " + data.denpaUpdateAvailableVersion +
          " への更新があります</p>"
        : "<p>denpa: " + data.denpaVersion + "（最新）</p>";
  }
  if (data.denpaUpdate) {
    if (!denpaUpdateRunning && (data.denpaUpdate.state !== "idle" || !data.denpaUpdate.configured)) {
      html += "<p>denpa更新: " + data.denpaUpdate.message + "</p>";
    }
    updateButton.disabled =
      data.dryRun ||
      !data.denpaUpdate.configured ||
      !data.denpaUpdateAvailableVersion ||
      data.denpaUpdate.state === "running";
  }
  document.getElementById("ignore-viewers").checked =
    data.settings && data.settings.ignoreViewersForPoweroff === true;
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
  const warning = status.rtcAlarm
    ? status.rtcAlarm.wakeText + " に起きるRTCアラームが入っています。電源を切りますか？"
    : status.dryRun && status.armed
      ? status.armed.wakeText + " に起きる起動予約が仕込み済みです。電源を切りますか？"
      : "RTCアラームが入っていません。このまま電源を切ると次の予約に起きられません。切りますか？";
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
document.getElementById("denpa-update").addEventListener("click", async () => {
  const versionText =
    latestStatus && latestStatus.denpaVersion && latestStatus.denpaUpdateAvailableVersion
      ? latestStatus.denpaVersion + " → " + latestStatus.denpaUpdateAvailableVersion + " へ"
      : "最新版へ";
  const warning =
    "denpaを" + versionText + "更新しますか？更新中はdenpaが再起動します。" +
    "録画中・エンコード中・視聴中、次の予約が60分以内のときは実行されません。";
  if (!confirm(warning)) return;
  const response = await fetch("/api/denpa-update", { method: "POST" });
  const data = await response.json();
  alert(data.message);
  refresh();
});
document.getElementById("ignore-viewers").addEventListener("change", async (event) => {
  await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ignoreViewersForPoweroff: event.target.checked }),
  });
  refresh();
});
refresh();
refreshTimer = setInterval(refresh, 30000);
</script>
</body>
</html>`;
}
