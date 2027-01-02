// Cockpit操舵基板のファームウェア。
//
// 操縦桿とトリムのボタンを読み、操舵指令とトリムをCANでTailへ送る。実機では未確認。
#include <atomic>
#include <optional>

#include "board/safe_state.hpp"
#include "drivers/adc_spi.hpp"
#include "esp_app_desc.h"
#include "esp_log.h"
#include "logic/adc_average.hpp"
#include "logic/ads7038.hpp"
#include "logic/input_monitor.hpp"
#include "logic/maintenance.hpp"
#include "logic/settings.hpp"
#include "logic/settings_edit.hpp"
#include "logic/steering.hpp"
#include "logic/trim.hpp"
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

constexpr char kTag[] = "cockpit";

platform::Task input_control, steering_control, can_control, monitor_control;
platform::CanBus can;  // CANのタスクから使う。状態だけは、USBの応答でも読む

settings::Owner owner;                                      // 起動時に読む
std::optional<settings::Loaded<cockpit::Settings>> stored;  // app_mainのタスクだけが触る
cockpit::Settings draft{};  // USBで変える仮の設定。同上。操舵には使わない

// 操舵に使う設定。app_mainのタスクが書く。版が変わったら、各タスクが始めからやり直す。
platform::Latest<cockpit::Settings> active_settings;

// ADC・入力のタスクが書く。
platform::Latest<cockpit::AdcAverage> latest_average;
platform::Latest<cockpit::InputState> latest_input;
std::atomic<std::uint32_t> adc_begin_count = 0;
std::atomic<std::uint32_t> adc_bad_frames = 0;

platform::RequestBox<cockpit::MaintenanceRequest> maintenance_requests;

// 操舵制御のタスクが書く。
struct SteeringStatus {
    cockpit::AxisPhase phase[core::kAxisCount];
    std::int16_t stick[core::kAxisCount];
    bool settings_corrupted;
    bool in_maintenance;
};
platform::Latest<SteeringStatus> latest_steering;
platform::Latest<core::Sealed<cockpit::StickCommand>> latest_command;

constexpr core::TimeUs kTailOkUs = 500'000;  // 仮。0x245（10 Hz）がこの時間届かなければ、消灯する

// CANのタスクが書く。
struct LinkStatus {
    bool tail_ok;                      // Tailから届いている
    std::optional<std::int16_t> trim;  // 決まるまでは無い
    bool trim_stuck;
    std::uint32_t corrupted;  // 操舵指令が壊れていて、送らなかった回数
};
platform::Latest<LinkStatus> latest_link;

// ADCから1回分を読み、入力を検査する。異常が続けば、ADCを初期化し直す。
void read_stick(cockpit::AdcSpi& spi, cockpit::Ads7038& adc, cockpit::InputMonitor& monitor,
                core::TimeUs now) {
    static cockpit::AdcAverager averager;
    static unsigned settings_version = 0;
    const cockpit::AdcCycle cycle = adc.step(spi, now);
    // 起動したときは、ADCの最初の初期化が終わるまで検査を始めない。
    if (settings_version == 0 && adc.initializing()) return;
    if (const unsigned version = active_settings.version(); version != settings_version) {
        monitor.begin(active_settings.read(), now);
        settings_version = version;
    }
    if (const auto average = averager.add(cycle)) latest_average.write(*average);
    latest_input.write(monitor.step(cycle, now));
    if (monitor.adc_failed(now) && now - adc.began_at() >= cockpit::kConfirmUs) adc.begin(now);
    adc_begin_count = adc.begin_count();
    adc_bad_frames = adc.bad_frame_count();
}

void input_task(void*) {
    static cockpit::AdcSpi spi;
    spi.begin();
    static cockpit::Ads7038 adc;
    adc.begin(esp_timer_get_time());
    static cockpit::InputMonitor monitor;
    input_control.run_periodic(1, [](core::TimeUs now) { read_stick(spi, adc, monitor, now); });
}

void steering_task(void*) {
    static cockpit::Steering steering;
    static cockpit::Maintenance maintenance(steering);
    static unsigned settings_version = 0;
    steering_control.run_periodic(10, [](core::TimeUs now) {
        maintenance_requests.serve([&](const cockpit::MaintenanceRequest& request) {
            return maintenance.handle(request, now);
        });
        if (maintenance.restart_required(now)) esp_restart();
        if (const unsigned version = active_settings.version(); version != settings_version) {
            // 中立待ちを省けるのは、起動したときだけ。
            const bool skip_neutral = settings_version == 0 && platform::restarted_by_fault();
            steering.begin(active_settings.read(), skip_neutral, now);
            settings_version = version;
        }
        const cockpit::StickCommand command = steering.step(latest_input.read(), now);
        core::Sealed<cockpit::StickCommand> sealed{};
        sealed.seal(command);
        latest_command.write(sealed);
        latest_steering.write(
            {.phase = {steering.phase(core::kRudder), steering.phase(core::kElevator)},
             .stick = {command.stick[core::kRudder], command.stick[core::kElevator]},
             .settings_corrupted = steering.settings_corrupted(),
             .in_maintenance = steering.stopped()});
    });
}

// 電圧と電流。app_mainのタスクが測って書き、CANのタスクが送る。
platform::PowerLines power_lines;
power::Monitor power_monitor(power_lines, power::kCockpitChannels);
platform::Latest<power::Reports> latest_power;

// 5 msごとに、Tailからの知らせとボタンを読む。操縦桿の指令とトリムは、4回に1回ずつ（50 Hz）送る。
// 電圧と電流は、操縦桿の指令の次の回に1本ずつ（1か所につき約10 Hz）送る。
void exchange(cockpit::Trim& trim, core::TimeUs now) {
    static cockpit::StickSender sender;
    static protocol::Sequence trim_sequence = 0;
    static std::optional<core::TimeUs> heard_at;
    static power::Outbox outbox;

    if (const auto tail = can.take<protocol::TailTrim>()) {
        heard_at = tail->at;
        trim.on_readback(tail->message);
    }
    const auto value = trim.step(!board::is_high(board::pin::kTrimUp),
                                 !board::is_high(board::pin::kTrimDown), now);

    can.recover_if_stuck(now);
    const std::uint32_t turn = can_control.count() % 4;
    if (turn == 0) {
        const auto stick = sender.step(latest_command.read(), now);
        if (sender.restart_required()) esp_system_abort("steering command corrupted");
        if (stick) can.send(*stick);
    } else if (turn == 2 && value) {
        can.send(protocol::Trim{{0, *value}, trim_sequence++});
    } else if (turn == 1) {
        if (const auto power = outbox.take(latest_power.read())) can.send(*power);
    }
    latest_link.write({heard_at && now - *heard_at < kTailOkUs, value,
                       trim.up_stuck() || trim.down_stuck(), sender.corrupted_count()});
}

void can_task(void*) {
    board::listen(board::pin::kTrimUp);
    board::listen(board::pin::kTrimDown);
    can.begin();
    static cockpit::Trim trim;
    trim.begin(active_settings.read().trim, esp_timer_get_time());
    can_control.run_periodic(5, [](core::TimeUs now) { exchange(trim, now); });
}

// 外部WDTの条件にするタスクを渡す。
void monitor_task(void*) {
    platform::run_monitor(monitor_control, input_control, steering_control, can_control);
}

// 設定を読み、操舵のタスクへ渡す。読めなければ0で埋めた設定（未校正）を渡す。
void load_settings() {
    platform::SettingsNvs storage;
    stored = settings::load<cockpit::Settings>(storage, owner);
    active_settings.write(stored ? stored->value : cockpit::Settings{});
}

const char* settings_state() {
    if (!stored) return "none";
    return stored->only_copy ? "only_copy" : "ok";
}

// statusで返す名前。AxisPhaseとInputFaultの順に並べる。
constexpr const char* kPhaseNames[] = {"uncalibrated", "waiting", "active", "holding", "fault"};
constexpr const char* kFaultNames[] = {"none", "too_high", "too_low", "jump", "rtn", "adc"};

void add_status(usb::Reply& reply) {
    const auto [rudder, elevator] = latest_input.read().axis;
    const SteeringStatus steering = latest_steering.read();
    const auto phase = [&](int axis) {
        return kPhaseNames[static_cast<int>(steering.phase[axis])];
    };
    const LinkStatus link = latest_link.read();
    reply.add("watchdog", input_control.watched() && steering_control.watched() &&
                              can_control.watched() && monitor_control.watched());
    reply.add("settings", settings_state());
    reply.add("maintenance", steering.in_maintenance);
    reply.add("rudder_state", phase(core::kRudder));
    reply.add("elevator_state", phase(core::kElevator));
    reply.add("rudder_fault", kFaultNames[static_cast<int>(rudder.fault)]);
    reply.add("elevator_fault", kFaultNames[static_cast<int>(elevator.fault)]);
    reply.add("rudder_command", steering.stick[core::kRudder]);
    reply.add("elevator_command", steering.stick[core::kElevator]);
    if (link.trim) {
        reply.add("trim", *link.trim);
    } else {
        reply.add("trim", "none");
    }
    reply.add("trim_stuck", link.trim_stuck);
    reply.add("command_corrupted", link.corrupted);
    reply.add("tail_ok", link.tail_ok);
    can.add_status(reply);
    reply.add("input_count", input_control.count());
    reply.add("steering_count", steering_control.count());
    reply.add("can_count", can_control.count());
    reply.add("input_stack_free", input_control.stack_free());
    reply.add("steering_stack_free", steering_control.stack_free());
    reply.add("can_stack_free", can_control.stack_free());
    reply.add("monitor_stack_free", monitor_control.stack_free());
}

// 操縦桿とADCの値を、0.1 sごとの平均で返す。
void add_adc(usb::Reply& reply) {
    const auto [mean, spread, ok] = latest_average.read();
    reply.add("valid", ok);
    reply.add("rudder", mean[cockpit::kRudderWiper]);
    reply.add("rudder_rtn", mean[cockpit::kRudderRtn]);
    reply.add("rudder_spread", spread[cockpit::kRudderWiper]);
    reply.add("elevator", mean[cockpit::kElevatorWiper]);
    reply.add("elevator_rtn", mean[cockpit::kElevatorRtn]);
    reply.add("elevator_spread", spread[cockpit::kElevatorWiper]);
    reply.add("self_test_a", mean[cockpit::kSelfTestA]);
    reply.add("self_test_b", mean[cockpit::kSelfTestB]);
    reply.add("ground_a", mean[cockpit::kGroundA]);
    reply.add("ground_b", mean[cockpit::kGroundB]);
    reply.add("bad_frames", adc_bad_frames);
    reply.add("begin_count", adc_begin_count);
}

// 呼んだ後に測り始めた平均を待つ。届かなければ、異常があった印を付けて返す。
cockpit::AdcAverage wait_for_average() {
    const unsigned version = latest_average.version();
    for (int i = 0; i < 40; ++i) {
        vTaskDelay(pdMS_TO_TICKS(10));
        if (latest_average.version() - version >= 2) return latest_average.read();
    }
    return {};
}

// helloとstatusのほかの要求に答える。
void handle(const usb::Request& request, usb::Reply& reply) {
    if (request.command == "adc") return add_adc(reply);
    if (request.command == "power") return power_monitor.answer(reply);
    if (request.command == "get") return cockpit::list(reply, draft, request);
    const std::optional<cockpit::MaintenanceRequest> wanted = cockpit::parse_maintenance(request);
    reply.set_result(wanted ? maintenance_requests.ask(*wanted) : "err code=unknown_command");
    if (!reply.ok()) return;
    if (request.command == "set") reply.set_result(cockpit::edit(draft, request));
    if (request.command == "cal_capture") {
        // 校正は、実際に使う電池で行う。電池で動いていれば、STがHIGHになる。
        const bool on_battery = board::is_high(board::pin::kPowerMuxSt);
        reply.set_result(cockpit::capture(draft, request, wait_for_average(), on_battery));
    }
    if (request.command == "commit") {
        reply.set_result(cockpit::check_draft(draft));
        if (reply.ok()) platform::commit_settings(owner, draft, reply);
    }
}

// 設定が無いか、使えない軸があれば点ける。
bool error_led() {
    const SteeringStatus steering = latest_steering.read();
    bool error = !stored || stored->only_copy;
    for (const cockpit::AxisPhase phase : steering.phase) {
        error |= phase == cockpit::AxisPhase::kUncalibrated || phase == cockpit::AxisPhase::kFault;
    }
    return error;
}

}  // namespace

// 操舵に必要なものを先に始める。順序の正本は、Docsの firmware_design.md §8。
extern "C" void app_main() {
    board::enter_safe_state();

    owner = platform::this_board(settings::Board::kCockpit, cockpit::kSettingsVersion);
    load_settings();
    draft = stored ? stored->value : cockpit::kDefaultSettings;

    const bool watchdog_ok = platform::start_task_watchdog();
    input_control.start("input", input_task, 22);
    steering_control.start("steering", steering_task, 20);
    can_control.start("can", can_task, 19);
    monitor_control.start("monitor", monitor_task, platform::kMonitorPriority);

    // ここから先は、遅れても操舵を妨げない。
    ESP_LOGI(kTag, "version=%s reset_reason=%d watchdog=%s", esp_app_get_description()->version,
             static_cast<int>(esp_reset_reason()), watchdog_ok ? "ok" : "failed");
    ESP_LOGI(kTag, "settings=%s", settings_state());

    static platform::UsbService usb_service(owner);
    board::drive(board::pin::kLedStat, false);
    board::drive(board::pin::kLedError, false);
    board::drive(board::pin::kLedTailOk, false);
    board::listen(board::pin::kPowerMuxSt);
    // 異常で再起動した後は、原因になり得るものを減らし、操舵だけにする。
    if (power::kEnabled && !platform::restarted_by_fault()) power_monitor.begin();
    for (unsigned i = 0;; ++i) {
        // RAM上の設定が壊れたら、保存したものを読み直す（2026-12-31決定）。
        // 例外（R3）：NVSがメモリを確保する。この間、操舵は0のままにする。
        if (latest_steering.read().settings_corrupted) load_settings();
        board::set_level(board::pin::kLedStat, i / 50 % 2);
        board::set_level(board::pin::kLedError, error_led());
        board::set_level(board::pin::kLedTailOk, latest_link.read().tail_ok);
        usb_service.poll(add_status, handle);
        power_monitor.poll();
        latest_power.write(power_monitor.reports());
        vTaskDelay(pdMS_TO_TICKS(10));
    }
}
