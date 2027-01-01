// 整備モード。PCからの要求で、舵を今の位置で止め、1台ずつゆっくり動かす。
//
// ESP-IDFに依存しない。Maintenanceは、操舵のタスクだけから呼ぶ。
// 動作の正本は、Docsの maintenance_tool.md §6 と §11.2。
#pragma once

#include <cstdint>
#include <optional>

#include "protocol/usb_line.hpp"
#include "steering.hpp"

namespace tail {

inline constexpr TimeUs kKeepAliveUs = 3'000'000;  // 仮。要求がこの間届かなければ、通常へ戻る
inline constexpr TimeUs kExitDelayUs = 200'000;    // 仮。maint_exitの応答を送り終えるまで待つ

enum class MaintenanceCommand : std::uint8_t {
    kEnter,
    kKeep,  // 何もしない。届いたことが、PCがつながっている印になる
    kExit,
    kJogRudder,
    kJogElevator,
    kJogStop,
};

// タスクの間で一度に渡せるように、4バイトに収める。
struct MaintenanceRequest {
    MaintenanceCommand command;
    std::uint8_t sequence;
    std::int16_t target;  // 動かす先の位置。kJogRudderとkJogElevatorだけで使う
};

// 整備モードの要求でなければ、nulloptを返す。
[[nodiscard]] std::optional<MaintenanceRequest> parse_maintenance(const usb::Request& request);

class Maintenance {
  public:
    explicit Maintenance(Steering& steering) : steering_(steering) {}

    // 要求を行い、USBの応答の先頭の文を返す。
    [[nodiscard]] const char* handle(const MaintenanceRequest& request, TimeUs now);

    // 通常へ戻る時刻になった。呼び出し側は、基板を再起動する。
    bool restart_required(TimeUs now) const { return steering_.holding() && now >= deadline_; }

  private:
    Steering& steering_;
    TimeUs deadline_ = 0;
};

}  // namespace tail
