// 整備モードの試験。USBの要求から、サーボへ送る位置までを、時刻を進めながら確かめる。
#include <algorithm>
#include <cstdlib>
#include <string>

#include "check.hpp"
#include "logic/maintenance.hpp"

namespace {

using namespace tail;

constexpr TimeUs kPeriod = 10'000;
constexpr int kMaxStep = kJogPerSecond / 100 + 1;  // 1周期の移動量。整数に丸める分を足す
constexpr Settings kSettings = {{
    {7500, 6300, 8700, 1, 1000, 1000, 0, 0},
    {8000, 6000, 9800, -1, 400, 500, 1300, 1000},
}};

struct Bench {
    core::Sealed<RetainedState> retained{};
    Steering steering{retained};
    Maintenance maintenance{steering};
    TimeUs now = 0;
    int servo[kAxisCount] = {7700, 8200};
    int load = 0;  // 舵の力で、指令より遅れている量
    bool powered[kAxisCount] = {true, true};
    bool commanded = false;  // Cockpitの指令が届いている
    std::uint16_t sequence = 0;
    int largest_step = 0;

    explicit Bench(const std::optional<Settings>& settings = kSettings, TimeUs wait = 1'000'000) {
        steering.begin(settings, false, now);
        run(wait);
    }

    std::string ask(std::string_view command, std::string_view arguments = {}) {
        const auto request = parse_maintenance({1, command, arguments});
        return request ? maintenance.handle(*request, now) : "unknown";
    }

    void run(TimeUs duration) {
        for (const TimeUs end = now + duration; now < end;) {
            now += kPeriod;
            if (commanded) {
                (void)steering.on_stick({{10000, 10000}, {true, true}, ++sequence}, now);
                (void)steering.on_trim({{0, 0}, 0});
            }
            const Output output = steering.step(now);
            for (int i = 0; i < kAxisCount; ++i) {
                if (powered[i] && output.position[i]) {
                    largest_step =
                        std::max(largest_step, std::abs(*output.position[i] - load - servo[i]));
                    servo[i] = *output.position[i] - load;
                }
                steering.on_servo_reply(i, powered[i] ? std::optional(servo[i]) : std::nullopt);
            }
        }
    }
};

void test_parse() {
    const auto jog = [](std::string_view arguments) {
        return parse_maintenance({1, "jog", arguments});
    };
    check(jog("axis=rudder to=7550")->command == MaintenanceCommand::kJogRudder &&
              jog("axis=rudder to=7550")->target == 7550 &&
              jog("axis=elevator to=3500")->command == MaintenanceCommand::kJogElevator,
          "軸と位置を読む");
    check(!jog("axis=yaw to=7550") && !jog("to=7550") && !parse_maintenance({1, "maint", ""}),
          "知らない軸とコマンドを断る");
    check(jog("axis=rudder")->target == 0 && jog("axis=rudder to=-7550")->target == 0 &&
              jog("axis=rudder to=73036")->target == INT16_MAX,
          "大きすぎる数が、正しい位置に化けない");
}

void test_enter() {
    Bench bench;
    check(bench.ask("maint_keep") == "err code=not_in_maintenance" &&
              bench.ask("set") == "err code=not_in_maintenance" &&
              bench.ask("commit") == "err code=not_in_maintenance" &&
              bench.ask("jog", "axis=rudder to=7600") == "err code=not_in_maintenance" &&
              !bench.maintenance.restart_required(bench.now),
          "整備モードに入る前は、ほかの要求を断る");
    bench.commanded = true;
    bench.run(1'000'000);
    check(bench.ask("maint_enter") == "err code=steering_active", "指令が届いている間は入らない");
    bench.commanded = false;
    bench.run(290'000);
    check(bench.ask("maint_enter") == "err code=steering_active", "途絶とみなすまでは入らない");
    bench.run(2'000'000);
    const int before[] = {bench.servo[0], bench.servo[1]};
    check(bench.ask("maint_enter") == "ok" && bench.ask("maint_enter") == "ok",
          "途絶の後に入れる。送り直しても同じ");
    bench.commanded = true;
    bench.run(2'000'000);
    check(bench.servo[0] == before[0] && bench.servo[1] == before[1] &&
              bench.ask("maint_enter") == "ok",
          "入った後は、指令が届いても、今の位置を保つ");
}

void test_jog() {
    for (const bool configured : {true, false}) {
        Bench bench(configured ? std::optional(kSettings) : std::nullopt);
        bench.load = configured ? 0 : 30;
        check(bench.ask("maint_enter") == "ok", configured ? "設定あり" : "設定なし");
        bench.run(1'000'000);
        check(bench.servo[0] == 7700 - bench.load && bench.servo[1] == 8200 - bench.load,
              "舵の力で遅れていても、保つ位置がずれていかない");
        bench.largest_step = 0;
        check(bench.ask("jog", "axis=rudder to=8000") == "ok", "ラダーを動かす");
        bench.run(300'000);
        check(std::abs(bench.servo[0] - (7850 - bench.load)) <= kMaxStep, "決めた速さで動く");
        check(bench.ask("jog", "axis=elevator to=8100") == "ok", "エレベーターを動かす");
        const int stopped = bench.servo[0];
        bench.run(1'000'000);
        check(bench.servo[0] == stopped && bench.servo[1] == 8100 - bench.load &&
                  std::abs(*bench.steering.hold_target(kRudder) - stopped - bench.load) <= 0.5f &&
                  bench.steering.hold_target(kElevator) == 8100,
              "動くのは1台だけで、前の1台は途中で止まる。止める位置を答える");
        check(bench.ask("jog", "axis=elevator to=3500") == "ok", "遠くへ動かす");
        bench.run(100'000);
        check(bench.ask("jog_stop") == "ok", "止める");
        const int halfway = bench.servo[1];
        bench.run(1'000'000);
        check(bench.servo[1] == halfway && bench.largest_step <= kMaxStep, "途中の位置で止まる");
        check(bench.ask("jog", "axis=elevator to=3500") == "ok", "もう一度動かす");
        bench.run(100'000);
        check(bench.ask("maint_enter") == "ok", "動いている途中で入り直す");
        const int entered = bench.servo[1];
        bench.run(1'000'000);
        check(bench.servo[1] == entered, "入り直したら、途中の位置で止まる");
        check(bench.ask("jog", "axis=elevator to=7600") == "ok", "動かす");
        bench.commanded = true;
        bench.run(2'000'000);
        check(bench.servo[1] == 7600 - bench.load, "途中で初めてのトリムが届いても、止まらない");
        check(bench.ask("jog", "axis=rudder to=3499") == "err code=cannot_move" &&
                  bench.ask("jog", "axis=rudder to=11501") == "err code=cannot_move" &&
                  bench.ask("jog", "axis=rudder") == "err code=cannot_move",
              "範囲外へは動かさない");
    }
}

void test_servo_power() {
    Bench bench(kSettings, 0);
    bench.powered[kRudder] = false;
    bench.run(1'000'000);
    check(bench.ask("maint_enter") == "ok", "位置を読めないサーボがあっても入れる");
    bench.run(100'000);
    check(bench.ask("jog", "axis=rudder to=7600") == "err code=cannot_move",
          "位置を読めないサーボは動かさない");
    bench.powered[kRudder] = true;
    bench.run(100'000);
    check(bench.servo[0] == 7700, "返信が来たら、その位置で止める");

    check(bench.ask("jog", "axis=rudder to=9000") == "ok", "遠くへ動かす");
    bench.powered[kRudder] = false;
    bench.run(100'000);
    check(bench.ask("jog", "axis=rudder to=9000") == "err code=cannot_move" &&
              !bench.steering.hold_target(kRudder),
          "返信の無くなったサーボは動かさない");
    bench.servo[kRudder] = 7000;
    bench.powered[kRudder] = true;
    bench.run(2'000'000);
    check(bench.servo[0] == 7000, "電源が戻ったら、前の目標へ動かず、そのときの位置で止める");
}

void test_leave() {
    Bench bench;
    check(bench.ask("maint_enter") == "ok", "入る");
    for (const char* command : {"maint_keep", "set", "maint_keep", "commit", "maint_keep"}) {
        bench.run(2'900'000);
        check(!bench.maintenance.restart_required(bench.now) && bench.ask(command) == "ok",
              "生存通知か、設定の要求が届く間は続ける");
    }
    bench.run(2'990'000);
    const bool kept = !bench.maintenance.restart_required(bench.now);
    bench.run(kPeriod);
    check(kept && bench.maintenance.restart_required(bench.now), "3 s途絶えたら再起動する");

    Bench other;  // 指令で動かしてから、整備モードに入る
    other.commanded = true;
    other.run(1'000'000);
    other.commanded = false;
    other.run(400'000);
    RetainedState state;
    check(other.retained.open(state) && state.position_valid == 1, "整備に入る前は、位置を残す");
    check(other.ask("maint_enter") == "ok" && other.ask("maint_exit") == "ok" &&
              !other.maintenance.restart_required(other.now),
          "終わりの要求には、応答を送る間を置く");
    other.run(200'000);
    check(other.maintenance.restart_required(other.now), "その後に再起動する");
    check(!other.retained.open(state) || state.position_valid == 0,
          "整備の間に止まっても、前の位置を次の起動で使わない");
}

}  // namespace

int main() {
    test_parse();
    test_enter();
    test_jog();
    test_servo_power();
    test_leave();
    return failures != 0;
}
