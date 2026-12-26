#!/bin/sh
# denpa-wake インストールスクリプト (Linux専用)
#
# 使い方:
#   curl -fsSL https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/install.sh | sh
#
# やること:
#   - ~/denpa-wake を作り、compose.yml を取得する
#   - LAN側IPを自動取得して .env を書く (既存の .env は上書きしない)
#   - GHCRの公開イメージを取得して起動する
#
# 環境変数で上書きできる:
#   DENPA_WAKE_DIR   配置先 (既定: ~/denpa-wake)
#   HOST_IP          LAN側IP (既定: デフォルトルートの送信元IPを自動取得)
#   DENPA_WAKE_HOSTNAME  genkanで開くホスト名 (既定: denpa-wake.localhost。
#                        LANの別端末から名前で開きたい場合は
#                        denpa-wake.<ホスト名>.home.arpa などへ上書きする)
#   DRY_RUN          1 = dry-run (既定)。本番は 0
#   DENPA_UPDATE_USER  denpa更新をホスト上で実行するユーザー名
#                      (既定: install.sh を流したユーザー)
#   DENPA_WAKE_NO_START  1 ならファイル配置だけで起動しない
set -eu

REPO_RAW="https://raw.githubusercontent.com/masamasa1029/denpa-wake/master"
INSTALL_DIR="${DENPA_WAKE_DIR:-$HOME/denpa-wake}"

# --- 前提チェック -----------------------------------------------------------
if [ "$(uname -s)" != "Linux" ]; then
  echo "denpa-wakeはLinux専用です (RTCアラームとsystemd経由の電源オフを使うため)。" >&2
  exit 1
fi
for command_name in curl docker; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "$command_name が見つかりません。先にインストールしてください。" >&2
    exit 1
  fi
done
if ! docker compose version >/dev/null 2>&1; then
  echo "docker compose が使えません。Docker Compose v2 を入れてください。" >&2
  exit 1
fi
if [ ! -e /dev/rtc0 ]; then
  echo "警告: /dev/rtc0 がありません。RTCアラームで起こせない可能性があります。" >&2
fi

# --- IPとホスト名の自動取得 -------------------------------------------------
# LAN側IP: デフォルトルートで外へ出るときの送信元IP。
# 取れなければ hostname -I の先頭を使う。
detect_host_ip() {
  detected_ip="$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n 1)"
  if [ -z "$detected_ip" ]; then
    detected_ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  fi
  printf '%s' "$detected_ip"
}

HOST_IP_VALUE="${HOST_IP:-$(detect_host_ip)}"
if [ -z "$HOST_IP_VALUE" ]; then
  echo "LAN側IPを自動取得できませんでした。HOST_IP=192.168.x.x を指定して再実行してください。" >&2
  exit 1
fi
HOSTNAME_VALUE="${DENPA_WAKE_HOSTNAME:-denpa-wake.localhost}"
DRY_RUN_VALUE="${DRY_RUN:-1}"
DENPA_UPDATE_USER_VALUE="${DENPA_UPDATE_USER:-$(id -un)}"

# --- 配置 -------------------------------------------------------------------
mkdir -p "$INSTALL_DIR"
cd "$INSTALL_DIR"

echo "compose.yml を取得します: $INSTALL_DIR/compose.yml"
curl -fsSL -o compose.yml "$REPO_RAW/compose.yml"

if [ -f .env ]; then
  echo ".env は既にあるのでそのまま使います (上書きしません)。"
  # denpa更新の実行ユーザーが無ければ足す (既存の値は変えない)。
  if ! grep -q '^DENPA_UPDATE_USER=' .env; then
    {
      echo "# denpa更新をホスト上で実行するユーザー名 (denpaを入れたユーザー)。"
      echo "DENPA_UPDATE_USER=$DENPA_UPDATE_USER_VALUE"
    } >> .env
    echo ".env に DENPA_UPDATE_USER=$DENPA_UPDATE_USER_VALUE を足しました。"
  fi
else
  cat > .env <<EOF
# この機械のLAN側IP。denpaのURLとgenkanの転送先に使う。
HOST_IP=$HOST_IP_VALUE
# genkanで開くホスト名。
DENPA_WAKE_HOSTNAME=$HOSTNAME_VALUE
# 1 = dry-run (電源操作を記録するだけ)。本番は 0。
DRY_RUN=$DRY_RUN_VALUE
# 1にすると POST /api/rtc-test でRTCアラームの読み書き試験ができる。
RTC_TEST=0
# denpa更新をホスト上で実行するユーザー名 (denpaを入れたユーザー)。
DENPA_UPDATE_USER=$DENPA_UPDATE_USER_VALUE
EOF
  echo ".env を書きました (HOST_IP=$HOST_IP_VALUE, DENPA_WAKE_HOSTNAME=$HOSTNAME_VALUE, DRY_RUN=$DRY_RUN_VALUE)。"
fi

if [ "${DENPA_WAKE_NO_START:-0}" = "1" ]; then
  echo "DENPA_WAKE_NO_START=1 のため起動しません。起動は $INSTALL_DIR で docker compose pull && docker compose up -d"
  exit 0
fi

# --- 起動 -------------------------------------------------------------------
docker compose pull
docker compose up -d

# 状態APIが応答するまで少し待つ。
attempt=0
while [ "$attempt" -lt 10 ]; do
  if curl -fsS -m 3 http://127.0.0.1:8317/api/status >/dev/null 2>&1; then
    break
  fi
  attempt=$((attempt + 1))
  sleep 1
done

echo
echo "denpa-wake を起動しました。"
echo "  画面: http://$HOSTNAME_VALUE (genkan経由) / http://$HOST_IP_VALUE:8317"
echo "  状態: curl -s http://127.0.0.1:8317/api/status"
if [ "$DRY_RUN_VALUE" = "1" ] && ! grep -q '^DRY_RUN=0' .env; then
  echo "  現在dry-runです。本番にするには .env の DRY_RUN=0 にして docker compose up -d し直してください。"
fi
echo "  更新: cd $INSTALL_DIR && docker compose pull && docker compose up -d"
