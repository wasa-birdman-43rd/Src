// Cockpitの整備モード、操縦桿の校正、設定の読み書きを、模型の操縦桿で確かめる。
#include <cstring>
#include <string>

#include "check.hpp"
#include "cockpit_rig.hpp"
#include "logic/maintenance.hpp"
#include "logic/settings_edit.hpp"

namespace {

using namespace rig;

// PCからの要求に、main.cppと同じ順で答える台。
struct Bench {
    Cockpit cockpit;
    Maintenance maintenance{cockpit.steering};
    Settings draft = kDefaultSettings;
    AdcAverager averager;
    bool on_battery = true;

    std::string send(const std::string& command, const std::string& arguments = "") {
        const usb::Request request{1, command, arguments};
        const auto wanted = parse_maintenance(request);
        if (!wanted) return "err code=unknown_command";
        const std::string result = maintenance.handle(*wanted, cockpit.now);
        if (result != "ok") return result;
        if (command == "set") return edit(draft, request);
        if (command == "commit") return check_draft(draft);
        if (command == "cal_capture") return capture(draft, request, average(), on_battery);
        return result;
    }

    AdcAverage average() {
        for (int i = 1;; ++i) {
            cockpit.tick();
            if (const auto result = averager.add(cockpit.sample())) {
                check(i == AdcAverager::kSamples, "決まった回数の平均を返す");
                return *result;
            }
        }
    }

    // 校正しない方の操縦桿は、別の位置に置く。
    std::string capture_at(double position, const std::string& arguments) {
        const bool elevator = arguments.find("axis=elevator") != std::string::npos;
        cockpit.stick[kRudder] = Joystick(elevator ? 0.3 : position);
        cockpit.stick[kElevator] = Joystick(elevator ? position : 0.3);
        return send("cal_capture", arguments);
    }
};

void test_maintenance() {
    Bench bench;
    Cockpit& c = bench.cockpit;
    c.run(600);
    c.move_both(0.8);
    c.run(1000);
    const bool refused =
        bench.send("maint_keep") == "err code=not_in_maintenance" &&
        bench.send("set", "axis=trim item=step to=100") == "err code=not_in_maintenance" &&
        bench.send("commit") == "err code=not_in_maintenance" &&
        bench.send("cal_capture", "axis=rudder point=plus") == "err code=not_in_maintenance" &&
        bench.send("maint_exit") == "err code=not_in_maintenance" &&
        bench.send("jog") == "err code=unknown_command";
    c.run(5000);
    check(refused && !bench.maintenance.restart_required(c.now) && c.command.valid[kRudder] == 1 &&
              std::memcmp(&bench.draft, &kDefaultSettings, sizeof(Settings)) == 0,
          "整備モードに入るまでは、ほかの要求を断り、操舵を続ける");

    const bool entered = bench.send("maint_enter") == "ok";
    c.run(10);
    bool zero = true;
    for (int i = 0; i < 4; ++i) {
        zero &= c.command.stick[kRudder] == 0 && c.command.valid[kRudder] == 0 &&
                c.command.stick[kElevator] == 0 && c.command.valid[kElevator] == 0 &&
                !bench.maintenance.restart_required(c.now) && bench.send("maint_keep") == "ok";
        c.move_both(i % 2 == 0 ? 0.5 : 0.8);
        c.run(2000);
    }
    check(entered && zero, "整備モードの間は、操縦桿を動かしても、両軸を0・無効にする");

    bench.send("maint_keep");
    const TimeUs last = c.now;
    while (!bench.maintenance.restart_required(c.now)) c.tick();
    check(c.now - last == 3'000'000, "要求が3 s途絶えたら、再起動を求める");
    bench.send("maint_enter");
    bench.send("maint_exit");
    const TimeUs exit = c.now;
    while (!bench.maintenance.restart_required(c.now)) c.tick();
    check(c.now - exit == 200'000, "終わりの要求から0.2 s後に、再起動を求める");
}

void test_calibration() {
    Bench bench;
    bench.send("maint_enter");
    const bool captured = bench.capture_at(0.02, "axis=rudder point=minus") == "ok" &&
                          bench.capture_at(0.5, "axis=rudder point=center") == "ok" &&
                          bench.capture_at(0.98, "axis=rudder point=plus") == "ok";
    const bool half = bench.send("commit") == "err code=invalid_elevator";
    const bool reversed = bench.capture_at(0.97, "axis=elevator point=minus") == "ok" &&
                          bench.capture_at(0.51, "axis=elevator point=center") == "ok" &&
                          bench.capture_at(0.01, "axis=elevator point=plus") == "ok";
    check(captured && half && reversed && bench.send("commit") == "ok",
          "両軸の3点を取り込むと、保存できる");

    bool matched = true;
    const double positions[kAxisCount][3] = {{0.02, 0.5, 0.98}, {0.97, 0.51, 0.01}};
    for (int axis = 0; axis < kAxisCount; ++axis) {
        const AxisSettings& s = bench.draft.axis[axis];
        const Point stored[] = {
            {s.minus, s.minus_rtn}, {s.center, s.center_rtn}, {s.plus, s.plus_rtn}};
        for (int i = 0; i < 3; ++i) {
            const Point wanted = calibrate(positions[axis][i]);
            matched &= stored[i].wiper == wanted.wiper && stored[i].rtn == wanted.rtn;
        }
    }
    check(matched, "操縦桿の値とRTNを、取り込んだ点の所に入れる");

    // 校正した設定で、実際に動かす。
    Cockpit used(bench.draft);
    used.run(600);
    used.move_both(0.98);
    used.run(1500);
    const StickCommand high = used.command;
    used.move_both(0.02);
    used.run(1500);
    const StickCommand low = used.command;
    check(high.stick[kRudder] >= 9990 && low.stick[kRudder] <= -9990 &&
              high.stick[kElevator] <= -9990 && low.stick[kElevator] >= 9700 &&
              high.valid[kRudder] && low.valid[kElevator],
          "校正した設定で操舵でき、向きも合う");
    check(bench.draft.self_test.a == to_code(0.3377) && bench.draft.self_test.b == to_code(0.6623),
          "自己診断の値も記録する");
}

void test_refusals() {
    Bench bench;
    bench.send("maint_enter");
    Settings before = bench.draft;
    const auto unchanged = [&] { return std::memcmp(&bench.draft, &before, sizeof(before)) == 0; };
    bool ok = bench.capture_at(0.5, "axis=rudder") == "err code=bad_argument" &&
              bench.capture_at(0.5, "axis=yaw point=center") == "err code=bad_argument" &&
              bench.capture_at(0.5, "axis=trim point=center") == "err code=bad_argument";
    bench.on_battery = false;
    ok &= bench.capture_at(0.5, "axis=rudder point=center") == "err code=not_on_battery";
    bench.on_battery = true;
    check(ok && unchanged(), "誤った要求と、電池で動いていないときの取り込みを断る");

    int samples = 0;
    bench.cockpit.disturb = [&](AdcCycle& c) { c.code[kRudderWiper] += ++samples / 2 % 2 * 400; };
    ok = bench.capture_at(0.5, "axis=rudder point=center") == "err code=unstable";
    bench.cockpit.disturb = [&](AdcCycle& c) { c.bad_frames = ++samples % 60 == 0; };
    ok &= bench.capture_at(0.5, "axis=rudder point=center") == "err code=adc_fault";
    bench.cockpit.disturb = [&](AdcCycle& c) { c.device_fault = ++samples % 60 == 0; };
    ok &= bench.capture_at(0.5, "axis=rudder point=center") == "err code=adc_fault";
    bench.cockpit.disturb = [](AdcCycle& c) { c.code[kSelfTestB] = to_code(0.64); };
    ok &= bench.capture_at(0.5, "axis=rudder point=center") == "err code=adc_fault";
    bench.cockpit.disturb = nullptr;
    for (const Wiring wiring : {Wiring::kOpenWiper, Wiring::kOpenTop, Wiring::kOpenRtn}) {
        bench.cockpit.stick[kRudder] = Joystick(0.5);
        bench.cockpit.stick[kRudder].wiring = wiring;
        bench.cockpit.run(100);
        ok &= bench.send("cal_capture", "axis=rudder point=center") == "err code=implausible";
    }
    check(ok && unchanged(), "揺れている値、ADCの異常、線の外れを断り、何も変えない");
}

void test_items() {
    Settings original = make_settings();
    original.self_test = {22000, 43000};
    Settings copy{};
    bool ok = true;
    for (const char* axis : {"rudder", "elevator", "trim", "self_test"}) {
        usb::Reply reply(1);
        list(reply, original, {1, "get", std::string("axis=") + axis});
        std::string rest(reply.finish());
        rest = rest.substr(6, rest.rfind('*') - 6);  // "$1 ok " と、CRCを除く
        while (!rest.empty()) {
            const std::string pair = rest.substr(0, rest.find(' '));
            rest = rest.find(' ') == std::string::npos ? "" : rest.substr(rest.find(' ') + 1);
            const std::size_t equal = pair.find('=');
            const std::string arguments = std::string("axis=") + axis +
                                          " item=" + pair.substr(0, equal) +
                                          " to=" + pair.substr(equal + 1);
            ok &= std::string(edit(copy, {1, "set", arguments})) == "ok";
        }
    }
    check(ok && std::memcmp(&copy, &original, sizeof(copy)) == 0,
          "getで読んだ全部の項目をsetで書くと、同じ設定になる");

    ok = true;
    for (const char* arguments :
         {"axis=yaw item=step to=1", "item=step to=1", "axis=trim item=minus to=1",
          "axis=rudder item=minus to=65536", "axis=rudder item=minus to=-1"}) {
        ok &= std::string(edit(copy, {1, "set", arguments})) == "err code=bad_argument";
    }
    usb::Reply reply(1);
    list(reply, copy, {1, "get", "axis=yaw"});
    check(ok && !reply.ok() && std::memcmp(&copy, &original, sizeof(copy)) == 0,
          "知らない項目と、範囲外の値を断る");

    copy.trim.step = 1;
    check(check_draft(copy) == std::string("err code=invalid_trim"), "範囲外のトリムを断る");
}

}  // namespace

int main() {
    test_maintenance();
    test_calibration();
    test_refusals();
    test_items();
    return failures != 0;
}
