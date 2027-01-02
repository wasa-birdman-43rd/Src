// Tailの操舵の判断。受けた指令と時刻から、サーボへ送る位置を決める。
//
// ESP-IDFとFreeRTOSに依存しない。操舵タスクだけから呼ぶ。
// 動作の正本は、DocsのTail仕様 §13 と firmware_design.md §6。
#pragma once

#include <cstdint>
#include <optional>

#include "core/sealed.hpp"
#include "protocol/can_messages.hpp"
#include "settings.hpp"

namespace tail {

// 「仮」の値は、実機で測ってから決める。
inline constexpr TimeUs kCommandTimeoutUs = TimeUs{protocol::kTimeoutMs} * 1000;
inline constexpr TimeUs kReturnUs = TimeUs{protocol::kReturnToTrimMs} * 1000;
inline constexpr TimeUs kCatchUpFullTravelUs = 300'000;  // 仮。中立から遠い方の端まで動く時間
inline constexpr TimeUs kTrimWaitUs = 300'000;           // 仮。トリムを待ってから推定するまで
inline constexpr TimeUs kMaxStepUs = 20'000;  // 仮。周期が遅れても、1回に進める時間の上限
// 仮。届いたトリムがこれを超えて変わったら、舵の速さを制限する。長押しでは、1回に50ずつ変わる。
inline constexpr int kTrimJump = 300;
inline constexpr int kServoFaultCount = 5;  // 仮。続けて返信が無ければ、サーボの異常とみなす回数
inline constexpr int kJogPerSecond = 500;   // 仮。整備で動かす速さ [目盛り/s]。約17度/s
inline constexpr int kTrimEstimateLimit = 100;  // 推定を発進時のトリムから離してよい量 [目盛り]

// 再起動で消えないRAMに置く値。
struct RetainedState {
    std::int16_t position[kAxisCount];  // 最後に送った位置
    std::int16_t trim[kAxisCount];      // 最後に受けたトリム
    std::int16_t position_valid;        // 0か1。詰め物を作らないためint16_tにする
    std::int16_t trim_valid;            // 0か1
};

enum class AxisPhase : std::uint8_t {
    kWaiting,    // 位置かトリムが分からない、または指令を待っている。何も送らない
    kCatchUp,    // 変化率を制限しながら指令へ追いつく
    kNormal,     // 指令のとおりに動かす
    kReturning,  // トリムの位置へ戻している
    kAtTrim,     // トリムの位置で待つ。離れていれば、追いつき中と同じ速さで動かす
};

enum class TrimSource : std::uint8_t { kUnknown, kEstimated, kRetained, kReceived };

struct Output {
    // 軸ごとの、サーボへ送る位置。値が無ければ送らない（呼び出し側は、位置を読むだけにする）。
    std::optional<std::int16_t> position[kAxisCount];
    // RAM上の設定が壊れている。呼び出し側は、サーボへ送らずに再起動する。
    bool restart_required = false;
};

class Steering {
  public:
    // retainedは、再起動で消えないRAMに置いた変数を渡す。
    explicit Steering(core::Sealed<RetainedState>& retained) : retained_(retained) {}

    // 起動時に1回呼ぶ。settingsがnulloptか不正なら、以後は何も送らない。
    // use_retainedは、パニックか内蔵WDTによる再起動のときだけtrueにする。
    void begin(const std::optional<Settings>& settings, bool use_retained, TimeUs now);

    // サーボと1回通信するたびに呼ぶ。positionは返信にあった位置で、返信が無ければnullopt。
    // 位置は、舵を動かし始めるときと、返信が戻ったときの出発点にだけ使う。
    void on_servo_reply(int axis, std::optional<int> position);

    // 受けた指令。値の範囲は、取り出すとき（protocol::unpack）に確かめてある。
    // on_stick() は、前と同じ番号なら使わずにfalseを返す。
    [[nodiscard]] bool on_stick(const protocol::Stick& command, TimeUs received_at);
    void on_trim(const protocol::Trim& command);

    // 0x245で知らせるトリム。受けた値（再起動の前に受けて残した値も含む）が無ければ、
    // 発進時の値を返す。推定した値は知らせない。整備モードの間は、使えない印を付ける。
    protocol::TailTrim trim_report() const;

    // 整備モードに入る。以後は指令を使わず、今の位置を保つ。通常へ戻すには再起動する。
    // 指令が届いている間は入らず、falseを返す。設定が無くても入れる。
    [[nodiscard]] bool hold(TimeUs now);
    bool holding() const { return holding_; }

    // 整備モードで、1台だけをtargetへゆっくり動かす。もう1台は、その場で止める。
    // 範囲外か、今の位置を読めていなければ、falseを返す。
    [[nodiscard]] bool jog(int axis, int target);
    void stop_jog();
    // 整備モードで、舵を止める位置。整備モードでないか、サーボの返信が無ければnullopt。
    std::optional<float> hold_target(int axis) const { return axes_[axis].hold_target; }

    // 操舵の周期ごとに呼ぶ。
    Output step(TimeUs now);

    bool needs_position(int axis) const { return !inhibited_ && !axes_[axis].position; }
    // 続けて返信が無い。返信の線だけが切れて、届いていることがあるため、指令は送り続ける。
    // 整備モードでは送らない。電源を入れ直したときに、舵が急に動かないようにする。
    bool servo_fault(int axis) const { return axes_[axis].missed >= kServoFaultCount; }
    AxisPhase phase(int axis) const { return axes_[axis].phase; }
    TrimSource trim_source() const { return trim_source_; }
    std::int16_t trim(int axis) const { return trim_[axis]; }

  private:
    struct Axis {
        AxisPhase phase = AxisPhase::kWaiting;
        std::optional<float> position;  // 最後に送った位置。丸める前の値。分からなければnullopt
        bool sent = false;  // positionは、読んだだけでなく送った値。再起動の前に送った値も含む
        int missed = 0;     // 続けて返信が無かった回数。kServoFaultCountで止める
        TimeUs return_remaining = 0;
        std::optional<float> hold_target;  // 整備モードで止める位置
    };

    // トリムが、Cockpitから受けた値か。再起動の前に受けた値も含む。
    bool has_received_trim() const {
        return trim_source_ == TrimSource::kReceived || trim_source_ == TrimSource::kRetained;
    }
    void load_retained(const Settings& settings);
    void save_retained();
    void estimate_trim_if_needed(const Settings& settings, bool fresh, TimeUs now);
    std::optional<std::int16_t> step_axis(const AxisSettings& s, int index, bool fresh,
                                          TimeUs elapsed);
    Output step_holding(TimeUs elapsed);
    bool is_fresh(TimeUs now) const { return now - last_command_at_ < kCommandTimeoutUs; }

    core::Sealed<RetainedState>& retained_;
    core::Sealed<Settings> settings_{};
    bool inhibited_ = true;
    bool holding_ = false;

    Axis axes_[kAxisCount];
    std::int16_t trim_[kAxisCount] = {};
    TrimSource trim_source_ = TrimSource::kUnknown;
    protocol::Sequence trim_sequence_ = 0;  // 起動してから最後に受けた番号

    std::optional<protocol::Stick> command_;
    TimeUs last_command_at_ = 0;  // 起動直後は起動した時刻。途絶の判定に使う
    std::optional<TimeUs> waiting_trim_since_;
    TimeUs last_step_at_ = 0;
};

}  // namespace tail
