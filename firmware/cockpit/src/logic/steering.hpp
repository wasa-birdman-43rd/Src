// Cockpitの操舵の判断。検査した入力から、操舵指令を決める。
//
// ESP-IDFとFreeRTOSに依存しない。Steeringは操舵制御タスク（10 ms）、StickSenderは
// CAN送信タスク（20 ms）だけから呼ぶ。動作の正本は、DocsのCockpit仕様 §12.4〜§12.6 と §13。
#pragma once

#include <cstdint>
#include <optional>

#include "core/sealed.hpp"
#include "input_monitor.hpp"
#include "settings.hpp"

namespace cockpit {

inline constexpr TimeUs kStaleCommandUs = 30'000;  // これより古い指令は送らない
inline constexpr int kMaxCorruptedCommands = 3;    // 続けて壊れていたら再起動する回数
inline constexpr TimeUs kMaxStepUs = 20'000;       // 仮。周期が遅れても、1回に進める時間の上限

enum class AxisPhase : std::uint8_t {
    kUncalibrated,  // 校正が使えない。0のまま
    kWaiting,       // 中立を待っている。0
    kActive,        // 操縦桿のとおりに指令を出す
    kHolding,       // 異常の候補。異常の前の値を保つ
    kFault,         // 異常が確定した。0
};

// 操舵制御タスクからCAN送信タスクへ渡す指令。CRCで検査するため、詰め物のバイトを作らない。
struct StickCommand {
    TimeUs made_at;
    std::int16_t stick[kAxisCount];  // -10000〜+10000
    std::int16_t valid[kAxisCount];  // 0か1。0なら、Tailはトリムの位置へ戻す
};

class Steering {
  public:
    // 起動時と、設定を読み直した後に呼ぶ。未校正なら、0で埋めた設定を渡す。
    // skip_neutralは、パニックか内蔵WDTによる再起動のときだけtrueにする（2026-12-31決定）。
    void begin(const Settings& settings, bool skip_neutral, TimeUs now);

    StickCommand step(const InputState& input, TimeUs now);

    // 整備モードに入る。再起動するまで、両軸を0・無効にする。
    void stop() { stopped_ = true; }
    bool stopped() const { return stopped_; }

    // trueなら、設定をNVSから読み直し、InputMonitorとSteeringのbegin()を呼び直す。
    bool settings_corrupted() const { return settings_corrupted_; }
    AxisPhase phase(int axis) const { return axes_[axis].phase; }

  private:
    struct Axis {
        AxisPhase phase = AxisPhase::kUncalibrated;
        bool skip_neutral = false;
        float command = 0;  // 平滑化した指令。丸める前の値
    };

    void update_phase(Axis& axis, const InputState& input, const AxisInput& in, TimeUs now);

    core::Sealed<Settings> settings_{};
    bool settings_corrupted_ = false;
    bool stopped_ = false;
    Axis axes_[kAxisCount];
    TimeUs began_at_ = 0;
    TimeUs last_step_at_ = 0;
};

// 0x020で送る値。ペイロードの形は未凍結なので、ここでは決めない。
struct StickFrame {
    std::int16_t stick[kAxisCount];
    bool valid[kAxisCount];
    std::uint16_t sequence;
};

class StickSender {
  public:
    // 送るものが無ければnulloptを返す。呼び出し側は、その周期の0x020を送らない。
    [[nodiscard]] std::optional<StickFrame> step(const core::Sealed<StickCommand>& latest,
                                                 TimeUs now);

    // trueなら、内蔵WDTへの報告とWDIの反転を止めて再起動させる（2026-12-31決定）。
    bool restart_required() const { return consecutive_corrupted_ >= kMaxCorruptedCommands; }
    std::uint32_t corrupted_count() const { return corrupted_count_; }

  private:
    bool received_ = false;
    int consecutive_corrupted_ = 0;
    std::uint32_t corrupted_count_ = 0;
    std::uint16_t sequence_ = 0;
};

}  // namespace cockpit
