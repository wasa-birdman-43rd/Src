# WASA 43代 鳥人間電装 ファームウェア

操舵基板（Cockpit・Tail）と計測基板のファームウェアを管理します。設計方針・仕様・試験記録は [Docs](https://github.com/wasa-birdman-43rd/Docs#readme)、回路図とPCBは [Hard](https://github.com/wasa-birdman-43rd/Hard#readme) を参照してください。

> **現在の状態（2027-01-01）**：操縦桿とトリムのボタンから舵までの処理が、全部つながりました。Cockpitは操縦桿を1 msごとに読み、操舵の指令とトリムをCANで50 Hzで送ります。Tailはそれを受けて、サーボを動かします。通信が途絶えると、舵はトリムの位置へ戻ります。操舵に必要なタスクが止まったら再起動するように、内蔵と外部のウォッチドッグで見張ります。PCからUSBで、状態と設定を読み書きし、操縦桿の校正と、舵を1台ずつ動かすこともできます。**確かめたのはPC上の試験とエミュレーターだけで、実機では何も確認していません。** エミュレーターにはCANの模型が無いので、CANの通信そのものも未確認です。計測基板の状態は[下の節](#計測基板)にあります。

人が乗る機体のための開発中のコードです。ほかの機体や用途で正しく動くことは確かめていません。

## 構成

| 場所 | 内容 |
| --- | --- |
| `firmware/cockpit/` | Cockpit操舵基板のPlatformIOプロジェクト |
| `firmware/tail/` | Tail操舵基板のPlatformIOプロジェクト |
| `firmware/measurement/` | 計測基板のPlatformIOプロジェクト |
| `firmware/common/board/pins.hpp` | 全基板のGPIO割当。重複と使用禁止ピンをビルド時に検査する |
| `firmware/common/board/safe_state.hpp` | 起動直後にGPIOを安全側へ戻す処理 |
| `firmware/common/protocol/can_messages.hpp` | 操舵CANのID、8バイトへ詰める処理と取り出す処理 |
| `firmware/common/core/` | 両基板の判断の処理で使う定義と、CRC付きの値（破損を見つける） |
| `firmware/common/board/external_watchdog.hpp` | 外部ウォッチドッグへの信号。操舵に必要なタスクが進んだときだけ反転する |
| `firmware/common/platform/tasks.hpp` | 操舵に必要なタスクを一定の周期で動かし、内蔵ウォッチドッグで見張る |
| `firmware/common/platform/can_bus.hpp` | CANの送受信。受けたものはIDごとに最新の1つだけを持ち、送るものはためない |
| `firmware/common/platform/latest.hpp`、`firmware/common/platform/request_box.hpp` | タスクの間で渡す最新値と、USBから操舵のタスクへ渡す要求 |
| `firmware/common/power/`、`firmware/common/platform/power_lines.hpp` | 電圧と電流の監視。操舵とは独立していて、[止められる](#操舵だけに戻す) |
| `firmware/common/settings/`、`firmware/common/platform/settings_nvs.hpp` | 設定の保存と、USBで読み書きする項目の表。2つの区画に1組ずつ置き、壊れていない新しい方を使う |
| `firmware/common/protocol/usb_line.hpp`、`firmware/common/platform/usb_service.hpp` | PCからUSBで届いた要求に答える |
| `firmware/common/partitions.csv` | フラッシュの区画。全基板で共通 |
| `firmware/cockpit/src/logic/` | CockpitのADCの手順、入力の検査、操舵指令、トリムの判断、整備モード、校正。ハードウェアに依存せず、PC上で試験する |
| `firmware/cockpit/src/drivers/adc_spi.hpp` | 外付けADC（ADS7038）とのSPI通信 |
| `firmware/tail/src/logic/` | Tailの操舵の判断、整備モード、設定の項目。ハードウェアに依存せず、PC上で試験する |
| `firmware/tail/src/drivers/ics_uart.hpp` | サーボとの1本線の通信（ICS）。送受信の切替えを含む |
| `firmware/measurement/src/logic/` | 計測基板のセンサーの手順と、記録の形式。ハードウェアに依存せず、PC上で試験する |
| `apps/pilot/` | パイロット用と追走用のスマホ表示（草案）。[説明](apps/pilot/README.md) |
| `tests/` | PC上で動く検査。GPIO割当、起動直後の状態、外部ウォッチドッグへの信号、操舵の判断、CockpitとTailの結合、ADCとサーボとの通信の中身、整備モード、操縦桿の校正、設定の保存と読み書き、USBの要求と応答、電圧と電流の監視、計測基板のセンサー、CANの受信、記録、Docsとの一致 |
| `tools/board_usb.py` | USBでつないだ基板の種類、版、状態、電圧と電流をPCで読む。設定を読み書きし、操縦桿を校正し、Tailの舵を動かす |
| `tools/measurement_log.py` | 計測基板のmicroSDの記録をCSVに変換する |
| `tools/package.py` | ビルド結果を検査し、書込みパッケージを作る |
| [`CHANGELOG.md`](CHANGELOG.md)、`tools/release_notes.py` | リリースノート（版ごとの変更点）と、それをリリースの説明へ取り出す道具 |
| `tests/check_rules.py`、`.clang-tidy` | [コーディング規則](AGENTS.md#コーディング規則) のうち、機械で分かるものの検査 |

## ビルドと書込み

[PlatformIO](https://platformio.org/) とESP-IDF v5.5.3を使います。ESP-IDFとコンパイラは初回のビルドで自動的に入るので、別にインストールする必要はありません。

**書き込む前に、サーボを外すか、サーボの周辺の安全を確認してください。**

### VSCodeを使う場合

1. 拡張機能「PlatformIO IDE」を入れる。
2. このリポジトリをクローンする。
3. 「フォルダーを開く」で `firmware/cockpit`、`firmware/tail`、`firmware/measurement` のどれかを開く。
4. 画面下のバーのボタンを使う。✓がビルド、→が書込み、コンセントのアイコンがログ表示。

うまくいかないときは、次を確認してください。

- リポジトリのルートを開いていないか。`platformio.ini` が直下に無いため、PlatformIOのプロジェクトとして認識されません。
- 置き場所のパスに空白が入っていないか。空白があるとビルドがエラーで止まります。日本語も避け、`C:\dev\Src` のような短いパスに置いてください。
- 初回のビルドはダウンロードがあるため、数分以上かかります。

### コマンドを使う場合

```sh
pio run -d firmware/tail                  # ビルド
pio run -d firmware/tail -t upload        # USBから書込み
pio device monitor -d firmware/tail       # ログを見る
```

### 基板の状態を読む

USBでつないだ基板に、種類と版（`hello`）か、状態（`status`）を聞きます。読むだけで、設定や動作は変わりません。[pyserial](https://pypi.org/project/pyserial/) が必要です。ログ表示を開いていると同じポートを使えないので、先に閉じてください。ポート名は `python -m serial.tools.list_ports -v` で調べられます。

```sh
pip install pyserial
python tools/board_usb.py COM5 hello      # COM5は、基板のポート名に変える
python tools/board_usb.py COM5 status
```

`status` の項目の意味は [Docs](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/maintenance_tool.md#112-コマンド) にあります。Tailでは舵の位置も読めます（設定が無くても読めます。`-1` は読めていない印です）。CANがつながっていれば、`can` が `active`、Cockpitの `tail_ok` が `1` になります（基板のTAIL_OKのLEDも点きます）。Cockpitでは、操縦桿の指令（10000が100 %）と、入力の異常の種類を読めます。

### 電圧と電流を読む

CockpitとTailの機能です。**実機では何も確かめていません。**

```sh
python tools/board_usb.py COM5 power              # Ctrl+Cで止めるまで表示する
python tools/board_usb.py COM5 power before.txt   # 1回だけ読み、ファイルに残す
```

```text
12:34:56 電池 12.31 V 36 mA | 降圧 3.33 V 88 mA | 3.3 V 3.32 V 85 mA | ラダー 12.30 V 3 mA | エレベーター 読めない
```

表示するのは、約0.5 sごと（`p` は押したとき）に読んだ、約0.08 sの平均です。その間の電流の山や電圧の落ち込みは見えません。電流は、電池から負荷へ流れる向きが正です。「読めない」は、測定のIC（INA226）から値を得られなかった印です。全部が読めないときは、I2Cの線の短絡も疑います。整備モードの中では、`p` で1回読めます。値は表示するだけで、電圧が下がっても警告や停止はしません。異常（パニック、内蔵ウォッチドッグ）で再起動した後は測らず、操舵だけを動かします。次に普通に起動し直すと（電源、RESET、整備モードの終了など）、また測ります。

同じ値を、CANにも送ります。測る場所ごとに1本、約10 Hzです（IDは [CAN ID台帳](https://github.com/wasa-birdman-43rd/Docs/blob/main/interface/can_id_list.md)）。受けて残すのは計測基板です。CANの送受信は、実機では何も確かめていません。CANの送信の誤りが増えている間は、操舵を優先して送りません。

### 操舵だけに戻す

電圧と電流の監視は、次のどちらかで外せます。設定と校正の値は、どちらの版に書き換えても残ります。

- **監視だけを止める**：`firmware/common/power/monitor.hpp` の `kEnabled` を `false` にして書き込みます。操舵の修正は、最新のまま残ります。CANへの送信も止まります。`power` を実行して `power_stopped` と断られれば、止まっています。試験に使うときは、書き換えをコミットしてからビルドします（しないと `version` に `-dirty` が付きます）。
- **操舵までの版に戻す**：監視を入れる前のコミット `9931548` を、隣のフォルダーに取り出して書き込みます。今のフォルダーの変更は残ります。

  ```sh
  git worktree add ../Src-A 9931548
  pio run -d ../Src-A/firmware/tail -t upload
  ```

  `power` を実行して `unknown_command` と断られれば、戻っています。片方の基板だけを戻しても動きます。

### 舵を1台ずつ動かす（整備モード）

Tailだけの機能です。**実機では何も確かめていません。最初は、[実機で初めて動かす手順](https://github.com/wasa-birdman-43rd/Docs/blob/main/tests/steering_first_run.md) の順に、サーボを舵面から外して試してください。サーボをつなぐときは、USBを抜いて電池をつなぎ、その後でUSBをつなぎます。** 機構の当たる位置はまだ決まっていないので、ソフトはそこで止まりません。

```sh
python tools/board_usb.py COM5 maint
```

入ると、舵は今の位置で止まります。`r 7550` でラダーが7550へ、`e +5` でエレベーターの止める位置が5だけ、ゆっくり動きます。`s` で止まり、`q` で終わります。終わるときと、PCとの通信が3 s途絶えたときは、基板が再起動して通常に戻ります。操縦桿の指令が届いている間は入れません。

### 操縦桿を校正する

Cockpitだけの機能です。**実機では何も確かめていません。** 電池をつないで動かし、USBもつないで始めます。電池で動いていなければ取り込みません。

```sh
python tools/board_usb.py COM5 adc        # 操縦桿の値を読む
python tools/board_usb.py COM5 cal        # 校正する
```

`cal` は、ラダーは左・中立・右、エレベーターは前・中立・手前の順に、操縦桿の位置を案内します。その位置で止めてEnterを押すと、0.1 s分の平均を取り込みます。向きは取り込んだ値から決まるので、操縦桿を逆向きに付けていても、設定を直す必要はありません。最後に `y` と答えると保存し、基板が再起動します。片方の軸だけをやり直せますが、両方の軸がそろうまで保存できません。

校正の間、操舵の指令は0・無効になります。終わるときと、PCとの通信が3 s途絶えたときは、基板が再起動して通常に戻ります。

### 設定を読み書きする

CockpitとTailの機能です。ビルドし直さずに、Tailでは舵の中立、上下限、向き、操縦桿とトリムの範囲、発進時のトリムを、Cockpitでは操縦桿の操舵感（なめらかさ、不感帯、効き、中央の穏やかさ）、トリムの量を変えられます。**実機では何も確かめていません。**

```sh
python tools/board_usb.py COM5 get tail.txt      # 今の設定を読み、ファイルに控えを残す
python tools/board_usb.py COM5 write tail.txt    # ファイルの設定を書き込む
```

1. `get` で控えを作り、ファイルの値を直します。設定を保存していない基板では、Tailは全部0、Cockpitは校正の値だけが0になります。舵の位置は、上の整備モードで調べられます。操縦桿の校正の値もファイルに入りますが、控えを同じ基板へ戻すためのものなので、手で直さず、`cal` で取り込んでください。`cal` の後は、`get` で控えを作り直してください。前の控えを書くと、校正も前の値に戻ります。
2. `write` は、今の設定との違いを表示し、`y` と答えると書き込みます。範囲外の値があれば、何も保存しません。
3. 基板が再起動し、読み直した値がファイルと一致したかを表示します。CANでCockpitとつなぎ、操縦桿で舵を動かして、舵面の向きも目で確かめてください。

控えは、作った基板にだけ書き込めます。同じ名前のファイルには上書きしません。項目の意味は [Docs](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/maintenance_tool.md#112-コマンド) にあります。

### 版の記録とビルド設定の変更

- 起動ログの `version` はコミットを表します（ハッシュ。リリースの後は `v0.1.0` や `v0.1.0-2-gハッシュ` の形にもなります）。試験記録に残してください。`-dirty` が付いていれば、コミットしていない変更が入っています。同じフォルダーで前にビルドしていると、版が古いまま残ることがあるので、試験に使う版は、下の `sdkconfig.基板名` を消してからビルドしてください。
- `sdkconfig.defaults` が変わったら（pullで変わったときも）、生成済みの `sdkconfig.基板名`（`sdkconfig.cockpit` など）を消してからビルドしてください。残っていると古い値が優先されます。

## 計測基板

センサー（BMI323、SDP810、BMP580、MB1360、回転数2回路、INA226）を読み、換算前の値をmicroSDに記録します。操舵のCANも聞き、届いたフレームを全部残します。GNSS、スマホへの送信、LoRaは未実装です。PC上の試験とエミュレーターだけで確かめ、**実機では何も確認していません。**

- **カード**：FAT32のものを使います。ファームウェアからはフォーマットしません。記録は `WASA` フォルダに入り、空きが足りなくなると、その中の番号の小さいファイルから消します。
- **読み出し**：カードをPCに挿し、`python3 tools/measurement_log.py <WASAフォルダ> <出力フォルダ>` でCSVに変換します。記録の形式は提案で、変わることがあります。
- **CAN**：計測基板からは何も送りません（[決定](https://github.com/wasa-birdman-43rd/Docs/blob/main/decisions/records/2027-01-02_can-logging.md)）。変換すると、電圧と電流が `can_power.csv`、操縦桿の指令とトリムが `can_steering.csv`（100が100 %）、そのほかが `can_other.csv` に入ります。電圧と電流が届くのは、CockpitとTailの両方が動いている間だけです。
- **その場の確認**：`tools/board_usb.py` の `status` で、値、読めた回数、抜けた数、カードの状態を見られます。読めていないセンサーの値は出ません。`can_n` は届いたCANのフレームの数で、CockpitとTailが動いていれば、1秒に約190増えます。`can_lost` は、そのうち記録する前に捨てた数です。
- **LED**：緑の点滅は記録中、赤の点灯は、高度計を含むセンサーのどれかが読めていない、CANが0.5秒以上届いていない、5秒以上記録できていない、のどれかを示します。机の上で計測基板だけを動かすと、赤は点いたままになります。

## 自動検査

GitHub Actionsが次を実行します。

| 名前 | 内容 | 実行する条件 |
| --- | --- | --- |
| Check | PC上のテスト、コーディング規則、スマホ表示の試験、GPIO割当とDocsの照合、書式 | すべてのPull Request、`main` への反映、毎日6:17ごろ |
| Build | 全基板のビルドと、書込みパッケージの作成。`-Wall` の警告は、未使用の変数など一部を除いてエラーになる（ESP-IDFの既定）。`-Wextra` の警告はエラーにならないので、ログで確かめる | `firmware/` などビルドに関係する変更 |
| Release | CheckとBuildをやり直し、リリースの下書きを作る。説明に `CHANGELOG.md` の変更点を入れる | 手動 |

- 毎日の実行は、Docsだけが変わって `pins.hpp` とずれたときに気付くためのものです。60日間リポジトリに動きが無いと自動で止まるので、Actionsの画面で有効に戻してください。
- 検査が失敗していても、マージできてしまいます。緑になったことを確かめてからマージしてください。GitHubの設定（ブランチの保護）で `check` を必須にすると、緑になるまでマージできなくなります。Buildは関係する変更でしか動かず、必須にするとほかのPull Requestが止まるので、必須にしないでください。
- 「書式」で失敗したら、VSCodeで該当ファイルを開き、右クリックの「ドキュメントのフォーマット」を実行してください。設定は `.clang-format` にあります。
- 「コーディング規則」で失敗したら、表示された行を直してください。手元では `pip install clang-tidy==20.1.0` の後に `python3 tests/check_rules.py` で調べられます。
- 「GPIO割当をDocsと照合」で失敗したら、`pins.hpp` とDocsの仕様書のどちらが正しいかを確認し、ずれている方を直してください。Docsは `main` ブランチと比べます。

### 書込み用ファイルの配布

書込みパッケージは、`bootloader.bin`、`partitions.bin`、`firmware.bin` と、書込み先を書いた `manifest.json` をまとめたzipです。中身の仕様は [Docs](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/maintenance_tool.md#81-書込みパッケージ) にあります。基板の取り違え、コミットとの不一致、設定の領域への上書きがあると、作成が失敗します。

- **試すとき**：`main` のBuildの実行結果からダウンロードします。90日で消えます。
- **残すとき**（飛行に使う版など）：次の手順でリリースを作ります。
  1. [CHANGELOG.md](CHANGELOG.md) の「未リリース」に、変更点がそろっているか確かめる。空だと、リリースを作れません。
  2. Actionsの「Release」で「Run workflow」を押し、`main` を選んで版（例：`v0.1.0`）を入れる。
  3. Releasesにできた下書きに、実機での確認の結果を書く。
  4. 内容を確かめて公開する。公開するまで、タグは付きません。
  5. CHANGELOG.mdの「未リリース」を「v0.1.0（日付）」の形に変え、その上に空の「未リリース」を作る。下書きを作った後に足した行は、「未リリース」に残す。変え忘れると、次のリリースを作れません。

## 決まっていないこと

| 項目 | 現在の扱い | 決める場所 |
| --- | --- | --- |
| 操舵の3本と、電圧と電流の8本のほかの、CAN IDとペイロード | 定義していない。サーボの実位置などの状態と、時刻同期は送らない | [CAN ID台帳](https://github.com/wasa-birdman-43rd/Docs/blob/main/interface/can_id_list.md) ／ [操舵CAN共通仕様](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/steering_can_interface.md) |
| 飛行用ビルドの設定（ログ停止など） | 未作成 | [Cockpit仕様 §12.6](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/cockpit_control_board_spec.md#126-診断記録microsd) |

## 変更するとき

`main` に直接書かず、ブランチからPull Requestを出します。似た機能の変更は、マージした後も同じブランチで続け、Pull Requestごとに新しいブランチを作りません。使う人に関係する変更は、同じPull Requestで [CHANGELOG.md](CHANGELOG.md) の「未リリース」に1行足します。実装とレビューの決まりは [AGENTS.md](AGENTS.md) にあります。

## ライセンス

このリポジトリのコードのライセンスは決めていません。使いたい場合は、Issueで連絡してください。

ビルドした `firmware.bin` には、[ESP-IDF](https://github.com/espressif/esp-idf)（Apache License 2.0）と、ESP-IDFに含まれるソフトウェアが入ります。主なもの（ESP-IDF、FreeRTOS、newlib）のライセンスは、書込みパッケージと一緒に配布する `THIRD_PARTY_LICENSES.txt` にあります。含まれるソフトウェアの一覧は、[ESP-IDFの著作権の説明](https://github.com/espressif/esp-idf/blob/v5.5.3/docs/en/COPYRIGHT.rst) を見てください。
