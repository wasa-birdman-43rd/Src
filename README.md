# WASA 43代 鳥人間電装 ファームウェア

操舵基板（Cockpit・Tail）のファームウェアを管理します。設計方針・仕様・試験記録は [Docs](https://github.com/wasa-birdman-43rd/Docs#readme)、回路図とPCBは [Hard](https://github.com/wasa-birdman-43rd/Hard#readme) を参照してください。

> **現在の状態（2026-12-22）**：起動確認だけです。GPIOを安全側に設定し、STAT LEDを点滅させます。操舵、CAN、外部ウォッチドッグの更新は未実装で、実機では未確認です。

## 構成

| 場所 | 内容 |
| --- | --- |
| `firmware/cockpit/` | Cockpit操舵基板のPlatformIOプロジェクト |
| `firmware/tail/` | Tail操舵基板のPlatformIOプロジェクト |
| `firmware/common/board/pins.hpp` | 両基板のGPIO割当。重複と使用禁止ピンをビルド時に検査する |
| `firmware/common/board/safe_state.hpp` | 起動直後にGPIOを安全側へ戻す処理 |
| `firmware/common/protocol/can_messages.hpp` | 操舵CANの共有定義 |
| `tests/` | PC上で動く検査。GPIO割当、起動直後の状態、Docsとの一致 |

## ビルドと書込み

[PlatformIO](https://platformio.org/) を使います。ESP-IDFとコンパイラは初回のビルドで自動的に入るので、別にインストールする必要はありません。

**書き込む前に、サーボを外すか、サーボの周辺の安全を確認してください。**

### VSCodeを使う場合

1. 拡張機能「PlatformIO IDE」を入れる。
2. このリポジトリをクローンする。非公開なので、GitHubへのサインインが必要。
3. 「フォルダーを開く」で `firmware/cockpit` か `firmware/tail` を開く。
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

### 版の記録と設定の変更

- 起動ログの `version` はコミットのハッシュです。試験記録に残してください。`-dirty` が付いていれば、コミットしていない変更が入っています。
- `sdkconfig.defaults` を変えたら、生成済みの `sdkconfig.cockpit`／`sdkconfig.tail` を消してからビルドしてください。残っていると古い値が優先されます。

## 自動検査

Pull Requestと `main` への反映時に、GitHub Actionsが次を実行します。

| 名前 | 内容 | 実行する条件 |
| --- | --- | --- |
| Check | 共通ヘッダのテスト、GPIO割当とDocsの照合、書式 | すべての変更 |
| Build | 両基板のビルド。未使用の変数など一部を除き、警告はエラーになる（ESP-IDFの既定） | `firmware/` などビルドに関係する変更 |

- `main` のビルド結果（書込み用のファイルとELF）は、GitHubのActionsの実行結果から90日間ダウンロードできます。
- 「書式」で失敗したら、VSCodeで該当ファイルを開き、右クリックの「ドキュメントのフォーマット」を実行してください。設定は `.clang-format` にあります。
- 「GPIO割当をDocsと照合」で失敗したら、`pins.hpp` とDocsの仕様書のどちらが正しいかを確認し、ずれている方を直してください。Docsは `main` ブランチと比べます。

## 決まっていないこと

| 項目 | 現在の扱い | 決める場所 |
| --- | --- | --- |
| CAN ID、バイト順、ペイロード | 定義していない。`protocol::kFrozen` が `false` の間は送受信を組み込まない | [CAN ID台帳](https://github.com/wasa-birdman-43rd/Docs/blob/main/interface/can_id_list.md) ／ [操舵CAN共通仕様](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/steering_can_interface.md) |
| 開発環境（pioarduinoかESP-IDFか） | 両基板ともESP-IDF v5.5.3で仮置き | [Cockpit仕様 §19.3](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/cockpit_control_board_spec.md#193-ファームウェアで決めること未凍結) |
| 飛行用ビルドの設定（ログ停止など） | 未作成 | [Cockpit仕様 §15.6](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/cockpit_control_board_spec.md#156-診断記録microsd未凍結) |

## 変更するとき

`main` に直接書かず、ブランチを作ってPull Requestを出します。実装とレビューの決まりは [AGENTS.md](AGENTS.md) にあります。
