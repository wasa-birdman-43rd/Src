// Cockpitの判断の処理を、実機と同じ周期で動かす台。操縦桿は模型で代用する。
#pragma once

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <functional>
#include <optional>

#include "joystick_model.hpp"
#include "logic/steering.hpp"
#include "logic/trim.hpp"

namespace rig {

using namespace cockpit;

inline std::uint16_t to_code(double ratio) {
    return static_cast<std::uint16_t>(std::lround(std::clamp(ratio, 0.0, 0.99999) * 65536));
}

// 校正で取り込む1点
struct Point {
    std::uint16_t wiper;
    std::uint16_t rtn;
};

inline Point calibrate(double position) {
    const Ratios r = solve_joystick(position, Wiring::kGood);
    return {to_code(r.wiper), to_code(r.rtn)};
}

// 操縦桿を−の端、中立、＋の端へ倒したときの模型の位置から、軸の設定を作る。
inline AxisSettings make_axis(double minus, double center, double plus, std::uint16_t gain,
                              std::uint16_t softness) {
    const Point a = calibrate(minus), b = calibrate(center), c = calibrate(plus);
    return {a.wiper, a.rtn, b.wiper, b.rtn, c.wiper, c.rtn, 100, 200, gain, softness};
}

// 試験用の設定。エレベーターは向きを逆にし、操舵感も変えて、取り違えを見つける。
inline const Settings& make_settings() {
    static const Settings settings = {
        {make_axis(0, 0.5, 1, 10000, 0), make_axis(1, 0.5, 0, 8000, 3000)}, kDefaultTrim, {0, 0}};
    return settings;
}

struct Cockpit {
    Joystick stick[kAxisCount];
    InputMonitor monitor;
    Steering steering;
    StickSender sender;
    core::Sealed<StickCommand> mailbox{};
    StickCommand command{};
    InputState input;
    TimeUs now = 0;
    bool adc_running = true;
    bool steering_running = true;
    std::function<void(AdcCycle&)> disturb;  // ADCから届いた値を書き換える
    std::function<void()> each_ms;           // 1 msごとに、操縦桿を動かすなど
    std::function<void()> each_command;      // 操舵制御の周期ごと
    std::function<void(const std::optional<protocol::Stick>&)> each_send;  // CAN送信の周期ごと

    explicit Cockpit(const Settings& settings = make_settings(), bool warm = false,
                     TimeUs start = 0)
        : now(start) {
        monitor.begin(settings, now);
        steering.begin(settings, warm, now);
    }

    AdcCycle sample() {
        const Ratios rudder = stick[kRudder].advance(1), elevator = stick[kElevator].advance(1);
        AdcCycle cycle{};
        cycle.code[kSelfTestA] = to_code(0.3377);
        cycle.code[kSelfTestB] = to_code(0.6623);
        cycle.code[kRudderWiper] = to_code(rudder.wiper);
        cycle.code[kRudderRtn] = to_code(rudder.rtn);
        cycle.code[kElevatorWiper] = to_code(elevator.wiper);
        cycle.code[kElevatorRtn] = to_code(elevator.rtn);
        if (disturb) disturb(cycle);
        return cycle;
    }

    void tick() {
        now += 1000;
        if (each_ms) each_ms();
        const AdcCycle cycle = sample();
        if (adc_running) input = monitor.step(cycle, now);
        const auto ms = now / 1000;
        if (steering_running && ms % 10 == 0) {
            command = steering.step(input, now);
            mailbox.seal(command);
            if (each_command) each_command();
        }
        if (ms % 20 == 0) {
            const auto frame = sender.step(mailbox, now);
            if (each_send) each_send(frame);
        }
    }

    void run(int ms) {
        for (int i = 0; i < ms; ++i) tick();
    }

    // 人が動かせる速さ（1秒に片側の幅の30倍）で、操縦桿を動かす。
    void move(int axis, double position) {
        while (stick[axis].position != position) {
            const double left = position - stick[axis].position;
            stick[axis].position = std::abs(left) <= 0.015
                                       ? position
                                       : stick[axis].position + std::copysign(0.015, left);
            tick();
        }
    }
    void move_both(double position) {
        move(kRudder, position);
        move(kElevator, position);
    }

    bool is(AxisPhase phase) const {
        return steering.phase(kRudder) == phase && steering.phase(kElevator) == phase;
    }
};

// 中立を確かめ終え、操縦桿が使える台。試験ごとに動かし直さず、写して使う。
inline const Cockpit& ready_cockpit() {
    static const Cockpit cockpit = [] {
        Cockpit c;
        c.run(600);
        return c;
    }();
    return cockpit;
}

}  // namespace rig
