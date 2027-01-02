// Tailの操舵の判断を、時刻を進めながら確かめる。サーボとCockpitは、この中の模型で代用する。
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <utility>

#include "check.hpp"
#include "logic/steering.hpp"

namespace {

using namespace tail;

constexpr TimeUs kPeriod = 10'000;  // 操舵の周期

// 架空の設定。エレベーターは向きを逆にし、正負の範囲も変えて、取り違えを見つける。
constexpr Settings kSettings = {{
    {7500, 6300, 8700, 1, 1000, 1000, 0, 0},
    {8000, 6000, 9800, -1, 400, 500, 1300, 1000},
}};

constexpr float kMaxStep[kAxisCount] = {1200.0f / 30, 2000.0f / 30};  // 制限中の、1周期の移動量

// 電源が入ったままのサーボと、再起動で消えないRAM。Tailが再起動しても残る。
struct World {
    core::Sealed<RetainedState> retained{};
    int servo[kAxisCount] = {7500, 8000};
    bool servo_powered[kAxisCount] = {true, true};
    TimeUs now = 0;
};

struct Cockpit {
    bool alive = true;
    bool trim_alive = true;
    protocol::Stick stick{{0, 0}, {true, true}, 0};
    protocol::Trim trim{{0, 0}, 0};
};

struct Tail {
    World& world;
    Steering steering;
    int ticks = 0;
    int largest_step[kAxisCount] = {};
    bool sent = false;
    bool left_limits = false;
    bool restart_required = false;
    bool can_read_servo;  // falseなら、指令は届くが、返信が届かない
    bool servo_was_powered[kAxisCount] = {true, true};

    Tail(World& w, bool warm, const std::optional<Settings>& settings = kSettings,
         bool servo_replies = true)
        : world(w), steering(w.retained), can_read_servo(servo_replies) {
        steering.begin(settings, warm, w.now);
        for (int i = 0; i < kAxisCount && can_read_servo; ++i) {
            steering.on_servo_reply(i, w.servo[i]);
        }
    }

    void run(Cockpit& cockpit, TimeUs duration) {
        for (const TimeUs end = world.now + duration; world.now < end;) {
            world.now += kPeriod;
            if (++ticks % 2 == 0) {
                if (cockpit.alive) {
                    ++cockpit.stick.sequence;
                    (void)steering.on_stick(cockpit.stick, world.now);
                }
                if (cockpit.alive && cockpit.trim_alive) steering.on_trim(cockpit.trim);
            }
            const Output output = steering.step(world.now);
            restart_required |= output.restart_required;
            for (int i = 0; i < kAxisCount; ++i) {
                const bool powered = world.servo_powered[i];
                steering.on_servo_reply(
                    i, powered && can_read_servo ? std::optional(world.servo[i]) : std::nullopt);
                // 電源が戻った最初の周期は、返信だけがあり、まだ動いていない。
                if (!std::exchange(servo_was_powered[i], powered) || !powered) continue;
                if (!output.position[i]) continue;
                sent = true;
                const int position = *output.position[i];
                const AxisSettings& s = kSettings.axis[i];
                left_limits |= position < s.lower || position > s.upper;
                largest_step[i] = std::max(largest_step[i], std::abs(position - world.servo[i]));
                world.servo[i] = position;
            }
        }
    }

    // 変化率の制限の中で動いたか。位置を整数に丸める分の1目盛りを許す。
    bool moved_gently() const {
        return largest_step[0] <= kMaxStep[0] + 1 && largest_step[1] <= kMaxStep[1] + 1;
    }
    void forget_steps() { largest_step[0] = largest_step[1] = 0; }
    bool both(AxisPhase phase) const {
        return steering.phase(kRudder) == phase && steering.phase(kElevator) == phase;
    }
};

bool at(const World& world, int rudder, int elevator) {
    return std::abs(world.servo[0] - rudder) <= 1 && std::abs(world.servo[1] - elevator) <= 1;
}

void test_position() {
    const AxisSettings& rudder = kSettings.axis[kRudder];
    const AxisSettings& elevator = kSettings.axis[kElevator];
    check(surface_position(rudder, 10000, 0) == 8500 && surface_position(rudder, -5000, 0) == 7000,
          "ラダーの位置");
    check(surface_position(elevator, 10000, 0) == 7600 &&
              surface_position(elevator, -10000, 0) == 8500,
          "向きが逆の軸と、正負で違う範囲");
    check(surface_position(elevator, 0, 5000) == 7350, "トリムは、トリムの範囲に対する割合");

    bool inside = true;
    for (int stick = -10000; stick <= 10000; stick += 500) {
        for (int trim = -10000; trim <= 10000; trim += 500) {
            for (const AxisSettings& s : kSettings.axis) {
                const float position = surface_position(s, stick, trim);
                inside &= s.lower <= position && position <= s.upper;
            }
        }
    }
    AxisSettings wide = elevator;
    wide.stick_minus = 4000;
    check(inside && surface_position(wide, -10000, -10000) == wide.upper, "必ず上下限に収まる");
}

void test_settings() {
    check(is_valid(kSettings), "正しい設定を受け入れる");
    const auto rejects = [](auto change) {
        Settings s = kSettings;
        change(s.axis[kElevator]);
        return !is_valid(s);
    };
    check(rejects([](AxisSettings& s) { s.center = s.upper; }) &&
              rejects([](AxisSettings& s) { s.center = s.lower; }) &&
              rejects([](AxisSettings& s) { s.lower = 3499; }) &&
              rejects([](AxisSettings& s) { s.upper = 11501; }) &&
              rejects([](AxisSettings& s) { s.direction = 0; }) &&
              rejects([](AxisSettings& s) { s.direction = 2; }) &&
              rejects([](AxisSettings& s) { s.stick_plus = 0; }) &&
              rejects([](AxisSettings& s) { s.stick_minus = -1; }) &&
              rejects([](AxisSettings& s) { s.trim_range = -1; }) &&
              rejects([](AxisSettings& s) { s.stick_plus = 8001; }) &&
              rejects([](AxisSettings& s) { s.stick_minus = 8001; }) &&
              rejects([](AxisSettings& s) { s.trim_range = 8001; }) &&
              rejects([](AxisSettings& s) { s.launch_trim = 10001; }) &&
              rejects([](AxisSettings& s) { s.launch_trim = -10001; }),
          "誤った設定を断る");

    World world;
    Cockpit cockpit;
    Tail none(world, false, std::nullopt);
    none.run(cockpit, 1'000'000);
    Tail zero(world, false, Settings{});
    zero.run(cockpit, 1'000'000);
    check(!none.sent && !zero.sent && !none.restart_required && !zero.restart_required,
          "使える設定が無ければ、何も送らず、再起動も求めない");
}

void test_crc() {
    check(core::crc32("123456789", 9) == 0xCBF43926, "CRC-32の既知の値");
    core::Sealed<Settings> sealed{};
    Settings out;
    check(!sealed.open(out), "0で埋まった値は無効");
    sealed.seal(kSettings);
    bool found = sealed.open(out);
    for (std::size_t bit = 0; bit < sizeof(sealed) * 8; ++bit) {
        auto* bytes = reinterpret_cast<unsigned char*>(&sealed);
        bytes[bit / 8] ^= 1 << (bit % 8);
        found &= !sealed.open(out);
        bytes[bit / 8] ^= 1 << (bit % 8);
    }
    check(found, "どの1ビットが変わっても見つける");
}

void test_corrupted_settings() {
    World world;
    Cockpit cockpit;
    Tail tail(world, false);
    tail.run(cockpit, 1'000'000);
    const bool changed = corrupt(tail.steering, kSettings);
    tail.sent = false;
    tail.run(cockpit, kPeriod);
    check(changed && tail.restart_required && !tail.sent,
          "RAM上の設定が壊れたら、送らずに再起動を求める");
}

void test_normal_and_timeout() {
    World world;
    world.servo[0] = 8700;
    world.servo[1] = 6000;
    Cockpit cockpit;
    cockpit.trim.trim[kElevator] = 2000;  // 8000 - 260 = 7740
    Tail tail(world, false);
    tail.run(cockpit, 1'000'000);
    check(tail.both(AxisPhase::kNormal) && at(world, 7500, 7740) && tail.moved_gently(),
          "電源投入の後、変化率を制限して指令に追いつく");

    World ends;  // 可動範囲の端（中立から遠い方）から、中立へ
    ends.servo[0] = 8700;
    ends.servo[1] = 6000;
    Cockpit centered;
    Tail from_end(ends, false);
    from_end.run(centered, 20'000);  // 最初の指令が届く
    TimeUs taken = kPeriod;          // 届いた周期から動き始めている
    while (!from_end.both(AxisPhase::kNormal) && taken < 1'000'000) {
        from_end.run(centered, kPeriod);
        taken += kPeriod;
    }
    check(at(ends, 7500, 8000) && taken >= 300'000 && taken <= 310'000,
          "追いつくときは、端から中立まで0.3 sで動く");

    World outside;  // 整備モードで、上下限の外へ動かした後
    outside.servo[0] = 5000;
    outside.servo[1] = 11000;
    Tail from_outside(outside, false);
    from_outside.run(cockpit, 2'000'000);
    check(at(outside, 7500, 7740) && from_outside.moved_gently(),
          "上下限の外から始まっても、変化率を制限して中へ戻る");

    World far;  // Cockpitは電源を入れた直後で、操縦桿の中立を待っている
    far.servo[0] = kIcsMin;
    far.servo[1] = kIcsMax;
    Cockpit waiting = cockpit;
    waiting.stick.valid[kRudder] = waiting.stick.valid[kElevator] = false;
    Tail from_far(far, false);
    from_far.run(waiting, 3'000'000);
    check(at(far, 7500, 7740) && from_far.moved_gently(),
          "指令が無効のまま、遠くからトリムの位置へ戻るときも、変化率を制限する");

    cockpit.stick.stick[kRudder] = 10000;
    cockpit.stick.stick[kElevator] = -10000;
    tail.run(cockpit, 2 * kPeriod);
    check(at(world, 8500, 8240), "通常は、変化率を制限しない");

    cockpit.alive = false;
    tail.run(cockpit, 280'000);
    check(at(world, 8500, 8240), "300 ms未満の途切れでは、最後の指令を保つ");
    tail.run(cockpit, 370'000);
    check(world.servo[0] < 8100 && world.servo[0] > 7900, "途絶えてから0.35 sで、およそ半分戻る");
    tail.run(cockpit, 330'000);
    check(tail.both(AxisPhase::kReturning), "0.7 sより前には、戻り終えない");
    tail.run(cockpit, 50'000);
    check(tail.both(AxisPhase::kAtTrim) && at(world, 7500, 7740), "約0.7 sでトリムの位置へ戻る");

    cockpit.alive = true;
    tail.forget_steps();
    tail.run(cockpit, 1'000'000);
    check(tail.both(AxisPhase::kNormal) && at(world, 8500, 8240) && tail.moved_gently(),
          "通信が戻ったら、変化率を制限して追いつく");

    cockpit.trim_alive = false;
    tail.run(cockpit, 1'000'000);
    check(at(world, 8500, 8240), "トリムだけが途絶えても、最後の値を使い続ける");
}

// Cockpitは今、ラダーのトリムに0だけを送る。範囲を設定すれば、Tailはエレベーターと同じに扱う。
void test_rudder_trim() {
    Settings settings = kSettings;
    settings.axis[kRudder].trim_range = 500;
    World world;
    Cockpit cockpit;
    cockpit.trim.trim[kRudder] = 5000;
    Tail tail(world, false, settings);
    tail.run(cockpit, 1'000'000);
    check(at(world, 7750, 8000), "ラダーのトリムも、届いた値を使う");
}

void test_invalid_axis() {
    World world;
    Cockpit cockpit;
    Tail tail(world, false);
    cockpit.stick.stick[kRudder] = 10000;
    cockpit.stick.stick[kElevator] = 10000;
    tail.run(cockpit, 1'000'000);

    // Cockpitは、異常を確定すると指令を急に0にする。
    cockpit.stick.stick[kRudder] = 0;
    cockpit.stick.valid[kRudder] = false;
    tail.forget_steps();
    tail.run(cockpit, 1'000'000);
    check(at(world, 7500, 7600) && tail.largest_step[kRudder] <= 16 &&
              tail.steering.phase(kElevator) == AxisPhase::kNormal,
          "無効な軸だけを、0.7 sでトリムの位置へ戻す");

    cockpit.stick.stick[kRudder] = -10000;
    cockpit.stick.valid[kRudder] = true;
    tail.forget_steps();
    tail.run(cockpit, 1'000'000);
    check(at(world, 6500, 7600) && tail.moved_gently(), "有効に戻ったら、制限して追いつく");
}

void test_rejected_commands() {
    World world;
    Steering steering(world.retained);
    steering.begin(kSettings, false, 0);
    protocol::Stick stick{{0, 0}, {true, true}, 0};
    check(steering.on_stick(stick, 0) && !steering.on_stick(stick, 0), "同じ番号の指令を捨てる");
    stick.sequence = 5;
    const bool newer = steering.on_stick(stick, 0);
    stick.sequence = 0;
    check(newer && steering.on_stick(stick, 0), "番号が戻っても受け入れる");

    // 同じ指令が届き続けても、途絶とみなす。
    World frozen;
    Steering tail(frozen.retained);
    tail.begin(kSettings, false, 0);
    for (int i = 0; i < kAxisCount; ++i) tail.on_servo_reply(i, frozen.servo[i]);
    tail.on_trim({{0, 0}, 0});
    for (TimeUs now = 0; now <= 400'000; now += kPeriod) {
        (void)tail.on_stick({{0, 0}, {true, true}, 7}, now);
        tail.step(now);
    }
    check(tail.phase(kRudder) == AxisPhase::kReturning, "番号が進まない指令では、途絶を防げない");
}

void test_restart() {
    World world;
    Cockpit cockpit;
    cockpit.stick.stick[kRudder] = 10000;
    cockpit.stick.stick[kElevator] = -10000;
    cockpit.trim.trim[kElevator] = 6000;  // 発進時のトリムから、推定の制限を超えて離れた値
    Tail before(world, false);
    before.run(cockpit, 1'000'000);
    const World saved = world;  // 8500、8000 - 780 + 500 = 7720

    {
        World w = saved;
        w.now += 800'000;
        cockpit.trim_alive = false;
        Tail tail(w, true, kSettings, false);
        tail.run(cockpit, 1'000'000);
        check(at(w, 8500, 7720) && tail.largest_step[0] <= 1 && tail.largest_step[1] <= 1 &&
                  tail.steering.trim_source() == TrimSource::kRetained,
              "再起動の後、トリムが届かなくても、残した値で舵が動かない");
        cockpit.trim_alive = true;
        tail.run(cockpit, 100'000);
        check(tail.steering.trim_source() == TrimSource::kReceived, "届いたら、届いた値を使う");
    }
    {
        World w = saved;
        w.now += 800'000;
        Cockpit silent;
        silent.alive = false;
        Tail tail(w, true, kSettings, false);
        tail.run(silent, 280'000);
        check(!tail.sent, "再起動の直後は、300 msまで指令を待つ");
        tail.run(silent, 800'000);
        check(at(w, 7500, 7220) && tail.moved_gently(), "指令が来なければ、トリムの位置へ戻す");
    }
    {
        World w = saved;
        Cockpit other = cockpit;
        other.trim.trim[kElevator] = -6000;
        other.trim_alive = false;
        Tail tail(w, true, kSettings, false);
        tail.run(other, 500'000);
        other.trim_alive = true;
        tail.run(other, 1'000'000);
        check(at(w, 8500, 9280) && tail.moved_gently(), "残した値と違うトリムへは、制限して移る");
    }
    {
        World w = saved;
        w.servo[kElevator] = 7720 + 300;  // 風で遅れている
        Cockpit no_trim = cockpit;
        no_trim.trim_alive = false;
        Tail first(w, true);
        Tail second(w, true);
        second.run(no_trim, 20'000);
        check(at(w, 8500, 7720), "続けて再起動しても、返信より残した値を使う");
    }
    {
        World w = saved;
        w.retained.crc ^= 1;
        Tail tail(w, true, kSettings, false);
        tail.run(cockpit, 1'000'000);
        check(!tail.sent && tail.steering.needs_position(kRudder),
              "残した値が壊れていて位置も読めなければ、何も送らない");
    }
    const auto restarted_with = [&saved](auto change) {
        World w = saved;
        RetainedState state;
        if (!w.retained.open(state)) std::abort();
        change(state);
        w.retained.seal(state);
        const Tail tail(w, true, kSettings, false);
        return std::pair(tail.steering.needs_position(kElevator), tail.steering.trim_source());
    };
    const std::pair no_position(true, TrimSource::kRetained), no_trim(false, TrimSource::kUnknown);
    check(restarted_with([](RetainedState& s) { s.position[kElevator] = 9801; }) == no_position &&
              restarted_with([](RetainedState& s) { s.position[kElevator] = 5999; }) == no_position,
          "残した位置が上下限の外なら、位置だけを捨てる");
    check(restarted_with([](RetainedState& s) { s.trim[kElevator] = 10001; }) == no_trim,
          "残したトリムが範囲外なら、トリムだけを捨てる");
    {
        World w = saved;
        Tail tail(w, false, kSettings, false);
        check(tail.steering.needs_position(kRudder) &&
                  tail.steering.trim_source() == TrimSource::kUnknown,
              "電源投入では、残した値を使わない");
        Tail again(w, true, kSettings, false);
        check(again.steering.needs_position(kRudder),
              "使わなかった古い値は、次の再起動でも使わない");
    }
}

void test_servo_reply() {
    {
        World world;
        Cockpit cockpit;
        cockpit.alive = false;
        Tail tail(world, false);
        tail.run(cockpit, 1'000'000);
        World next = world;
        const Tail again(next, true, kSettings, false);
        check(!tail.sent && again.steering.needs_position(kRudder),
              "読んだだけの位置は、再起動の後に使わない");
        world.servo[kRudder] = 6900;
        world.servo[kElevator] = 8600;
        tail.run(cockpit, 10'000);
        cockpit.alive = true;
        tail.run(cockpit, 1'000'000);
        check(at(world, 7500, 8000) && tail.moved_gently(),
              "動かし始める前に手で動かされても、そこから制限して動く");
    }
    {
        World world;
        Cockpit cockpit;
        Tail tail(world, false);
        tail.run(cockpit, 1'000'000);
        tail.can_read_servo = false;
        tail.run(cockpit, 40'000);
        tail.can_read_servo = true;
        tail.run(cockpit, 10'000);
        check(tail.both(AxisPhase::kNormal), "4回までの抜けでは、動きを変えない");
        tail.can_read_servo = false;
        tail.run(cockpit, 50'000);
        const bool found = tail.steering.servo_fault(kRudder);
        cockpit.stick.stick[kRudder] = 10000;
        tail.run(cockpit, 1'000'000);
        check(found && at(world, 8500, 8000), "5回続けて返信が無ければ異常とし、指令は送り続ける");
        tail.can_read_servo = true;
        tail.run(cockpit, 10'000);
        check(!tail.steering.servo_fault(kRudder), "返信が戻れば、異常を解く");

        cockpit.alive = false;
        for (int i = 0; i < 17; ++i) {
            tail.can_read_servo = false;
            tail.run(cockpit, 50'000);
            tail.can_read_servo = true;
            tail.run(cockpit, 10'000);
        }
        check(at(world, 7500, 8000), "途絶の間に返信がほとんど抜けても、トリムの位置に着く");
    }
    {
        World world;
        Cockpit cockpit;
        Tail tail(world, false);
        cockpit.stick.stick[kRudder] = 10000;
        tail.run(cockpit, 1'000'000);
        world.servo_powered[kElevator] = false;
        tail.run(cockpit, 200'000);
        check(tail.steering.servo_fault(kElevator) && !tail.steering.servo_fault(kRudder) &&
                  tail.steering.phase(kRudder) == AxisPhase::kNormal,
              "片方のサーボの電源が切れても、もう片方は変わらない");
        world.servo[kElevator] = 6500;
        world.servo_powered[kElevator] = true;
        tail.forget_steps();
        tail.run(cockpit, 1'000'000);
        check(at(world, 8500, 8000) && tail.moved_gently(),
              "サーボの電源が戻ったら、そのときの位置から制限して動く");

        world.servo_powered[kElevator] = false;
        cockpit.alive = false;
        tail.run(cockpit, 900'000);  // 戻す時間の残りは、約0.1 s
        world.servo[kElevator] = 6500;
        world.servo_powered[kElevator] = true;
        tail.forget_steps();
        tail.run(cockpit, 1'000'000);
        check(at(world, 7500, 8000) && tail.moved_gently(),
              "途絶でトリムへ戻す途中に電源が戻っても、制限して動く");
    }
}

void test_trim_estimate() {
    // 発進時のトリムは130目盛り分。推定はその±100目盛りに収まる。
    const auto elevator_after = [](int trim_ticks) {
        World world;
        world.servo[1] = 8000 - trim_ticks - 200;  // 操縦桿が+5000（200目盛り）の位置で再起動した
        Cockpit cockpit;
        cockpit.trim_alive = false;
        cockpit.stick.stick[kElevator] = 5000;
        Tail tail(world, false);
        tail.run(cockpit, 280'000);
        if (tail.sent) return -1;
        tail.run(cockpit, 60'000);
        if (!tail.sent) return -1;
        tail.run(cockpit, 1'000'000);
        if (!tail.moved_gently() || tail.steering.trim_source() != TrimSource::kEstimated)
            return -1;
        cockpit.stick.stick[kElevator] = 0;
        tail.run(cockpit, 100'000);
        return 8000 - world.servo[1];
    };
    check(std::abs(elevator_after(180) - 180) <= 1, "0.3 s待ち、位置からトリムを推定する");
    check(std::abs(elevator_after(900) - 230) <= 1 && std::abs(elevator_after(-500) - 30) <= 1,
          "推定を、発進時のトリムの±100目盛りに収める");

    {
        World world;
        world.servo_powered[kRudder] = false;
        Cockpit cockpit;
        cockpit.trim_alive = false;
        Tail tail(world, false, kSettings, false);
        tail.can_read_servo = true;
        cockpit.stick.stick[kElevator] = 5000;
        tail.run(cockpit, 280'000);
        const bool waited = !tail.sent;
        tail.run(cockpit, 1'000'000);
        check(waited && std::abs(world.servo[1] - (8000 - 200 - 30)) <= 1 &&
                  tail.steering.phase(kRudder) == AxisPhase::kWaiting,
              "片方のサーボが起動時から無応答でも、もう片方は動かす");
        world.servo[kRudder] = 6900;
        world.servo_powered[kRudder] = true;
        tail.forget_steps();
        tail.run(cockpit, 1'000'000);
        check(std::abs(world.servo[kRudder] - 7500) <= 1 && tail.moved_gently(),
              "無応答だったサーボも、返信が来れば、発進時のトリムへ制限して動く");
    }

    {
        // エレベーターが無応答なら、位置が分からないので、発進時のトリムをそのまま使う。
        World world;
        world.servo_powered[kElevator] = false;
        Cockpit cockpit;
        cockpit.trim_alive = false;
        Tail tail(world, false, kSettings, false);
        tail.can_read_servo = true;
        tail.run(cockpit, 1'000'000);
        check(tail.steering.trim(kElevator) == 1000, "位置が分からない軸は、発進時のトリムを使う");
    }
    {
        World world;
        world.servo[kElevator] = 8000 - 180;
        Steering steering(world.retained);
        steering.begin(kSettings, false, 0);
        TimeUs now = 0;
        std::uint16_t sequence = 0;
        const auto run = [&](int periods, bool valid) {
            bool sent = false;
            for (int i = 0; i < periods; ++i) {
                now += kPeriod;
                (void)steering.on_stick({{0, 10000}, {true, valid}, ++sequence}, now);
                const Output output = steering.step(now);
                sent |= output.position[kRudder] || output.position[kElevator];
            }
            return sent;
        };
        const bool quiet = !run(50, false);  // サーボの電源が入るのを待つ間は、通信しない
        for (int i = 0; i < kAxisCount; ++i) steering.on_servo_reply(i, world.servo[i]);
        run(1, false);
        check(quiet && std::abs(steering.trim(kElevator) - 180 * 10000 / 1300) <= 1,
              "サーボの位置を読むまで推定を待ち、無効な軸の指令は推定に使わない");
    }
    {
        Settings settings = kSettings;
        settings.axis[kElevator].trim_range = 20;
        settings.axis[kElevator].launch_trim = 10000;
        World world;
        world.servo[kElevator] = 7000;
        Cockpit cockpit;
        cockpit.trim_alive = false;
        Tail tail(world, false, settings);
        tail.run(cockpit, 1'000'000);
        check(tail.steering.trim(kElevator) == 10000, "推定したトリムも、±10000に収める");
    }
    {
        World world;
        Cockpit cockpit;
        cockpit.trim_alive = false;
        Tail tail(world, false);
        tail.run(cockpit, 20'000);  // 指令が1つだけ届く
        cockpit.alive = false;
        tail.run(cockpit, 1'000'000);
        cockpit.alive = true;
        tail.run(cockpit, 280'000);
        check(!tail.sent, "指令が途切れたら、トリムを待つ時間を数え直す");
    }

    World world;
    Cockpit cockpit;
    cockpit.trim_alive = false;
    Tail tail(world, false);
    tail.run(cockpit, 1'000'000);
    RetainedState state;
    check(world.retained.open(state) && state.trim_valid == 0 && state.position_valid == 1,
          "推定したトリムは残さない");
    Tail again(world, true, kSettings, false);
    check(!again.steering.needs_position(kRudder) &&
              again.steering.trim_source() == TrimSource::kUnknown,
          "トリムが無くても、残した位置は使う");
}

// Cockpitへ0x245で知らせるトリム。
void test_trim_report() {
    const auto is = [](const protocol::TailTrim& r, int trim, bool received, bool launch) {
        return r.trim[kElevator] == trim && r.received == received && r.launch == launch;
    };
    World world;
    Cockpit cockpit;
    cockpit.trim.trim[kElevator] = 4000;
    cockpit.trim.sequence = 321;
    cockpit.trim_alive = false;
    Tail tail(world, false);
    const bool launch = is(tail.steering.trim_report(), 1000, false, true);
    tail.run(cockpit, 1'000'000);
    check(launch && tail.steering.trim_source() == TrimSource::kEstimated &&
              is(tail.steering.trim_report(), 1000, false, true),
          "受けるまでは発進時のトリムを知らせ、推定した値は知らせない");

    cockpit.trim_alive = true;
    tail.run(cockpit, 100'000);
    const protocol::TailTrim received = tail.steering.trim_report();
    Tail warm(world, true);
    Tail cold(world, false);
    check(is(received, 4000, true, false) && received.sequence == 321 &&
              is(warm.steering.trim_report(), 4000, true, false) &&
              is(cold.steering.trim_report(), 1000, false, true),
          "受けたトリムは、内蔵WDTの再起動の後も知らせ、電源の入れ直しでは発進時の値に戻る");

    Tail unset(world, false, std::nullopt);
    const bool none = is(unset.steering.trim_report(), 0, false, false);
    unset.run(cockpit, 100'000);
    check(none && is(unset.steering.trim_report(), 4000, true, false),
          "設定が使えなければ、受けるまでは使えないと知らせる");

    const bool held = cold.steering.hold(world.now + 1'000'000);
    check(held && is(cold.steering.trim_report(), 0, false, false),
          "整備モードの間は、発進時のトリムを知らせない");
}

// 途絶の間にトリムが大きく変わり、戻った後も、しばらく操縦桿の指令だけが届く。
void test_trim_jump() {
    bool gentle = true, arrived = true;
    for (TimeUs late = 0; late <= 1'000'000; late += 20'000) {
        for (int mode = 0; mode < 4; ++mode) {
            const bool restarted = mode & 1, valid = mode & 2;
            World world;
            Cockpit cockpit;
            cockpit.trim.trim[kElevator] = -6000;
            Tail before(world, false);
            before.run(cockpit, 1'000'000);
            Tail after(world, true);
            Tail& tail = restarted ? after : before;
            cockpit.alive = false;
            tail.run(cockpit, 400'000);
            cockpit.alive = true;
            cockpit.trim_alive = false;
            cockpit.trim.trim[kElevator] = 6000;
            cockpit.stick.valid[kElevator] = valid;
            tail.run(cockpit, late);
            cockpit.trim_alive = true;
            tail.run(cockpit, 1'500'000);
            gentle &= tail.moved_gently();
            arrived &= at(world, 7500, 7220);
        }
    }
    check(gentle && arrived, "トリムが大きく変わって届いても、速さを制限して動かす");

    World world;
    Cockpit cockpit;
    Tail tail(world, false);
    tail.run(cockpit, 1'000'000);
    cockpit.trim.trim[kElevator] += kTrimJump;
    tail.run(cockpit, 20'000);
    check(tail.both(AxisPhase::kNormal) && at(world, 7500, 7961),
          "トリムのボタンで変わる量なら、制限しない");
}

// 再起動の時刻、長さ、通信の状態を変えて、舵が制限より速く動かないことを確かめる。
void test_restart_sweep() {
    bool gentle = true, inside = true, arrived = true;
    int cases = 0;
    for (TimeUs at_time = 0; at_time <= 2'400'000; at_time += 50'000) {
        for (TimeUs outage : {200'000, 1'000'000, 3'000'000}) {
            for (int mode = 0; mode < 8; ++mode) {
                const bool warm = mode & 1, trim_late = mode & 2, silent = mode & 4;
                World world;
                Cockpit cockpit;
                cockpit.stick.stick[kRudder] = 10000;
                cockpit.stick.stick[kElevator] = 10000;
                cockpit.trim.trim[kElevator] = -8000;
                // 途絶、戻し中、復帰中のどこでも再起動するように、通信を一度切る。
                Tail before(world, false);
                before.run(cockpit, std::min<TimeUs>(at_time, 600'000));
                cockpit.alive = false;
                before.run(cockpit, std::clamp<TimeUs>(at_time - 600'000, 0, 1'200'000));
                cockpit.alive = true;
                before.run(cockpit, std::max<TimeUs>(at_time - 1'800'000, 0));

                // 再起動の間に、操縦桿は反対側まで動いている。
                world.now += outage;
                cockpit.stick.stick[kRudder] = -10000;
                cockpit.stick.stick[kElevator] = -10000;
                cockpit.alive = !silent;
                cockpit.trim_alive = !trim_late;
                Tail after(world, warm);
                after.run(cockpit, 1'000'000);
                cockpit.alive = cockpit.trim_alive = true;
                after.run(cockpit, 1'500'000);
                gentle &= after.moved_gently();
                inside &= !before.left_limits && !after.left_limits;
                arrived &= at(world, 6500, 9540);
                ++cases;
            }
        }
    }
    std::printf("     %d通り\n", cases);
    check(gentle, "いつ再起動しても、舵が制限より速く動かない");
    check(inside, "いつ再起動しても、上下限を外れない");
    check(arrived, "通信が戻れば、最後は指令の位置に着く");
}

void test_late_step() {
    World world;
    world.servo[0] = 8700;
    Cockpit cockpit;
    Tail tail(world, false);
    tail.run(cockpit, 30'000);
    const int before = world.servo[0];
    world.now += 150'000;  // 操舵タスクが止まっていた
    tail.run(cockpit, kPeriod);
    check(before - world.servo[0] <= 2 * kMaxStep[0] + 1, "周期が遅れても、まとめて動かさない");
}

}  // namespace

int main() {
    test_position();
    test_settings();
    test_crc();
    test_corrupted_settings();
    test_normal_and_timeout();
    test_rudder_trim();
    test_invalid_axis();
    test_rejected_commands();
    test_restart();
    test_servo_reply();
    test_trim_estimate();
    test_trim_report();
    test_trim_jump();
    test_restart_sweep();
    test_late_step();
    return failures == 0 ? 0 : 1;
}
