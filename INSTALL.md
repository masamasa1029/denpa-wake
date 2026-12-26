# denpa-wake 導入手順

Dockerで立てる。denpa本体のcomposeとは分けた別プロジェクト。
既定はdry-run (電源操作を記録するだけ) で、`.env` の `DRY_RUN=0` で本番になる。

## 導入

インストールスクリプト1本で入る。LAN側IPは自動取得し、
~/denpa-wake に compose.yml と .env を置いて、GHCRの公開イメージで起動する。
既存の .env は上書きしないので、更新目的で再実行してもよい。

```sh
curl -fsSL https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/install.sh | sh
```

上書きしたい値は環境変数で渡す (例: 本番で入れる)。

```sh
curl -fsSL https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/install.sh | DRY_RUN=0 sh
```

genkanで開くホスト名の既定はdenpa本体に合わせて `denpa-wake.localhost`
（その機械自身でしか引けない名前）。LANの別端末から名前で開きたい場合は
`DENPA_WAKE_HOSTNAME=denpa-wake.<ホスト名>.home.arpa` のように上書きする。

手で入れる場合は、clone不要でcompose.ymlと.envの2ファイルだけでよい。

```sh
mkdir denpa-wake && cd denpa-wake
curl -O https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/compose.yml
curl -o .env https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/.env.example
# .env の HOST_IP と DENPA_WAKE_HOSTNAME をこの機械に合わせる。DRY_RUN=1 のまま。
docker compose pull
docker compose up -d
curl -s http://127.0.0.1:8317/api/status; echo
```

期待表示: 次の予約がdenpa画面の表示と一致すること。
合わなければそこで止める。

RTCアラームの読み書き試験 (電源は切らない。仕込んで読み戻してすぐ消す):

```sh
# .env を DRY_RUN=0 / RTC_TEST=1 に変えてから
docker compose up -d
curl -s -X POST http://127.0.0.1:8317/api/rtc-test; echo
cat /sys/class/rtc/rtc0/wakealarm
```

期待表示: 「RTCアラームの仕込みと取り消しに成功」。
`wakealarm` は空か0に戻っていること。
試験が終わったら `.env` を `DRY_RUN=0` / `RTC_TEST=0` にして
`docker compose up -d` し直す。

通し試験: 30分ほど先の無害な番組を予約し、画面で
「起動予約を仕込む」→「電源オフ」を押す。

- 電源が切れること
- 開始10分前に起きて、録画できること
- 録画とエンコードが終わって15分ほどで自動で電源が切れること
  (次の予約があれば、その起動予約も仕込まれていること)
- 手動で起こした回は、20分待っても電源が切れないこと

## 使い方

録画予約を入れたら画面を開いて「起動予約を仕込む」→「電源オフ」。
あとは予約が尽きるまで連鎖する。取り消しは同じ画面の「起動予約を取り消す」。

注意: 画面には認証が無い。LAN内からなら誰でも電源を切ったり、
denpaを更新したりできる。

denpaの更新は画面の「denpaを更新」ボタンから行う。更新があるときだけ
有効になり、現在版と更新先が表示される。録画・エンコード・視聴中、
次の予約が60分以内のときは実行しない。実行ユーザーは `.env` の
`DENPA_UPDATE_USER` (denpaを入れたユーザー。dockerグループに入っている
こと) で、install.shが実行ユーザーを書く。空ならボタンは無効。
既存の `.env` に無い場合は、install.shを再実行すると足される。
詳しいログは `journalctl -u denpa-wake-denpa-update.service`。

## 更新

```sh
cd ~/denpa-wake
docker compose pull
docker compose up -d
```

compose.yml自体が変わったときは、install.shを再実行するのが確実
（compose.ymlを取り直し、.envは上書きせず、足りない項目だけ足す）。

## 戻し方

```sh
docker compose down
sudo rtcwake -m disable   # 仕込み済みのアラームがあれば消す
```

補足: denpaの compose.override.yml で ports を `127.0.0.1:3000:3000` に
絞っていると、LAN側IPでは届かず、127.0.0.1 では TRUSTED_NETWORKS に
無いため401になる。ports の上書きを外して既定 (3000:3000) に戻すと届く。
