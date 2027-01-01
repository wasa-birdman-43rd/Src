// 操縦桿の入力の検査。異常の候補を見つけ、その間は異常の前の値を出す。
//
// ESP-IDFとFreeRTOSに依存しない。ADC・入力タスクが1 msごとに呼ぶ。
// 動作の正本は、DocsのCockpit仕様 §8.5〜§8.7 と §12.4。
//
// 正常の確認は回数で、異常の長さは時刻で数える。タスクが遅れても、確認が短くならない。
#pragma once

#include <array>
#include <cstdint>
#include <optional>

#include "core/sealed.hpp"
#include "settings.hpp"

namespace cockpit {

inline constexpr TimeUs kSamplePeriodUs = 1'000;

// 判定の回数、時間、幅は仮。試作で測って決める（Cockpit仕様 §17のOPEN-01〜03、OPEN-14）。
inline constexpr TimeUs kInputStallUs = 10'000;  // 取込みがこれだけ止まったら、ADC異常の候補
inline constexpr TimeUs kConfirmUs = 100'000;    // 候補がこれだけ続いたら、異常と確定する
inline constexpr int kReleaseSamples = 50;       // 候補を解除するまでの、連続した正常の回数
inline constexpr int kNeutralSamples = 500;      // 中立とみなすまでの回数
inline constexpr int kHoldSamples = 10;          // 候補の何回前の値を出すか

inline constexpr float kWindowMargin = 0.03f * kFullScale;  // 校正の両端から外れてよい量
inline constexpr float kRtnTolerance = 0.05f;    // RTNの基準値に対する割合。試験の後に0.03へ詰める
inline constexpr float kMaxRatePerSecond = 100;  // 1秒に動いてよい量（片側の幅の何倍か）
inline constexpr float kFilterTimeMs = 5;        // 雑音を減らす平滑化の時定数

// 1周期に受け取る変換結果。SPIフレームの順（Cockpit仕様 §8.7の表）。
enum AdcResult : int {
    kGroundA,
    kRudderWiper,
    kSelfTestA,
    kRudderRtn,
    kGroundB,
    kElevatorWiper,
    kSelfTestB,
    kElevatorRtn,
    kAdcResultCount
};
inline constexpr int kAdcFrameCount = kAdcResultCount + 1;  // 最後の1つは、レジスタの読み戻し

inline constexpr int wiper_result(int axis) {
    return axis == kRudder ? kRudderWiper : kElevatorWiper;
}
inline constexpr int rtn_result(int axis) { return axis == kRudder ? kRudderRtn : kElevatorRtn; }

struct AdcCycle {
    std::uint16_t code[kAdcResultCount];
    std::uint16_t bad_frames;  // CRC、ID、形式が異常なフレームのビット。ビット0が最初のフレーム
    bool device_fault;         // SYSTEM_STATUSの異常、読み戻しの不一致、時間切れ、初期化の失敗
};

enum class InputFault : std::uint8_t { kNone, kTooHigh, kTooLow, kJump, kRtn, kAdc };

// 操舵制御タスクへ渡す値。
struct AxisInput {
    float code = 0;         // フィルタを通した値。候補の間は、異常の前の値
    bool candidate = true;  // 異常の候補。起動の直後も、正常を確かめるまで候補とする
    TimeUs candidate_since = 0;
    InputFault fault = InputFault::kNone;  // 候補の間に、最後に見つけた異常
    bool neutral = false;                  // 中立付近に続けてある。候補の間は使わない
};

struct InputState {
    bool started = false;      // ADCの初期化が終わり、検査を始めた
    bool settings_ok = false;  // falseなら、RAM上の設定が壊れている
    TimeUs updated_at = 0;
    AxisInput axis[kAxisCount];
};

// 中央値（5点）と、1次の平滑化。
class NoiseFilter {
  public:
    void reset(float value);
    float update(float value);

  private:
    std::array<float, 5> recent_ = {};
    std::size_t next_ = 0;
    float smoothed_ = 0;
};

class InputMonitor {
  public:
    // ADCの最初の初期化の後（失敗したときも）と、設定を読み直した後に呼ぶ。
    // 未校正なら、0で埋めた設定を渡す。
    void begin(const Settings& settings, TimeUs now);

    const InputState& step(const AdcCycle& cycle, TimeUs now);

    // ADCの異常が確定した。呼び出し側は、ADCを初期化し直す。
    bool adc_failed(TimeUs now) const {
        return adc_candidate_ && now - adc_candidate_since_ >= kConfirmUs;
    }

  private:
    struct Axis {
        NoiseFilter filter;
        std::optional<float> reference;  // 最後の正常な値（フィルタの前）
        TimeUs reference_at = 0;
        float history[kHoldSamples] = {};  // 出した値。次に上書きする場所が最も古い
        int next = 0;
        int normal_samples = 0;
        int neutral_samples = 0;
    };

    bool adc_disturbed(const Settings& s, const AdcCycle& cycle, bool stalled, TimeUs now);
    void step_axis(const AxisSettings& s, int index, const AdcCycle& cycle, bool adc_disturbed,
                   TimeUs fault_at, TimeUs now);
    void adopt(const AxisSettings& s, int index, float value);

    core::Sealed<Settings> settings_{};
    InputState state_;
    Axis axes_[kAxisCount];

    bool adc_candidate_ = false;
    TimeUs adc_candidate_since_ = 0;
    int adc_clean_samples_ = 0;
    std::uint32_t consecutive_bad_ = 0;
    std::uint8_t bad_counts_[100] = {};  // 直近100 msの、1周期ごとの異常なフレームの数
    int bad_next_ = 0;
    int bad_total_ = 0;
};

}  // namespace cockpit
