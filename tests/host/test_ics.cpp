// サーボとの通信の中身の試験。値は、近藤科学「ICS3.5/3.6ソフトウェアマニュアル」2.9の例を使う。
#include <algorithm>
#include <span>
#include <vector>

#include "check.hpp"
#include "logic/ics.hpp"

namespace {

using namespace tail;
using Bytes = std::vector<std::uint8_t>;

// 受けた指令を覚え、決めた返信を返すサーボの代わり。
struct FakeBus {
    Bytes reply;
    Bytes sent{};

    bool exchange(std::span<const std::uint8_t> command, std::span<std::uint8_t> out) {
        sent.assign(command.begin(), command.end());
        if (reply.size() != out.size()) return false;
        std::copy(reply.begin(), reply.end(), out.begin());
        return true;
    }
};

std::optional<int> move(int id, int position, const Bytes& reply) {
    FakeBus bus{reply};
    return ics::move(bus, id, position);
}

std::optional<int> measure(int id, const Bytes& reply) {
    FakeBus bus{reply};
    return ics::measure(bus, id);
}

void test_move() {
    FakeBus bus{{0x01, 0x3A, 0x4C}};
    check(ics::move(bus, 1, 7500) == 7500 && bus.sent == Bytes{0x81, 0x3A, 0x4C},
          "番号1を7500へ動かす（p.15の例）");
    bus = {{0x80, 0x1B, 0x2C}};
    check(ics::move(bus, 0, 11500) == 3500 && bus.sent == Bytes{0x80, 0x59, 0x6C},
          "番号0の返信は、先頭が0x80（p.13）");
    check(!move(0, 7500, {0x00, 0x3A, 0x4C}) && !move(1, 7500, {0x81, 0x3A, 0x4C}),
          "先頭が決まりと違う返信を使わない");

    bool stopped = true;
    for (int position : {0, -1, 3499, 11501, 16383, 65536 + 7500}) {
        bus = {{0x80, 0x3A, 0x4C}};
        stopped &= !ics::move(bus, 0, position) && bus.sent.empty();
    }
    check(stopped, "範囲外の位置と、脱力の指令（0）は送らない");
}

void test_measure() {
    FakeBus bus{{0x21, 0x05, 0x3A, 0x4C}};
    check(ics::measure(bus, 1) == 7500 && bus.sent == Bytes{0xA1, 0x05},
          "動かさずに位置を読む（p.16）");
    check(measure(0, {0x20, 0x05, 0x3A, 0x4C}) == 7500, "番号0でも、読出しの返信は決まりどおり");
    check(!measure(1, {0x20, 0x05, 0x3A, 0x4C}) && !measure(1, {0x21, 0x01, 0x3A, 0x4C}),
          "ほかのサーボの返信と、別の項目の返信を使わない");
}

void test_broken_reply() {
    check(!move(1, 7500, {}) && !measure(1, {0x21, 0x05, 0x3A}), "返信が足りなければ使わない");
    check(!move(1, 7500, {0x01, 0xBA, 0x4C}) && !move(1, 7500, {0x01, 0x3A, 0xCC}) &&
              !move(1, 7500, {0x01, 0x00, 0x00}) && !move(1, 7500, {0x01, 0x7F, 0x7F}),
          "あり得ない位置の返信を使わない");
}

}  // namespace

int main() {
    test_move();
    test_measure();
    test_broken_reply();
    return failures != 0;
}
