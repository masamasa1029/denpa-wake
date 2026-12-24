# denpa-wake

denpa (テレビ録画サーバー) の次の録画予約に合わせて、PCを電源オフ状態から
RTCアラームで起こすための小さなWeb画面と仕組み。

注意: Web画面には認証がありません。LAN内からなら誰でも電源を切れます。
インターネットへ公開しないでください。

対応OSはLinuxのみです（Ubuntuなどで確認）。RTCアラーム（`/dev/rtc0`・rtcwake）と
systemd経由の電源オフを使うため、WindowsやmacOSでは動きません。
Windows/macOS上のDockerでも、ホストのRTCには届かないため使えません。

## 仕組み

- 録画予約を入れたら、Web画面で「起動予約を仕込む」→「電源オフ」
- 次の予約の開始10分前にRTCアラームで起きる
- RTCで起きた回だけ、録画・エンコード・視聴が無く、次の予約まで70分以上
  ある状態が15分続いたら、次の起動予約を仕込んで自動で電源を切る
- 手動で起こした回は落とさない。毎朝のEPGチェックもしない
- denpaに繋がらないときは仮データへ逃げず、仕込みを拒否する
  (仮データは `MOCK_RESERVATION=1` の明示時のみ)

## 動かし方

cloneは不要で、compose.ymlと.envの2ファイルだけで動く。

```sh
mkdir denpa-wake && cd denpa-wake
curl -O https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/compose.yml
curl -o .env https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/.env.example
# .env の HOST_IP と DENPA_WAKE_HOSTNAME を合わせる
docker compose pull    # GHCRの公開イメージを取得
docker compose up -d
```

既定はdry-runで、`.env` の `DRY_RUN=0` で実際に電源操作する。
導入と更新の手順は INSTALL.md。

Dockerを使わず直接動かす場合はNode.js 22以降で `node src/server.ts`。
環境変数は src/server.ts 冒頭のコメント参照。

## ファイル構成

- `src/server.ts` … 入口。APIの振り分けと見張りの起動
- `src/config.ts` … 環境変数の読み取りと型
- `src/denpa.ts` … denpaのAPI連携 (予約・録画状態・視聴接続)
- `src/power.ts` … RTCアラーム・電源オフ・起動予約の記録
- `src/watcher.ts` … 自動電源オフの見張り (5分ごとの判定)
- `src/settings.ts` … Web画面から変えられる設定の保存
- `src/page.ts` … Web画面のHTML生成

## ライセンス

MIT License です。詳細は [LICENSE](LICENSE) を参照してください。
