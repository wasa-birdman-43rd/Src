// Tail操舵基板のファームウェア。
//
// CANで操舵指令とトリムを受け、サーボを動かす。実機では未確認。
#include <atomic>
#include <cmath>
#include <optional>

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
#include "platform/can_bus.hpp"
#include "platform/latest.hpp"
#include "platform/power_lines.hpp"
#include "platform/request_box.hpp"
#include "platform/settings_commit.hpp"
#include "platform/settings_nvs.hpp"
#include "platform/tasks.hpp"
#include "platform/usb_service.hpp"
#include "power/monitor.hpp"
#include "protocol/can_messages.hpp"

namespace {

constexpr char kTag[] = "tail";

platform::Task steering_control, monitor_control;
platform::CanBus can;  // 操舵のタスクから使う。状態だけは、USBの応答でも読む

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

platform::RequestBox<tail::MaintenanceRequest> maintenance_requests;

// 操舵のタスクが書く。
struct SteeringStatus {
    tail::AxisPhase phase[core::kAxisCount];
    tail::TrimSource trim_source;
    std::int16_t elevator_trim;
    bool in_maintenance;
};
platform::Latest<SteeringStatus> latest_steering;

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

// 届いた指令を渡し、持っているトリムを10 Hzで知らせる。10 msごとに呼ぶ。
void exchange(tail::Steering& steering, core::TimeUs now) {
    if (const auto trim = can.take<protocol::Trim>()) steering.on_trim(trim->message);
    if (const auto stick = can.take<protocol::Stick>()) {
        // 結果は見ない。同じ番号の指令は捨てられ、届かなかったのと同じ扱いになる。
        (void)steering.on_stick(stick->message, stick->at);
    }
    can.recover_if_stuck(now);
    if (steering_control.count() % 10 == 0) can.send(steering.trim_report());
}

// 電圧と電流。app_mainのタスクが測って書き、操舵のタスクがCANで送る。
platform::PowerLines power_lines;
power::Monitor power_monitor(power_lines, power::kTailChannels);
platform::Latest<power::Reports> latest_power;

// 測った場所を、1回に1本ずつ送る（1か所につき約10 Hz）。10 msごとに呼ぶ。
void send_power() {
    static power::Outbox outbox;
    if (steering_control.count() % 10 == 0) return;  // トリムを送った回
    if (const auto power = outbox.take(latest_power.read())) can.send(*power);
}

// helloとstatusのほかの要求に答える。
void handle(const usb::Request& request, usb::Reply& reply) {
    if (request.command == "power") return power_monitor.answer(reply);
    if (request.command == "get") return tail::list(reply, draft, request);
    const std::optional<tail::MaintenanceRequest> wanted = tail::parse_maintenance(request);
    reply.set_result(wanted ? maintenance_requests.ask(*wanted) : "err code=unknown_command");
    if (!reply.ok()) return;
    if (request.command == "set") reply.set_result(tail::edit(draft, request));
    if (request.command == "commit") {
        reply.set_result(tail::check_draft(draft));
        if (reply.ok()) platform::commit_settings(owner, draft, reply);
    }
}

void steering_task(void*) {
    static tail::IcsUart uart;
    uart.begin();
    can.begin();
    static tail::Steering steering(retained);
    steering.begin(stored ? std::optional(stored->value) : std::nullopt,
                   platform::restarted_by_fault(), esp_timer_get_time());
    static tail::Maintenance maintenance(steering);
    steering_control.run_periodic(10, [](core::TimeUs now) {
        exchange(steering, now);
        maintenance_requests.serve([&](const tail::MaintenanceRequest& request) {
            return maintenance.handle(request, now);
        });
        if (maintenance.restart_required(now)) esp_restart();
        const tail::Output output = steering.step(now);
        // 残したRAMの値を次の起動で使えるように、パニックとして再起動する（2027-01-01決定）。
        if (output.restart_required) esp_system_abort("settings corrupted");
        latest_steering.write(
            {.phase = {steering.phase(core::kRudder), steering.phase(core::kElevator)},
             .trim_source = steering.trim_source(),
             .elevator_trim = steering.trim(core::kElevator),
             .in_maintenance = steering.holding()});
        if (!platform::restarted_by_fault() && now < kServoPowerUpUs) return;
        for (int i = 0; i < core::kAxisCount; ++i) {
            talk_to_servo(uart, steering, i, output.position[i]);
        }
        send_power();  // 送信の終わりの割込みを、サーボの返信に重ねない
    });
}

// 外部WDTの条件にするタスクを渡す。
void monitor_task(void*) { platform::run_monitor(monitor_control, steering_control); }

const char* settings_state() {
    if (!stored) return "none";
    if (!tail::is_valid(stored->value)) return "invalid";
    return stored->only_copy ? "only_copy" : "ok";
}

// statusで返す名前。AxisPhaseとTrimSourceの順に並べる。
constexpr const char* kPhaseNames[] = {"waiting", "catch_up", "normal", "returning", "at_trim"};
constexpr const char* kTrimSourceNames[] = {"unknown", "estimated", "retained", "received"};

void add_status(usb::Reply& reply) {
    const SteeringStatus steering = latest_steering.read();
    const auto& [rudder, elevator] = servo_state;
    reply.add("watchdog", steering_control.watched() && monitor_control.watched());
    reply.add("settings", settings_state());
    reply.add("maintenance", steering.in_maintenance);
    reply.add("rudder_state", kPhaseNames[static_cast<int>(steering.phase[core::kRudder])]);
    reply.add("elevator_state", kPhaseNames[static_cast<int>(steering.phase[core::kElevator])]);
    reply.add("trim", steering.elevator_trim);
    reply.add("trim_source", kTrimSourceNames[static_cast<int>(steering.trim_source)]);
    can.add_status(reply);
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

// 設定かサーボに異常があるか、舵が指令に従っていなければ点ける。途絶と整備モードも含む。
bool error_led() {
    const SteeringStatus steering = latest_steering.read();
    bool error = !stored || stored->only_copy;
    for (int i = 0; i < core::kAxisCount; ++i) {
        const tail::AxisPhase phase = steering.phase[i];
        error |= phase != tail::AxisPhase::kNormal && phase != tail::AxisPhase::kCatchUp;
        error |= servo_state[i].fault;
    }
    return error || steering.in_maintenance;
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
    // 異常で再起動した後は、原因になり得るものを減らし、操舵だけにする。
    if (power::kEnabled && !platform::restarted_by_fault()) power_monitor.begin();
    for (unsigned i = 0;; ++i) {
        board::set_level(board::pin::kLedStat, i / 50 % 2);
        board::set_level(board::pin::kLedError, error_led());
        usb_service.poll(add_status, handle);
        power_monitor.poll();
        latest_power.write(power_monitor.reports());
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
