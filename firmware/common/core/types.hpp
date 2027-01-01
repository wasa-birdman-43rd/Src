// 両基板の判断の処理で使う、時刻と軸の定義。
#pragma once

#include <cstdint>

#include "protocol/can_messages.hpp"

namespace core {

using TimeUs = std::int64_t;  // 起動してからの時刻 [µs]

// 軸の番号。配列の添字に使う。
inline constexpr int kRudder = 0;
inline constexpr int kElevator = 1;
inline constexpr int kAxisCount = 2;

inline constexpr bool is_normalized(int value) {
    return value >= protocol::kCommandMin && value <= protocol::kCommandMax;
}

}  // namespace core
