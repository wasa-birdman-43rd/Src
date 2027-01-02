// 起動直後のGPIOの状態と、外部ウォッチドッグへの信号を、PC上の代用ドライバで確かめる。
#include "board/external_watchdog.hpp"
#include "board/safe_state.hpp"
#include "check.hpp"

namespace {

// 一度も逆のレベルを出さずに、指定したレベルで駆動しているか。
bool driven_only(int gpio, bool level) {
    bool driven = false;
    for (const fake::Event& event : fake::events) {
        if (event.gpio != gpio || !event.drives) continue;
        if (event.level != level) return false;
        driven = true;
    }
    return driven && fake::pins[gpio].mode == GPIO_MODE_OUTPUT && fake::pins[gpio].level == level;
}

bool hi_z(int gpio) {
    const fake::Pin& pin = fake::pins[gpio];
    return pin.configured && pin.mode == GPIO_MODE_DISABLE && !pin.pulled;
}

#if defined(BOARD_COCKPIT) || defined(BOARD_MEASUREMENT)
// 指定したGPIOを最初に操作した順番。操作していなければ -1。
int first_event(int gpio) {
    for (int i = 0; i < static_cast<int>(fake::events.size()); ++i) {
        if (fake::events[i].gpio == gpio) return i;
    }
    return -1;
}
#endif

// WDIに出しているレベル。Hi-Zなら -1。
int wdi() {
    const fake::Pin& pin = fake::pins[board::pin::kWdi];
    return pin.mode == GPIO_MODE_OUTPUT ? pin.level : -1;
}

void test_external_watchdog(bool floating_level) {
    board::enter_safe_state();
    fake::pins[board::pin::kWdi].input = floating_level;
    std::array<std::uint32_t, 2> beats{};
    board::ExternalWatchdog<2> watchdog;

    watchdog.update(beats);
    ++beats[0];
    watchdog.update(beats);
    ++beats[1];
    watchdog.update(beats);
    check(wdi() == -1, "見張るタスクが全部進むまで、WDIはHi-Z");

    fake::events.clear();
    bool toggled = true;
    int level = floating_level;
    for (int i = 0; i < 4; ++i) {
        ++beats[0];
        beats[1] += 5;
        watchdog.update(beats);
        level = !level;
        toggled &= wdi() == level;
    }
    check(toggled, "全部が進むたびにWDIを反転し、最初も必ずエッジを作る");
    int driven = 0;
    for (const fake::Event& event : fake::events) driven += event.drives;
    check(driven == 1, "出力への切替は1回だけで、以後はHi-Zへ戻さない");

    bool stopped = true;
    for (int i = 0; i < 4; ++i) {
        ++beats[i % 2];  // 片方だけが進む
        watchdog.update(beats);
        stopped &= wdi() == level;
    }
    check(stopped, "1つでも止まったら反転しない");
}

void test_levels() {
    constexpr int kPin = board::pin::kPowerMuxSt;
    board::listen(kPin);
    bool same = true;
    for (const bool level : {true, false}) {
        fake::pins[kPin].input = level;
        same &= board::is_high(kPin) == level;
    }
    check(same, "入力のレベルを、逆にせずに読む");
    board::drive(board::pin::kLedStat, false);
    for (const bool level : {true, false}) {
        board::set_level(board::pin::kLedStat, level);
        same &= fake::pins[board::pin::kLedStat].level == level;
    }
    check(same, "出力のレベルを、逆にせずに書く");
}

}  // namespace

int main() {
    // ソフトリセットの直前に、全ピンが危険側のレベルで残っていた場合を想定する。
    for (int gpio = 0; gpio < 49; ++gpio) fake::pins[gpio].level = true;
    fake::pins[board::pin::kCanStb].level = false;

    board::enter_safe_state();

    check(driven_only(board::pin::kCanStb, true), "CANトランシーバがスタンバイ");
    check(hi_z(board::pin::kWdi), "WDIがHi-Z");

#if defined(BOARD_COCKPIT) || defined(BOARD_MEASUREMENT)
    check(driven_only(board::pin::kSdPowerEn, false), "SD電源がOFF");
    const int power_off = first_event(board::pin::kSdPowerEn);
    for (int gpio : {board::pin::kSdClk, board::pin::kSdCmd, board::pin::kSdD0}) {
        check(hi_z(gpio) && first_event(gpio) < power_off, "SD電源を切る前に信号線を離す");
    }
#if defined(BOARD_COCKPIT)
    check(hi_z(board::pin::kSdD3) && first_event(board::pin::kSdD3) < power_off,
          "SD電源を切る前にDAT3を離す");
#endif
#elif defined(BOARD_TAIL)
    check(driven_only(board::pin::kIcsEn, false), "ICSの送信が無効");
#endif

    test_external_watchdog(false);
    test_external_watchdog(true);
    test_levels();

    return failures == 0 ? 0 : 1;
}
