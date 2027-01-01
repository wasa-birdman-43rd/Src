# パイロット用のスマホ表示（草案）

カーナビのように、いますること（直進、右へ、左へ、旋回、減速）を一番大きく出す画面です。琵琶湖と富士川滑空場を切り替えられます。仕様は [Docs](https://github.com/wasa-birdman-43rd/Docs/blob/main/specifications/pilot_display.md) にあります。

> **現在の状態（2027-01-01）**：偽データで動く草案です。計測基板とはつながりません。実機のスマホ、屋外、パイロットでの確認はしていません。コース、境目、減速の位置はすべて仮なので、飛行に使わないでください。

## 動かし方

`web/index.html` をブラウザで開きます。組み立ては要りません。下の操作で会場と場面を選び、「画面だけ」で操作を隠します。画面を2回たたくと戻ります。

## 構成

| ファイル | 内容 |
| --- | --- |
| `web/venues.js` | 会場ごとのコースと、しきい値。**変える値はここだけに書く** |
| `web/core.js` | 案内と警告の判断。画面に触らない |
| `web/frame.js` | 計測基板から受けるデータの形（作業案） |
| `web/demo.js` | 偽データ |
| `web/map.js`、`web/app.js`、`web/style.css` | 地図と画面 |
| `web/lake.js`、`web/field.js` | 地図のデータ。© OpenStreetMap contributors、[ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/) |
| `test/` | PC上の試験 |

## 試験

```sh
node --test apps/pilot/test/*.test.js
```

左右の向き（行きと帰り、滑走路の両方向）、画面どおりに操舵したときに戻れること、欠けた値や古い値の扱い、警告の優先順位、発進から着水・停止までの通しを調べます。GitHub ActionsのCheckでも実行します。
