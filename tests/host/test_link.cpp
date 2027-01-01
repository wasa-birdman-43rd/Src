// CockpitとTailの判断の処理をつなぎ、片方と両方の再起動、通信の途絶、操縦桿の故障を確かめる。
//
// 間のCANは模型で代用する。フレームの中身は、実機と同じ処理で8バイトへ詰め、取り出す。
#include <cstdlib>
#include <deque>
#include <memory>
#include <random>

#include "../../firmware/tail/src/logic/steering.hpp"
#include "check.hpp"
#include "cockpit_rig.hpp"

namespace {

using core::kAxisCount;
using core::kElevator;
using core::kRudder;
using core::TimeUs;

constexpr tail::Settings kTailSettings = {{
    {7500, 6300, 8700, 1, 1000, 1000, 0, 0},
    {8000, 6000, 9800, -1, 400, 500, 1300, 1000},
}};
constexpr int kFastestStep[kAxisCount] = {1200 / 30 + 2, 2000 / 30 + 2};  // 制限中の10 msの移動量

struct Aircraft {
    std::unique_ptr<rig::Cockpit> cockpit;
    cockpit::Trim trim;
    std::optional<std::int16_t> trim_value;
    protocol::Sequence trim_sequence = 0;
    bool up = false, down = false;

    core::Sealed<tail::RetainedState> retained{};
    std::unique_ptr<tail::Steering> tail;
    int servo[kAxisCount] = {7500, 8000};
    int largest_step[kAxisCount] = {};
    bool outside = false;

    double position[kAxisCount] = {0.5, 0.5};
    TimeUs now = 0;
    TimeUs cockpit_up_at = 0, tail_up_at = 0;
    bool cockpit_warm = false, tail_warm = false;
    std::function<bool()> lost = [] { return false; };  // trueなら、そのフレームは届かない
    int delay_ms = 0;

    struct Frame {
        TimeUs at;
        std::function<void()> deliver;
    };
    std::deque<Frame> wire;

    // 届いたら、取り出した中身を渡す。
    template <typename Message, typename Deliver>
    void send(const Message& message, Deliver deliver) {
        if (lost()) return;
        wire.push_back({now + delay_ms * 1000, [payload = protocol::pack(message), deliver] {
                            if (const auto got = protocol::unpack<Message>(payload)) deliver(*got);
                        }});
    }

    void start_cockpit() {
        cockpit = std::make_unique<rig::Cockpit>(rig::make_settings(), cockpit_warm, now);
        for (int i = 0; i < kAxisCount; ++i) cockpit->stick[i] = Joystick(position[i]);
        cockpit->each_send = [this](const std::optional<protocol::Stick>& stick) {
            if (stick) {
                send(*stick, [this](const protocol::Stick& got) {
                    if (tail) (void)tail->on_stick(got, now);
                });
            }
        };
        trim.begin(cockpit::kDefaultTrim, now);
        trim_value.reset();
        trim_sequence = 0;
    }
    void start_tail() {
        tail = std::make_unique<tail::Steering>(retained);
        tail->begin(kTailSettings, tail_warm, now);
        for (int i = 0; i < kAxisCount; ++i) tail->on_servo_reply(i, servo[i]);
    }
    void stop_cockpit(int ms, bool warm) {
        cockpit.reset();
        trim_value.reset();
        cockpit_up_at = now + ms * 1000;
        cockpit_warm = warm;
    }
    void stop_tail(int ms, bool warm) {
        tail.reset();
        tail_up_at = now + ms * 1000;
        tail_warm = warm;
    }

    void tick() {
        now += 1000;
        const auto ms = now / 1000;
        if (!cockpit && now >= cockpit_up_at) start_cockpit();
        if (!tail && now >= tail_up_at) start_tail();
        if (cockpit) {
            for (int i = 0; i < kAxisCount; ++i) cockpit->stick[i].position = position[i];
            cockpit->now = now - 1000;
            cockpit->tick();
            if (ms % 5 == 0) trim_value = trim.step(up, down, now);
            if (ms % 20 == 10 && trim_value) {  // 0x020とは10 msずらして送る
                send(protocol::Trim{{0, *trim_value}, trim_sequence++},
                     [this](const protocol::Trim& got) {
                         if (tail) (void)tail->on_trim(got);
                     });
            }
        }
        if (tail && ms % 100 == 0) {  // Tailが持っているトリムを、10 Hzで知らせる
            send(tail->trim_report(), [this](const protocol::TailTrim& got) {
                if (cockpit) trim.on_readback(got);
            });
        }
        while (!wire.empty() && wire.front().at <= now) {
            wire.front().deliver();
            wire.pop_front();
        }
        if (tail && ms % 10 == 0) {
            const tail::Output output = tail->step(now);
            for (int i = 0; i < kAxisCount; ++i) {
                if (!output.position[i]) continue;
                const int next = *output.position[i];
                const tail::AxisSettings& s = kTailSettings.axis[i];
                outside |= next < s.lower || next > s.upper;
                largest_step[i] = std::max(largest_step[i], std::abs(next - servo[i]));
                servo[i] = next;
            }
        }
    }
    void run(int ms) {
        for (int i = 0; i < ms; ++i) tick();
    }
    void move(int axis, double to) {
        while (position[axis] != to) {
            const double left = to - position[axis];
            position[axis] =
                std::abs(left) <= 0.015 ? to : position[axis] + std::copysign(0.015, left);
            tick();
        }
    }
    bool gentle() const {
        return largest_step[0] <= kFastestStep[0] && largest_step[1] <= kFastestStep[1];
    }
    void forget() { largest_step[0] = largest_step[1] = 0; }
    bool at(int rudder, int elevator) const {
        return std::abs(servo[0] - rudder) <= 3 && std::abs(servo[1] - elevator) <= 3;
    }
};

// 巡航中：操縦桿を両方倒し、トリムを発進時の1000から変えてある。
Aircraft cruise(int presses = 20) {
    Aircraft a;
    a.run(1500);
    for (int i = 0; i < presses; ++i) {
        a.up = true;
        a.run(100);
        a.up = false;
        a.run(50);
    }
    a.move(kRudder, 1);
    a.move(kElevator, 0);
    a.run(1500);
    a.forget();
    return a;
}

// エレベーターの位置。操縦桿の指令（＋で400目盛りの8割）とトリムから決まる。
int elevator_at(int trim, int stick_ticks) { return 8000 - (trim * 1300 / 10000 + stick_ticks); }

void test_normal() {
    Aircraft a;
    a.run(1500);
    check(a.at(7500, elevator_at(1000, 0)), "電源投入の後、発進時のトリムの位置になる");
    a.move(kRudder, 1);
    a.move(kElevator, 0);  // 向きが逆なので、＋の端
    a.run(1000);
    check(a.at(8500, elevator_at(1000, 320)), "操縦桿の端で、設定した範囲の端まで動く");
    a.up = true;
    a.run(100);
    a.up = false;
    a.run(100);
    check(a.at(8500, elevator_at(1150, 320)), "トリムのボタンが舵に届く");
}

void test_restarts() {
    bool gentle = true, inside = true, arrived = true, trim_kept = true;
    int cases = 0;
    for (const int who : {1, 2, 3}) {  // 1：Cockpit、2：Tail、3：両方
        for (const bool warm : {false, true}) {
            for (const int outage : {100, 250, 800, 3000}) {
                for (const int offset : {0, 7, 13, 50, 95}) {
                    Aircraft a = cruise();
                    a.run(offset);
                    a.forget();
                    if (who & 1) a.stop_cockpit(outage, warm);
                    if (who & 2) a.stop_tail(outage, warm);
                    a.run(outage + 3000);
                    gentle &= a.gentle();  // この後は操縦桿を速く動かすので、数えない
                    // Tailの電源が切れたときだけ、変えた分が消える。
                    const int trim = who == 3 && !warm ? 1000 : 4000;
                    if ((who & 1) && !warm) {  // 中立に戻すまでは、トリムの位置で待つ
                        arrived &= a.at(7500, elevator_at(trim, 0));
                        a.move(kRudder, 0.5);
                        a.move(kElevator, 0.5);
                        a.run(700);
                        a.move(kRudder, 1);
                        a.move(kElevator, 0);
                        a.run(1500);
                    }
                    trim_kept &= a.trim_value == trim;
                    arrived &= a.at(8500, elevator_at(*a.trim_value, 320));
                    inside &= !a.outside;
                    ++cases;
                }
            }
        }
    }
    std::printf("     %d通り\n", cases);
    check(gentle, "どちらが再起動しても、舵が制限より速く動かない");
    check(trim_kept, "再起動してもトリムを保ち、両方の電源が切れたときだけ、発進時のトリムに戻る");
    check(arrived, "再起動の後、操縦桿のとおりに戻る");
    check(inside, "上下限を外れない");
}

// 両方が別々の時間だけ止まる。残したRAMのトリムへ戻る途中で、Cockpitからトリムが届く。
void test_staggered_restarts() {
    bool gentle = true, arrived = true;
    int cases = 0, largest = 0;
    for (const bool warm : {false, true}) {  // Cockpitの再起動の種類
        for (const int tail_outage : {100, 400}) {
            for (int outage = 700; outage <= 1500; outage += 10) {
                for (const int offset : {0, 3, 7}) {
                    Aircraft a = cruise();
                    a.run(offset);
                    a.forget();
                    a.stop_cockpit(outage, warm);
                    a.stop_tail(tail_outage, true);
                    a.run(outage + 3000);
                    gentle &= a.gentle();
                    largest = std::max(largest, a.largest_step[kElevator]);
                    arrived &= warm ? a.at(8500, elevator_at(4000, 320))
                                    : a.at(7500, elevator_at(4000, 0));
                    ++cases;
                }
            }
        }
    }
    std::printf("     %d通り。エレベーターは10 msで最大%d目盛り\n", cases, largest);
    check(gentle, "別々の時間だけ止まっても、舵が制限より速く動かない");
    check(arrived, "別々の時間だけ止まっても、Tailに残したトリムから続く");
}

void test_warm_restart_time() {
    Aircraft a = cruise();
    a.stop_cockpit(800, true);
    a.run(800);
    int ms = 0;
    while (!a.at(8500, elevator_at(4000, 320)) && ms < 3000) {
        a.tick();
        ++ms;
    }
    std::printf("     Cockpitの起動から%d ms\n", ms);
    check(ms < 1000, "内蔵WDTの再起動の後、操縦桿を離さなくても1 s以内に舵が戻る");
}

void test_bad_link() {
    unsigned random = 7;
    bool same = true;
    for (const int delay : {0, 3, 15}) {
        Aircraft a = cruise();
        a.delay_ms = delay;
        a.lost = [&] {
            random = random * 1103515245 + 12345;
            return (random >> 16) % 10 < 3;
        };
        for (int i = 0; i < 20'000; ++i) {
            a.tick();
            same &= a.at(8500, elevator_at(4000, 320));
        }
    }
    check(same, "3割のフレームが消えても、遅れても、舵が動かない");

    Aircraft a = cruise();
    a.lost = [] { return true; };
    a.run(1500);
    const bool returned = a.at(7500, elevator_at(4000, 0));
    a.lost = [] { return false; };
    a.run(1000);
    check(returned && a.at(8500, elevator_at(4000, 320)) && a.gentle(),
          "途絶したらトリムの位置へ戻り、通信が戻れば追いつく");
}

void test_stick_fault() {
    bool gentle = true, arrived = true;
    for (int w = 1; w < static_cast<int>(Wiring::kCount); ++w) {
        for (const int axis : {kRudder, kElevator}) {
            Aircraft a = cruise();
            a.move(axis, 0.7);
            a.run(1000);
            a.forget();
            const int other = a.servo[1 - axis];
            a.cockpit->stick[axis].wiring = static_cast<Wiring>(w);
            a.run(2000);
            gentle &= a.largest_step[axis] <= (axis == kRudder ? 16 : 8);
            arrived &=
                std::abs(a.servo[axis] - (axis == kRudder ? 7500 : elevator_at(4000, 0))) <= 3;
            arrived &= std::abs(a.servo[1 - axis] - other) <= 1;
        }
    }
    check(arrived, "操縦桿の線の故障で、その軸だけがトリムの位置へ戻る");
    check(gentle, "そのとき、0.7 sかけて滑らかに戻る");
}

// 再起動と通信の途絶を、でたらめな時刻に重ねる。その間、操縦桿は倒したまま動かさない。
void test_random_events() {
    constexpr unsigned kCases = 50;
    bool gentle = true, agreed = true, arrived = true, inside = true;
    for (unsigned seed = 1; seed <= kCases; ++seed) {
        std::minstd_rand random(seed);
        const auto pick = [&](int n) { return static_cast<int>(random() % n); };
        Aircraft a = cruise(pick(30));
        a.delay_ms = pick(20);
        int loss = 0;  // 10フレームのうち、届かない数
        a.lost = [&] { return pick(10) < loss; };
        for (int i = 0; i < 12; ++i) {
            const int event = pick(5);
            if (event == 0 && a.cockpit) a.stop_cockpit(pick(1500), pick(2));
            if (event == 1 && a.tail) a.stop_tail(pick(1500), pick(2));
            if (event == 2) loss = 10;
            if (event == 3) loss = pick(8);
            if (event == 4) {  // 途絶している間に、トリムを変える
                loss = 10;
                (pick(2) ? a.up : a.down) = true;
            }
            a.run(pick(900));
            a.up = a.down = false;
            if (pick(2)) loss = 0;
        }
        loss = 0;
        a.run(3000);
        gentle &= a.gentle();

        a.move(kRudder, 0.5);
        a.move(kElevator, 0.5);
        a.run(1500);
        const int trim = a.trim_value.value_or(INT16_MAX);
        agreed &= trim == a.tail->trim(kElevator);
        arrived &= a.at(7500, elevator_at(trim, 0));
        a.move(kRudder, 0);
        a.run(1000);
        arrived &= a.at(6500, elevator_at(trim, 0));
        inside &= !a.outside;
    }
    check(gentle, "再起動と途絶がどう重なっても、舵が制限より速く動かない");
    check(agreed, "その後は、両方が同じトリムを持つ");
    check(arrived, "その後、操縦桿を中立に戻せば、操縦桿のとおりに動く");
    check(inside, "その間、上下限を外れない");
}

}  // namespace

int main() {
    test_normal();
    test_restarts();
    test_staggered_restarts();
    test_warm_restart_time();
    test_bad_link();
    test_stick_fault();
    test_random_events();
    return failures == 0 ? 0 : 1;
}
