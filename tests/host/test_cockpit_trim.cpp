// Cockpitのトリムを、ボタンの波形を与えて確かめる。
#include <cstdlib>
#include <optional>

#include "check.hpp"
#include "logic/trim.hpp"

namespace {

using namespace cockpit;

constexpr TimeUs kPeriod = 5'000;

// Tailからの知らせ
protocol::TailTrim held(int trim, bool received = true, bool launch = false) {
    return {{0, static_cast<std::int16_t>(trim)}, received, launch, 0};
}

struct Panel {
    Trim trim;
    TimeUs now = 0;
    bool up = false, down = false;
    std::optional<std::int16_t> value;

    explicit Panel(const TrimSettings& settings = kDefaultTrim, bool adopt = true) {
        trim.begin(settings, now);
        run(50);
        if (adopt) trim.on_readback(held(0));
        run(5);
    }

    void run(int ms) {
        for (int i = 0; i < ms; i += 5) {
            now += kPeriod;
            value = trim.step(up, down, now);
        }
    }
    void press(bool& button, int ms) {
        button = true;
        run(ms);
        button = false;
        run(50);
    }
};

bool near(int a, int b, int tolerance) { return std::abs(a - b) <= tolerance; }

void test_press() {
    Panel panel;
    panel.press(panel.up, 100);
    const bool one_up = panel.value == 150;
    panel.press(panel.up, 480);
    const bool still_one = panel.value == 300;
    panel.press(panel.down, 100);
    check(one_up && still_one && panel.value == 150, "1回の押下で、必ず1段だけ変わる");

    panel.press(panel.up, 5);
    panel.press(panel.up, 10);
    check(panel.value == 150, "10 ms以下の雑音では変わらない");
    for (int i = 0; i < 6; ++i) {  // 押し始めと離し際に、接点が跳ねる
        panel.up = i % 2 == 0;
        panel.run(5);
    }
    panel.up = true;
    panel.run(15);
    panel.up = false;  // 押したと認めた直後に跳ねる
    panel.run(5);
    panel.press(panel.up, 100);
    panel.up = true;
    panel.run(5);
    panel.up = false;
    panel.run(50);
    check(panel.value == 300, "接点が跳ねても、1段だけ変わる");
}

void test_long_press() {
    Panel panel;
    panel.press(panel.up, 1500);
    // 1段と、長押しの約1.0 s × 2500。チャタリングの分だけずれる。
    check(near(*panel.value, 150 + 2500, 60), "長押しは、500 ms後から毎秒25 %で変わる");
    Panel full;
    for (int i = 0; i < 4; ++i) full.press(full.down, 1800);
    check(full.value == -10000, "下限で止まる");
    full.press(full.up, 100);
    check(full.value == -9850, "下限から1段戻る");
    for (int i = 0; i < 7; ++i) full.press(full.up, 1800);
    check(full.value == 10000, "上限で止まる");

    Panel custom({500, 5000});
    custom.press(custom.up, 100);
    Panel invalid({0, 60000});
    invalid.press(invalid.up, 100);
    check(custom.value == 500 && invalid.value == 150, "設定の量を使い、範囲外なら既定の量を使う");
    bool rejected = is_valid(TrimSettings{50, 500}) && is_valid(TrimSettings{500, 5000});
    for (const TrimSettings& s : {TrimSettings{49, 2500}, TrimSettings{501, 2500},
                                  TrimSettings{150, 499}, TrimSettings{150, 5001}}) {
        rejected &= !is_valid(s);
    }
    check(rejected, "範囲外の設定を断る");

    Panel late;
    late.up = true;
    late.run(600);
    const int before = *late.value;
    late.now += 1'000'000;  // トリム入力タスクが止まっていた
    late.run(5);
    check(*late.value - before <= 50, "周期が遅れても、まとめて動かさない");
}

// 線の短絡で押しっぱなしになっても、操縦桿で打ち消せる量しか動かない。
void test_press_limit() {
    bool limited = true;
    for (int per_second : {500, 2500, 5000}) {
        Panel panel({150, static_cast<std::uint16_t>(per_second)});
        panel.up = true;
        panel.run(20000);
        limited &= panel.value <= 3000;
    }
    check(limited, "押し続けても、1回の押下で30 %までしか動かない");
    check(kMaxChangePerPress / protocol::kCommandMax * 1300 <= 400,
          "42代の範囲では、1回の押下の分を操縦桿で打ち消せる");

    Panel panel;
    panel.press(panel.up, 2500);
    const bool first = panel.value == 3000 && !panel.trim.up_stuck();
    panel.press(panel.up, 2500);
    check(first && panel.value == 6000, "上限で止まっても、離してすぐ押し直せば続けて動く");
    panel.press(panel.down, 2500);
    check(panel.value == 3000, "上限は、押すたびに数え直す");
}

void test_both() {
    Panel panel;
    panel.up = panel.down = true;
    panel.run(2000);
    check(panel.value == 0, "同時に押したら、値を変えない");
    panel.up = panel.down = false;
    panel.run(50);
    panel.up = true;
    panel.run(100);
    panel.down = true;
    panel.run(1000);
    const bool kept = panel.value == 150;
    panel.up = panel.down = false;
    panel.run(50);
    panel.press(panel.down, 100);
    check(kept && panel.value == 0, "同時押しが終わったら、また使える");
}

void test_stuck() {
    Panel panel;
    panel.up = true;
    panel.run(3100);
    const int frozen = *panel.value;
    const bool flagged = panel.trim.up_stuck() && !panel.trim.down_stuck();
    panel.run(20000);
    check(flagged && frozen == 3000 && panel.value == frozen,
          "3 s押し続けたら固着とみなし、値を固定する");
    panel.press(panel.down, 100);
    check(panel.value == frozen - 150, "固着しても、反対側のボタンで戻せる");

    panel.up = false;
    panel.run(900);
    panel.press(panel.up, 100);
    const bool ignored = panel.value == frozen - 150 && panel.trim.up_stuck();
    panel.run(1100);
    const bool released = !panel.trim.up_stuck();
    panel.press(panel.up, 100);
    check(ignored && released && panel.value == frozen, "1 s離すまで、固着したボタンを使わない");
}

void test_start() {
    Trim trim;
    trim.begin(kDefaultTrim, 0);
    trim.on_readback(held(0));
    std::optional<std::int16_t> value;
    TimeUs now = 0;
    const auto run = [&](bool up, int ms) {
        for (int i = 0; i < ms; i += 5) value = trim.step(up, false, now += kPeriod);
    };
    run(true, 2000);
    const bool ignored = value == 0;
    run(false, 50);
    run(true, 100);
    check(ignored && value == 150, "起動時に押されていたボタンは、一度離すまで使わない");

    Panel waiting(kDefaultTrim, false);
    waiting.press(waiting.up, 100);
    Panel holding(kDefaultTrim, false);
    holding.down = true;
    holding.run(1000);
    holding.trim.on_readback(held(0));
    holding.run(1000);
    check(holding.value == 0, "下げるボタンも、採用の前から押していたら使わない");
    waiting.up = true;
    waiting.run(1000);
    const bool silent = !waiting.value;
    bool refused = true;
    for (const auto& unusable : {held(1234, false), held(10001), held(-10001)}) {
        waiting.trim.on_readback(unusable);
        waiting.run(5);
        refused &= !waiting.value;
    }
    waiting.trim.on_readback(held(-4321));
    waiting.run(1000);
    check(silent && refused && waiting.value == -4321,
          "Tailの値を採用するまで送らず、押していたボタンは押し直すまで使わない");
    waiting.up = false;
    waiting.run(50);
    waiting.press(waiting.up, 100);
    waiting.trim.on_readback(held(0));
    waiting.run(5);
    check(waiting.value == -4171, "採用は、最初の1回だけ");

    Panel launched(kDefaultTrim, false);
    launched.trim.on_readback(held(1000, false, true));
    launched.run(5);
    check(launched.value == 1000, "発進時のトリムも採用する");
}

void test_corrupted_settings() {
    bool same = true;
    for (int bit = 0; bit < 32; ++bit) {
        const TrimSettings settings = {100, 1000};
        Panel panel(settings);
        const bool found = corrupt(panel.trim, settings, bit);
        panel.press(panel.up, 100);
        const bool step = panel.value == kDefaultTrim.step;
        panel.press(panel.up, 700);  // 長押しは500 ms後から200 ms
        same &= found && step && near(*panel.value, 2 * kDefaultTrim.step + 500, 30);
    }
    check(same, "設定のどのビットが壊れても、初期値の量で動く");
}

}  // namespace

int main() {
    test_press();
    test_long_press();
    test_press_limit();
    test_both();
    test_stuck();
    test_start();
    test_corrupted_settings();
    return failures == 0 ? 0 : 1;
}
