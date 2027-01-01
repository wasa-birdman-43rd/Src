// 飛行データ用I2Cのセンサー3個（SDP810、BMP580、BMI323）の初期化と読み出し。
//
// 待ち時間が要る手順は、待たずに次の周期で続ける。1個が応答しなくても、ほかの2個は続く。
// レジスタと待ち時間の出典は各社のデータシート（SDP8xx V1.1、BST-BMP580-DS004-02、
// BST-BMI323-DS000-13）。実機では未確認。
#pragma once

#include <array>
#include <cstdint>
#include <span>

#include "core/types.hpp"
#include "logic/log_format.hpp"

namespace measurement {

class I2cBus {
  public:
    // txを書き、続けてrxを読む。どちらかは空でよい。応答が無ければfalse。
    [[nodiscard]] virtual bool transfer(std::uint8_t address, std::span<const std::uint8_t> tx,
                                        std::span<std::uint8_t> rx) = 0;

  protected:
    ~I2cBus() = default;
};

// 初期化、読み出し、失敗したときのやり直しの、共通の流れ。
class PolledSensor {
  public:
    static constexpr core::TimeUs kStaleUs = 200'000;  // 仮。これだけ値が来なければやり直す
    static constexpr core::TimeUs kRetryUs = 500'000;  // 仮。やり直すまでの間
    static constexpr int kMaxErrors = 5;               // 仮。続けて失敗したらやり直す

    // 10 msごとに呼ぶ。
    void poll(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now);

    // 最後の値が新しいか。falseの間は、値を使わない。
    bool fresh(core::TimeUs now) const { return running_ && has_value_ && now - last_ < kStaleUs; }
    const logfmt::SensorHealth& health() const { return health_; }

  protected:
    enum class Sample { kNone, kNew, kError };
    static constexpr int kFailed = -1;
    static constexpr int kReady = -2;

    ~PolledSensor() = default;

    // 初期化のstep番目。次の手順まで待つ時間 [ms]、kFailed、kReadyのどれかを返す。
    virtual int configure(I2cBus& bus, int step) = 0;
    virtual Sample sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) = 0;
    void count_samples(std::uint32_t more) { health_.samples += more; }

  private:
    void restart(core::TimeUs now);

    logfmt::SensorHealth health_ = {};
    core::TimeUs wait_until_ = 0;
    core::TimeUs last_ = 0;
    int step_ = 0;
    int errors_in_row_ = 0;
    bool running_ = false;
    bool has_value_ = false;
};

class Sdp810 final : public PolledSensor {
  public:
    static constexpr std::uint8_t kAddress = 0x25;

    float pascal() const { return static_cast<float>(raw_.pressure) / raw_.scale; }
    float celsius() const { return raw_.temperature / 200.0F; }

  private:
    int configure(I2cBus& bus, int step) override;
    Sample sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) override;

    logfmt::DiffPressure raw_ = {0, 0, 60};
};

class Bmp580 final : public PolledSensor {
  public:
    static constexpr std::uint8_t kAddress = 0x47;

    float pascal() const { return raw_.pressure / 64.0F; }
    float celsius() const { return raw_.temperature / 65536.0F; }

  private:
    int configure(I2cBus& bus, int step) override;
    Sample sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) override;

    logfmt::Pressure raw_ = {};
};

class Bmi323 final : public PolledSensor {
  public:
    static constexpr std::uint8_t kAddress = 0x68;
    static constexpr std::size_t kMaxFrames = 16;  // 1回に読む組の上限。たまった分は次で追いつく

    // センサーの軸のまま。機体の軸への変換は、取付けの向きが決まってから作る。
    float acc_g(int axis) const { return raw_.acc[axis] / 8190.0F; }     // ±4 g
    float gyr_dps(int axis) const { return raw_.gyr[axis] / 131.072F; }  // ±250 度/s
    std::uint32_t lost() const { return lost_; }

  private:
    int configure(I2cBus& bus, int step) override;
    Sample sample(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) override;
    bool accept(const logfmt::ImuFrame& frame);

    logfmt::ImuFrame raw_ = {};
    std::uint32_t lost_ = 0;
    std::uint16_t last_time_ = 0;
    bool has_time_ = false;
};

// 3個をまとめて読む。
struct FlightSensors {
    Sdp810 diff_pressure;
    Bmp580 pressure;
    Bmi323 imu;

    void poll(I2cBus& bus, logfmt::Sink& sink, core::TimeUs now) {
        imu.poll(bus, sink, now);
        diff_pressure.poll(bus, sink, now);
        pressure.poll(bus, sink, now);
    }
};

}  // namespace measurement
