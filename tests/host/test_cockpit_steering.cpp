// Cockpitの入力の検査、操舵指令、送信の判断を、時刻を進めながら確かめる。
#include <cmath>
#include <cstdlib>

#include "check.hpp"
#include "cockpit_rig.hpp"

namespace {

using namespace rig;

constexpr double kPi = 3.14159265358979;

double deflection(int axis, double position) {
    return stick_deflection(make_settings().axis[axis], calibrate(position).wiper);
}

// 操縦桿を止めて十分待ったときの指令。
int settled(int axis, double position) {
    const AxisSettings s = make_settings().axis[axis];
    return static_cast<int>(
        std::lround(shape_command(s, static_cast<float>(deflection(axis, position)))));
}

bool near(int a, int b, int tolerance = 3) { return std::abs(a - b) <= tolerance; }

void test_model() {
    const auto percent = [](double position, Wiring wiring) {
        const Ratios r = solve_joystick(position, wiring);
        return std::pair(r.wiper * 100, r.rtn * 100);
    };
    const auto between = [](double v, double low, double high) { return low <= v && v <= high; };
    bool ok = between(percent(0, Wiring::kGood).first, 6.5, 8.5) &&
              between(percent(1, Wiring::kGood).first, 73.4, 80.0) &&
              between(percent(0.5, Wiring::kGood).first, 41, 44);
    for (double p = 0; p <= 1; p += 0.1) {
        ok &= between(percent(p, Wiring::kGood).second, 6.1, 9.5);
        ok &= between(percent(p, Wiring::kOpenWiper).first, 96, 98);
        ok &= percent(p, Wiring::kOpenTop).second < 1;
        ok &= percent(p, Wiring::kOpenRtn).second < 0.1;
        ok &= between(percent(p, Wiring::kShortTopRtn).first, 23.3, 24.2);
        ok &= between(percent(p, Wiring::kShortRtnWiper).first, 6.3, 23.6);
        ok &= between(percent(p, Wiring::kShortTopWiper).first, 23.3, 80);
    }
    check(ok, "回路の模型が、Cockpit仕様 §8.5の表と合う");
}

void test_command_shape() {
    const Settings all = make_settings();
    AxisSettings s = all.axis[kRudder];
    check(stick_deflection(s, s.minus) == -1 && stick_deflection(s, s.center) == 0 &&
              stick_deflection(s, s.plus) == 1 && stick_deflection(s, 65535) == 1 &&
              stick_deflection(s, 0) == -1,
          "3点校正");
    std::swap(s.minus, s.plus);
    check(stick_deflection(s, s.minus) == -1 && stick_deflection(s, s.plus) == 1 &&
              stick_deflection(s, 65535) == -1 && stick_deflection(s, 0) == 1,
          "＋の端の値の方が小さければ、向きが逆になる");

    bool ok = true;
    for (int deadband : {0, 200, 1000}) {
        for (int gain : {3000, 10000}) {
            for (int softness : {0, 3000, 6000}) {
                s.deadband = static_cast<std::uint16_t>(deadband);
                s.gain = static_cast<std::uint16_t>(gain);
                s.softness = static_cast<std::uint16_t>(softness);
                float previous = shape_command(s, -1);
                ok &= std::abs(previous + gain) < 0.01f;
                for (int i = -1000; i <= 1000; ++i) {
                    const float x = i / 1000.0f;
                    const float y = shape_command(s, x);
                    ok &= y >= previous && y - previous < 0.0035f * gain;  // 単調で、跳ばない
                    ok &= std::abs(y + shape_command(s, -x)) < 0.01f;
                    if (std::abs(i) * 10 <= deadband) ok &= y == 0;
                    previous = y;
                }
                ok &= std::abs(previous - gain) < 0.01f;
            }
        }
    }
    check(ok, "操舵感：端の量、不感帯、左右対称、単調で跳ばない");
    AxisSettings bent = all.axis[kRudder];
    bent.minus = 5000, bent.minus_rtn = 6000;
    bent.center = 27000, bent.center_rtn = 5000;
    bent.plus = 50000, bent.plus_rtn = 4000;
    AxisSettings reversed = bent;
    std::swap(reversed.minus, reversed.plus);
    std::swap(reversed.minus_rtn, reversed.plus_rtn);
    bool interpolated = true;
    for (const AxisSettings& axis : {bent, reversed}) {
        interpolated &= expected_rtn(axis, 5000) == 6000 && expected_rtn(axis, 16000) == 5500 &&
                        expected_rtn(axis, 27000) == 5000 && expected_rtn(axis, 38500) == 4500 &&
                        expected_rtn(axis, 65535) == 4000;
    }
    check(interpolated, "RTNの基準値を、校正の3点の間で補間する");
    check(stick_deflection(bent, 16000) == -0.5f && stick_deflection(bent, 38500) == 0.5f,
          "中立が真ん中から外れていても、両側を別々の幅で割る");
    s.deadband = 0;
    s.softness = 5000;
    s.gain = 10000;
    check(std::abs(shape_command(s, 0.5f) - 3125) < 0.1f, "操舵感：中央の穏やかさの式");
}

void test_settings() {
    const auto rejects = [](auto change) {
        AxisSettings s = make_settings().axis[kElevator];
        change(s);
        return !is_valid(s);
    };
    check(is_valid(make_settings().axis[kRudder]) && is_valid(make_settings().axis[kElevator]),
          "正しい校正を、どちらの向きでも受け入れる");
    check(!is_valid(kDefaultAxis) && is_valid(kDefaultTrim), "始める値だけでは、未校正とする");
    check(rejects([](AxisSettings& s) { s = {}; }) &&
              rejects([](AxisSettings& s) { s.plus = s.minus; }) &&
              rejects([](AxisSettings& s) { s.center = s.minus; }) &&
              rejects([](AxisSettings& s) { s.center = s.plus; }) &&
              rejects([](AxisSettings& s) { s.center = s.minus - 14000; }) &&
              rejects([](AxisSettings& s) { s.center = s.plus + 14000; }) &&
              rejects([](AxisSettings& s) { std::swap(s.center, s.plus); }) &&
              rejects(
                  [](AxisSettings& s) { s.minus = s.center + 13000, s.plus = s.center - 14000; }) &&
              rejects(
                  [](AxisSettings& s) { s.minus = s.center + 14000, s.plus = s.center - 13000; }) &&
              rejects([](AxisSettings& s) { s.minus = 56000; }) &&
              rejects([](AxisSettings& s) { s.minus_rtn = 1000; }) &&
              rejects([](AxisSettings& s) { s.center_rtn = 1000; }) &&
              rejects([](AxisSettings& s) { s.plus_rtn = 8000; }) &&
              rejects([](AxisSettings& s) { s.smoothing_ms = 501; }) &&
              rejects([](AxisSettings& s) { s.deadband = 1001; }) &&
              rejects([](AxisSettings& s) { s.gain = 2999; }) &&
              rejects([](AxisSettings& s) { s.gain = 10001; }) &&
              rejects([](AxisSettings& s) { s.softness = 6001; }),
          "誤った校正と操舵感を断る");

    // 片方の端だけ、配線が故障した状態で校正する。受け入れるなら、飛行中に同じ故障が起きたときに
    // 0にできなければならない。
    bool safe = true;
    int accepted = 0;
    for (const bool upper : {false, true}) {
        for (int w = 1; w < static_cast<int>(Wiring::kCount); ++w) {
            for (const double center : {0.45, 0.5, 0.55}) {
                const Wiring wiring = static_cast<Wiring>(w);
                const Ratios end = solve_joystick(upper ? 1 : 0, wiring);
                Settings settings = make_settings();
                AxisSettings& s = settings.axis[kRudder];
                s.center = calibrate(center).wiper;
                s.center_rtn = calibrate(center).rtn;
                (upper ? s.plus : s.minus) = to_code(end.wiper);
                (upper ? s.plus_rtn : s.minus_rtn) = to_code(end.rtn);
                if (!is_valid(s)) continue;
                ++accepted;
                Cockpit cockpit(settings);
                cockpit.stick[kRudder] = Joystick(center);
                cockpit.run(600);
                cockpit.stick[kRudder].wiring = wiring;
                cockpit.run(500);
                safe &= cockpit.command.valid[kRudder] == 0;
            }
        }
    }
    std::printf("     配線が故障したままの校正60通りのうち、受け入れたもの %d通り\n", accepted);
    check(safe, "配線が故障したまま校正しても、飛行中の同じ故障を見逃さない");

    Settings half = make_settings();
    half.axis[kRudder] = {};
    Cockpit cockpit(half);
    cockpit.run(1000);
    cockpit.move_both(0.8);
    cockpit.run(1000);
    check(cockpit.steering.phase(kRudder) == AxisPhase::kUncalibrated &&
              cockpit.command.stick[kRudder] == 0 && !cockpit.command.valid[kRudder] &&
              near(cockpit.command.stick[kElevator], settled(kElevator, 0.8)),
          "未校正の軸だけを0にし、もう片方は使う");
    half = make_settings();
    half.axis[kRudder].plus = half.axis[kRudder].minus;
    Cockpit bad(half);
    bad.run(1000);
    check(bad.input.axis[kRudder].candidate && !bad.input.axis[kElevator].candidate,
          "使えない校正では、入力を正常とみなさない");
}

void test_start() {
    Cockpit cold;
    for (Joystick& stick : cold.stick) stick.position = 0.9;
    bool zero = true, reported = true;
    cold.each_command = [&] {
        zero &= cold.command.stick[0] == 0 && cold.command.stick[1] == 0;
        reported &= !cold.command.valid[0] && !cold.command.valid[1];
    };
    cold.run(5000);
    check(zero && reported && cold.is(AxisPhase::kWaiting),
          "倒したまま電源を入れると、0のまま待つ");
    cold.move_both(0.5);
    cold.run(450);
    check(zero && reported, "中立に戻しても、500 msまでは0");
    cold.each_command = nullptr;
    cold.run(100);
    check(cold.is(AxisPhase::kActive), "中立に500 msあれば、有効にする");
    cold.move(kRudder, 0.9);
    cold.run(1000);
    check(near(cold.command.stick[kRudder], settled(kRudder, 0.9)) &&
              cold.command.stick[kElevator] == 0,
          "軸ごとに指令を出す");

    Cockpit brief;
    brief.each_ms = [&] {  // 300 msごとに、中立から少し外れる
        const double t = static_cast<double>(brief.now / 1000 % 300);
        brief.stick[kRudder].position = 0.5 + 0.1 * std::max(0.0, 1 - std::abs(t - 20) / 20);
    };
    brief.run(3000);
    Cockpit spike;  // 300 msごとに、1回だけ中立から少し外れる。フィルタの後には出ない
    for (Joystick& stick : spike.stick) stick.position = 0.525;
    spike.disturb = [&](AdcCycle& cycle) {
        if (spike.now / 1000 % 300 == 0) cycle.code[kRudderWiper] = calibrate(0.56).wiper;
    };
    spike.run(3000);
    check(brief.steering.phase(kRudder) == AxisPhase::kWaiting &&
              spike.steering.phase(kRudder) == AxisPhase::kWaiting &&
              spike.steering.phase(kElevator) == AxisPhase::kActive,
          "中立が途切れたら、数え直す");

    Cockpit glitch;  // 中立にある間に、1回だけ異常値が入る
    glitch.run(400);
    glitch.disturb = [&](AdcCycle& cycle) {
        if (glitch.now == 401'000) cycle.code[kRudderWiper] = 65535;
    };
    glitch.run(540);
    const bool again = glitch.steering.phase(kRudder) == AxisPhase::kWaiting &&
                       glitch.steering.phase(kElevator) == AxisPhase::kActive;
    glitch.run(60);
    check(again && glitch.is(AxisPhase::kActive) &&
              glitch.input.axis[kRudder].fault == InputFault::kNone,
          "中立の途中で異常があれば、数え直す");

    Cockpit warm(make_settings(), true);
    for (Joystick& stick : warm.stick) stick.position = 0.9;
    warm.run(40);
    const bool waited = warm.is(AxisPhase::kWaiting);
    warm.run(20);
    check(waited && warm.is(AxisPhase::kActive),
          "内蔵WDTなどの再起動の後は、50 msの正常だけで有効");
    warm.run(1000);
    check(near(warm.command.stick[kRudder], settled(kRudder, 0.9)), "その後は、操縦桿のとおり");

    Cockpit broken(make_settings(), true);
    for (Joystick& stick : broken.stick) stick.position = 0.9;
    broken.stick[kRudder].wiring = Wiring::kOpenTop;
    broken.run(300);
    const bool fault = broken.steering.phase(kRudder) == AxisPhase::kFault;
    broken.stick[kRudder].wiring = Wiring::kGood;
    broken.run(2000);
    check(fault && broken.steering.phase(kRudder) == AxisPhase::kWaiting &&
              broken.steering.phase(kElevator) == AxisPhase::kActive,
          "再起動の後でも、異常が確定した軸は中立を待つ");

    Steering steering;  // ADCの初期化が終わるまで
    steering.begin(make_settings(), true, 0);
    InputState nothing;
    bool quiet = true;
    for (TimeUs now = 10'000; now <= 1'000'000; now += 10'000) {
        const StickCommand command = steering.step(nothing, now);
        quiet &= command.stick[0] == 0 && !command.valid[0] && !steering.settings_corrupted();
    }
    check(quiet && steering.phase(kRudder) == AxisPhase::kWaiting,
          "ADCの初期化を待つ間は、0を出し、異常とはみなさない");
    const StickCommand missing = warm.steering.step(nothing, warm.now + 10'000);
    check(missing.stick[0] == 0 && missing.stick[1] == 0 && !missing.valid[0] && !missing.valid[1],
          "操舵中に入力が無ければ、0を出す");
}

// 速い操作（1秒に片側の幅の40倍）と、雑音を含む静止。
void test_no_false_alarm() {
    Cockpit cockpit = ready_cockpit();
    unsigned noise = 1;
    bool clean = true;
    cockpit.each_ms = [&] {
        // 片側の幅を1とした振幅1の正弦波。最も速い所で40になる。
        const double t = (cockpit.now - 600'000) / 1e6;
        cockpit.stick[kRudder].position = 0.5 + 0.5 * std::sin(40 * t);
        cockpit.stick[kElevator].position = 0.5 - 0.5 * std::sin(40 * t);
    };
    cockpit.disturb = [&](AdcCycle& cycle) {
        for (int i : {kRudderWiper, kRudderRtn, kElevatorWiper, kElevatorRtn}) {
            noise = noise * 1103515245 + 12345;
            cycle.code[i] = static_cast<std::uint16_t>(
                std::clamp(cycle.code[i] + static_cast<int>(noise >> 16 & 127) - 64, 0, 65535));
        }
    };
    cockpit.each_command = [&] { clean &= cockpit.is(AxisPhase::kActive); };
    for (int i = 0; i < 5000; ++i) {
        cockpit.tick();
        clean &= !cockpit.input.axis[0].candidate && !cockpit.input.axis[1].candidate;
    }
    check(clean, "速い操作と±0.1 %の雑音を、異常とみなさない");
}

// Cockpit仕様 §8.5の故障を、いろいろな位置と動きの途中で起こす。
void test_wiring_faults() {
    int cases = 0, undetected = 0;
    bool stopped = true, bounded = true, other_ok = true, small_error = true, in_time = true;
    for (int w = 1; w < static_cast<int>(Wiring::kCount); ++w) {
        const Wiring wiring = static_cast<Wiring>(w);
        for (int axis = 0; axis < kAxisCount; ++axis) {
            for (double from = 0; from <= 1.001; from += 0.05) {
                for (double speed : {0.0, 1.0, -1.0, 8.0, -8.0}) {  // 1秒に動く全幅の倍数
                    Cockpit cockpit = ready_cockpit();
                    Joystick& stick = cockpit.stick[axis];
                    int peak = 0;
                    const auto follow = [&] {
                        const double position = stick.position;
                        peak = std::max(peak, std::abs(settled(axis, position)));
                    };
                    for (int ms = 0; ms < 200; ++ms) {
                        const double before = from - speed * (200 - ms) / 1000;
                        stick.position =
                            std::clamp(0.5 + (before - 0.5) * std::min(1.0, ms / 50.0), 0.0, 1.0);
                        cockpit.tick();
                        follow();
                    }
                    stick.position = std::clamp(from, 0.0, 1.0);
                    follow();
                    stick.wiring = wiring;
                    bool over = false;
                    int stopped_at = -1;
                    cockpit.each_command = [&] {
                        const bool valid = cockpit.command.valid[axis];
                        if (valid) over |= std::abs(cockpit.command.stick[axis]) > peak + 2;
                        if (!valid && stopped_at < 0) {
                            stopped_at = static_cast<int>(cockpit.now / 1000) - 800;
                        }
                        other_ok &= cockpit.command.valid[1 - axis] == 1;
                    };
                    cockpit.run(400);
                    ++cases;
                    if (stopped_at < 0) {
                        // 仕様書が「未検出」とする、端の付近の線間短絡だけを許す。
                        const Ratios r = solve_joystick(stick.position, wiring);
                        const double error = std::abs(
                            stick_deflection(make_settings().axis[axis], to_code(r.wiper)) -
                            deflection(axis, stick.position));
                        const bool known =
                            (wiring == Wiring::kShortRtnWiper && stick.position < 0.08) ||
                            (wiring == Wiring::kShortTopWiper && stick.position > 0.92);
                        stopped &= known;
                        small_error &= error < 0.14;
                        ++undetected;
                    } else {
                        bounded &= !over;
                        in_time &= stopped_at <= 120;
                        stopped &= cockpit.command.stick[axis] == 0 &&
                                   cockpit.steering.phase(axis) == AxisPhase::kFault;
                    }
                }
            }
        }
    }
    std::printf("     %d通り（うち、仕様書にある未検出の範囲 %d通り）\n", cases, undetected);
    check(stopped, "どの配線の故障でも、その軸を0にする");
    check(in_time, "故障から120 ms以内に0にする");
    check(bounded, "0にするまで、故障の前の値を超えない");
    check(other_ok, "もう片方の軸は止めない");
    check(small_error, "未検出の範囲では、誤差が片側の幅の14 %未満");
}

void test_recovery() {
    Cockpit cockpit = ready_cockpit();
    cockpit.move(kRudder, 0.8);
    cockpit.run(600);
    cockpit.stick[kRudder].wiring = Wiring::kOpenWiper;
    cockpit.run(1000);
    cockpit.stick[kRudder].wiring = Wiring::kGood;
    cockpit.run(3000);
    check(cockpit.steering.phase(kRudder) == AxisPhase::kWaiting &&
              cockpit.command.stick[kRudder] == 0,
          "線が戻っても、倒したままなら0");
    cockpit.move(kRudder, 0.5);
    cockpit.run(540);
    check(cockpit.steering.phase(kRudder) == AxisPhase::kActive, "中立に戻せば、有効に戻る");

    // 中立を待つ間も、フィルタの後の値まで中立に来るのを待つ。
    cockpit.stick[kRudder].wiring = Wiring::kOpenTop;
    cockpit.run(300);
    cockpit.stick[kRudder].wiring = Wiring::kGood;
    cockpit.run(3000);
    check(cockpit.is(AxisPhase::kActive), "中立のまま線が戻れば、有効に戻る");

    // 50 msより短い間隔で異常が繰り返すと、確定する。
    cockpit.move(kElevator, 0.8);
    cockpit.run(600);
    cockpit.disturb = [&](AdcCycle& cycle) {
        if (cockpit.now / 1000 % 40 == 0) cycle.code[kElevatorWiper] = 65535;
    };
    cockpit.run(160);
    check(cockpit.steering.phase(kElevator) == AxisPhase::kFault, "40 msごとの異常は、確定する");
}

// VER-314：操作の途中で、1サンプルだけ異常値を入れる。
void test_single_glitch() {
    bool survived = true, seen = true, steady = true;
    for (double speed : {0.0, 2.0, 20.0, 40.0}) {  // 1秒に動く量（片側の幅の倍数）
        for (int code : {0, 20000, 65535}) {
            for (int phase = 0; phase < 20; ++phase) {
                Cockpit cockpit = ready_cockpit();
                const double amplitude = speed > 0 ? 0.45 : 0;
                cockpit.each_ms = [&] {
                    const double t = (cockpit.now - 600'000) / 1e6;
                    cockpit.stick[kRudder].position =
                        0.5 + amplitude * std::sin(speed / (2 * amplitude + 1e-9) * t);
                };
                cockpit.run(300 + phase * 7);
                bool once = true, candidate = false;
                cockpit.disturb = [&](AdcCycle& cycle) {
                    if (once) cycle.code[kRudderWiper] = static_cast<std::uint16_t>(code);
                    once = false;
                };
                cockpit.each_command = [&] {
                    survived &= cockpit.command.valid[kRudder] == 1;
                    candidate |= cockpit.steering.phase(kRudder) == AxisPhase::kHolding;
                };
                cockpit.run(300);
                seen &= candidate || code == 20000;
                steady &= cockpit.steering.phase(kRudder) == AxisPhase::kActive;
            }
        }
    }
    check(seen, "1回の異常値を見つけて、保持する");
    NoiseFilter filter;
    filter.reset(100);
    check(filter.update(5000) == 100, "フィルタは、1回だけの外れた値を通さない");
    check(survived && steady, "操作中の1回の異常値では、0にせず元へ戻る");
}

// ワイパの線が、振動で切れたりつながったりする。切れている間の値は、窓の中にあり得る。
void test_loose_wiper() {
    unsigned random = 1;
    const auto pick = [&random](int from, int to) {
        random = random * 1103515245 + 12345;
        return from + static_cast<int>((random >> 16) % static_cast<unsigned>(to - from + 1));
    };
    struct Gap {
        int open_min, open_max, good_min, good_max;
    };
    bool stopped = true;
    int largest = 0, cases = 0;
    for (const Gap& gap : {Gap{2, 2, 1, 1}, Gap{5, 5, 5, 5}, Gap{6, 6, 3, 3}, Gap{1, 3, 1, 5},
                           Gap{2, 5, 1, 2}, Gap{1, 3, 5, 15}, Gap{1, 50, 1, 20}}) {
        for (const double position : {0.1, 0.3, 0.5, 0.7}) {
            for (int i = 0; i < 20; ++i, ++cases) {
                Cockpit cockpit = ready_cockpit();
                cockpit.move(kRudder, position);
                cockpit.run(600);
                const int before = cockpit.command.stick[kRudder];
                cockpit.each_command = [&] {
                    if (!cockpit.command.valid[kRudder]) return;
                    largest = std::max(largest, std::abs(cockpit.command.stick[kRudder] - before));
                };
                const TimeUs end = cockpit.now + 1'000'000;
                while (cockpit.now < end && cockpit.command.valid[kRudder]) {
                    cockpit.stick[kRudder].wiring = Wiring::kOpenWiper;
                    cockpit.run(pick(gap.open_min, gap.open_max));
                    cockpit.stick[kRudder].wiring = Wiring::kGood;
                    cockpit.run(pick(gap.good_min, gap.good_max));
                }
                stopped &= !cockpit.command.valid[kRudder];
            }
        }
    }
    std::printf("     %d通り。0になるまでの指令のずれは最大%d\n", cases, largest);
    check(stopped, "ワイパの線の接触不良が続いたら、1 s以内に0にする");
    check(largest <= 300, "0になるまで、誤った指令を出さない");

    // 1回ずつの異常値でも、窓の中か外かによらず、50 msより短い間隔で続けば0にする。
    bool confirmed = true;
    for (const int code : {20000, 35000, 65535}) {
        for (const int period : {10, 20, 40}) {
            Cockpit cockpit = ready_cockpit();
            int ms = 0;
            cockpit.disturb = [&](AdcCycle& cycle) {
                if (ms++ % period == 0) {
                    cycle.code[kRudderWiper] = static_cast<std::uint16_t>(code);
                }
            };
            cockpit.run(300);
            confirmed &= cockpit.steering.phase(kRudder) == AxisPhase::kFault;
        }
    }
    check(confirmed, "50 msより短い間隔で異常値が続いたら、0にする");
}

void test_hold_value() {
    Cockpit cockpit = ready_cockpit();
    // 保持する値は、候補が立つ10 ms前に出していた値（フィルタの後）。
    float history[2000] = {};
    int ms = 0;
    cockpit.each_ms = [&] {
        cockpit.stick[kRudder].position =
            0.5 + 0.3 * std::sin(2 * kPi * 2 * (cockpit.now - 600'000) / 1e6);
    };
    for (; ms < 400; ++ms) {
        cockpit.tick();
        history[ms] = cockpit.input.axis[kRudder].code;
    }
    cockpit.stick[kRudder].wiring = Wiring::kOpenTop;
    cockpit.tick();
    const float held = cockpit.input.axis[kRudder].code;
    cockpit.run(50);
    check(cockpit.input.axis[kRudder].candidate && held == history[ms - 10] &&
              held == cockpit.input.axis[kRudder].code,
          "候補の間は、10 ms前の値を出し続ける");

    // 解除の直後にもう一度異常が来ても、候補の前の古い値を出さない。
    bool fresh = true;
    for (const int fault_ms : {20, 300}) {
        Cockpit c = ready_cockpit();
        c.disturb = [&](AdcCycle& cycle) { cycle.bad_frames = 0b111; };
        for (int i = 0; i < fault_ms; ++i) {
            c.stick[kRudder].position += 0.3 / fault_ms;
            c.tick();
        }
        c.disturb = nullptr;
        while (c.input.axis[kRudder].candidate) c.tick();
        const float gap = calibrate(0.8).wiper - c.input.axis[kRudder].code;
        c.disturb = [](AdcCycle& cycle) { cycle.code[kRudderWiper] = 65535; };
        c.tick();
        fresh &=
            std::abs(gap) < 50 && std::abs(calibrate(0.8).wiper - c.input.axis[kRudder].code) < 50;
    }
    check(fresh, "候補の後は、古い値を混ぜない");

    // 変化率だけで分かる故障。窓とRTNは正常のまま、値が跳ぶ。
    Cockpit jump = ready_cockpit();
    jump.disturb = [&](AdcCycle& cycle) { cycle.code[kRudderWiper] = calibrate(0.7).wiper; };
    jump.tick();
    check(jump.input.axis[kRudder].fault == InputFault::kJump,
          "窓の中で値が跳んだら、急変とみなす");

    // 片側の幅（約22900）の100倍／s なら、1 msで約2290まで。
    const auto after_jump = [](int code) {
        Cockpit c = ready_cockpit();
        c.disturb = [code](AdcCycle& cycle) {
            cycle.code[kRudderWiper] = static_cast<std::uint16_t>(cycle.code[kRudderWiper] + code);
        };
        c.tick();
        return c.input.axis[kRudder].fault;
    };
    check(after_jump(2200) == InputFault::kNone && after_jump(-2200) == InputFault::kNone &&
              after_jump(2400) == InputFault::kJump && after_jump(-2400) == InputFault::kJump,
          "急変とみなすのは、1秒に片側の幅の100倍を超えたとき");

    // 窓とRTNは、ゆっくり外れても分かる。
    const auto creep = [](AdcResult index, int per_ms, int ms) {
        Cockpit c = ready_cockpit();
        c.move(kRudder, per_ms < 0 ? 0 : 1);
        c.run(100);
        int offset = 0;
        c.disturb = [&](AdcCycle& cycle) {
            offset += per_ms;
            cycle.code[index] = static_cast<std::uint16_t>(cycle.code[index] + offset);
        };
        c.run(ms);
        return c.input.axis[kRudder].fault;
    };
    check(creep(kRudderWiper, 10, 190) == InputFault::kNone &&
              creep(kRudderWiper, 10, 200) == InputFault::kTooHigh &&
              creep(kRudderWiper, -10, 190) == InputFault::kNone &&
              creep(kRudderWiper, -10, 200) == InputFault::kTooLow,
          "校正の両端から3 %を超えて外れたら、上限超えか下限超えとみなす");
    check(creep(kRudderRtn, 5, 40) == InputFault::kNone &&
              creep(kRudderRtn, 5, 50) == InputFault::kRtn &&
              creep(kRudderRtn, -5, 50) == InputFault::kRtn,
          "RTNが基準値から5 %を超えてずれたら、RTN異常とみなす");
}

void test_adc_faults() {
    const auto phase_after = [](auto disturb, int ms) {
        Cockpit cockpit = ready_cockpit();
        const TimeUs start = cockpit.now;
        cockpit.disturb = [&](AdcCycle& cycle) {
            disturb(cycle, static_cast<int>((cockpit.now - start) / 1000) - 1);
        };
        cockpit.run(ms);
        return cockpit.is(AxisPhase::kFault)     ? 'F'
               : cockpit.is(AxisPhase::kHolding) ? 'H'
               : cockpit.is(AxisPhase::kActive)  ? 'A'
                                                 : '?';
    };
    const auto bad_at = [](int ms, int frames) {
        return [=](AdcCycle& cycle, int t) {
            if (t == ms) cycle.bad_frames = static_cast<std::uint16_t>(frames);
        };
    };
    check(phase_after(bad_at(5, 0b11), 10) == 'A' && phase_after(bad_at(5, 0b101011011), 10) == 'A',
          "連続2フレームまでの異常は、捨てるだけ");
    check(phase_after(bad_at(5, 0b111), 10) == 'H', "連続3フレームの異常で、両軸を保持する");
    check(phase_after(
              [](AdcCycle& cycle, int t) {
                  if (t == 5) cycle.bad_frames = 0b110000000;
                  if (t == 6) cycle.bad_frames = 0b1;
              },
              10) == 'H',
          "周期をまたぐ連続も数える");
    check(phase_after(bad_at(5, 0b111), 70) == 'A', "新しい異常が50 ms無ければ、解除する");
    const auto every = [](int period, int count) {
        return [=](AdcCycle& cycle, int t) {
            if (t % period == 0 && t / period < count) cycle.bad_frames = 0b1000;
        };
    };
    check(phase_after(every(10, 9), 100) == 'A' && phase_after(every(9, 10), 100) == 'H' &&
              phase_after(every(12, 100), 1200) == 'A',
          "100 msの間に10フレームで、両軸を保持する");
    check(phase_after(
              [](AdcCycle& cycle, int t) {
                  if (t < 10) cycle.bad_frames = 0b1;
                  if (t == 70) cycle.bad_frames = 0b1;
              },
              75) == 'A',
          "解除したら、異常の数を消す");
    check(phase_after(every(3, 1000), 300) == 'F', "異常が続けば、両軸を0にする");
    check(phase_after(
              [](AdcCycle& cycle, int t) {
                  if (t == 5) cycle.bad_frames = 0b111;
                  if (t == 45 || t == 85) cycle.bad_frames = 0b1;
              },
              120) == 'F' &&
              phase_after(
                  [](AdcCycle& cycle, int t) {
                      if (t == 5 || t == 105) cycle.bad_frames = 0b111;
                      if (t == 145 || t == 185) cycle.bad_frames = 0b1;
                  },
                  220) == 'F',
          "候補の間は、2回目の候補でも、フレーム1つの異常を新しい異常とみなす");

    const auto set = [](int index, int code) {
        return [=](AdcCycle& cycle, int t) {
            if (t == 5) cycle.code[index] = static_cast<std::uint16_t>(code);
        };
    };
    const int a = to_code(0.3377), b = to_code(0.6623);
    check(phase_after(set(kSelfTestA, a + 700), 10) == 'A' &&
              phase_after(set(kSelfTestB, b - 700), 10) == 'A' &&
              phase_after(set(kGroundA, 131), 10) == 'A',
          "自己診断の値が幅の中なら、異常とみなさない");
    bool ignored = true;
    for (int frame = 0; frame < kAdcResultCount; ++frame) {
        ignored &= phase_after(
                       [frame](AdcCycle& cycle, int t) {
                           if (t != 5) return;
                           cycle.code[frame] = 65535;
                           cycle.bad_frames = static_cast<std::uint16_t>(1 << frame);
                       },
                       10) == 'A';
    }
    check(ignored, "異常なフレームの値は使わない");
    check(phase_after(set(kSelfTestA, a + 800), 10) == 'H' &&
              phase_after(set(kSelfTestA, a - 800), 10) == 'H' &&
              phase_after(set(kSelfTestB, b + 800), 10) == 'H' &&
              phase_after(set(kSelfTestB, b - 800), 10) == 'H' &&
              phase_after(set(kGroundA, 140), 10) == 'H' &&
              phase_after(set(kGroundB, 140), 10) == 'H',
          "自己診断の値が幅を外れたら、両軸を保持する");
    check(phase_after([](AdcCycle& cycle, int t) { cycle.device_fault = t == 5; }, 10) == 'H' &&
              phase_after([](AdcCycle& cycle, int) { cycle.device_fault = true; }, 120) == 'F',
          "ADCの状態の異常で、保持してから0にする");
    check(phase_after([](AdcCycle& cycle, int) { cycle = AdcCycle{}; }, 120) == 'F',
          "すべて0のフレーム（CRCは正しい）を見つける");

    Settings recorded = make_settings();
    recorded.self_test = {static_cast<std::uint16_t>(a + 300), static_cast<std::uint16_t>(b + 300)};
    const auto works_with = [&recorded](int shift_a, int shift_b) {
        Cockpit cockpit(recorded);
        cockpit.disturb = [=](AdcCycle& cycle) {
            cycle.code[kSelfTestA] += shift_a;
            cycle.code[kSelfTestB] += shift_b;
        };
        cockpit.run(600);
        return cockpit.is(AxisPhase::kActive);
    };
    check(works_with(300, 300) && !works_with(0, 300) && !works_with(300, 0),
          "自己診断を記録した後は、記録値と比べる");
    check(works_with(300 + 250, 300 - 250) && works_with(300 - 250, 300 + 250) &&
              !works_with(300 + 275, 300) && !works_with(300 - 275, 300) &&
              !works_with(300, 300 + 275) && !works_with(300, 300 - 275),
          "記録値との差は、±0.004（262）まで許す");
    recorded.self_test = {30000, 30000};
    check(works_with(0, 0), "設計値から大きく外れた記録は使わない");
}

void test_stall() {
    Cockpit cockpit = ready_cockpit();
    cockpit.move_both(0.8);
    cockpit.run(1000);
    const int before = cockpit.command.stick[kRudder];
    cockpit.adc_running = false;
    cockpit.run(10);
    const bool quick = cockpit.is(AxisPhase::kHolding);
    cockpit.run(80);
    check(quick && cockpit.is(AxisPhase::kHolding) && near(cockpit.command.stick[kRudder], before),
          "取込みが10 ms止まったら、両軸を保持する");
    cockpit.run(30);
    check(cockpit.is(AxisPhase::kFault) && cockpit.command.stick[kRudder] == 0 &&
              !cockpit.command.valid[kElevator],
          "100 ms続いたら、両軸を0にする");

    Cockpit brief = ready_cockpit();
    brief.adc_running = false;
    brief.run(40);
    brief.adc_running = true;
    brief.run(30);
    const bool held = brief.is(AxisPhase::kHolding);
    brief.run(30);
    check(held && brief.is(AxisPhase::kActive), "短く止まって戻ったら、50 msの正常で解除する");
    Cockpit edge = ready_cockpit();
    edge.adc_running = false;
    edge.run(60);
    edge.adc_running = true;
    edge.run(45);
    check(edge.is(AxisPhase::kFault), "止まっていた時間も、異常の長さに含める");
}

void test_corrupted_settings() {
    for (const bool in_monitor : {false, true}) {
        Cockpit cockpit(make_settings(), true);
        for (Joystick& stick : cockpit.stick) stick.position = 0.8;
        cockpit.run(600);
        const bool active = cockpit.is(AxisPhase::kActive);
        const bool found = in_monitor ? corrupt(cockpit.monitor, make_settings())
                                      : corrupt(cockpit.steering, make_settings());
        cockpit.run(10);
        const bool zero = cockpit.command.stick[0] == 0 && !cockpit.command.valid[0] &&
                          cockpit.command.stick[1] == 0 && !cockpit.command.valid[1];
        check(active && found && zero && cockpit.steering.settings_corrupted(),
              in_monitor ? "入力の検査の設定が壊れたら、両軸を0にして知らせる"
                         : "操舵の設定が壊れたら、両軸を0にして知らせる");
        cockpit.monitor.begin(make_settings(), cockpit.now);
        cockpit.steering.begin(make_settings(), false, cockpit.now);
        cockpit.run(1000);
        const bool waiting = cockpit.is(AxisPhase::kWaiting);
        cockpit.move_both(0.5);
        cockpit.run(600);
        check(waiting && cockpit.is(AxisPhase::kActive), "読み直した後は、中立を待って戻る");
    }

    // 入力の検査が終わってから操舵の周期が始まるまでの間に、読み直しが終わった場合。
    Cockpit late;
    late.run(1000);
    const bool found = corrupt(late.steering, make_settings());
    late.run(19);
    late.now += 1000;
    late.input = late.monitor.step(late.sample(), late.now);
    late.steering.begin(make_settings(), false, late.now);
    bool zero = true;
    late.each_command = [&] { zero &= !late.command.valid[0] && !late.command.valid[1]; };
    late.command = late.steering.step(late.input, late.now);
    late.each_command();
    late.monitor.begin(make_settings(), late.now);
    late.run(400);
    check(found && zero && late.is(AxisPhase::kWaiting),
          "操舵が先に新しい設定へ替わっても、前の設定で検査した入力を使わない");
}

void test_sender() {
    Cockpit cockpit;
    int sent = 0;
    bool in_order = true;
    std::uint16_t expected = 0;
    cockpit.each_send = [&](const std::optional<protocol::Stick>& frame) {
        if (!frame) return;
        ++sent;
        in_order &= frame->sequence == expected++;
    };
    cockpit.run(1000);
    check(sent == 50 && in_order, "50 Hzで送り、番号は送るたびに1進む");

    cockpit.steering_running = false;
    cockpit.run(20);
    const int before = sent;
    cockpit.run(1000);
    check(before == 51 && sent == before, "操舵制御が30 ms止まったら、古い指令を送らない");
    cockpit.steering_running = true;
    cockpit.run(100);
    check(sent == before + 5 && in_order, "送らなかった周期では、番号を進めない");

    StickSender sender;
    core::Sealed<StickCommand> box{};
    for (TimeUs now = 0; now < 200'000; now += 20'000) (void)sender.step(box, now);
    check(!sender.restart_required() && sender.corrupted_count() == 0,
          "最初の指令が無い間は、壊れたとみなさない");
    TimeUs now = 1'000'000;
    const auto send = [&](bool broken) {
        now += 20'000;
        box.seal({now, {100, 200}, {1, 0}});
        if (broken) box.value.stick[0] ^= 1;
        return sender.step(box, now);
    };
    const auto good = send(false);
    check(
        good && good->stick[0] == 100 && good->stick[1] == 200 && good->valid[0] && !good->valid[1],
        "指令をそのまま送る");
    const bool dropped = !send(true) && !send(true);
    const bool calm = !sender.restart_required();
    send(false);
    const bool still = !send(true) && !send(true) && !sender.restart_required();
    send(true);
    check(dropped && calm && still && sender.restart_required() && sender.corrupted_count() == 5,
          "壊れた指令は送らずに数え、3周期続いたら再起動を求める");
}

void test_late_steps() {
    Cockpit cockpit = ready_cockpit();
    cockpit.move(kRudder, 1);
    const int before = cockpit.command.stick[kRudder];
    cockpit.steering_running = false;
    cockpit.run(300);
    cockpit.steering_running = true;
    cockpit.run(10);
    check(cockpit.command.stick[kRudder] - before < 2000, "周期が遅れても、まとめて動かさない");

    Settings quick = make_settings();
    quick.axis[kRudder].smoothing_ms = 0;
    Cockpit sharp(quick);
    sharp.run(600);
    sharp.move(kRudder, 0.8);
    sharp.run(50);
    const StickCommand once = sharp.steering.step(sharp.input, sharp.now);
    const StickCommand twice = sharp.steering.step(sharp.input, sharp.now);
    check(near(once.stick[kRudder], settled(kRudder, 0.8)) &&
              twice.stick[kRudder] == once.stick[kRudder],
          "平滑化なしでも、同じ時刻に2回呼ばれても、値が壊れない");
}

}  // namespace

int main() {
    test_model();
    test_command_shape();
    test_settings();
    test_start();
    test_no_false_alarm();
    test_wiring_faults();
    test_recovery();
    test_single_glitch();
    test_loose_wiper();
    test_hold_value();
    test_adc_faults();
    test_stall();
    test_corrupted_settings();
    test_sender();
    test_late_steps();
    return failures == 0 ? 0 : 1;
}
