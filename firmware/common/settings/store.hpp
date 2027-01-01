// 設定の保存。2つの場所に1組ずつ置き、正しい組のうち新しい方を使う。
//
// ESP-IDFに依存しない。フラッシュの読み書きは、storageとして受け取る
// （実機では platform/settings_nvs.hpp）。動作の正本は、Docsの firmware_design.md §10.1。
//
// ここでは、壊れていないことと、この基板の設定であることだけを確かめる。値の範囲は、
// 保存する前と使う前に、それぞれの基板の is_valid() で確かめる。
#pragma once

#include <array>
#include <cstdint>
#include <cstring>
#include <optional>

#include "core/sealed.hpp"

namespace settings {

inline constexpr int kSlotCount = 2;

enum class Board : std::uint32_t { kCockpit = 1, kTail = 2, kMeasurement = 3 };

// 設定の持ち主。1つでも違えば、その設定を使わない。
struct Owner {
    Board board;
    std::uint16_t version;  // 設定の形式の版
    std::array<std::uint8_t, 6> mac;

    bool operator==(const Owner&) const = default;
};

template <typename T>
struct Record {
    Owner owner;
    std::uint32_t sequence;  // 保存するたびに1増やす。大きい方が新しい
    T value;
};

template <typename T>
struct Loaded {
    T value;
    // もう1組が使えず、値は1つ前の設定かもしれない。操舵は続けてよいが、知らせる。
    bool only_copy;
};

template <typename T, typename Storage>
[[nodiscard]] std::optional<Record<T>> read_slot(Storage& storage, const Owner& owner, int slot) {
    core::Sealed<Record<T>> stored{};
    Record<T> record{};
    if (!storage.read(slot, &stored, sizeof(stored)) || !stored.open(record)) return std::nullopt;
    if (record.owner != owner) return std::nullopt;
    return record;
}

template <typename T>
struct Slots {
    std::optional<Record<T>> record[kSlotCount];
    int newest;  // 使う組の番号。使える組が無ければ -1
};

template <typename T, typename Storage>
Slots<T> read_slots(Storage& storage, const Owner& owner) {
    Slots<T> slots{{read_slot<T>(storage, owner, 0), read_slot<T>(storage, owner, 1)}, -1};
    const auto& [a, b] = slots.record;
    if (a) slots.newest = 0;
    if (b && (!a || b->sequence > a->sequence)) slots.newest = 1;
    return slots;
}

// 2組とも使えないときは、nulloptを返す。呼ぶ側は、既定値で代用せず、操舵を始めない。
template <typename T, typename Storage>
[[nodiscard]] std::optional<Loaded<T>> load(Storage& storage, const Owner& owner) {
    const Slots<T> slots = read_slots<T>(storage, owner);
    if (slots.newest < 0) return std::nullopt;
    return Loaded<T>{slots.record[slots.newest]->value, !slots.record[0] || !slots.record[1]};
}

// 今使っている組を残し、もう片方へ書く。使える組が無ければ、両方へ書く。
// 途中で電源が切れても、今使っている組は残る。falseなら、保存し直す。
template <typename T, typename Storage>
[[nodiscard]] bool save(Storage& storage, const Owner& owner, const T& value) {
    const Slots<T> slots = read_slots<T>(storage, owner);
    const std::uint32_t last = slots.newest < 0 ? 0 : slots.record[slots.newest]->sequence;

    core::Sealed<Record<T>> written{};
    written.seal({owner, last + 1, value});
    for (int slot = 0; slot < kSlotCount; ++slot) {
        if (slot == slots.newest) continue;
        core::Sealed<Record<T>> read_back{};
        if (!storage.write(slot, &written, sizeof(written)) ||
            !storage.read(slot, &read_back, sizeof(read_back)) ||
            std::memcmp(&written, &read_back, sizeof(written)) != 0) {
            return false;
        }
    }
    return true;
}

}  // namespace settings
