// 電圧と電流をINA226で測り、USBの power コマンドで返す。診断だけに使い、操舵には使わない。
//
// 測る場所の正本は、Docsの tail_control_board_spec.md §5.8・§5.9 と
// cockpit_control_board_spec.md §5.5。レジスタの出典は、TIのデータシート（SBOS547C）。
// 測る間隔、INA226の設定、I2Cの速さは仮（decisions/records/2027-01-02_power-over-usb.md）。
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <span>

#include "power/soft_i2c.hpp"
#include "protocol/usb_line.hpp"

namespace power {

// falseにすると、線に一切触らず、操舵だけの動作に戻る。
inline constexpr bool kEnabled = true;

// 測る場所。電流は、電池から負荷へ流れる向きが正。
struct Channel {
    std::uint8_t address;
    int shunt_milliohm;
    const char* millivolts;  // powerで返す項目の名前
    const char* milliamps;
};

inline constexpr Channel kCockpitChannels[] = {
    {0x41, 10, "batt_mv", "batt_ma"},  // 電池
    {0x45, 10, "buck_mv", "buck_ma"},  // 降圧回路の出力
    {0x4F, 10, "vdd_mv", "vdd_ma"},    // USBと切り替えた後の3.3 V
};

inline constexpr Channel kTailChannels[] = {
    {0x41, 5, "batt_mv", "batt_ma"},
    {0x45, 10, "buck_mv", "buck_ma"},
    {0x4F, 10, "vdd_mv", "vdd_ma"},
    {0x44, 10, "rudder_mv", "rudder_ma"},  // サーボの枝。電圧はPTCの後
    {0x40, 10, "elevator_mv", "elevator_ma"},
};

template <typename Lines>
class Monitor {
  public:
    static constexpr std::size_t kTurns = 10;  // poll() を呼ぶ10 msの10回、100 msで一巡する

    Monitor(Lines& lines, std::span<const Channel> channels)
        : lines_(lines), i2c_(lines), channels_(channels) {}

    // 呼ばなければ、ほかの関数は線に触らない。
    void begin() {
        lines_.begin();
        running_ = true;
    }

    // 1回に1個だけ読み、呼んだ側を長く待たせない（1個で約1.5 ms）。
    void poll() {
        if (!running_) return;
        if (turn_ < channels_.size()) {
            readings_[turn_] = measure(channels_[turn_]);
            if (!readings_[turn_]) ++not_read_;
        }
        turn_ = (turn_ + 1) % kTurns;
    }

    void answer(usb::Reply& reply) const {
        if (!running_) return reply.set_result("err code=power_stopped");
        for (std::size_t i = 0; i < channels_.size(); ++i) {
            if (const auto& reading = readings_[i]) {
                reply.add(channels_[i].millivolts, reading->millivolts);
                reply.add(channels_[i].milliamps, reading->milliamps);
            } else {  // 前に読めた値は返さない
                reply.add(channels_[i].millivolts, "none");
                reply.add(channels_[i].milliamps, "none");
            }
        }
        reply.add("not_read", not_read_);
    }

  private:
    struct Reading {
        int millivolts;
        int milliamps;
    };

    static constexpr std::uint8_t kSetting = 0x00, kShunt = 0x01, kBus = 0x02;
    // 16回の平均。シャント4.156 ms、バス588 µs。1回の更新は最大83.5 msで、一巡に間に合う。
    static constexpr std::uint16_t kAveraging = 0x44F7;

    [[nodiscard]] std::optional<Reading> measure(const Channel& channel) {
        const auto shunt = i2c_.read(channel.address, kShunt);
        if (!shunt) return std::nullopt;
        const auto bus = i2c_.read(channel.address, kBus);
        if (!bus || *bus > 0x7FFF) return std::nullopt;  // 最上位ビットは常に0
        // 最後に設定を読む。読む途中で相手が止まっていれば、ここで分かる。
        const auto setting = i2c_.read(channel.address, kSetting);
        if (!setting) return std::nullopt;
        if (*setting != kAveraging) {
            // 結果は見ない。書けていなければ、次の回にもう一度書く。
            (void)i2c_.write(channel.address, kSetting, kAveraging);
            return std::nullopt;
        }
        // 1目盛りは、バス電圧が1.25 mV、シャント電圧が2.5 µV。
        return Reading{*bus * 5 / 4,
                       static_cast<std::int16_t>(*shunt) * 5 / (2 * channel.shunt_milliohm)};
    }

    Lines& lines_;
    SoftI2c<Lines> i2c_;
    std::span<const Channel> channels_;
    std::array<std::optional<Reading>, kTurns> readings_ = {};
    std::size_t turn_ = 0;
    std::uint32_t not_read_ = 0;  // 値が得られなかった回数。設定を書いた回も含む
    bool running_ = false;
};

}  // namespace power
