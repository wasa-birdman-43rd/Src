// Tail操舵基板のファームウェア。
//
// CANが未実装なので、舵の位置を読むだけで、整備モードのほかでは舵を動かさない。
#include <atomic>
#include <cmath>
#include <optional>
#include <string_view>

#include "board/safe_state.hpp"
#include "drivers/ics_uart.hpp"
#include "esp_app_desc.h"
#include "esp_attr.h"
#include "esp_log.h"
#include "logic/ics.hpp"
#include "logic/maintenance.hpp"
#include "logic/settings.hpp"
#include "logic/settings_edit.hpp"
#include "logic/steering.hpp"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"
#include "platform/usb_service.hpp"

namespace {

constexpr char kTag[] = "tail";

platform::Task steering_control, monitor_control;

std::optional<settings::Loaded<tail::Settings>> stored;  // 起動時に読み、タスクを始めた後は変えない
settings::Owner owner;                                   // 起動時に読む
tail::Settings draft{};  // USBで変える仮の設定。操舵には使わない。app_mainのタスクだけが触る
RTC_NOINIT_ATTR core::Sealed<tail::RetainedState> retained;  // 再起動で消えないRAM

// サーボの番号。仮。42代と同じ、ラダー0、エレベーター1にする。
constexpr int kServoId[core::kAxisCount] = {0, 1};

// 電源を入れてから最初の通信まで待つ時間。この間、信号線をHIGHに保つ（ICSマニュアル p.11）。
// サーボの電源が基板より後に入ると守れないので、サーボの設定でPWMINHを1にしておく。
constexpr core::TimeUs kServoPowerUpUs = 500'000;

// 操舵のタスクが書き、USBの応答とLEDに使う。
struct ServoState {
    std::atomic<int> position = -1;  // 読めなければ-1
    std::atomic<int> target = -1;    // 整備モードで止める位置。無ければ-1
    std::atomic<unsigned> no_reply = 0;
    std::atomic<bool> fault = false;
} servo_state[core::kAxisCount];

// 整備モードの要求。USBの側が要求を書き、操舵のタスクが、番号をそろえて答える。
std::atomic<tail::MaintenanceRequest> maintenance_request;
std::atomic<const char*> maintenance_answer = nullptr;
std::atomic<std::uint8_t> maintenance_answered = 0;
std::atomic<bool> in_maintenance = false;
static_assert(decltype(maintenance_request)::is_always_lock_free);

// 位置を送って動かす。送るものが無ければ、動かさずに位置だけを読む。
void talk_to_servo(tail::IcsUart& uart, tail::Steering& steering, int axis,
                   std::optional<std::int16_t> target) {
    const std::optional<int> position = target ? tail::ics::move(uart, kServoId[axis], *target)
                                               : tail::ics::measure(uart, kServoId[axis]);
    steering.on_servo_reply(axis, position);
    servo_state[axis].position = position.value_or(-1);
    servo_state[axis].target = std::lround(steering.hold_target(axis).value_or(-1));
    servo_state[axis].fault = steering.servo_fault(axis);
    if (!position) ++servo_state[axis].no_reply;
}

// 新しい要求があれば行う。通常へ戻る時刻になったら、再起動する。
void update_maintenance(tail::Maintenance& maintenance, core::TimeUs now) {
    const tail::MaintenanceRequest request = maintenance_request;
    if (request.sequence != maintenance_answered) {
        maintenance_answer = maintenance.handle(request, now);
        maintenance_answered = request.sequence;
    }
    if (maintenance.restart_required(now)) esp_restart();
}

// USBの側から呼ぶ。操舵のタスクが答えるまで待つ。
const char* request_maintenance(const usb::Request& usb_request) {
    static std::uint8_t sequence = 0;
    std::optional<tail::MaintenanceRequest> request = tail::parse_maintenance(usb_request);
    if (!request) return "err code=unknown_command";
    request->sequence = ++sequence;
    maintenance_request = *request;
    for (int i = 0; i < 10; ++i) {
        vTaskDelay(pdMS_TO_TICKS(10));
        if (maintenance_answered == sequence) return maintenance_answer;
    }
    return "err code=no_answer";
}

// 仮の設定を保存する。使うのは、整備モードを抜けて再起動した後。
const char* save_draft() {
    const char* result = tail::check_draft(draft);
    if (std::string_view(result) != "ok") return result;
    platform::extend_task_watchdog();
    platform::SettingsNvs storage;
    // 例外（R3）：NVSがメモリを確保する。整備モードの中だけで、この後は必ず再起動する。
    return settings::save(storage, owner, draft) ? "ok" : "err code=save_failed";
}

// helloとstatusのほかの要求に答える。
void handle(const usb::Request& request, usb::Reply& reply) {
    if (request.command == "get") {
        const std::optional<int> axis = usb::axis_of(request);
        if (!axis) return reply.set_result("err code=bad_argument");
        return tail::add_items(reply, draft.axis[*axis]);
    }
    const char* result = request_maintenance(request);
    if (std::string_view(result) != "ok") return reply.set_result(result);
    if (request.command == "set") reply.set_result(tail::edit(draft, request));
    if (request.command == "commit") {
        const core::TimeUs started_at = esp_timer_get_time();
        reply.set_result(save_draft());
        // 操舵のタスクが止まる時間は、これより短い。実機で測るために返す。
        reply.add("save_ms", (esp_timer_get_time() - started_at) / 1000);
    }
}

void steering_task(void*) {
    static tail::IcsUart uart;
    uart.begin();
    static tail::Steering steering(retained);
    steering.begin(stored ? std::optional(stored->value) : std::nullopt,
                   platform::restarted_by_fault(), esp_timer_get_time());
    static tail::Maintenance maintenance(steering);
    steering_control.run_periodic(10, [](core::TimeUs now) {
        update_maintenance(maintenance, now);
        in_maintenance = steering.holding();
        const tail::Output output = steering.step(now);
        // 残したRAMの値を次の起動で使えるように、パニックとして再起動する（2027-01-01決定）。
        if (output.restart_required) esp_system_abort("settings corrupted");
        if (!platform::restarted_by_fault() && now < kServoPowerUpUs) return;
        for (int i = 0; i < core::kAxisCount; ++i) {
            talk_to_servo(uart, steering, i, output.position[i]);
        }
    });
}

// 外部WDTの条件にするタスクを渡す。
void monitor_task(void*) { platform::run_monitor(monitor_control, steering_control); }

const char* settings_state() {
    if (!stored) return "none";
    if (!tail::is_valid(stored->value)) return "invalid";
    return stored->only_copy ? "only_copy" : "ok";
}

void add_status(usb::Reply& reply) {
    const auto& [rudder, elevator] = servo_state;
    reply.add("watchdog", steering_control.watched() && monitor_control.watched());
    reply.add("settings", settings_state());
    reply.add("maintenance", in_maintenance);
    reply.add("rudder_position", rudder.position);
    reply.add("elevator_position", elevator.position);
    reply.add("rudder_target", rudder.target);
    reply.add("elevator_target", elevator.target);
    reply.add("rudder_no_reply", rudder.no_reply);
    reply.add("elevator_no_reply", elevator.no_reply);
    reply.add("steering_count", steering_control.count());
    reply.add("steering_stack_free", steering_control.stack_free());
    reply.add("monitor_stack_free", monitor_control.stack_free());
}

}  // namespace

// 操舵に必要なものを先に始める。順序の正本は、Docsの firmware_design.md §8。
extern "C" void app_main() {
    board::enter_safe_state();

    owner = platform::this_board(settings::Board::kTail, tail::kSettingsVersion);
    platform::SettingsNvs storage;
    stored = settings::load<tail::Settings>(storage, owner);
    if (stored) draft = stored->value;

    const bool watchdog_ok = platform::start_task_watchdog();
    steering_control.start("steering", steering_task, 20);
    monitor_control.start("monitor", monitor_task, platform::kMonitorPriority);

    // ここから先は、遅れても操舵を妨げない。
    ESP_LOGI(kTag, "version=%s reset_reason=%d watchdog=%s", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()), watchdog_ok ? "ok" : "failed");
    ESP_LOGI(kTag, "settings=%s", settings_state());

    static platform::UsbService usb_service(owner);
    board::drive(board::pin::kLedStat, false);
    board::drive(board::pin::kLedError, false);
    const bool settings_ok = stored && !stored->only_copy && tail::is_valid(stored->value);
    for (unsigned i = 0;; ++i) {
        gpio_set_level(static_cast<gpio_num_t>(board::pin::kLedStat), i / 50 % 2);
        gpio_set_level(
            static_cast<gpio_num_t>(board::pin::kLedError),
            !settings_ok || servo_state[core::kRudder].fault || servo_state[core::kElevator].fault);
        usb_service.poll(add_status, handle);
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
