// 計測基板のファームウェア。
//
// センサーを読み、操舵CANを聞き、換算前の値をmicroSDに記録する。値と状態は、USBの status で
// 読める。GNSS、スマホへの送信（BLE）、LoRaは未実装。実機では未確認。
#include <array>
#include <cstring>
#include <optional>

#include "board/safe_state.hpp"
#include "drivers/can_listener.hpp"
#include "drivers/inputs.hpp"
#include "drivers/log_sink.hpp"
#include "drivers/sd_log.hpp"
#include "esp_app_desc.h"
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "logic/flight_sensors.hpp"
#include "logic/line_inputs.hpp"
#include "logic/settings.hpp"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"
#include "platform/usb_service.hpp"

namespace {

using namespace measurement;
using logfmt::Type;

constexpr char kTag[] = "measurement";
constexpr core::TimeUs kAltitudeStaleUs = 500'000;  // 計測基板の仕様書 §8（案）
constexpr core::TimeUs kRecordStaleUs = 5'000'000;  // 仮

platform::Task measure_control, monitor_control;

LogSink log_sink;
CanListener can;  // 計測のタスクが始めて、取り出す

// 計測タスクが書き、状態の表示が読む。
struct Latest {
    logfmt::Health health;
    bool imu_ok, diff_pressure_ok, pressure_ok, altitude_ok, can_ok;
    float acc_g[3], gyr_dps[3];
    float diff_pressure_pa, pressure_pa, board_celsius;
    std::uint16_t altitude_cm;
    float pulse_hz[kPulseChannels];
};
Latest latest;
portMUX_TYPE latest_mux = portMUX_INITIALIZER_UNLOCKED;

// 1周期分のパルスを、回路ごとに1つのレコードにまとめる。
class PulseLog {
  public:
    void poll() {
        // 雑音で届き続けても、計測を止めない。残りは次の周期で読む。
        for (int i = 0; i < 256; ++i) {
            const auto edge = pulses_read();
            if (!edge) break;
            Channel& channel = channels_[edge->channel];
            if (channel.count == kMaxTicks) write(edge->channel);
            channel.ticks[channel.count++] = edge->ticks;
            channel.last_at = edge->at;
            channel.rate.push(edge->ticks, edge->at);
        }
        for (int i = 0; i < kPulseChannels; ++i) write(i);
    }

    float hz(int channel, core::TimeUs now) const { return channels_[channel].rate.hz(hz_, now); }
    void begin() { hz_ = pulses_hz(); }

  private:
    static constexpr std::size_t kMaxTicks = 60;

    struct Channel {
        std::uint32_t ticks[kMaxTicks];
        std::size_t count = 0;
        core::TimeUs last_at = 0;
        PulseRate rate;
    };

    void write(int index) {
        Channel& channel = channels_[index];
        if (channel.count == 0) return;
        std::uint8_t payload[1 + sizeof(channel.ticks)] = {};
        payload[0] = static_cast<std::uint8_t>(index);
        const std::size_t size = channel.count * sizeof(channel.ticks[0]);
        std::memcpy(payload + 1, channel.ticks, size);
        log_sink.put(Type::kPulses, channel.last_at,
                     std::span<const std::uint8_t>(payload, 1 + size));
        channel.count = 0;
    }

    std::array<Channel, kPulseChannels> channels_ = {};
    std::uint32_t hz_ = 0;
};

// 高度計から届いた高さを記録し、最新の値を持つ。
class AltitudeLog {
  public:
    void poll(core::TimeUs now) {
        for (int i = 0; i < 64; ++i) {
            const auto c = altimeter_read();
            if (!c) break;
            const auto cm = reader_.push(*c);
            if (!cm) continue;
            cm_ = *cm;
            at_ = now;
            ++samples_;
            log_sink.put(Type::kAltitude, now, logfmt::Altitude{*cm});
        }
    }

    bool fresh(core::TimeUs now) const { return now - at_ < kAltitudeStaleUs; }
    std::uint16_t cm() const { return cm_; }
    std::uint32_t samples() const { return samples_; }

  private:
    AltimeterReader reader_;
    std::uint32_t samples_ = 0;
    std::uint16_t cm_ = 0;
    core::TimeUs at_ = -kAltitudeStaleUs;
};

void measure_task(void*) {
    static I2cMaster bus;
    static FlightSensors sensors;
    static AltitudeLog altitude;
    static PulseLog pulses;

    // どれかが始められなくても、ほかは続ける。始められなかったものは、値が来ないことで分かる。
    constexpr std::uint8_t kAddresses[] = {Sdp810::kAddress, Bmp580::kAddress, Bmi323::kAddress};
    static const bool bus_ok =
        bus.begin(0, board::pin::kFlightSda, board::pin::kFlightScl, kAddresses);
    static const bool altimeter_ok = altimeter_begin();
    static const bool pulses_ok = pulses_begin();
    pulses.begin();
    const bool can_ok = can.begin();
    ESP_LOGI(kTag, "i2c=%d altimeter=%d pulses=%d can=%d", bus_ok, altimeter_ok, pulses_ok, can_ok);

    measure_control.run_periodic(10, [](core::TimeUs now) {
        if (bus_ok) sensors.poll(bus, log_sink, now);
        if (pulses_ok) pulses.poll();
        if (altimeter_ok) altitude.poll(now);
        can.poll(log_sink);

        Latest next = {};
        next.health.imu = sensors.imu.health();
        next.health.diff_pressure = sensors.diff_pressure.health();
        next.health.pressure = sensors.pressure.health();
        next.health.imu_lost = sensors.imu.lost();
        next.health.altitude_samples = altitude.samples();
        next.health.pulses_dropped = pulses_dropped();
        next.imu_ok = sensors.imu.fresh(now);
        next.diff_pressure_ok = sensors.diff_pressure.fresh(now);
        next.pressure_ok = sensors.pressure.fresh(now);
        next.altitude_ok = altitude.fresh(now);
        next.can_ok = can.fresh(now);
        for (int i = 0; i < 3; ++i) {
            next.acc_g[i] = sensors.imu.acc_g(i);
            next.gyr_dps[i] = sensors.imu.gyr_dps(i);
        }
        next.diff_pressure_pa = sensors.diff_pressure.pascal();
        next.pressure_pa = sensors.pressure.pascal();
        next.board_celsius = sensors.pressure.celsius();
        next.altitude_cm = altitude.cm();
        for (int i = 0; i < kPulseChannels; ++i) next.pulse_hz[i] = pulses.hz(i, now);
        portENTER_CRITICAL(&latest_mux);
        latest = next;
        portEXIT_CRITICAL(&latest_mux);
    });
}

// 外部WDTの条件にするタスクを渡す。記録の書込みは、カードの遅れで数秒止まり得るので含めない
// （計測基板の仕様書 §6）。止まったことは、LEDとstatusで分かる（recording_now）。
void monitor_task(void*) { platform::run_monitor(monitor_control, measure_control); }

Latest read_latest() {
    portENTER_CRITICAL(&latest_mux);
    const Latest copy = latest;
    portEXIT_CRITICAL(&latest_mux);
    return copy;
}

// 補助用のI2Cにつながる、電源の測定（INA226）3個。初期設定のまま、連続で測らせる。
class PowerMonitor {
  public:
    static constexpr std::array<std::uint8_t, 3> kAddresses = {0x41, 0x45, 0x4F};

    void begin() { ok_ = bus_.begin(1, board::pin::kI2cSda, board::pin::kI2cScl, kAddresses); }

    void poll(core::TimeUs now) {
        value_ = {};
        for (std::size_t i = 0; ok_ && i < kAddresses.size(); ++i) {
            std::uint16_t shunt = 0;
            std::uint16_t bus = 0;
            if (!read(kAddresses[i], 0x01, shunt) || !read(kAddresses[i], 0x02, bus)) continue;
            value_.channel[i] = {static_cast<std::int16_t>(shunt), bus};
            value_.valid |= static_cast<std::uint16_t>(1 << i);
        }
        if (value_.valid) log_sink.put(Type::kPower, now, value_);
    }

    // [mV]。読めていなければ、値を返さない。
    std::optional<int> bus_mv(int channel) const {
        if (!(value_.valid >> channel & 1)) return std::nullopt;
        return value_.channel[channel].bus * 5 / 4;
    }

  private:
    [[nodiscard]] bool read(std::uint8_t address, std::uint8_t reg, std::uint16_t& value) {
        std::uint8_t rx[2] = {};
        if (!bus_.transfer(address, {&reg, 1}, rx)) return false;
        value = static_cast<std::uint16_t>(rx[0] << 8 | rx[1]);
        return true;
    }

    I2cMaster bus_;
    logfmt::Power value_ = {};
    bool ok_ = false;
};

// 書けているか。書込みが止まったままなら、記録中としない。
bool recording_now(const SdStatus& sd, core::TimeUs now) {
    return sd.state == SdState::kRecording && now - sd.written_at < kRecordStaleUs;
}

const char* sd_state(const SdStatus& sd) {
    switch (sd.state) {
        case SdState::kStarting:
            return "starting";
        case SdState::kNoCard:
            return "no_card";
        case SdState::kRecording:
            return recording_now(sd, esp_timer_get_time()) ? "recording" : "stalled";
        case SdState::kError:
            return "error";
    }
    return "unknown";
}

void add_status(usb::Reply& reply, const Latest& now, const PowerMonitor& power) {
    const SdStatus sd = sd_log_status();
    reply.add("sd", sd_state(sd));
    reply.add("sd_file", sd.segment);
    reply.add("sd_max_us", sd.write_max_us);
    reply.add("dropped", log_sink.dropped());
    reply.add("imu_n", now.health.imu.samples);
    reply.add("imu_lost", now.health.imu_lost);
    reply.add("dp_n", now.health.diff_pressure.samples);
    reply.add("p_n", now.health.pressure.samples);
    reply.add("alt_n", now.health.altitude_samples);
    const logfmt::CanCount can_count = can.count();
    reply.add("can_n", can_count.received);
    reply.add("can_lost", can_count.lost);
    // 古い値は出さない。
    if (now.imu_ok) {
        reply.add("az_mg", static_cast<long long>(now.acc_g[2] * 1000));
        reply.add("gz_mdps", static_cast<long long>(now.gyr_dps[2] * 1000));
    }
    if (now.diff_pressure_ok) {
        reply.add("dp_mpa", static_cast<long long>(now.diff_pressure_pa * 1000));
    }
    if (now.pressure_ok) {
        reply.add("p_pa", static_cast<long long>(now.pressure_pa));
        reply.add("temp_mc", static_cast<long long>(now.board_celsius * 1000));
    }
    if (now.altitude_ok) reply.add("alt_cm", now.altitude_cm);
    reply.add("prop_mhz", static_cast<long long>(now.pulse_hz[0] * 1000));
    reply.add("wind_mhz", static_cast<long long>(now.pulse_hz[1] * 1000));
    constexpr const char* kPowerNames[] = {"batt_mv", "v5_mv", "v3_mv"};
    for (int i = 0; i < 3; ++i) {
        if (const auto mv = power.bus_mv(i)) reply.add(kPowerNames[i], *mv);
    }
    reply.add("watchdog", measure_control.watched() && monitor_control.watched());
    reply.add("measure_stack_free", measure_control.stack_free());
}

}  // namespace

extern "C" void app_main() {
    board::enter_safe_state();

    const settings::Owner owner =
        platform::this_board(settings::Board::kMeasurement, kSettingsVersion);
    log_sink.begin(esp_random());

    const bool watchdog_ok = platform::start_task_watchdog();
    measure_control.start("measure", measure_task, 20);
    monitor_control.start("monitor", monitor_task, platform::kMonitorPriority);

    // ここから先は、遅れても計測を妨げない。
    logfmt::Boot boot = {};
    // 捕捉のタイマーが始まるのを待つ。始まらなければ、capture_hzは0になる。
    for (int i = 0; i < 1000 && measure_control.count() == 0; ++i) vTaskDelay(1);
    boot.capture_hz = pulses_hz();
    boot.reset_reason = esp_reset_reason();
    std::strncpy(boot.version, esp_app_get_description()->version, sizeof(boot.version) - 1);
    sd_log_start(log_sink, boot);
    ESP_LOGI(kTag, "version=%s reset_reason=%d watchdog=%s", boot.version,
             static_cast<int>(boot.reset_reason), watchdog_ok ? "ok" : "failed");

    static platform::UsbService usb_service(owner);
    static PowerMonitor power;
    power.begin();
    board::drive(board::pin::kLedStat, false);
    board::drive(board::pin::kLedError, false);
    for (unsigned i = 0;; ++i) {
        const core::TimeUs now = esp_timer_get_time();
        if (i % 10 == 0) power.poll(now);
        if (i % 50 == 0) {
            const Latest values = read_latest();
            const bool recording = recording_now(sd_log_status(), now);
            const bool all_ok = recording && values.imu_ok && values.diff_pressure_ok &&
                                values.pressure_ok && values.altitude_ok && values.can_ok;
            board::set_level(board::pin::kLedStat, recording && i / 50 % 2);
            board::set_level(board::pin::kLedError, !all_ok);
        }
        if (i % 100 == 0) {
            const SdStatus sd = sd_log_status();
            logfmt::Health health = read_latest().health;
            health.write_max_us = sd.write_max_us;
            health.write_errors = sd.errors;
            health.free_heap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL);
            log_sink.put(Type::kHealth, now, health);
            log_sink.put(Type::kCanCount, now, can.count());
        }
        usb_service.poll([&](usb::Reply& reply) { add_status(reply, read_latest(), power); });
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
