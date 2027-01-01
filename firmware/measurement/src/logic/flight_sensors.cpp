#include "logic/flight_sensors.hpp"

#include <algorithm>
#include <cstring>

namespace measurement {

namespace {

using Bytes = std::span<std::uint8_t>;

std::uint16_t le16(const std::uint8_t* p) { return static_cast<std::uint16_t>(p[0] | p[1] << 8); }
std::uint32_t le24(const std::uint8_t* p) {
    return static_cast<std::uint32_t>(p[0]) | static_cast<std::uint32_t>(p[1]) << 8 |
           static_cast<std::uint32_t>(p[2]) << 16;
}

// SensirionのCRC-8（多項式0x31、初期値0xFF）
std::uint8_t crc8(const std::uint8_t* data, int size) {
    std::uint8_t crc = 0xFF;
    for (int i = 0; i < size; ++i) {
        crc ^= data[i];
        for (int bit = 0; bit < 8; ++bit) {
            crc = static_cast<std::uint8_t>((crc << 1) ^ ((crc & 0x80) ? 0x31 : 0));
        }
    }
    return crc;
}

template <typename... Values>
[[nodiscard]] bool write(I2cBus& bus, std::uint8_t address, Values... values) {
    const std::uint8_t tx[] = {static_cast<std::uint8_t>(values)...};
    return bus.transfer(address, tx, {});
}

[[nodiscard]] bool read(I2cBus& bus, std::uint8_t address, std::uint8_t reg, Bytes out) {
    return bus.transfer(address, {&reg, 1}, out);
}

// ---- BMI323。レジスタは16ビットで、I2Cの読み出しには、先頭に読み捨ての2バイトが付く ----

namespace bmi {
constexpr std::uint8_t kChipId = 0x00, kError = 0x01, kFifoFill = 0x15, kFifoData = 0x16,
                       kAccConf = 0x20, kGyrConf = 0x21, kFifoConf = 0x36, kCommand = 0x7E;
constexpr std::uint16_t kSoftReset = 0xDEAF;
constexpr std::uint16_t kFifoAccGyrTime = 0x0700;
// 高性能モード、帯域はODR/4、200 Hz。測定範囲は、加速度±4 g、角速度±250 度/s（仕様書 §8）。
constexpr std::uint16_t kConf = 0x7000 | 0x0080 | 0x0010 | 0x0009;
constexpr std::uint16_t kTicksPerFrame = 128;  // 5 ms ÷ 39.0625 µs
constexpr std::size_t kFrameWords = sizeof(logfmt::ImuFrame) / 2;

[[nodiscard]] bool set(I2cBus& bus, std::uint8_t reg, std::uint16_t value) {
    return write(bus, Bmi323::kAddress, reg, value & 0xFF, value >> 8);
}

[[nodiscard]] bool get(I2cBus& bus, std::uint8_t reg, std::uint16_t& value) {
    std::uint8_t rx[4] = {};
    if (!read(bus, Bmi323::kAddress, reg, rx)) return false;
    value = le16(rx + 2);
    return true;
}
}  // namespace bmi

namespace bmp {
constexpr std::uint8_t kChipId = 0x01, kIntSource = 0x15, kData = 0x1D, kIntStatus = 0x27,
                       kStatus = 0x28, kOsr = 0x36, kOdr = 0x37, kOsrEffective = 0x38,
                       kCommand = 0x7E;
constexpr std::uint8_t kSoftReset = 0xB6;
constexpr std::uint8_t kOsrValue = 0x40 | 4 << 3;        // 気圧あり、気圧16回、気温1回（仮）
constexpr std::uint8_t kOdrValue = 0x80 | 0xF << 2 | 1;  // deep standbyなし、50 Hz、連続測定
}  // namespace bmp

}  // namespace

void PolledSensor::restart(core::TimeUs now) {
    ++health_.restarts;
    running_ = has_value_ = false;
    step_ = errors_in_row_ = 0;
    wait_until_ = now + kRetryUs;
}

void PolledSensor::poll(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) {
    if (now < wait_until_) return;

    if (!running_) {
        const int result = configure(bus, step_);
        if (result == kFailed) {
            ++health_.errors;
            restart(now);
        } else if (result == kReady) {
            running_ = true;
            last_ = now;
        } else {
            ++step_;
            wait_until_ = now + core::TimeUs{result} * 1000;
        }
        return;
    }

    switch (sample(bus, sink, now)) {
        case Sample::kNew:
            ++health_.samples;
            errors_in_row_ = 0;
            has_value_ = true;
            last_ = now;
            return;
        case Sample::kError:
            ++health_.errors;
            ++errors_in_row_;
            break;
        case Sample::kNone:
            break;
    }
    if (errors_in_row_ >= kMaxErrors || now - last_ >= kStaleUs) restart(now);
}

// ---- SDP810 ----

int Sdp810::configure(I2cBus& bus, int step) {
    switch (step) {
        case 0:
            // ESP32だけが再起動したときは連続測定のままで、止めないと次の命令を受けない。
            // 止まっているときに応答するかは書かれていないので、結果は見ない。
            static_cast<void>(write(bus, kAddress, 0x3F, 0xF9));
            return 1;
        case 1:
            // 連続測定、差圧用の温度補正、読み出しまでの平均
            return write(bus, kAddress, 0x36, 0x15) ? 20 : kFailed;
        default:
            return kReady;
    }
}

PolledSensor::Sample Sdp810::sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) {
    std::uint8_t rx[9] = {};
    if (!bus.transfer(kAddress, {}, rx)) return Sample::kError;
    std::int16_t words[3] = {};
    for (std::size_t i = 0; i < 3; ++i) {
        const std::uint8_t* p = rx + i * 3;
        if (crc8(p, 2) != p[2]) return Sample::kError;
        words[i] = static_cast<std::int16_t>(p[0] << 8 | p[1]);
    }
    if (words[2] <= 0) return Sample::kError;
    raw_ = {words[0], words[1], words[2]};
    sink.put(logfmt::Type::kDiffPressure, now, raw_);
    return Sample::kNew;
}

// ---- BMP580 ----

int Bmp580::configure(I2cBus& bus, int step) {
    std::uint8_t value = 0;
    switch (step) {
        case 0:
            return write(bus, kAddress, bmp::kCommand, bmp::kSoftReset) ? 5 : kFailed;
        case 1:
            if (!read(bus, kAddress, bmp::kChipId, {&value, 1}) || value != 0x50) return kFailed;
            // 内蔵の補正値を読み終えていて（ビット1）、誤りが無い（ビット2）こと
            if (!read(bus, kAddress, bmp::kStatus, {&value, 1}) || (value & 0x06) != 0x02) {
                return kFailed;
            }
            if (!read(bus, kAddress, bmp::kIntStatus, {&value, 1})) return kFailed;  // 読むと消える
            // 有効にしないと、値がそろったことがkIntStatusに出ない（データシート §4.7.1）。
            if (!write(bus, kAddress, bmp::kIntSource, 0x01)) return kFailed;
            if (!write(bus, kAddress, bmp::kOsr, bmp::kOsrValue)) return kFailed;
            return write(bus, kAddress, bmp::kOdr, bmp::kOdrValue) ? 5 : kFailed;
        default:
            // 平均の回数と周期の組合せが使えるか（ビット7）
            if (!read(bus, kAddress, bmp::kOsrEffective, {&value, 1})) return kFailed;
            return (value & 0x80) ? kReady : kFailed;
    }
}

PolledSensor::Sample Bmp580::sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) {
    std::uint8_t status = 0;
    if (!read(bus, kAddress, bmp::kIntStatus, {&status, 1})) return Sample::kError;
    // センサーだけが再起動した。設定が消えているので、値が来なくなり、やり直しになる。
    if (status & 0x10) return Sample::kError;
    if (!(status & 0x01)) return Sample::kNone;

    std::uint8_t rx[6] = {};
    if (!read(bus, kAddress, bmp::kData, rx)) return Sample::kError;
    const auto temperature = static_cast<std::int32_t>(le24(rx) << 8) >> 8;
    raw_ = {le24(rx + 3), temperature};
    sink.put(logfmt::Type::kPressure, now, raw_);
    return Sample::kNew;
}

// ---- BMI323 ----

int Bmi323::configure(I2cBus& bus, int step) {
    std::uint16_t value = 0;
    switch (step) {
        case 0:
            return bmi::set(bus, bmi::kCommand, bmi::kSoftReset) ? 10 : kFailed;  // 待ち時間は仮
        case 1:
            if (!bmi::get(bus, bmi::kChipId, value) || (value & 0xFF) != 0x43) return kFailed;
            if (!bmi::get(bus, bmi::kError, value) || (value & 0x01)) return kFailed;
            // FIFOは、センサーを動かす前に有効にする。
            if (!bmi::set(bus, bmi::kFifoConf, bmi::kFifoAccGyrTime)) return kFailed;
            if (!bmi::set(bus, bmi::kAccConf, bmi::kConf)) return kFailed;
            return bmi::set(bus, bmi::kGyrConf, bmi::kConf) ? 50 : kFailed;  // 起動は標準30 ms
        default:
            // 致命的な異常（ビット0）と、使えない設定（ビット5・6）が無いこと
            if (!bmi::get(bus, bmi::kError, value) || (value & 0x61)) return kFailed;
            has_time_ = false;
            return kReady;
    }
}

PolledSensor::Sample Bmi323::sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) {
    std::uint16_t words = 0;
    if (!bmi::get(bus, bmi::kFifoFill, words)) return Sample::kError;
    const std::size_t frames = std::min((words & 0x7FF) / bmi::kFrameWords, kMaxFrames);
    if (frames == 0) return Sample::kNone;

    std::uint8_t rx[2 + kMaxFrames * sizeof(logfmt::ImuFrame)];
    const std::size_t size = frames * sizeof(logfmt::ImuFrame);
    if (!read(bus, kAddress, bmi::kFifoData, {rx, 2 + size})) return Sample::kError;
    sink.put(logfmt::Type::kImu, now, std::span<const std::uint8_t>(rx + 2, size));

    std::uint32_t valid = 0;
    for (std::size_t i = 0; i < frames; ++i) {
        logfmt::ImuFrame frame = {};
        std::memcpy(&frame, rx + 2 + i * sizeof(frame), sizeof(frame));
        valid += accept(frame);
    }
    if (valid == 0) return Sample::kNone;
    count_samples(valid - 1);
    return Sample::kNew;
}

// 有効な組ならtrue。設定の直後に入る印の組（加速度0x7F01、角速度0x7F02）は、値として使わない。
bool Bmi323::accept(const logfmt::ImuFrame& frame) {
    if (frame.acc[0] == 0x7F01 || frame.gyr[0] == 0x7F02) return false;
    if (has_time_) {
        const auto ticks = static_cast<std::uint16_t>(frame.sensor_time - last_time_);
        const std::uint32_t periods = (ticks + bmi::kTicksPerFrame / 2U) / bmi::kTicksPerFrame;
        if (periods > 1) lost_ += periods - 1;
    }
    last_time_ = frame.sensor_time;
    has_time_ = true;
    raw_ = frame;
    return true;
}

}  // namespace measurement
