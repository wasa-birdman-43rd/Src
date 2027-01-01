// USBから設定を読み書きするときの、項目の表と検査。
//
// 変えるのは仮の設定だけで、操舵には使わない。保存して再起動した後に使う。
#pragma once

#include "settings.hpp"
#include "settings/items.hpp"

namespace tail {

inline constexpr settings::Item<AxisSettings, std::int16_t> kAxisItems[] = {
    {"center", &AxisSettings::center},         {"lower", &AxisSettings::lower},
    {"upper", &AxisSettings::upper},           {"direction", &AxisSettings::direction},
    {"stick_plus", &AxisSettings::stick_plus}, {"stick_minus", &AxisSettings::stick_minus},
    {"trim_range", &AxisSettings::trim_range}, {"launch_trim", &AxisSettings::launch_trim},
};
static_assert(settings::is_complete(kAxisItems), "設定の項目を、上の表にも足す");

// getの要求に答える。
inline void list(usb::Reply& reply, const Settings& draft, const usb::Request& request) {
    const std::optional<int> axis = usb::axis_of(request);
    if (!axis) return reply.set_result("err code=bad_argument");
    settings::add_items(reply, draft.axis[*axis], kAxisItems);
}

// setの要求のとおりに、1つの項目を変える。
[[nodiscard]] inline const char* edit(Settings& draft, const usb::Request& request) {
    const std::optional<int> axis = usb::axis_of(request);
    if (!axis) return "err code=bad_argument";
    return settings::set_item(draft.axis[*axis], kAxisItems, request);
}

// 保存してよいか。
[[nodiscard]] inline const char* check_draft(const Settings& draft) {
    if (!is_valid(draft.axis[kRudder])) return "err code=invalid_rudder";
    if (!is_valid(draft.axis[kElevator])) return "err code=invalid_elevator";
    return "ok";
}

}  // namespace tail
