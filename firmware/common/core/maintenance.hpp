// 整備モードの時間。両基板で共通。動作の正本は、Docsの maintenance_tool.md §6。
#pragma once

#include "core/types.hpp"

namespace core {

inline constexpr TimeUs kKeepAliveUs = 3'000'000;  // 仮。要求がこの間届かなければ、通常へ戻る
inline constexpr TimeUs kExitDelayUs = 200'000;    // 仮。maint_exitの応答を送り終えるまで待つ

}  // namespace core
