// 高度計（MB1360）の文字列と、回転数のパルスの処理。
#pragma once

#include <cstdint>
#include <optional>

#include "core/types.hpp"

namespace measurement {

// "R" ＋ 距離 [cm] ＋ CR を、1文字ずつ受ける。
// 桁数は、MB1360のデータシートで確かめていない（未確認）ので、1〜4桁を受け付ける。
class AltimeterReader {
  public:
    std::optional<std::uint16_t> push(char c) {
        if (c == 'R') {
            digits_ = value_ = 0;
            reading_ = true;
            return std::nullopt;
        }
        if (reading_ && c >= '0' && c <= '9' && digits_ < 4) {
            value_ = static_cast<std::uint16_t>(value_ * 10 + (c - '0'));
            ++digits_;
            return std::nullopt;
        }
        const bool complete = reading_ && c == '\r' && digits_ > 0;
        reading_ = false;
        return complete ? std::optional(value_) : std::nullopt;
    }

  private:
    std::uint16_t value_ = 0;
    int digits_ = 0;
    bool reading_ = false;
};

// 立上りの間隔から、1秒あたりのパルス数を求める。
class PulseRate {
  public:
    static constexpr core::TimeUs kStopUs = 1'000'000;  // 仮。これだけ来なければ0とする

    // ticksは捕捉した時刻（一周してよい）、atは同じ時刻のµs
    void push(std::uint32_t ticks, core::TimeUs at) {
        // 長く空いた後の1つ目は、捕捉の時刻が一周していることがあるので、間隔に使わない。
        period_ = count_ > 0 && at - last_at_ < kStopUs ? ticks - last_ticks_ : 0;
        last_ticks_ = ticks;
        last_at_ = at;
        ++count_;
    }

    float hz(std::uint32_t ticks_per_second, core::TimeUs now) const {
        if (period_ == 0 || now - last_at_ >= kStopUs) return 0;
        return static_cast<float>(ticks_per_second) / static_cast<float>(period_);
    }

    std::uint32_t count() const { return count_; }

  private:
    std::uint32_t last_ticks_ = 0;
    std::uint32_t period_ = 0;
    std::uint32_t count_ = 0;
    core::TimeUs last_at_ = 0;
};

}  // namespace measurement
