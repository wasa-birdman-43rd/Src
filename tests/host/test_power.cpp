// 電圧と電流の監視を、INA226の模型につないで確かめる。
#include <algorithm>
#include <cstdio>
#include <functional>
#include <span>
#include <string>

#include "check.hpp"
#include "ina226_model.hpp"
#include "power/monitor.hpp"

namespace {

using power::kCockpitChannels;
using power::kTailChannels;

constexpr int kTurns = 10;      // 一巡の回数
constexpr int kMaxWaits = 420;  // 1回のpoll()の待ち。1回5 µsなので、約2 ms
constexpr char kNone[] = " batt_mv=none batt_ma=none";

// 電池から順に、12.6 V・1.5 A、3.3 V・0.05 A、3.3 V・0.099 A、ラダー12.5 V・-0.02 A、
// エレベーター12.4 V・3.9 A。
struct Rig {
    Wires wires;
    power::Monitor<Wires> monitor;

    explicit Rig(std::span<const power::Channel> channels = kTailChannels)
        : monitor(wires, channels) {
        constexpr std::uint8_t kAddress[] = {0x41, 0x45, 0x4F, 0x44, 0x40};  // 回路図の値
        constexpr std::uint16_t kShunt[] = {3000, 200, 396, 0xFFB0, 15600};
        constexpr std::uint16_t kBus[] = {10080, 2640, 2640, 10000, 9920};
        for (std::size_t i = 0; i < channels.size(); ++i) {
            wires.chips.emplace_back(kAddress[i]);
            wires.chips[i].reg[1] = kShunt[i];
            wires.chips[i].reg[2] = kBus[i];
        }
    }
    Rig(const Rig&) = delete;

    // 一巡させ、1回の待ちの最大を返す。
    int round() {
        int longest = 0;
        for (int i = 0; i < kTurns; ++i) {
            wires.waits = 0;
            monitor.poll();
            longest = std::max(longest, wires.waits);
        }
        return longest;
    }
    void start() {
        monitor.begin();
        round();
        round();
    }
    std::string answer() const {
        usb::Reply reply(7);
        monitor.answer(reply);
        const std::string line(reply.finish());
        return line.substr(0, line.find('*'));
    }
    bool has(const char* text) const { return answer().find(text) != std::string::npos; }
};

constexpr char kTailAnswer[] =
    "$7 ok batt_mv=12600 batt_ma=1500 buck_mv=3300 buck_ma=50 vdd_mv=3300 vdd_ma=99"
    " rudder_mv=12500 rudder_ma=-20 elevator_mv=12400 elevator_ma=3900 not_read=";

void test_normal() {
    Rig tail;
    tail.monitor.begin();
    check(tail.wires.begun, "始めるときに、線を使えるようにする");
    tail.monitor.poll();
    check(tail.wires.chips[0].idle(), "書いた後は、STOPで通信を終える");
    for (int i = 1; i < kTurns; ++i) tail.monitor.poll();
    check(tail.has(kNone) && tail.has("elevator_ma=none not_read=5"),
          "設定を書いた回は、値を返さない");
    bool set = true;
    for (const Ina226& chip : tail.wires.chips) set &= chip.reg[0] == 0x44F7;
    check(set, "全部に、平均の設定を書く");
    const int waits = tail.round();
    check(tail.answer() == std::string(kTailAnswer) + "5", "Tailの5か所を、単位を直して返す");
    std::printf("     1回の待ちは最大%d回（約%.1f ms）\n", waits, waits * 0.005);
    check(waits < 320, "1回に1個だけ読む");

    Rig cockpit(kCockpitChannels);
    cockpit.start();
    check(cockpit.answer() ==
              "$7 ok batt_mv=12600 batt_ma=750 buck_mv=3300 buck_ma=50 vdd_mv=3300 vdd_ma=99"
              " not_read=3",
          "Cockpitの3か所。電池のシャントは、Tailの2倍の10 mΩ");
}

void test_limits() {
    Rig rig;
    rig.wires.chips[0].reg[1] = 0x7FFF;
    rig.wires.chips[1].reg[1] = 0x8000;
    rig.wires.chips[2].reg[1] = rig.wires.chips[2].reg[2] = 0;
    rig.wires.chips[3].reg[2] = 0x7FFF;
    rig.wires.chips[4].reg[2] = 0x8000;
    rig.start();
    check(rig.has("batt_ma=16383 ") && rig.has("buck_ma=-8192 "),
          "測れる範囲の端でも、桁があふれない");
    check(rig.has("vdd_mv=0 vdd_ma=0 ") && rig.has("rudder_mv=40958 "), "0も値として返す");
    check(rig.has("elevator_mv=none elevator_ma=none"), "あり得ない電圧は捨てる");
}

// 送る側が次に受け取る1本の、ID、電圧、電流、有効、番号
std::string taken(power::Outbox& outbox, const Rig& rig) {
    const auto report = outbox.take(rig.monitor.reports());
    if (!report) return "なし";
    char text[64];
    std::snprintf(text, sizeof(text), "%X %d %d %d %d", static_cast<unsigned>(report->id),
                  report->millivolts, report->milliamps, report->valid, report->sequence);
    return text;
}

void test_outbox() {
    Rig tail;
    power::Outbox outbox;
    check(taken(outbox, tail) == "なし", "測る前は、送らない");
    tail.start();
    bool same = true;
    for (const char* wanted : {"241 12600 1500 1 2", "244 3300 50 1 2", "243 3300 99 1 2",
                               "246 12500 -20 1 2", "247 12400 3900 1 2", "なし"}) {
        same &= taken(outbox, tail) == wanted;
    }
    check(same, "Tailの5か所を、場所ごとのIDで1回ずつ送る");
    tail.wires.chips[0].alive = false;
    tail.monitor.poll();
    tail.monitor.poll();
    check(taken(outbox, tail) == "241 0 0 0 3" && taken(outbox, tail) == "244 3300 50 1 3" &&
              taken(outbox, tail) == "なし",
          "測れなかった回は、前の値ではなく、測れていないことを送る");

    power::Reports reports{};
    power::Outbox wrapping;
    bool all = true;
    for (int i = 0; i < 65537; ++i) {  // 番号は、65535の次に0へ戻る
        ++reports[0].sequence;
        all &= wrapping.take(reports).has_value() && !wrapping.take(reports);
    }
    check(all, "番号が一回りしても、1回ずつ送る");

    Rig cockpit(kCockpitChannels);
    cockpit.start();
    power::Outbox other;
    check(taken(other, cockpit) == "221 12600 750 1 2" &&
              taken(other, cockpit) == "224 3300 50 1 2" &&
              taken(other, cockpit) == "223 3300 99 1 2" && taken(other, cockpit) == "なし",
          "Cockpitは3か所");
}

void test_not_begun() {
    Rig rig;
    rig.round();
    check(!rig.wires.begun && rig.wires.edges == 0 && rig.answer() == "$7 err code=power_stopped",
          "始めなければ、線に触らず、止めてあると答える");
    power::Outbox outbox;
    check(taken(outbox, rig) == "なし", "始めなければ、CANへ送らない");
}

void test_absent() {
    Rig rig;
    rig.wires.chips[3].alive = false;
    rig.start();
    check(rig.has("batt_mv=12600") && rig.has("rudder_mv=none rudder_ma=none elevator_mv=12400"),
          "1個が応えなくても、ほかは読める");
    rig.wires.chips[3].alive = true;
    rig.round();
    rig.round();
    check(rig.has("rudder_mv=12500"), "応えるようになれば、値が戻る");
    rig.wires.chips[3].alive = false;
    rig.round();
    check(rig.has("rudder_mv=none"), "応えなくなったら、前の値を返さない");
    for (Ina226& chip : rig.wires.chips) chip.alive = false;
    check(rig.round() < 30, "応えない相手は、0.15 msで諦める");
}

void test_setting_lost() {
    Rig rig;
    rig.start();
    rig.wires.chips[0].reg[0] = 0x4127;
    rig.round();
    const bool dropped = rig.has(kNone);
    rig.round();
    check(dropped && rig.has("batt_mv=12600") && rig.wires.chips[0].reg[0] == 0x44F7,
          "設定が消えていたら、書き直す");
}

// 最初の2個を読む間の、あらゆる所で壊す。壊れた値を返さず、直したら二巡で読めるか
// （一巡目は、設定を書くだけのことがある）。
void break_anywhere(const char* name, const std::function<void(Wires&)>& break_it,
                    const std::function<void(Wires&)>& repair) {
    const std::span two(kTailChannels, 2);
    const std::string batt = " batt_mv=12600 batt_ma=1500", buck = " buck_mv=3300 buck_ma=50";
    const std::string no_batt = kNone, no_buck = " buck_mv=none buck_ma=none";
    bool honest = true, bounded = true, recovered = true;
    int positions = 0;
    for (const bool first : {true, false}) {  // 設定を書く最初の一巡と、読むだけの一巡
        for (int at = 1;; ++at) {
            Rig rig(two);
            first ? rig.monitor.begin() : rig.start();
            rig.wires.edges = 0;
            rig.wires.event_at = at;
            rig.wires.event = [&] { rig.wires.change([&] { break_it(rig.wires); }); };
            bounded &= rig.round() <= kMaxWaits;
            if (rig.wires.edges < at) break;
            ++positions;
            honest &= (rig.has(batt.c_str()) || rig.has(no_batt.c_str())) &&
                      (rig.has(buck.c_str()) || rig.has(no_buck.c_str()));
            bounded &= rig.round() <= kMaxWaits;
            rig.wires.change([&] { repair(rig.wires); });
            rig.wires.wait();
            rig.round();
            rig.round();
            recovered &= rig.has((batt + buck).c_str());
        }
    }
    std::printf("-- %s（%d通り）\n", name, positions);
    check(honest, "正しい値か none だけを返す");
    check(bounded, "決まった回数の待ちで戻る");
    check(recovered, "直ったら、また読める");
}

void test_broken() {
    break_anywhere(
        "SDAがGNDと短絡", [](Wires& w) { w.sda_shorted = true; },
        [](Wires& w) { w.sda_shorted = false; });
    break_anywhere(
        "SCLがGNDと短絡", [](Wires& w) { w.scl_shorted = true; },
        [](Wires& w) { w.scl_shorted = false; });
    break_anywhere(
        "SCLが15 µsだけLOWになる",
        [](Wires& w) {
            w.scl_shorted = true;
            w.heal_in = 3;
        },
        [](Wires&) {});
    break_anywhere(
        "INA226の1個が、途中で止まる", [](Wires& w) { w.chips[1].alive = false; },
        [](Wires& w) {
            w.chips[1].stop();
            w.chips[1].alive = true;
        });
}

// ESP32だけが再起動し、INA226が読み出しの途中で待っている。
void test_restart() {
    bool recovered = true;
    int stuck = 0;
    for (int at = 1;; ++at) {
        Rig before;
        before.start();
        before.wires.edges = 0;
        before.wires.event_at = at;
        before.wires.event = [&] { before.wires.change([&] { before.wires.master_gone = true; }); };
        before.round();
        if (!before.wires.master_gone) break;
        stuck += !before.wires.sda();
        Rig after;
        after.wires.chips = before.wires.chips;
        after.monitor.begin();
        after.round();
        recovered &= after.answer() == std::string(kTailAnswer) + "0";
    }
    check(stuck > 10, "再起動で、SDAがLOWのまま固着する場合がある");
    check(recovered, "固着していても、最初の一巡で全部読める");
}

}  // namespace

int main() {
    test_normal();
    test_limits();
    test_outbox();
    test_not_begun();
    test_absent();
    test_setting_lost();
    test_broken();
    test_restart();
    return failures == 0 ? 0 : 1;
}
