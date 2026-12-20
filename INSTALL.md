# denpa-wake 導入手順

Dockerで立てる。denpa本体のcomposeとは分けた別プロジェクト。
既定はdry-run (電源操作を記録するだけ) で、`.env` の `DRY_RUN=0` で本番になる。

## 開発機1での試験 (2026-12-20時点の想定)

開発機1にはチューナーが無く予約も作れないので、ここでは
「denpa実データに繋がること」と「コンテナ内からRTCアラームを読み書きできること」
までを確認する。電源オフの実地確認はdenpa-hostの通し試験で行う。

```sh
cd /srv/mio-masa/work/denpa-wake
cp .env.example .env
docker compose up -d --build
docker compose logs
curl -s http://127.0.0.1:8317/api/status
```

期待表示: `"source":"denpa"`、`"reservation":null`、`"dryRun":true`。
ブラウザで `http://192.168.1.11:8317/` を開くと画面も確認できる。

RTCアラームの読み書き試験 (電源は切らない。仕込んで読み戻してすぐ消す):

```sh
# .env を DRY_RUN=0 / RTC_TEST=1 に変えてから
docker compose up -d
curl -s -X POST http://127.0.0.1:8317/api/rtc-test
cat /sys/class/rtc/rtc0/wakealarm
```

期待表示: 「RTCアラームの仕込みと取り消しに成功」。
`wakealarm` は空か0に戻っていること。
エラーが出たらそこで止めて、`docker compose logs` と合わせて共有する。

試験が終わったら `.env` を `DRY_RUN=1` / `RTC_TEST=0` に戻して
`docker compose up -d` し直す。

## denpa-hostへの導入

1. このフォルダをdenpa-hostへ置く (git clone か scp)。
2. `.env` を作る。

   ```sh
   cp .env.example .env
   # DENPA_BASE_URL=http://192.168.1.10:3000 に変える。DRY_RUN=1 のまま。
   docker compose up -d --build
   curl -s http://127.0.0.1:8317/api/status
   ```

   期待表示: 次の予約がdenpa画面の表示と一致すること。
   合わなければそこで止める (予約の読み取りが未検証のため)。

3. 開発機1と同じ手順でRTCアラームの読み書き試験をする。
4. `.env` を `DRY_RUN=0` / `RTC_TEST=0` にして `docker compose up -d`。
5. 通し試験: 30分ほど先の無害な番組を予約し、画面
   `http://192.168.1.10:8317/` のボタンを押す。
   - 電源が切れること
   - 開始10分前に起きて、録画できること
   - 録画とエンコードが終わって15分ほどで自動で電源が切れること
     (次の予約があれば、その起動予約も仕込まれていること)
   - 手動で起こした回は、20分待っても電源が切れないこと

## 使い方

録画予約を入れたら `http://192.168.1.10:8317/` を開いて
「起動予約を仕込む」を押してから「電源オフ」を押す。あとは予約が尽きるまで連鎖する。
取り消しは同じ画面の「起動予約を取り消す」。

注意: 画面には認証が無い。LAN内からなら誰でも電源を切れる。
気になる場合はPINを付ける改修をする。

## ghでGitHubから直接clone・更新する (denpa-host)

```sh
# ghの導入 (Ubuntu)
sudo apt update
sudo apt install -y gh git

# GitHubへログイン。表示されたコードをブラウザで入力して承認する
gh auth login
# 選択: GitHub.com → HTTPS → Yes (gitの資格情報も設定) → Login with a web browser

# 初回clone。ポート8317とコンテナ名がぶつかるので、今のコンテナを先に止める
cd ~/denpa-wake
docker compose down
cd ~
mv denpa-wake denpa-wake-old
gh repo clone masamasa1029/denpa-wake
cp ~/denpa-wake-old/.env ~/denpa-wake/.env
cd ~/denpa-wake
docker compose up -d --build
```

更新はこれだけ。

```sh
cd ~/denpa-wake
git pull
docker compose up -d --build
```

注意: ghの資格情報はアカウント全体に届く。狭くしたい場合は
読み取り専用のデプロイキーを使う。

## 戻し方

```sh
docker compose down
sudo rtcwake -m disable   # 仕込み済みのアラームがあれば消す
```

補足 (2026-12-20 denpa-host実測): denpaの compose.override.yml で
ports を `127.0.0.1:3000:3000` に絞っていると、LAN側IPでは届かず、
127.0.0.1 では TRUSTED_NETWORKS に無いため401になる。
ports の上書きを外して既定 (3000:3000) に戻すとLAN側IPで届く。
