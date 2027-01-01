// 設定用のNVSの区画（cfg_a、cfg_b）を読み書きする。settings/store.hpp に渡して使う。
#pragma once

#include <cstddef>

#include "esp_mac.h"
#include "nvs_flash.h"
#include "settings/store.hpp"

namespace platform {

class SettingsNvs {
  public:
    // 大きさが違うときも、読めなかったとみなす。
    [[nodiscard]] bool read(int slot, void* data, std::size_t size) {
        if (nvs_flash_init_partition(kPartition[slot]) != ESP_OK) return false;
        nvs_handle_t handle = 0;
        if (nvs_open_from_partition(kPartition[slot], kName, NVS_READONLY, &handle) != ESP_OK) {
            return false;
        }
        std::size_t stored = size;
        const bool ok = nvs_get_blob(handle, kName, data, &stored) == ESP_OK && stored == size;
        nvs_close(handle);
        return ok;
    }

    // 保存し直すときにだけ呼ぶ。壊れて初期化できない区画は、ここで消去する（2026-12-31決定）。
    [[nodiscard]] bool write(int slot, const void* data, std::size_t size) {
        if (nvs_flash_init_partition(kPartition[slot]) != ESP_OK &&
            (nvs_flash_erase_partition(kPartition[slot]) != ESP_OK ||
             nvs_flash_init_partition(kPartition[slot]) != ESP_OK)) {
            return false;
        }
        nvs_handle_t handle = 0;
        if (nvs_open_from_partition(kPartition[slot], kName, NVS_READWRITE, &handle) != ESP_OK) {
            return false;
        }
        const bool ok =
            nvs_set_blob(handle, kName, data, size) == ESP_OK && nvs_commit(handle) == ESP_OK;
        nvs_close(handle);
        // 次の読み戻しを、起動時と同じくフラッシュから行わせる。
        return nvs_flash_deinit_partition(kPartition[slot]) == ESP_OK && ok;
    }

  private:
    static constexpr const char* kPartition[settings::kSlotCount] = {"cfg_a", "cfg_b"};
    static constexpr char kName[] = "settings";
};

// この基板の設定の持ち主。MACを読めなければ0のままにして、どの設定とも一致させない。
inline settings::Owner this_board(settings::Board board, std::uint16_t version) {
    settings::Owner owner{board, version, {}};
    if (esp_efuse_mac_get_default(owner.mac.data()) != ESP_OK) owner.mac = {};
    return owner;
}

}  // namespace platform
