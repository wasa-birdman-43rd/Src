#include "drivers/sd_log.hpp"

#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>

#include "board/safe_state.hpp"
#include "driver/sdmmc_host.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "freertos/task.h"
#include "sdmmc_cmd.h"

namespace measurement {

namespace {

constexpr char kMount[] = "/sd";
constexpr char kFolder[] = "/sd/WASA";
constexpr std::uint32_t kSegmentBytes = 16 * 1024 * 1024;  // 仮。毎秒9 KBなら約30分
constexpr std::uint32_t kSegmentPages = kSegmentBytes / logfmt::kPageSize;
constexpr std::uint32_t kPeriodMs = 250;            // 仮。この間隔でまとめて書く
constexpr std::uint32_t kPowerOffMs = 500;          // Cockpit仕様 §8.14
constexpr std::uint32_t kRetryMs = 3000;            // 仮
constexpr core::TimeUs kDeleteAfterUs = 5'000'000;  // 仮。起動を繰り返す間は、前の記録を消さない
constexpr std::uint32_t kStackBytes = 6 * 1024;     // 仮
constexpr int kMaxEntries = 65'536;                 // FATの1つのフォルダに入る数の上限
constexpr int kMaxDeletes = 8;                      // 仮。1回に消すファイルの数の上限
constexpr int kCore = 0;
constexpr int kPriority = 2;

LogSink* sink = nullptr;
logfmt::Boot boot;
std::atomic<SdState> state{SdState::kStarting};
std::atomic<std::uint32_t> current_segment{0}, pages_written{0}, write_max_us{0}, errors{0};
std::atomic<core::TimeUs> written_at{0};

StaticTask_t task_control;
StackType_t task_stack[kStackBytes];

// SDの信号線から内部プルアップを外す。給電を切ったカードへ電流を流さない（Cockpit仕様 §12.6の14）。
void release_lines() {
    for (const int gpio : {board::pin::kSdClk, board::pin::kSdCmd, board::pin::kSdD0}) {
        gpio_set_pull_mode(static_cast<gpio_num_t>(gpio), GPIO_FLOATING);
    }
}

void set_power(bool on) { gpio_set_level(static_cast<gpio_num_t>(board::pin::kSdPowerEn), on); }

void path_of(std::uint32_t segment, char (&path)[32]) {
    std::snprintf(path, sizeof(path), "%s/%08lu.BIN", kFolder, static_cast<unsigned long>(segment));
}

// 「8桁の数字.BIN」なら番号を返す。ほかの名前は0とし、消す対象にもしない。
std::uint32_t segment_of(const char* name) {
    if (std::strlen(name) != 12 || strcasecmp(name + 8, ".BIN") != 0) return 0;
    if (std::strspn(name, "0123456789") != 8) return 0;
    return std::strtoul(name, nullptr, 10);
}

struct Range {
    std::uint32_t first = 0;  // 0は、ファイルが無いことを示す
    std::uint32_t last = 0;
};

[[nodiscard]] bool find_segments(Range& range) {
    DIR* folder = opendir(kFolder);
    if (!folder) return false;
    range = {};
    // 終わりと読出しの失敗は、errnoでしか区別できない。途中までの結果で決めると、記録を消しかねない。
    bool complete = false;
    for (int i = 0; i < kMaxEntries; ++i) {
        errno = 0;
        const dirent* entry = readdir(folder);
        if (!entry) {
            complete = errno == 0;
            break;
        }
        const std::uint32_t segment = segment_of(entry->d_name);
        if (segment == 0) continue;
        if (range.first == 0 || segment < range.first) range.first = segment;
        range.last = std::max(range.last, segment);
    }
    closedir(folder);
    return complete;
}

class Card {
  public:
    // 例外（R3）：カードのドライバは、つなぐたびにメモリを確保する。抜き差しの後に記録へ戻るために要る。
    [[nodiscard]] bool mount() {
        set_power(false);
        vTaskDelay(pdMS_TO_TICKS(kPowerOffMs));
        set_power(true);
        vTaskDelay(pdMS_TO_TICKS(50));  // 仮

        sdmmc_host_t host = SDMMC_HOST_DEFAULT();
        // DEINIT_ARGが無いと、失敗したときにドライバが後始末されず、次から初期化できない。
        host.flags = SDMMC_HOST_FLAG_1BIT | SDMMC_HOST_FLAG_DEINIT_ARG;
        host.max_freq_khz = 10'000;  // Cockpitと同じ初期値
        sdmmc_slot_config_t slot = SDMMC_SLOT_CONFIG_DEFAULT();
        slot.width = 1;
        slot.clk = static_cast<gpio_num_t>(board::pin::kSdClk);
        slot.cmd = static_cast<gpio_num_t>(board::pin::kSdCmd);
        slot.d0 = static_cast<gpio_num_t>(board::pin::kSdD0);
        esp_vfs_fat_mount_config_t config = {};
        config.format_if_mount_failed = false;
        config.max_files = 2;
        mounted_ = esp_vfs_fat_sdmmc_mount(kMount, &host, &slot, &config, &card_) == ESP_OK;
        release_lines();
        if (!mounted_) return false;
        mkdir(kFolder, 0775);  // すでにあれば失敗するが、続けてよい
        return true;
    }

    void unmount() {
        close_segment();
        if (mounted_) esp_vfs_fat_sdcard_unmount(kMount, card_);
        mounted_ = false;
        release_lines();
        set_power(false);
    }

    [[nodiscard]] bool open_segment() {
        close_segment();
        Range range;
        if (!find_segments(range)) return false;
        segment_ = range.last + 1;
        char path[32];
        path_of(segment_, path);
        struct stat existing;
        if (stat(path, &existing) == 0 || errno != ENOENT) return false;
        // 空きが足りないと分かっていれば、先に1つ消す。下の関数は、空きが無いと分かるまでFAT全体を読む。
        std::uint64_t total = 0, free_bytes = 0;
        if (esp_vfs_fat_info(kMount, &total, &free_bytes) != ESP_OK) return false;
        if (free_bytes < kSegmentBytes && !remove_oldest(range)) return false;
        // それでも続いた場所が取れなければ、古いものから消して空ける。
        bool created = false;
        for (int i = 0; i < kMaxDeletes && !created; ++i) {
            created =
                esp_vfs_fat_create_contiguous_file(kMount, path, kSegmentBytes, true) == ESP_OK;
            if (created) break;
            const bool no_space = errno == EACCES;  // FatFsのFR_DENIED
            unlink(path);                           // 作りかけ。無ければ失敗するが、困らない
            // 空きが無いとき以外（カードの異常など）は、記録を消さない。
            if (!no_space || !remove_oldest(range)) return false;
        }
        if (!created) return false;
        file_ = open(path, O_WRONLY);
        written_ = 0;
        return file_ >= 0;
    }

    bool full() const { return file_ < 0 || written_ == kSegmentPages; }
    std::uint32_t segment() const { return segment_; }
    std::size_t room() const { return kSegmentPages - written_; }

    [[nodiscard]] bool write_pages(std::span<const logfmt::Page> pages) {
        const auto size = static_cast<ssize_t>(pages.size_bytes());
        if (write(file_, pages.data(), pages.size_bytes()) != size) return false;
        written_ += pages.size();
        return true;
    }

  private:
    // 番号のいちばん小さい記録を消し、rangeを読み直す。
    [[nodiscard]] static bool remove_oldest(Range& range) {
        if (range.first == 0) return false;
        const core::TimeUs uptime = esp_timer_get_time();
        if (uptime < kDeleteAfterUs) {
            vTaskDelay(pdMS_TO_TICKS((kDeleteAfterUs - uptime) / 1000));
        }
        char oldest[32];
        path_of(range.first, oldest);
        return unlink(oldest) == 0 && find_segments(range);
    }

    void close_segment() {
        if (file_ < 0) return;
        close(file_);
        file_ = -1;
        if (written_ > 0) return;
        // 1ページも書けなかった。残すと、やり直すたびに前の記録を押し出す。
        char path[32];
        path_of(segment_, path);
        unlink(path);  // 失敗しても、0ページのファイルが残るだけ
    }

    sdmmc_card_t* card_ = nullptr;
    bool mounted_ = false;
    int file_ = -1;
    std::uint32_t segment_ = 0;
    std::size_t written_ = 0;
};

// たまっているページを書く。失敗したら、そのページを残してfalseを返す。
[[nodiscard]] bool drain(Card& card) {
    for (std::size_t i = 0; i < LogSink::kPages; ++i) {
        const auto ready = sink->front();
        if (ready.empty()) return true;
        if (card.full()) {
            if (!card.open_segment()) return false;
            current_segment = card.segment();
        }
        const auto pages = ready.first(std::min<std::size_t>({ready.size(), card.room(), 32}));
        for (logfmt::Page& page : pages) logfmt::seal(page, card.segment());
        const core::TimeUs started = esp_timer_get_time();
        if (!card.write_pages(pages)) return false;
        const auto took = static_cast<std::uint32_t>(esp_timer_get_time() - started);
        if (took > write_max_us) write_max_us = took;
        sink->pop(pages.size());
        pages_written += pages.size();
        written_at = esp_timer_get_time();
    }
    return true;  // 書く間にも増えている。残りは次の周期で書く
}

void run(void*) {
    static Card card;
    bool mounted = false;
    std::uint32_t boot_written_to = 0;
    while (true) {
        if (!mounted) {
            mounted = card.mount();
            boot_written_to = 0;
        }
        if (!mounted) {
            card.unmount();
            state = SdState::kNoCard;
            vTaskDelay(pdMS_TO_TICKS(kRetryMs));
            continue;
        }
        // 満杯で捨てられたら、次の周期でもう一度試す。
        if (current_segment != 0 && boot_written_to != current_segment &&
            sink->put(logfmt::Type::kBoot, esp_timer_get_time(), boot)) {
            boot_written_to = current_segment;
        }
        sink->flush();
        if (drain(card)) {
            state = SdState::kRecording;
            vTaskDelay(pdMS_TO_TICKS(kPeriodMs));
            continue;
        }
        ++errors;
        state = SdState::kError;
        card.unmount();
        mounted = false;
        vTaskDelay(pdMS_TO_TICKS(kRetryMs));
    }
}

}  // namespace

void sd_log_start(LogSink& log, const logfmt::Boot& information) {
    sink = &log;
    boot = information;
    xTaskCreateStaticPinnedToCore(run, "sd_log", kStackBytes, nullptr, kPriority, task_stack,
                                  &task_control, kCore);
}

SdStatus sd_log_status() {
    return {state, current_segment, pages_written, write_max_us, errors, written_at};
}

}  // namespace measurement
