#include "maintenance.hpp"

#include <algorithm>

namespace tail {

std::optional<MaintenanceRequest> parse_maintenance(const usb::Request& request) {
    if (request.command == "maint_enter")
        return MaintenanceRequest{MaintenanceCommand::kEnter, 0, 0};
    // 設定は整備モードの中だけで変える。届いたことは、生存通知としても扱う。
    if (request.command == "maint_keep" || request.command == "set" || request.command == "commit")
        return MaintenanceRequest{MaintenanceCommand::kKeep, 0, 0};
    if (request.command == "maint_exit") return MaintenanceRequest{MaintenanceCommand::kExit, 0, 0};
    if (request.command == "jog_stop")
        return MaintenanceRequest{MaintenanceCommand::kJogStop, 0, 0};
    if (request.command != "jog") return std::nullopt;

    const std::optional<int> axis = usb::axis_of(request);
    if (!axis) return std::nullopt;
    // 数が無いか大きすぎるときは、動かす側が範囲外として断る値にする。
    const int target = std::clamp(request.number_of("to").value_or(0), 0, INT16_MAX);
    return MaintenanceRequest{
        *axis == kRudder ? MaintenanceCommand::kJogRudder : MaintenanceCommand::kJogElevator, 0,
        static_cast<std::int16_t>(target)};
}

const char* Maintenance::handle(const MaintenanceRequest& request, TimeUs now) {
    if (request.command == MaintenanceCommand::kEnter) {
        if (!steering_.hold(now)) return "err code=steering_active";
    } else if (!steering_.holding()) {
        return "err code=not_in_maintenance";
    }

    const bool exiting = request.command == MaintenanceCommand::kExit;
    deadline_ = now + (exiting ? core::kExitDelayUs : core::kKeepAliveUs);
    bool moved = true;
    switch (request.command) {
        case MaintenanceCommand::kKeep:
        case MaintenanceCommand::kExit:
            break;
        case MaintenanceCommand::kJogRudder:
            moved = steering_.jog(kRudder, request.target);
            break;
        case MaintenanceCommand::kJogElevator:
            moved = steering_.jog(kElevator, request.target);
            break;
        case MaintenanceCommand::kEnter:  // 入り直したときも、動いている舵を止める
        case MaintenanceCommand::kJogStop:
            steering_.stop_jog();
            break;
    }
    return moved ? "ok" : "err code=cannot_move";
}

}  // namespace tail
