// 操縦桿の校正と、USBから設定を読み書きするときの項目の表。
//
// 変えるのは仮の設定だけで、操舵には使わない。保存して再起動した後に使う。
// 動作の正本は、Docsの maintenance_tool.md §7.3 と §11.2。
#pragma once

#include "adc_average.hpp"
#include "settings.hpp"
#include "settings/items.hpp"

namespace cockpit {

// 校正で取り込んでよい、操縦桿の値のばらつき。仮。0.5 %FS。実機で測って決める。
inline constexpr int kMaxSpread = 328;

inline constexpr settings::Item<AxisSettings, std::uint16_t> kAxisItems[] = {
    {"minus", &AxisSettings::minus},
    {"minus_rtn", &AxisSettings::minus_rtn},
    {"center", &AxisSettings::center},
    {"center_rtn", &AxisSettings::center_rtn},
    {"plus", &AxisSettings::plus},
    {"plus_rtn", &AxisSettings::plus_rtn},
    {"smoothing_ms", &AxisSettings::smoothing_ms},
    {"deadband", &AxisSettings::deadband},
    {"gain", &AxisSettings::gain},
    {"softness", &AxisSettings::softness},
};
inline constexpr settings::Item<TrimSettings, std::uint16_t> kTrimItems[] = {
    {"step", &TrimSettings::step},
    {"per_second", &TrimSettings::per_second},
};
inline constexpr settings::Item<SelfTest, std::uint16_t> kSelfTestItems[] = {
    {"a", &SelfTest::a},
    {"b", &SelfTest::b},
};
static_assert(settings::is_complete(kAxisItems) && settings::is_complete(kTrimItems) &&
                  settings::is_complete(kSelfTestItems),
              "設定の項目を、上の表にも足す");

// 引数の axis= で選んだ項目の組と、その表で、actionを呼ぶ。知らない名前なら、falseを返す。
template <typename Draft, typename Action>
[[nodiscard]] bool with_group(Draft& draft, const usb::Request& request, Action action) {
    if (const std::optional<int> axis = usb::axis_of(request)) {
        action(draft.axis[*axis], kAxisItems);
    } else if (request.text("axis") == "trim") {
        action(draft.trim, kTrimItems);
    } else if (request.text("axis") == "self_test") {
        action(draft.self_test, kSelfTestItems);
    } else {
        return false;
    }
    return true;
}

// getの要求に答える。
inline void list(usb::Reply& reply, const Settings& draft, const usb::Request& request) {
    const bool known = with_group(draft, request, [&](const auto& group, const auto& items) {
        settings::add_items(reply, group, items);
    });
    if (!known) reply.set_result("err code=bad_argument");
}

// setの要求のとおりに、1つの項目を変える。
[[nodiscard]] inline const char* edit(Settings& draft, const usb::Request& request) {
    const char* result = "err code=bad_argument";
    const bool known = with_group(draft, request, [&](auto& group, const auto& items) {
        result = settings::set_item(group, items, request);
    });
    return known ? result : "err code=bad_argument";
}

// 保存してよいか。
[[nodiscard]] inline const char* check_draft(const Settings& draft) {
    if (!is_valid(draft.axis[kRudder])) return "err code=invalid_rudder";
    if (!is_valid(draft.axis[kElevator])) return "err code=invalid_elevator";
    if (!is_valid(draft.trim)) return "err code=invalid_trim";
    return "ok";
}

// cal_captureの要求のとおりに、今の操縦桿の値を、校正の1点として取り込む。
[[nodiscard]] inline const char* capture(Settings& draft, const usb::Request& request,
                                         const AdcAverage& average, bool on_battery) {
    const std::optional<int> axis = usb::axis_of(request);
    const std::string_view point = request.text("point");
    if (!axis || (point != "minus" && point != "center" && point != "plus"))
        return "err code=bad_argument";
    const SelfTest self_test = {average.mean[kSelfTestA], average.mean[kSelfTestB]};
    if (!average.ok || !is_plausible(self_test)) return "err code=adc_fault";
    if (!on_battery) return "err code=not_on_battery";
    const std::uint16_t wiper = average.mean[wiper_result(*axis)];
    const std::uint16_t rtn = average.mean[rtn_result(*axis)];
    if (!is_plausible(wiper, rtn)) return "err code=implausible";
    if (average.spread[wiper_result(*axis)] > kMaxSpread) return "err code=unstable";

    AxisSettings& s = draft.axis[*axis];
    (point == "minus" ? s.minus : point == "center" ? s.center : s.plus) = wiper;
    (point == "minus" ? s.minus_rtn : point == "center" ? s.center_rtn : s.plus_rtn) = rtn;
    draft.self_test = self_test;
    return "ok";
}

}  // namespace cockpit
