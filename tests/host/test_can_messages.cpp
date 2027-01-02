// 操舵CANの8バイトを、Docsの決定（2027-01-01_can-steering-frames、2027-01-02_power-over-can、
// 2027-01-02_status-can）の表と照らす。
#include "check.hpp"
#include "protocol/can_messages.hpp"

namespace {

using namespace protocol;

// Docsに書いた例。ビルドのときにも確かめられる。
constexpr Stick kExample{{1000, -2500}, {true, true}, 258};
constexpr Payload kExampleBytes = {0xE8, 0x03, 0x3C, 0xF6, 0x02, 0x01, 0x03, 0x10};
static_assert(pack(kExample) == kExampleBytes);
static_assert(Stick::kId == 0x020 && Trim::kId == 0x021 && TailTrim::kId == 0x245);
static_assert(pack(Power{kTailBatteryId, 11100, -250, true, 258}) ==
              Payload{0x5C, 0x2B, 0x06, 0xFF, 0x02, 0x01, 0x01, 0x10});
static_assert(kCockpitBatteryId == 0x221 && kCockpitVddId == 0x223 && kCockpitBuckId == 0x224);
static_assert(kTailBatteryId == 0x241 && kTailVddId == 0x243 && kTailBuckId == 0x244 &&
              kTailRudderId == 0x246 && kTailElevatorId == 0x247);

static_assert(TimeSync::kId == 0x220 && kCockpitBootId == 0x22F && TailDiagnostics::kId == 0x242);
static_assert(ServoCommand::kId == 0x248 && ServoPosition::kId == 0x249 && kTailBootId == 0x24F);

void test_status() {
    check(pack(TimeSync{0x12345678, 0xABCD, 0xF123}) ==
              Payload{0x78, 0x56, 0x34, 0x12, 0xCD, 0xAB, 0x23, 0x11},
          "時刻同期の並び。番号が12ビットを超えても、版を壊さない");
    check(pack(Boot{kTailBootId, 0x1234ABCD, 0xBEEF, 15, false, true, false}) ==
                  Payload{0xCD, 0xAB, 0x34, 0x12, 0xEF, 0xBE, 0x3E, 0x10} &&
              pack(Boot{kCockpitBootId, 0xFFFFFFFF, 0, 0, true, false, true}) ==
                  Payload{0xFF, 0xFF, 0xFF, 0xFF, 0, 0, 0x41, 0x10},
          "起動報告の並び");
    check(pack(TailDiagnostics{0x1234, 5, 6, 7, 8, 255, 15}) ==
              Payload{0x34, 0x12, 5, 6, 7, 8, 0xFF, 0x1F},
          "Tailの診断の並び");
    check(pack(ServoCommand{{{27000, -27000}, {true, false}, 1023}, 258}) ==
                  Payload{0x78, 0x69, 0x88, 0x96, 2, 1, 0xFD, 0x1F} &&
              pack(ServoCommand{{{0, 0}, {false, true}, 1024}, 0}) ==
                  Payload{0, 0, 0, 0, 0, 0, 2, 0x10},
          "サーボへ送った指令の並び。角度の端と、組の番号の折り返し");

    const ServoAngles none{{0, 0}, {false, false}, 0};
    const auto state = [&](ServoPosition m) {
        const Payload payload = pack(m);
        return payload[4] | payload[5] << 8;
    };
    check(state({none, {4, 0}, {}, {}, false, 0}) == 4 &&
              state({none, {0, 4}, {}, {}, false, 0}) == 4 << 3 &&
              state({none, {}, {true, false}, {}, false, 0}) == 1 << 6 &&
              state({none, {}, {false, true}, {}, false, 0}) == 1 << 7 &&
              state({none, {}, {}, {true, false}, false, 0}) == 1 << 8 &&
              state({none, {}, {}, {false, true}, false, 0}) == 1 << 9 &&
              state({none, {}, {}, {}, true, 0}) == 1 << 10 &&
              state({none, {}, {}, {}, false, 3}) == 3 << 11,
          "操舵の状態のビット");
}

void test_bits() {
    const Payload rudder_only = pack(Stick{{0, 0}, {true, false}, 0});
    const Payload elevator_only = pack(Stick{{0, 0}, {false, true}, 0});
    check(rudder_only[6] == 1 && elevator_only[6] == 2, "ビット0がラダー、ビット1がエレベーター");
    check(pack(Trim{{0, 10000}, 0xABCD}) == Payload{0, 0, 0x10, 0x27, 0xCD, 0xAB, 0, 0x10},
          "トリムの並び");
    check(pack(TailTrim{{0, -10000}, true, false, 7}) == Payload{0, 0, 0xF0, 0xD8, 7, 0, 1, 0x10} &&
              pack(TailTrim{{0, 0}, false, true, 0}) == Payload{0, 0, 0, 0, 0, 0, 2, 0x10},
          "Tailが持つトリムの並び");
    check(pack(Power{0x241, 40958, 16383, true, 65535}) ==
                  Payload{0xFE, 0x9F, 0xFF, 0x3F, 0xFF, 0xFF, 1, 0x10} &&
              pack(Power{0x241, 0, 0, false, 1}) == Payload{0, 0, 0, 0, 1, 0, 0, 0x10},
          "電圧と電流の並び。測れる範囲の端と、測れなかったとき");
}

void test_round_trip() {
    bool same = true;
    for (int value = kCommandMin; value <= kCommandMax; ++value) {
        const auto v = static_cast<std::int16_t>(value);
        const auto opposite = static_cast<std::int16_t>(-value);
        const auto sequence = static_cast<Sequence>(value * 7);
        const auto stick =
            unpack<Stick>(pack(Stick{{v, opposite}, {value % 2 == 0, value % 3 == 0}, sequence}));
        const auto trim = unpack<Trim>(pack(Trim{{opposite, v}, sequence}));
        const auto tail = unpack<TailTrim>(
            pack(TailTrim{{v, opposite}, value % 3 == 0, value % 2 == 0, sequence}));
        same &= stick && stick->stick[0] == v && stick->stick[1] == opposite &&
                stick->valid[0] == (value % 2 == 0) && stick->valid[1] == (value % 3 == 0) &&
                stick->sequence == sequence;
        same &=
            trim && trim->trim[0] == opposite && trim->trim[1] == v && trim->sequence == sequence;
        same &= tail && tail->trim[0] == v && tail->trim[1] == opposite &&
                tail->received == (value % 3 == 0) && tail->launch == (value % 2 == 0) &&
                tail->sequence == sequence;
    }
    check(same, "詰めて取り出すと、元の値に戻る");
}

void test_refused() {
    bool only_one = true;
    for (int version = 0; version < 16; ++version) {
        Payload payload = kExampleBytes;
        payload[7] = static_cast<std::uint8_t>(version << 4);
        only_one &= unpack<Stick>(payload).has_value() == (version == kVersion);
    }
    check(only_one, "版の違うフレームを捨てる");

    bool refused = true;
    for (const int value : {-32768, -10001, 10001, 32767}) {
        const auto v = static_cast<std::int16_t>(value);
        for (const Payload& payload :
             {pack(Stick{{v, 0}, {true, true}, 1}), pack(Stick{{0, v}, {true, true}, 1})}) {
            refused &=
                !unpack<Stick>(payload) && !unpack<Trim>(payload) && !unpack<TailTrim>(payload);
        }
    }
    check(refused, "範囲外の値のフレームを捨てる");

    Payload ones{};
    ones.fill(0xFF);
    check(!unpack<Stick>(Payload{}) && !unpack<Stick>(ones), "全部0か全部1のフレームを捨てる");

    Payload later = kExampleBytes;
    later[6] |= 0xFC;
    later[7] |= 0x0F;
    const auto got = unpack<Stick>(later);
    check(got && got->stick[1] == -2500 && got->valid[0] && got->valid[1],
          "予約のビットに何か入っていても、読まずに受ける");
}

}  // namespace

int main() {
    test_bits();
    test_status();
    test_round_trip();
    test_refused();
    return failures == 0 ? 0 : 1;
}
