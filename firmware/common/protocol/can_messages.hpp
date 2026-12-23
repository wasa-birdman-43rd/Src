// 操舵CANの共有定義。CAN IDとペイロードは、このファイルにだけ書く。
//
// 正本はDocsの specifications/steering_can_interface.md と interface/can_id_list.md。
#pragma once

#include <cstdint>

namespace protocol {

// ---- 確定済み（操舵CAN共通仕様 §2・§3） ----

inline constexpr std::uint32_t kBitrate = 500'000;  // CAN 2.0、500 kbps

inline constexpr std::uint32_t kStickCommandHz = 50;  // コックピット→テールの操舵指令（約50 Hz）
inline constexpr std::uint32_t kTimeSyncHz = 10;      // コックピットからの時刻同期（約10 Hz）

inline constexpr std::uint32_t kTimeoutMs = 300;  // CANタイムアウトの初期値
// タイムアウト後、最後の有効なトリム位置へ戻す時間（約0.7 s）
inline constexpr std::uint32_t kReturnToTrimMs = 700;

// 正規化操舵値。-10000〜+10000 を -100〜+100 % として扱う。
using NormalizedCommand = std::int16_t;
inline constexpr NormalizedCommand kCommandMin = -10000;
inline constexpr NormalizedCommand kCommandMax = 10000;

using Sequence = std::uint16_t;

// ---- 未凍結（同 §4・§5） ----
//
// CAN ID、バイト順、ペイロード、フラグのビット割当は決まっていない。
// Cockpit仕様 §7.4〜§7.9 の値（0x020など）は作業案なので、ここには書かない。
// ID台帳で凍結したら、台帳と同時にこのファイルへ定義を追加し、下をtrueにする。
//
// CANを送受信するコードには次の1行を置き、未凍結のまま組み込めないようにする。
//   static_assert(protocol::kFrozen, "CAN IDとペイロードが未凍結です");
inline constexpr bool kFrozen = false;

}  // namespace protocol
