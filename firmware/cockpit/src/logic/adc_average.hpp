// 変換結果の平均とばらつき。校正で取り込む値と、USBでの表示に使う。操舵には使わない。
#pragma once

#include <algorithm>
#include <cstdint>
#include <optional>

#include "input_monitor.hpp"

namespace cockpit {

struct AdcAverage {
    std::uint16_t mean[kAdcResultCount];
    std::uint16_t spread[kAdcResultCount];  // 最大と最小の差
    bool ok;                                // 異常が1回も無かった
};

class AdcAverager {
  public:
    static constexpr int kSamples = 100;  // 仮。0.1 s分

    // 1周期分を加える。そろったときだけ、平均を返す。
    [[nodiscard]] std::optional<AdcAverage> add(const AdcCycle& cycle) {
        if (count_ == 0) *this = AdcAverager();
        ok_ &= cycle.bad_frames == 0 && !cycle.device_fault;
        for (int i = 0; i < kAdcResultCount; ++i) {
            sum_[i] += cycle.code[i];
            low_[i] = count_ == 0 ? cycle.code[i] : std::min(low_[i], cycle.code[i]);
            high_[i] = std::max(high_[i], cycle.code[i]);
        }
        if (++count_ < kSamples) return std::nullopt;

        AdcAverage average{};
        for (int i = 0; i < kAdcResultCount; ++i) {
            average.mean[i] = static_cast<std::uint16_t>((sum_[i] + kSamples / 2) / kSamples);
            average.spread[i] = static_cast<std::uint16_t>(high_[i] - low_[i]);
        }
        average.ok = ok_;
        count_ = 0;
        return average;
    }

  private:
    std::uint32_t sum_[kAdcResultCount] = {};
    std::uint16_t low_[kAdcResultCount] = {};
    std::uint16_t high_[kAdcResultCount] = {};
    int count_ = 0;
    bool ok_ = true;
};

}  // namespace cockpit
