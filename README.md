# denpa-wake

denpa (テレビ録画サーバー) の次の録画予約に合わせて、PCを電源オフ状態から
RTCアラームで起こすための小さなWeb画面と仕組み。

注意: Web画面には認証がありません。LAN内からなら誰でも電源を切ったり、
denpaを更新したりできます。
インターネットへ公開しないでください。

対応OSはLinuxのみです（Ubuntuなどで確認）。RTCアラーム（`/dev/rtc0`・rtcwake）と
systemd経由の電源オフを使うため、WindowsやmacOSでは動きません。
Windows/macOS上のDockerでも、ホストのRTCには届かないため使えません。

## 仕組み

- 録画予約を入れたら、Web画面で「起動予約を仕込む」→「電源オフ」
- 次の予約の開始10分前にRTCアラームで起きる。起床まで23時間を超える
  場合は、途中で一度起きて仕込み直してからまた電源を切る（RTCアラームが
  24時間より先だと効かない機種があるため）
- RTCで起きた回だけ、録画・エンコード・視聴が無く、次の予約まで70分以上
  ある状態が15分続いたら、次の起動予約を仕込んで自動で電源を切る
- 手動で起こした回は落とさない。毎朝のEPGチェックもしない。仕込み後に
  手動起動を挟んでも起きるよう、起動時に仕込み済みのアラームを仕込み直す
- 画面からdenpa本体も更新できる。更新があるときだけボタンが有効になり、
  現在版と更新先を表示する。録画・エンコード・視聴中、次の予約が60分以内の
  ときは実行せず、更新中は電源オフも止める。実行は、既にマウントしてある
  system busソケット経由でsystemdに一時unitを起動させ、ホスト上で
  denpaを入れたユーザーとして公式install.shを流す形で、ホストに常駐や
  unitファイルは増えない。詳しいログは
  `journalctl -u denpa-wake-denpa-update.service`
- denpaに繋がらないときは仮データへ逃げず、仕込みを拒否する
  (仮データは `MOCK_RESERVATION=1` の明示時のみ)

## 動かし方

インストールスクリプト1本で入る。LAN側IPは自動取得し、
~/denpa-wake に compose.yml と .env を置いて、GHCRの公開イメージで起動する。
既定はdry-runで、本番は .env の DRY_RUN=0 にして再起動する。

```sh
curl -fsSL https://raw.githubusercontent.com/masamasa1029/denpa-wake/master/install.sh | sh
```

手で入れる場合は、compose.ymlと.envの2ファイルだけで動く。手順は INSTALL.md。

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
- `src/denpa-update.ts` … denpa更新 (systemdの一時unitでinstall.shを実行)
- `src/dbus.ts` … Node標準ライブラリだけのD-Busクライアント
- `src/page.ts` … Web画面のHTML生成

## ライセンス

MIT License です。詳細は [LICENSE](LICENSE) を参照してください。
