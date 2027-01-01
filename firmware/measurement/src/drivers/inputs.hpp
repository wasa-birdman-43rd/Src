// 計測基板の入力のドライバ。I2C、高度計のUART、回転数の捕捉。
#pragma once

#include <array>
#include <cstdint>
#include <optional>
#include <span>

#include "core/types.hpp"
#include "driver/i2c_master.h"
#include "logic/flight_sensors.hpp"

namespace measurement {

// 1本のI2C。続けて失敗したら、クロックを送ってバスを復旧させる。
class I2cMaster final : public I2cBus {
  public:
    static constexpr int kTimeoutMs = 10;
    static constexpr int kMaxFailures = 6;  // 仮

    [[nodiscard]] bool begin(int port, int sda, int scl, std::span<const std::uint8_t> addresses);
    [[nodiscard]] bool transfer(std::uint8_t address, std::span<const std::uint8_t> tx,
                                std::span<std::uint8_t> rx) override;

  private:
    struct Device {
        std::uint8_t address;
        i2c_master_dev_handle_t handle;
    };
    [[nodiscard]] bool open();
    void close();
    void recover();

    int port_ = 0, sda_ = -1, scl_ = -1;
    i2c_master_bus_handle_t bus_ = nullptr;
    std::array<Device, 3> devices_ = {};
    std::size_t device_count_ = 0;
    int failures_ = 0;
};

// MB1360。UART0で受信だけ行う。信号の向きが逆なので、受信を反転する。
[[nodiscard]] bool altimeter_begin();
std::optional<char> altimeter_read();  // 届いていなければすぐ戻る

// 回転数の入力。0＝プロペラ、1＝風車。
inline constexpr int kPulseChannels = 2;

struct PulseEdge {
    core::TimeUs at;
    std::uint32_t ticks;
    std::uint8_t channel;
};

[[nodiscard]] bool pulses_begin();
std::uint32_t pulses_hz();  // ticksの1秒あたりのカウント
std::optional<PulseEdge> pulses_read();
std::uint32_t pulses_dropped();

}  // namespace measurement
