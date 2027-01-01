// 整備モード。PCからの要求で、操舵指令を0・無効にし、校正と設定の変更を受け付ける。
//
// ESP-IDFに依存しない。Maintenanceは、操舵制御のタスクだけから呼ぶ。
// 動作の正本は、Docsの maintenance_tool.md §6 と §11.2。
#pragma once

#include <cstdint>
#include <optional>

#include "core/maintenance.hpp"
#include "protocol/usb_line.hpp"
#include "steering.hpp"

namespace cockpit {

enum class MaintenanceCommand : std::uint8_t {
    kEnter,
    kKeep,  // 何もしない。届いたことが、PCがつながっている印になる
    kExit,
};

struct MaintenanceRequest {
    MaintenanceCommand command;
    std::uint8_t sequence;
};

// 整備モードの要求でなければ、nulloptを返す。
[[nodiscard]] inline std::optional<MaintenanceRequest> parse_maintenance(
    const usb::Request& request) {
    const std::string_view command = request.command;
    if (command == "maint_enter") return MaintenanceRequest{MaintenanceCommand::kEnter, 0};
    if (command == "maint_exit") return MaintenanceRequest{MaintenanceCommand::kExit, 0};
    // 校正と設定の変更は、整備モードの中だけで行う。届いたことは、生存通知としても扱う。
    if (command == "maint_keep" || command == "cal_capture" || command == "set" ||
        command == "commit")
        return MaintenanceRequest{MaintenanceCommand::kKeep, 0};
    return std::nullopt;
}

class Maintenance {
  public:
    explicit Maintenance(Steering& steering) : steering_(steering) {}

    // 要求を行い、USBの応答の先頭の文を返す。
    [[nodiscard]] const char* handle(const MaintenanceRequest& request, TimeUs now) {
        if (request.command == MaintenanceCommand::kEnter) {
            steering_.stop();
        } else if (!steering_.stopped()) {
            return "err code=not_in_maintenance";
        }
        const bool exiting = request.command == MaintenanceCommand::kExit;
        deadline_ = now + (exiting ? core::kExitDelayUs : core::kKeepAliveUs);
        return "ok";
    }

    // 通常へ戻る時刻になった。呼び出し側は、基板を再起動する。
    bool restart_required(TimeUs now) const { return steering_.stopped() && now >= deadline_; }

  private:
    Steering& steering_;
    TimeUs deadline_ = 0;
};

}  // namespace cockpit
