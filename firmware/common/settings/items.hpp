// USBから設定を読み書きするときの、項目の名前。形式の正本は、Docsの maintenance_tool.md §11.2。
#pragma once

#include <iterator>
#include <limits>
#include <optional>

#include "protocol/usb_line.hpp"

namespace settings {

template <typename Group, typename Value>
struct Item {
    const char* name;
    Value Group::* value;
};

// 表に全部の項目があるか。項目の型は、すべて同じにする。
template <typename Group, typename Value, std::size_t N>
constexpr bool is_complete(const Item<Group, Value> (&)[N]) {
    return sizeof(Group) == N * sizeof(Value);
}

// getの応答に、全部の項目を足す。
template <typename Group, typename Value, std::size_t N>
void add_items(usb::Reply& reply, const Group& group, const Item<Group, Value> (&items)[N]) {
    for (const auto& item : items) reply.add(item.name, group.*item.value);
}

// setの要求のとおりに、1つの項目を変え、応答の先頭の文を返す。値どうしの組合せは調べない。
template <typename Group, typename Value, std::size_t N>
[[nodiscard]] const char* set_item(Group& group, const Item<Group, Value> (&items)[N],
                                   const usb::Request& request) {
    using Limits = std::numeric_limits<Value>;
    const std::optional<int> value = request.number_of("to");
    if (!value || *value < Limits::min() || *value > Limits::max()) return "err code=bad_argument";
    for (const auto& item : items) {
        if (request.text("item") != item.name) continue;
        group.*item.value = static_cast<Value>(*value);
        return "ok";
    }
    return "err code=bad_argument";
}

}  // namespace settings
