// サーボ（近藤科学 ICS3.5/3.6）との通信の中身。1回の通信は、指令と返信の組でできている。
//
// ESP-IDFに依存しない。busは、指令を送って返信を受ける部品（実機では drivers/ics_uart.hpp）。
// 動作の正本は、Docsの firmware_design.md §6.5。pは、近藤科学「ICS3.5/3.6ソフトウェア
// マニュアル」2.9のページ。
#pragma once

#include <array>
#include <cstdint>
#include <optional>

#include "settings.hpp"

namespace tail::ics {

// 7ビットずつに分けた位置をつなぐ。範囲外なら、nulloptを返す（p.14）。
[[nodiscard]] inline std::optional<int> join_position(std::uint8_t high, std::uint8_t low) {
    const int position = high << 7 | low;
    if (high > 0x7F || low > 0x7F || position < kIcsMin || position > kIcsMax) return std::nullopt;
    return position;
}

// サーボを動かす。返信に入っている、今の位置を返す。
// 範囲外の位置は送らない。0を送るとサーボが脱力する（p.13）ので、初期化を忘れた値もここで止める。
template <typename Bus>
[[nodiscard]] std::optional<int> move(Bus& bus, int id, int position) {
    if (position < kIcsMin || position > kIcsMax) return std::nullopt;
    const std::array<std::uint8_t, 3> command = {static_cast<std::uint8_t>(0x80 | id),
                                                 static_cast<std::uint8_t>(position >> 7),
                                                 static_cast<std::uint8_t>(position & 0x7F)};
    std::array<std::uint8_t, 3> reply{};
    // 返信の先頭は、サーボの番号。ただし、115200 bpsの番号0だけは0x80になる（p.13）。
    if (!bus.exchange(command, reply) || reply[0] != (id == 0 ? 0x80 : id)) return std::nullopt;
    return join_position(reply[1], reply[2]);
}

// サーボを動かさずに、今の位置を読む（ICS3.6だけ。p.16）。
template <typename Bus>
[[nodiscard]] std::optional<int> measure(Bus& bus, int id) {
    constexpr std::uint8_t kPosition = 0x05;
    const std::array<std::uint8_t, 2> command = {static_cast<std::uint8_t>(0xA0 | id), kPosition};
    std::array<std::uint8_t, 4> reply{};
    if (!bus.exchange(command, reply) || reply[0] != (0x20 | id) || reply[1] != kPosition) {
        return std::nullopt;
    }
    return join_position(reply[2], reply[3]);
}

}  // namespace tail::ics
