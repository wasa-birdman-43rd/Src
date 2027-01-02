// 外付けADC（ADS7038）の初期化、読み取り、故障からの回復を、ADCの模型で確かめる。
//
// 模型は、データシートSBAS981Aに書かれた動作だけを写す。書かれていない動作は、実機で確かめる
// （Cockpit仕様 VER-313）。
#include <functional>
#include <optional>
#include <string>

#include "check.hpp"
#include "cockpit_rig.hpp"
#include "logic/ads7038.hpp"

namespace {

using namespace rig;

struct AdcModel {
    std::uint8_t registers[32] = {0x81};
    double inputs[8] = {};     // AIN0〜AIN7の比
    std::uint16_t result = 0;  // 次のフレームで返す変換結果と、そのチャネル
    int result_channel = 0;
    std::optional<std::uint8_t> read_value;  // 次のフレームで返すレジスタの値
    TimeUs now = 0;
    TimeUs ready_at = 5'000;  // 電源投入とリセットの後は、5 msの間使えない
    TimeUs calibrated_at = 0;
    bool stuck = false;  // SPIが終わらない
    int transfers = 0;
    std::function<void(AdcFrame&)> spoil_command;
    std::function<void(AdcFrame&)> spoil_reply;

    bool crc_enabled() const { return registers[1] & 0x40; }

    void reset() {
        std::fill(std::begin(registers), std::end(registers), 0);
        registers[0] = 0x81;
        read_value.reset();
        ready_at = now + 5'000;
    }

    std::optional<AdcFrame> transfer(AdcFrame command, int bytes) {
        ++transfers;
        if (stuck) return std::nullopt;
        if (spoil_command) spoil_command(command);
        AdcFrame reply = now < ready_at ? AdcFrame{0xFF, 0xFF, 0xFF, 0xFF} : make_reply();
        if (now >= ready_at) execute(command, bytes);
        if (spoil_reply) spoil_reply(reply);
        return reply;
    }

    AdcFrame make_reply() {
        AdcFrame reply{};
        if (read_value) {
            reply[0] = *read_value;
            if (crc_enabled()) reply[1] = adc_crc(reply, 1);
            return reply;
        }
        const bool averaged = registers[3] & 7;
        const unsigned code = averaged ? result : result >> 4 << 4;
        reply[0] = static_cast<std::uint8_t>(code >> 8);
        reply[1] = static_cast<std::uint8_t>(code);
        if (averaged && (registers[2] & 0x30) == 0x10)
            reply[2] = static_cast<std::uint8_t>(result_channel << 4);
        if (averaged && crc_enabled()) reply[3] = adc_crc(reply, 3);
        return reply;
    }

    // CSの立上りで、選んでいたチャネルを標本化し、指令を行う。
    void execute(const AdcFrame& command, int bytes) {
        result_channel = registers[0x11] & 7;
        result = to_code(inputs[result_channel]);
        read_value.reset();
        if (calibrated_at != 0 && now >= calibrated_at) {
            registers[1] &= static_cast<std::uint8_t>(~0x02);
            calibrated_at = 0;
        }
        const auto [operation, address, value, crc] = command;
        if (crc_enabled() && (bytes != 4 || crc != adc_crc(command, 3))) {
            registers[0] |= 0x02;
            return;
        }
        if (!crc_enabled() && bytes == 4 && operation != 0) return;  // 仮。データシートに無い
        if (operation == 0x10) read_value = registers[address & 31];
        if (operation != 0x08) return;
        if ((registers[0] & 0x02) && address > 1) return;
        if (address == 0) {
            registers[0] &= static_cast<std::uint8_t>(~(value & 0x0B));  // 1を書いたビットを消す
        } else if (address == 1 && (value & 0x01)) {
            reset();
        } else {
            registers[address & 31] = value;
            if (address == 1 && (value & 0x02)) calibrated_at = now + 1'000;  // 仮
        }
    }
};

// ADC・入力のタスクと同じ順で、模型のADCを読む台。
struct Bench {
    AdcModel model;
    Ads7038 adc;
    InputMonitor monitor;
    Steering steering;
    StickCommand command{};
    InputState input;
    AdcCycle cycle{};
    Joystick stick[kAxisCount];
    TimeUs now = 0;
    bool checking = false;

    Bench() {
        adc.begin(now);
        steering.begin(make_settings(), false, now);
    }

    void tick() {
        now += 1000;
        model.now = now;
        const Ratios rudder = stick[kRudder].advance(1), elevator = stick[kElevator].advance(1);
        const double inputs[8] = {
            rudder.wiper, rudder.rtn, elevator.wiper, elevator.rtn, 0.3377, 0.6623, 0, 0};
        std::copy(std::begin(inputs), std::end(inputs), model.inputs);
        cycle = adc.step(model, now);
        if (!checking && !adc.initializing()) {
            monitor.begin(make_settings(), now);
            checking = true;
        }
        if (checking) {
            input = monitor.step(cycle, now);
            if (monitor.adc_failed(now) && now - adc.began_at() >= kConfirmUs) adc.begin(now);
        }
        if (now % 10'000 == 0) command = steering.step(input, now);
    }
    void run(int ms) {
        for (int i = 0; i < ms; ++i) tick();
    }
    bool is(AxisPhase phase) const {
        return steering.phase(kRudder) == phase && steering.phase(kElevator) == phase;
    }
    bool clean() const { return cycle.bad_frames == 0 && !cycle.device_fault; }
};

void test_crc() {
    const AdcFrame frame = {0x31, 0x32, 0x33, 0};
    check(adc_crc(frame, 3) == 0xC0 && adc_crc({0, 0, 0, 0}, 3) == 0, "CRC-8が、決まった値になる");
}

void test_start() {
    Bench bench;
    bench.run(30);
    const auto code = [&](int index) { return bench.cycle.code[index]; };
    check(bench.clean() && code(kRudderWiper) == to_code(bench.model.inputs[0]) &&
              code(kRudderRtn) == to_code(bench.model.inputs[1]) &&
              code(kElevatorWiper) == to_code(bench.model.inputs[2]) &&
              code(kElevatorRtn) == to_code(bench.model.inputs[3]) &&
              code(kSelfTestA) == to_code(0.3377) && code(kSelfTestB) == to_code(0.6623) &&
              code(kGroundA) == 0 && code(kGroundB) == 0,
          "電源を入れた後、8個の入力を取り違えずに読む");
    bench.stick[kRudder].position = 0.2;
    bench.run(1);
    check(bench.adc.bad_frame_count() <= 3, "初期化の直後のほかに、異常なフレームが無い");
    bench.stick[kRudder].position = 0.5;
    bench.run(700);
    check(bench.is(AxisPhase::kActive), "中立を確かめた後、操縦桿が使える");
    bench.run(2000);
    check(bench.adc.begin_count() == 1 && bench.is(AxisPhase::kActive),
          "正常なら、初期化し直さない");
}

// 読み戻しは、自分が書いた値と比べるので、値そのものの誤りは分からない。ここで仕様の値と比べる。
void test_configuration() {
    bool same = true, reset = true;
    for (const bool crc_enabled : {false, true}) {  // 前の起動の設定が、残っていないか、いるか
        Bench bench;
        bench.model.ready_at = 0;
        bench.model.registers[0x01] = crc_enabled ? 0x44 : 0x00;
        bench.model.registers[0x07] = 0x55;  // 初期化では書かないレジスタ（GPIO_CFG）
        bench.run(30);
        const auto& r = bench.model.registers;
        // Cockpit仕様 §8.8の手順3。CRC_ENとCH_RST、ID付き、4回の平均、手動、全部アナログ入力
        same &= r[0x01] == 0x44 && r[0x02] == 0x10 && r[0x03] == 0x02 && r[0x04] == 0x00 &&
                r[0x05] == 0x00 && r[0x10] == 0x00;
        reset &= r[0x07] == 0;
    }
    check(same, "初期化の後のレジスタが、仕様の値になる");
    check(reset, "CRCが有効でも無効でも、初めにリセットする");
}

void test_restart() {
    Bench before;
    before.run(30);
    Bench bench;
    std::copy(std::begin(before.model.registers), std::end(before.model.registers),
              std::begin(bench.model.registers));
    bench.model.ready_at = 0;
    bench.run(30);
    check(bench.clean(), "ESP32だけが再起動し、ADCに前の設定が残っていても、初期化できる");

    bench.model.registers[0] |= 0x02;
    bench.adc.begin(bench.now);
    bench.run(30);
    check(bench.clean(), "通信の途中で再起動し、CRCの誤りの印が残っていても、初期化できる");
}

// 故障を入れて、両軸が保持から0になり、直すと戻ることを確かめる。
void test_fault(const char* what, const std::function<void(AdcModel&)>& start,
                const std::function<void(AdcModel&)>& stop) {
    Bench bench;
    bench.run(700);
    for (Joystick& stick : bench.stick) stick.position = 0.6;
    bench.run(2000);
    const StickCommand before = bench.command;
    start(bench.model);
    bench.run(20);
    bool ok = bench.is(AxisPhase::kHolding) && bench.command.stick[0] == before.stick[0] &&
              bench.command.stick[1] == before.stick[1];
    bench.run(120);
    ok &= bench.is(AxisPhase::kFault) && bench.command.stick[0] == 0 && bench.command.valid[0] == 0;
    const std::uint32_t begun = bench.adc.begin_count();
    bench.run(1000);
    const std::uint32_t tries = bench.adc.begin_count() - begun;
    ok &= bench.is(AxisPhase::kFault) && tries >= 9 && tries <= 10;
    check(ok, (std::string(what) + "：保持した後に0にし、100 msごとに初期化し直す").c_str());

    stop(bench.model);
    bench.run(200);
    ok = bench.clean() && bench.is(AxisPhase::kWaiting);
    for (Joystick& stick : bench.stick) stick.position = 0.5;
    bench.run(600);
    check(ok && bench.is(AxisPhase::kActive),
          (std::string(what) + "：直ると、中立を待ってから戻る").c_str());
}

void test_faults() {
    const auto reply_of = [](std::uint8_t byte) {
        return [byte](AdcModel& m) { m.spoil_reply = [byte](AdcFrame& f) { f.fill(byte); }; };
    };
    const auto command_of = [](std::uint8_t byte) {
        return [byte](AdcModel& m) { m.spoil_command = [byte](AdcFrame& f) { f.fill(byte); }; };
    };
    const auto good = [](AdcModel& m) { m.spoil_reply = m.spoil_command = nullptr; };
    test_fault("受信線が1のまま", reply_of(0xFF), good);
    test_fault("受信線が0のまま", reply_of(0x00), good);
    test_fault("送信線が1のまま", command_of(0xFF), good);
    test_fault("送信線が0のまま", command_of(0x00), good);
    test_fault(
        "SPIが止まったまま", [](AdcModel& m) { m.stuck = true; },
        [](AdcModel& m) { m.stuck = false; });
}

void test_stopped_spi() {
    Bench bench;
    bench.run(700);
    bench.model.stuck = true;
    bench.model.transfers = 0;
    bench.run(1000);
    check(bench.model.transfers <= 11, "SPIが止まったら、初期化し直すときのほかは待たない");
}

// 1回だけの異常では、操縦桿の指令が0にならない。
void test_glitches() {
    bool ok = true;
    for (int frame = 0; frame < 10; ++frame) {
        for (const bool in_command : {false, true}) {
            Bench bench;
            bench.run(700);
            int count = 0;
            const auto spoil = [&count, frame](AdcFrame& f) {
                if (count++ == frame) f[1] ^= 0x10;
            };
            (in_command ? bench.model.spoil_command : bench.model.spoil_reply) = spoil;
            const unsigned before = bench.adc.bad_frame_count();
            for (int ms = 0; ms < 300; ++ms) {
                bench.tick();
                ok &= bench.is(AxisPhase::kActive) || bench.is(AxisPhase::kHolding);
            }
            ok &= bench.clean() && bench.is(AxisPhase::kActive) && bench.adc.begin_count() == 1;
            // 応答が化けたら、そのフレームだけを捨てる。9番目の応答は、もともと使わない。
            const unsigned bad = bench.adc.bad_frame_count() - before;
            ok &= in_command || bad == (frame == 8 ? 0 : 1);
        }
    }
    check(ok, "どのフレームが送受信の途中で1回化けても、捨てて、確定せずに戻る");

    // 指令が化けると、ADCは印を消すまでチャネルを変えない。読み戻しの巡回のどこで起きても、
    // SYSTEM_STATUSを先に読んで印を消す。
    int longest = 0;
    for (int turn = 0; turn < 8; ++turn) {
        Bench b;
        b.run(700 + turn);
        int count = 0;
        b.model.spoil_command = [&count](AdcFrame& f) {
            if (count++ == 0) f[2] ^= 0x01;
        };
        int ms = 0;
        do {
            b.tick();
            ++ms;
        } while (ms < 50 && (ms == 1 || !b.clean()));
        longest = std::max(longest, ms);
    }
    std::printf("     指令が化けてから、最大%d ms\n", longest);
    check(longest <= 4, "指令が化けても、巡回を待たずに、数msで読み取りに戻る");

    Bench bench;
    bench.run(700);
    int count = 0;
    bench.model.spoil_reply = [&count](AdcFrame& f) {
        if (count++ != 1) return;
        f[2] ^= 0x20;
        f[3] = adc_crc(f, 3);
    };
    bench.tick();
    check(bench.cycle.bad_frames == 1 << 1, "CRCが正しくても、チャネルの番号が違えば捨てる");
}

void test_registers() {
    bool ok = true;
    for (int address : {1, 2, 3, 4, 5, 0x10}) {
        for (int bit = 0; bit < 8; ++bit) {
            const int writable = address == 1      ? 0x74
                                 : address == 2    ? 0xB3
                                 : address == 3    ? 0x07
                                 : address == 0x10 ? 0x13
                                                   : 0xFF;
            if (!(writable >> bit & 1)) continue;
            Bench bench;
            bench.run(700);
            bench.model.registers[address] ^= static_cast<std::uint8_t>(1 << bit);
            bool found = false;
            for (int ms = 0; ms < 8; ++ms) {
                bench.tick();
                found |= !bench.clean();
            }
            bench.run(400);
            ok &= found && bench.clean() && bench.adc.begin_count() == 2;
        }
    }
    check(ok, "設定のどのビットが化けても、8 ms以内に見つけ、初期化し直して戻る");

    Bench bench;
    bench.run(700);
    bench.model.reset();
    bench.run(30);
    const bool held = bench.is(AxisPhase::kHolding);
    bench.run(300);
    check(held && bench.clean() && bench.adc.begin_count() == 2,
          "ADCだけがリセットされたら、初期化し直して戻る");

    for (const int bit : {0x01, 0x04}) {
        bench.run(400);
        bench.model.registers[0] |= static_cast<std::uint8_t>(bit);
        bool found = false;
        for (int ms = 0; ms < 8; ++ms) {
            bench.tick();
            found |= bench.cycle.device_fault;
        }
        check(found, "電圧低下と、内部の設定の誤りの印を、8 ms以内に見つける");
        bench.model.reset();  // 印を消す
    }
}

}  // namespace

int main() {
    test_crc();
    test_start();
    test_configuration();
    test_restart();
    test_faults();
    test_stopped_spi();
    test_glitches();
    test_registers();
    return failures != 0;
}
