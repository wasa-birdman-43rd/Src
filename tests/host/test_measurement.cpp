// 計測基板のセンサーの手順、記録のページ、高度計と回転数の処理を、偽のセンサーで確かめる。
// 引数に置き場所を渡すと、tools/measurement_log.py の試験に使う記録のファイルも作る。
#include <array>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <deque>
#include <memory>
#include <string>
#include <vector>

#include "check.hpp"
#include "logic/flight_sensors.hpp"
#include "logic/line_inputs.hpp"
#include "logic/log_buffer.hpp"

namespace {

using namespace measurement;
using Bytes = std::vector<std::uint8_t>;

// データシートの手順どおりでないと値を出さない、偽のセンサー3個とバス。
class FakeBus final : public I2cBus {
  public:
    core::TimeUs now = 0;
    bool stuck = false;  // 全部が応答しない
    bool sdp_present = true, bmp_present = true, bmi_present = true;
    bool sdp_bad_crc = false;
    std::int16_t pressure_raw = -1234;
    std::deque<logfmt::ImuFrame> fifo;
    std::uint16_t sensor_time = 65000;  // すぐ一周する値から始める
    Bytes imu_read;                     // FIFOから読み出された中身
    int bmi_error = 0;                  // BMI323のERR_REG

    FakeBus() { power_up_bmi(); }

    // now までに起きたことを進める。
    void advance(core::TimeUs to) {
        for (; now < to; now += 5000) {
            if (bmi_fifo_enabled && bmi_acc_conf == 0x7099 && bmi_gyr_conf == 0x7099) {
                sensor_time += 128;
                fifo.push_back({{1, 2, 8190}, {3, 4, 131}, sensor_time});
                if (fifo.size() > 146) fifo.pop_front();
            }
            if (now % 20000 == 0 && bmp_odr == 0xBD) bmp_ready = true;
        }
    }

    void restart_bmp() {
        bmp_odr = 0x70, bmp_osr = 0, bmp_int_source = 0, bmp_por = true, bmp_ready = false;
    }

    bool transfer(std::uint8_t address, std::span<const std::uint8_t> tx,
                  std::span<std::uint8_t> rx) override {
        if (stuck) return false;
        if (address == 0x25 && sdp_present) return sdp(tx, rx);
        if (address == 0x47 && bmp_present) return bmp(tx, rx);
        if (address == 0x68 && bmi_present) return bmi(tx, rx);
        return false;
    }

    bool sdp_running = false;
    core::TimeUs sdp_started = 0;

  private:
    bool sdp(std::span<const std::uint8_t> tx, std::span<std::uint8_t> rx) {
        if (!tx.empty()) {
            const int command = tx[0] << 8 | tx[1];
            if (command == 0x3FF9) {
                sdp_running = false;
                return true;
            }
            if (command != 0x3615 || sdp_running) return false;  // 測定中は、ほかの命令を受けない
            sdp_running = true;
            sdp_started = now;
            return true;
        }
        if (!sdp_running || now - sdp_started < 8000) return false;
        const std::int16_t words[] = {pressure_raw, 5000, 60};
        for (int i = 0; i < 3; ++i) {
            rx[i * 3] = static_cast<std::uint8_t>(words[i] >> 8);
            rx[i * 3 + 1] = static_cast<std::uint8_t>(words[i]);
            rx[i * 3 + 2] = crc(&rx[i * 3]);
        }
        if (sdp_bad_crc) rx[2] ^= 1;
        return true;
    }

    // 実装と別の書き方にして、同じ誤りを避ける。
    static std::uint8_t crc(const std::uint8_t* p) {
        std::uint32_t reg = (0xFFU ^ p[0]) << 16 | p[1] << 8;
        for (int bit = 23; bit >= 8; --bit) {
            if (reg >> bit & 1) reg ^= 0x131U << (bit - 8);
        }
        return static_cast<std::uint8_t>(reg);
    }

    bool bmp(std::span<const std::uint8_t> tx, std::span<std::uint8_t> rx) {
        const int reg = tx[0];
        if (rx.empty()) {
            if (reg == 0x7E && tx[1] == 0xB6) restart_bmp();
            if (reg == 0x15) bmp_int_source = tx[1];
            if (reg == 0x36) bmp_osr = tx[1];
            if (reg == 0x37) bmp_odr = tx[1];
            return true;
        }
        for (std::size_t i = 0; i < rx.size(); ++i) {
            const int at = reg + static_cast<int>(i);
            const std::uint8_t data[] = {0x00, 0x80, 0xFF, 0x40, 0xB5, 0x62};  // −0.5 ℃、101077 Pa
            rx[i] = 0;
            if (at == 0x01) rx[i] = 0x50;
            if (at >= 0x1D && at < 0x23) rx[i] = data[at - 0x1D];
            if (at == 0x27) {
                rx[i] = static_cast<std::uint8_t>((bmp_ready && (bmp_int_source & 1) ? 1 : 0) |
                                                  (bmp_por ? 0x10 : 0));
                bmp_ready = bmp_por = false;
            }
            if (at == 0x28) rx[i] = 0x02;
            if (at == 0x38) rx[i] = bmp_osr == 0x60 ? 0xA0 : 0x00;
        }
        return true;
    }

    bool bmi(std::span<const std::uint8_t> tx, std::span<std::uint8_t> rx) {
        const int reg = tx[0];
        if (rx.empty()) {
            const int value = tx[1] | tx[2] << 8;
            if (reg == 0x7E && value == 0xDEAF) power_up_bmi();
            if (reg == 0x36) bmi_fifo_enabled = value == 0x0700 && bmi_acc_conf != 0x7099;
            if (reg == 0x20) bmi_acc_conf = value;
            if (reg == 0x21) bmi_gyr_conf = value;
            return true;
        }
        std::fill(rx.begin(), rx.end(), 0xEE);  // 先頭の2バイトは読み捨て
        std::uint8_t* out = rx.data() + 2;
        int value = 0;
        if (reg == 0x00) value = 0x5543;  // 上の8ビットは予約で、無視する
        if (reg == 0x01) value = bmi_error;
        if (reg == 0x15) value = static_cast<int>(fifo.size() * 7);
        if (reg == 0x16) {
            for (std::size_t i = 2; i < rx.size(); i += sizeof(logfmt::ImuFrame)) {
                std::memcpy(rx.data() + i, &fifo.front(), sizeof(logfmt::ImuFrame));
                fifo.pop_front();
            }
            imu_read.insert(imu_read.end(), rx.begin() + 2, rx.end());
            return true;
        }
        out[0] = static_cast<std::uint8_t>(value);
        out[1] = static_cast<std::uint8_t>(value >> 8);
        return true;
    }

    void power_up_bmi() {
        bmi_fifo_enabled = false;
        bmi_acc_conf = 0x28;
        bmi_gyr_conf = 0x48;
        fifo.clear();
        fifo.push_back({{0x7F01, INT16_MIN, INT16_MIN}, {0x7F02, INT16_MIN, INT16_MIN}, 0});
    }

    int bmp_osr = 0, bmp_odr = 0x70, bmp_int_source = 0;
    bool bmp_ready = false, bmp_por = true;
    bool bmi_fifo_enabled = false;
    int bmi_acc_conf = 0, bmi_gyr_conf = 0;
};

struct Record {
    logfmt::Type type;
    core::TimeUs at;
    Bytes payload;
};

class ListSink final : public logfmt::Sink {
  public:
    std::vector<Record> records;
    using Sink::put;
    bool put(logfmt::Type type, core::TimeUs at, std::span<const std::uint8_t> payload) override {
        records.push_back({type, at, Bytes(payload.begin(), payload.end())});
        return true;
    }
    int count(logfmt::Type type) const {
        int n = 0;
        for (const Record& record : records) n += record.type == type;
        return n;
    }
};

struct Rig {
    FakeBus bus;
    FlightSensors sensors;
    ListSink sink;
    core::TimeUs now = 0;

    void run(int ms) {
        for (int i = 0; i < ms; i += 10) {
            now += 10'000;
            bus.advance(now);
            sensors.poll(bus, sink, now);
        }
    }
    bool all_fresh() const {
        return sensors.imu.fresh(now) && sensors.diff_pressure.fresh(now) &&
               sensors.pressure.fresh(now);
    }
};

bool near(float value, float expected, float tolerance) {
    return std::fabs(value - expected) <= tolerance;
}

void test_sensors() {
    Rig rig;
    rig.bus.sdp_running = true;  // 前の起動から、連続測定のまま
    rig.run(200);
    check(rig.all_fresh(), "3個とも、0.2秒以内に読み始める");
    rig.sink.records.clear();
    const auto before = rig.sensors.imu.health().samples;
    rig.run(1000);
    check(rig.sink.count(logfmt::Type::kDiffPressure) == 100, "差圧は毎秒100回");
    check(rig.sink.count(logfmt::Type::kPressure) == 50, "気圧は毎秒50回で、同じ値を2回読まない");
    check(rig.sensors.imu.health().samples - before == 200, "姿勢は毎秒200組");
    check(rig.sensors.imu.lost() == 0, "センサーの時刻が一周しても、抜けと数えない");

    check(near(rig.sensors.diff_pressure.pascal(), -1234 / 60.0F, 0.001F) &&
              near(rig.sensors.diff_pressure.celsius(), 25, 0.001F),
          "差圧の換算（負の値も）");
    check(near(rig.sensors.pressure.pascal(), 101077, 1) &&
              near(rig.sensors.pressure.celsius(), -0.5F, 0.001F),
          "気圧の換算（氷点下も）");
    check(near(rig.sensors.imu.acc_g(2), 1, 0.001F) && near(rig.sensors.imu.gyr_dps(2), 1, 0.01F),
          "加速度と角速度の換算");
}

// 記録に残るのは換算前の値。画面に出る値が正しくても、記録が違えば、飛行の後まで気付けない。
void test_recorded() {
    Rig rig;
    rig.run(1000);
    Bytes imu;
    bool diff_pressure = true, pressure = true;
    for (const Record& record : rig.sink.records) {
        const auto is = [&record](const auto& wanted) {
            return record.payload.size() == sizeof(wanted) &&
                   std::memcmp(record.payload.data(), &wanted, sizeof(wanted)) == 0;
        };
        if (record.type == logfmt::Type::kImu) {
            imu.insert(imu.end(), record.payload.begin(), record.payload.end());
        } else if (record.type == logfmt::Type::kDiffPressure) {
            diff_pressure &= is(logfmt::DiffPressure{-1234, 5000, 60});
        } else if (record.type == logfmt::Type::kPressure) {
            pressure &= is(logfmt::Pressure{0x62B540, -32768});
        }
    }
    check(!imu.empty() && imu == rig.bus.imu_read, "FIFOから読んだ組を、全部そのまま記録する");
    check(diff_pressure && rig.sink.count(logfmt::Type::kDiffPressure) > 0 && pressure &&
              rig.sink.count(logfmt::Type::kPressure) > 0,
          "差圧と気圧を、換算前の値のまま記録する");
}

void test_restarts() {
    Rig rig;
    rig.run(200);
    const auto before = rig.sensors.diff_pressure.health();
    rig.bus.sdp_bad_crc = true;
    rig.run(40);
    const auto four = rig.sensors.diff_pressure.health();
    rig.run(10);
    const auto five = rig.sensors.diff_pressure.health();
    check(four.restarts == before.restarts && four.errors == before.errors + 4 &&
              five.restarts == before.restarts + 1 && five.errors == before.errors + 5,
          "続けて5回失敗したら、値が古くなるのを待たずにやり直し、どちらも数える");

    bool refused = true, recovered = true;
    for (const int error : {0x01, 0x20, 0x40}) {  // 致命的な異常、加速度と角速度の使えない設定
        Rig broken;
        broken.bus.bmi_error = error;
        broken.run(1000);
        refused &= !broken.sensors.imu.fresh(broken.now) &&
                   broken.sink.count(logfmt::Type::kImu) == 0 &&
                   broken.sensors.diff_pressure.fresh(broken.now);
        broken.bus.bmi_error = 0;
        broken.run(1000);
        recovered &= broken.sensors.imu.fresh(broken.now);
    }
    check(refused && recovered, "姿勢のセンサーが異常を示す間は使わず、消えたら使う");
}

void test_faults() {
    Rig rig;
    rig.bus.bmp_present = false;
    rig.run(1000);
    check(rig.sensors.imu.fresh(rig.now) && rig.sensors.diff_pressure.fresh(rig.now) &&
              !rig.sensors.pressure.fresh(rig.now),
          "気圧計が無くても、ほかの2個は続く");
    rig.bus.bmp_present = true;
    rig.run(1000);
    check(rig.all_fresh(), "つながれば、自動で読み始める");

    rig.bus.restart_bmp();
    rig.run(1000);
    check(rig.sensors.pressure.fresh(rig.now), "センサーだけが再起動しても、設定し直して戻る");

    rig.bus.sdp_bad_crc = true;
    rig.run(300);
    check(!rig.sensors.diff_pressure.fresh(rig.now), "CRCが合わない差圧は使わない");
    rig.bus.sdp_bad_crc = false;

    rig.bus.stuck = true;
    rig.run(300);
    check(!rig.sensors.imu.fresh(rig.now) && !rig.sensors.pressure.fresh(rig.now),
          "バスが止まったら、古い値を新しいと言わない");
    rig.bus.stuck = false;
    rig.run(1000);
    check(rig.all_fresh(), "バスが戻れば、3個とも戻る");

    // 計測タスクが0.15秒遅れた場合。1回に読む量の上限を超えても、次の周期で追いつく。
    const auto lost = rig.sensors.imu.lost();
    rig.now += 150'000;
    rig.bus.advance(rig.now);
    rig.run(100);
    check(rig.sensors.imu.lost() == lost && rig.bus.fifo.size() < 5, "遅れても、FIFOから取り戻す");
    rig.bus.sensor_time += 128 * 7;  // 7組が抜けた
    rig.run(50);
    check(rig.sensors.imu.lost() == lost + 7, "抜けた組の数を数える");
}

void test_buffer() {
    using Buffer = logfmt::PageBuffer<4>;
    auto buffer = std::make_unique<Buffer>();
    buffer->begin(77);
    int written = 0;
    std::array<std::uint8_t, 100> payload{};
    while (buffer->put(logfmt::Type::kImu, written * 1000, payload)) ++written;
    check(buffer->ready() == 4 && written == 16, "ページの境目をまたがずに詰め、満杯で断る");
    check(buffer->dropped() == 1, "捨てた数を数える");

    auto pages = buffer->front();
    bool order = pages.size() == 4;
    for (std::size_t i = 0; order && i < 4; ++i) order = pages[i].header.page == i;
    check(order && pages[0].header.boot_id == 77 && pages[1].header.time_us == 4000,
          "順番と、起動の番号と、時刻の基準");
    buffer->pop(2);
    buffer->put(logfmt::Type::kAltitude, 5, logfmt::Altitude{123});
    check(buffer->ready() == 2, "詰めている途中のページは、まだ書かない");
    buffer->flush();
    buffer->flush();
    check(buffer->ready() == 3 && buffer->front().size() == 2, "続いて並んでいる分だけを返す");
    buffer->pop(2);
    check(buffer->front()[0].header.dropped == 1 && buffer->front()[0].header.page == 4,
          "次のページに、捨てた数が残る");
    check(!buffer->put(logfmt::Type::kImu, 0, std::array<std::uint8_t, 256>{}),
          "長すぎるレコードは断る");
}

void test_lines() {
    AltimeterReader reader;
    std::vector<int> values;
    for (const char c : std::string("23\rR123\rR0450\rR\rR12x4\rR1068\rR99R025\r")) {
        if (const auto cm = reader.push(c)) values.push_back(*cm);
    }
    check(values == std::vector<int>({123, 450, 1068, 25}), "高度計の行。途中や壊れた行は捨てる");

    PulseRate rate;
    check(rate.hz(1000, 0) == 0, "パルスが来る前は0");
    rate.push(0xFFFFFF00, 1'000'000);
    check(rate.hz(1'000'000, 1'000'000) == 0, "1つだけでは、間隔が分からない");
    rate.push(0x00000100, 1'000'512);
    check(near(rate.hz(1'000'000, 1'001'000), 1'000'000 / 512.0F, 0.1F), "時刻が一周しても求まる");
    check(rate.hz(1'000'000, 2'000'512) == 0, "1秒来なければ0");
    rate.push(50, 5'000'000);
    check(rate.hz(1'000'000, 5'000'000) == 0, "空いた後の1つ目では、速さを出さない");
}

// 読み出しの道具の試験に使うファイルを作る。中身は tests/test_measurement_log.py と合わせる。
bool write_log(const char* path) {
    auto buffer = std::make_unique<logfmt::PageBuffer<64>>();
    buffer->begin(0xABCD1234);
    buffer->put(logfmt::Type::kBoot, 1000,
                logfmt::Boot{.capture_hz = 80'000'000, .reset_reason = 1, .version = "abc1234"});
    for (int i = 0; i < 100; ++i) {
        const core::TimeUs at = 10'000 * (i + 1);
        buffer->put(logfmt::Type::kDiffPressure, at,
                    logfmt::DiffPressure{static_cast<std::int16_t>(-60 * i), 5000, 60});
    }
    const logfmt::ImuFrame frames[2] = {{{8190, 0, 0}, {0, 0, 0}, 128},
                                        {{0, -8190, 0}, {0, 0, 13107}, 256}};
    buffer->put(logfmt::Type::kImu, 2'000'000, frames);
    std::uint8_t pulses[9] = {1};
    const std::uint32_t ticks[2] = {100, 80'000'100};
    std::memcpy(pulses + 1, ticks, sizeof(ticks));
    buffer->put(logfmt::Type::kPulses, 3'000'000, pulses);
    buffer->flush();

    std::FILE* file = std::fopen(path, "wb");
    if (!file) return false;
    for (logfmt::Page& page : buffer->front()) {
        logfmt::seal(page, 7);
        std::fwrite(&page, 1, sizeof(page), file);
    }
    return std::fclose(file) == 0;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 2) return write_log(argv[1]) ? 0 : 1;
    test_sensors();
    test_recorded();
    test_restarts();
    test_faults();
    test_buffer();
    test_lines();
    return failures == 0 ? 0 : 1;
}
