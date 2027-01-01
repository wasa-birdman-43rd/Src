// 設定の保存を、書込みの途中での電源断と、フラッシュの破損を与えて確かめる。
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <vector>

#include "../../firmware/tail/src/logic/settings.hpp"
#include "check.hpp"
#include "logic/settings.hpp"
#include "settings/store.hpp"

namespace {

using settings::Board;
using settings::load;
using settings::Owner;
using settings::save;
using Value = tail::Settings;

constexpr Owner kOwner = {Board::kTail, 3, {1, 2, 3, 4, 5, 6}};
constexpr std::size_t kSize = sizeof(core::Sealed<settings::Record<Value>>);

// centerだけを変えた設定。どの保存の値かを見分ける。
Value make(int center) {
    const auto c = static_cast<std::int16_t>(center);
    return {{{c, 6300, 8700, 1, 1000, 1000, 0, 0}, {c, 6000, 9800, -1, 400, 500, 1300, 1000}}};
}

// 2つの区画の代わり。書けるバイト数を決めておき、使い切ったら電源が切れたとみなす。
struct Flash {
    std::vector<std::uint8_t> slot[settings::kSlotCount];
    long budget = -1;      // 負なら制限なし
    bool corrupt = false;  // 書いた値が化ける
    int writes[settings::kSlotCount] = {};

    bool read(int index, void* data, std::size_t size) {
        if (budget == 0 || slot[index].size() != size) return false;
        std::memcpy(data, slot[index].data(), size);
        return true;
    }
    bool write(int index, const void* data, std::size_t size) {
        if (budget == 0) return false;
        ++writes[index];
        const auto* bytes = static_cast<const std::uint8_t*>(data);
        slot[index].resize(size);  // 途中で切れたら、残りには前の値が残る
        for (std::size_t i = 0; i < size && budget != 0; ++i) {
            slot[index][i] = bytes[i];
            if (budget > 0) --budget;
        }
        if (corrupt) slot[index][size / 2] ^= 4;
        return budget != 0;
    }
    int center(const Owner& owner = kOwner) {  // 読めた設定のcenter。無ければ0
        const auto loaded = load<Value>(*this, owner);
        if (!loaded) return 0;
        const int value = loaded->value.axis[0].center;
        const Value expected = make(value);
        return std::memcmp(&loaded->value, &expected, sizeof(expected)) == 0 ? value : -1;
    }
    bool only_copy() {
        const auto loaded = load<Value>(*this, kOwner);
        return loaded && loaded->only_copy;
    }
};

// count回保存した後の状態。最後の値は、7000 + count。
Flash saved(int count) {
    Flash flash;
    for (int i = 1; i <= count; ++i) {
        if (!save(flash, kOwner, make(7000 + i))) std::abort();
    }
    return flash;
}

void test_save() {
    Flash flash;
    check(flash.center() == 0, "保存していなければ、使える設定が無い");
    check(save(flash, kOwner, make(7001)) && flash.center() == 7001 && !flash.only_copy(),
          "最初の保存では、2組とも書く");
    bool latest = true, previous = true;
    for (int i = 7002; i <= 7009; ++i) {
        latest &= save(flash, kOwner, make(i)) && flash.center() == i && !flash.only_copy();
        Flash lost[] = {flash, flash};
        for (int slot : {0, 1}) lost[slot].slot[slot].clear();
        previous &= std::min(lost[0].center(), lost[1].center()) == i - 1;
    }
    check(latest, "保存するたびに、新しい値を読める");
    check(previous && flash.writes[0] + flash.writes[1] == 2 + 8,
          "2回目からは古い方だけを書き換え、1つ前の設定を残す");
}

// どこで電源が切れても、前の設定か新しい設定のどちらかを、丸ごと読める。
void test_power_loss() {
    bool whole = true, saved_when_told = true, repaired = true;
    int cases = 0;
    for (const int broken : {-1, 0, 1}) {  // 始める前に壊れている組
        for (const int count : {1, 2, 3}) {
            Flash before = saved(count);
            if (broken >= 0) before.slot[broken][20] ^= 1;
            const int old = before.center();
            for (long budget = 1; budget <= static_cast<long>(kSize) + 1; ++budget) {
                Flash flash = before;
                flash.budget = budget;
                const bool told = save(flash, kOwner, make(7900));
                flash.budget = -1;
                const int now = flash.center();
                whole &= now == old || now == 7900;
                saved_when_told &=
                    told == (budget > static_cast<long>(kSize)) && (!told || now == 7900);
                repaired &=
                    save(flash, kOwner, make(7950)) && flash.center() == 7950 && !flash.only_copy();
                ++cases;
            }
        }
    }
    std::printf("     %d通り\n", cases);
    check(whole, "書込みの途中で電源が切れても、前か新しい設定を丸ごと読める");
    check(saved_when_told, "書き終えたときだけ、保存できたと答える");
    check(repaired, "その後に保存し直せば、2組とも使える");

    bool first = true;
    for (long budget = 1; budget <= 2 * static_cast<long>(kSize); ++budget) {
        Flash flash;
        flash.budget = budget;
        first &= !save(flash, kOwner, make(7001));
        flash.budget = -1;
        first &= flash.center() == (budget >= static_cast<long>(kSize) ? 7001 : 0);
    }
    check(first, "最初の保存の途中で切れたら、書き終えた組だけを使う");
}

void test_corruption() {
    bool other = true, both = true;
    for (const int count : {2, 3}) {
        const Flash flash = saved(count);
        for (std::size_t bit = 0; bit < 8 * kSize; ++bit) {
            int seen[2];
            for (int slot : {0, 1}) {
                Flash broken = flash;
                broken.slot[slot][bit / 8] ^= static_cast<std::uint8_t>(1 << (bit % 8));
                seen[slot] = broken.center();
                other &= broken.only_copy();
                broken.slot[1 - slot][(bit / 8 + 7) % kSize] ^= 1;
                both &= broken.center() == 0;
            }
            other &= std::min(seen[0], seen[1]) == 7000 + count - 1 &&
                     std::max(seen[0], seen[1]) == 7000 + count;
        }
    }
    check(other, "1組のどのビットが壊れても、もう1組を使って知らせる");
    check(both, "2組とも壊れたら、使える設定が無い");

    Flash flash = saved(3);
    flash.corrupt = true;
    const bool told = save(flash, kOwner, make(7900));
    check(!told && flash.center() == 7003 && flash.only_copy(),
          "書いた値が化けたら、保存できなかったと答え、前の設定を残す");
    Flash empty;
    empty.corrupt = true;
    check(!save(empty, kOwner, make(7900)) && empty.writes[1] == 0,
          "最初の組を書けなければ、もう1組には触らない");
}

void test_owner() {
    Flash flash = saved(2);
    Owner board = kOwner, version = kOwner, mac = kOwner;
    board.board = Board::kCockpit;
    version.version = 4;
    mac.mac[5] = 7;
    check(flash.center(board) == 0 && flash.center(version) == 0 && flash.center(mac) == 0,
          "別の基板、別の形式の版、別の個体の設定は使わない");
    check(save(flash, version, make(7100)) && flash.center(version) == 7100 && flash.center() == 0,
          "形式の版が変わったら、2組とも新しい版で保存し直す");
    Flash longer = saved(2);
    for (auto& slot : longer.slot) slot.push_back(0);
    check(longer.center() == 0, "大きさが違う設定は使わない");
}

void test_cockpit() {
    constexpr Owner owner = {Board::kCockpit, cockpit::kSettingsVersion, {1, 2, 3, 4, 5, 6}};
    cockpit::Settings value{};
    value.axis[1].high = {50000, 4500};
    value.trim = {200, 3000};
    Flash flash;
    const bool stored = save(flash, owner, value);
    const auto loaded = load<cockpit::Settings>(flash, owner);
    check(stored && loaded && std::memcmp(&loaded->value, &value, sizeof(value)) == 0,
          "Cockpitの設定も、同じ処理で保存して読める");
}

}  // namespace

int main() {
    test_save();
    test_power_loss();
    test_corruption();
    test_owner();
    test_cockpit();
    return failures == 0 ? 0 : 1;
}
