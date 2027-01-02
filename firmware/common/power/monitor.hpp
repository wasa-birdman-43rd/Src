// 電圧と電流をINA226で測り、USBの power コマンドで返し、CANで送る。診断だけに使い、操舵には
// 使わない。
//
// 測る場所の正本は、Docsの tail_control_board_spec.md §5.8・§5.9 と
// cockpit_control_board_spec.md §5.5。レジスタの出典は、TIのデータシート（SBOS547C）。
// 測り方の決定は、decisions/records/ の 2027-01-02_power-over-usb.md と
// 2027-01-02_power-over-can.md。測る間隔、INA226の設定、I2Cの速さは仮。
#pragma once

#include <array>
#include <cstddef>
#include <cstdint>
#include <iterator>
#include <optional>
#include <span>

#include "power/soft_i2c.hpp"
#include "protocol/can_messages.hpp"
#include "protocol/usb_line.hpp"

namespace power {

// falseにすると、線に一切触らず、操舵だけの動作に戻る。
inline constexpr bool kEnabled = true;

// 測る場所。電流は、電池から負荷へ流れる向きが正。
struct Channel {
    std::uint8_t address;
    int shunt_milliohm;      // 3以上。小さいと、電流がint16に入らない
    const char* millivolts;  // powerで返す項目の名前
    const char* milliamps;
    std::uint32_t can_id;
};

inline constexpr Channel kCockpitChannels[] = {
    {0x41, 10, "batt_mv", "batt_ma", protocol::kCockpitBatteryId},
    {0x45, 10, "buck_mv", "buck_ma", protocol::kCockpitBuckId},  // 降圧回路の出力
    {0x4F, 10, "vdd_mv", "vdd_ma", protocol::kCockpitVddId},     // USBと切り替えた後の3.3 V
};

inline constexpr Channel kTailChannels[] = {
    {0x41, 5, "batt_mv", "batt_ma", protocol::kTailBatteryId},
    {0x45, 10, "buck_mv", "buck_ma", protocol::kTailBuckId},
    {0x4F, 10, "vdd_mv", "vdd_ma", protocol::kTailVddId},
    {0x44, 10, "rudder_mv", "rudder_ma", protocol::kTailRudderId},  // サーボの枝。電圧はPTCの後
    {0x40, 10, "elevator_mv", "elevator_ma", protocol::kTailElevatorId},
};

// 測った結果。場所の順に並べる。番号が0から動いていない場所は、まだ測っていない。
inline constexpr std::size_t kMaxChannels = 5;
static_assert(std::size(kCockpitChannels) <= kMaxChannels &&
              std::size(kTailChannels) <= kMaxChannels);
using Reports = std::array<protocol::Power, kMaxChannels>;

// CANで送る側が持つ。1回測るごとに、1回だけ渡す。
class Outbox {
  public:
    // 前に渡した後に測った場所を、1つ返す。測るより速く呼べば、どの場所も取り残さない。
    [[nodiscard]] std::optional<protocol::Power> take(const Reports& reports) {
        for (std::size_t i = 0; i < kMaxChannels; ++i) {
            if (reports[i].sequence == sent_[i]) continue;
            sent_[i] = reports[i].sequence;
            return reports[i];
        }
        return std::nullopt;
    }

  private:
    protocol::Sequence sent_[kMaxChannels] = {};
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
            const std::optional<Reading> reading = measure(channels_[turn_]);
            if (!reading) ++not_read_;
            const auto [millivolts, milliamps] = reading.value_or(Reading{});
            protocol::Power& report = reports_[turn_];
            report = {channels_[turn_].can_id, millivolts, milliamps, reading.has_value(),
                      static_cast<protocol::Sequence>(report.sequence + 1)};
        }
        turn_ = (turn_ + 1) % kTurns;
    }

    void answer(usb::Reply& reply) const {
        if (!running_) return reply.set_result("err code=power_stopped");
        for (std::size_t i = 0; i < channels_.size(); ++i) {
            if (reports_[i].valid) {
                reply.add(channels_[i].millivolts, reports_[i].millivolts);
                reply.add(channels_[i].milliamps, reports_[i].milliamps);
            } else {  // 前に読めた値は返さない
                reply.add(channels_[i].millivolts, "none");
                reply.add(channels_[i].milliamps, "none");
            }
        }
        reply.add("not_read", not_read_);
    }

    const Reports& reports() const { return reports_; }

  private:
    struct Reading {
        std::uint16_t millivolts;
        std::int16_t milliamps;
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
        const int milliamps = static_cast<std::int16_t>(*shunt) * 5 / (2 * channel.shunt_milliohm);
        return Reading{static_cast<std::uint16_t>(*bus * 5 / 4),
                       static_cast<std::int16_t>(milliamps)};
    }

    Lines& lines_;
    SoftI2c<Lines> i2c_;
    std::span<const Channel> channels_;
    Reports reports_ = {};
    std::size_t turn_ = 0;
    std::uint32_t not_read_ = 0;  // 値が得られなかった回数。設定を書いた回も含む
    bool running_ = false;
};

}  // namespace power
