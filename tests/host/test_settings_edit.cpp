// USBから設定を読み書きする処理の試験。保存そのものは test_settings_store.cpp で確かめる。
#include <cstring>
#include <string>

#include "check.hpp"
#include "logic/settings_edit.hpp"

namespace {

using namespace tail;

constexpr Settings kSettings = {{
    {7500, 6300, 8700, 1, 1000, 1000, 0, 0},
    {8000, 6000, 9800, -1, 400, 400, 1300, 1000},
}};

std::string get(const Settings& draft, const std::string& arguments) {
    usb::Reply reply(1);
    list(reply, draft, {1, "get", arguments});
    const std::string line(reply.finish());
    return line.substr(0, line.rfind('*'));
}

std::string set(Settings& draft, const std::string& arguments) {
    return edit(draft, {1, "set", arguments});
}

void test_get() {
    check(get(kSettings, "axis=elevator") ==
              "$1 ok center=8000 lower=6000 upper=9800 direction=-1 stick_plus=400 "
              "stick_minus=400 trim_range=1300 launch_trim=1000",
          "1軸の全部の項目を、名前を付けて返す");
    check(get(kSettings, "") == "$1 err code=bad_argument", "軸の無い要求を断る");
}

void test_set() {
    Settings draft{};
    bool accepted = true;
    for (int axis = 0; axis < kAxisCount; ++axis) {
        for (const auto& item : kAxisItems) {
            const int value = kSettings.axis[axis].*item.value;
            accepted &=
                set(draft, std::string("axis=") + (axis == 0 ? "rudder" : "elevator") +
                               " item=" + item.name + " to=" + std::to_string(value)) == "ok";
        }
    }
    check(accepted && std::memcmp(&draft, &kSettings, sizeof(draft)) == 0,
          "名前で選んだ項目だけを変える");

    bool refused = true;
    for (const char* arguments :
         {"axis=yaw item=center to=1", "item=center to=1", "axis=rudder item=centre to=1",
          "axis=rudder to=1", "axis=rudder item=center", "axis=rudder item=center to=1.5",
          "axis=rudder item=center to=32768", "axis=rudder item=center to=-32769"}) {
        refused &= set(draft, arguments) == "err code=bad_argument";
    }
    check(refused && std::memcmp(&draft, &kSettings, sizeof(draft)) == 0,
          "知らない項目と、16 bitに入らない値を断り、何も変えない");
}

void test_check() {
    const auto after = [](const char* arguments) {
        Settings draft = kSettings;
        const std::string accepted = set(draft, arguments);
        return accepted + "," + check_draft(draft);
    };
    check(check_draft(kSettings) == std::string("ok") &&
              check_draft({}) == std::string("err code=invalid_rudder"),
          "そろった設定だけを保存できる");
    check(after("axis=rudder item=center to=8700") == "ok,err code=invalid_rudder" &&
              after("axis=elevator item=direction to=0") == "ok,err code=invalid_elevator",
          "範囲外の軸を答える");
}

}  // namespace

int main() {
    test_get();
    test_set();
    test_check();
    return failures != 0;
}
