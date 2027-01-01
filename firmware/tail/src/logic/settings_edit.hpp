// USBから設定を読み書きするときの、項目の名前と検査。形式の正本は、Docsの maintenance_tool.md §11.2。
//
// 変えるのは仮の設定だけで、操舵には使わない。保存して再起動した後に使う。
#pragma once

#include <cstdint>
#include <iterator>
#include <optional>

#include "protocol/usb_line.hpp"
#include "settings.hpp"

namespace tail {

struct SettingsItem {
    const char* name;
    std::int16_t AxisSettings::* value;
};

inline constexpr SettingsItem kSettingsItems[] = {
    {"center", &AxisSettings::center},         {"lower", &AxisSettings::lower},
    {"upper", &AxisSettings::upper},           {"direction", &AxisSettings::direction},
    {"stick_plus", &AxisSettings::stick_plus}, {"stick_minus", &AxisSettings::stick_minus},
    {"trim_range", &AxisSettings::trim_range}, {"launch_trim", &AxisSettings::launch_trim},
};
static_assert(sizeof(AxisSettings) == std::size(kSettingsItems) * sizeof(std::int16_t),
              "設定の項目を、上の表にも足す");

// getの応答に、1軸の全部の項目を足す。
inline void add_items(usb::Reply& reply, const AxisSettings& axis) {
    for (const SettingsItem& item : kSettingsItems) reply.add(item.name, axis.*item.value);
}

// setの要求のとおりに、1つの項目を変える。値どうしの組合せは、保存する前に調べる。
[[nodiscard]] inline const char* edit(Settings& draft, const usb::Request& request) {
    const std::optional<int> axis = usb::axis_of(request);
    const std::optional<int> value = request.number_of("to");
    if (!axis || !value || *value < INT16_MIN || *value > INT16_MAX) return "err code=bad_argument";
    for (const SettingsItem& item : kSettingsItems) {
        if (request.text("item") != item.name) continue;
        draft.axis[*axis].*item.value = static_cast<std::int16_t>(*value);
        return "ok";
    }
    return "err code=bad_argument";
}

// 保存してよいか。
[[nodiscard]] inline const char* check_draft(const Settings& draft) {
    if (!is_valid(draft.axis[kRudder])) return "err code=invalid_rudder";
    if (!is_valid(draft.axis[kElevator])) return "err code=invalid_elevator";
    return "ok";
}

}  // namespace tail
