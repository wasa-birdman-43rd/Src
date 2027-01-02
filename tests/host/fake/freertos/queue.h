// PC上のテスト用の代用品。長さの決まった待ち箱。
#pragma once

#include <cstddef>
#include <cstdint>
#include <cstring>

#include "freertos/FreeRTOS.h"

struct StaticQueue_t {
    std::uint8_t* storage;
    std::size_t depth, item, first, count;
};
using QueueHandle_t = StaticQueue_t*;

inline QueueHandle_t xQueueCreateStatic(std::size_t depth, std::size_t item, std::uint8_t* storage,
                                        StaticQueue_t* queue) {
    *queue = {storage, depth, item, 0, 0};
    return queue;
}

inline BaseType_t xQueueSendFromISR(QueueHandle_t q, const void* item, BaseType_t*) {
    if (q->count == q->depth) return pdFALSE;
    std::memcpy(q->storage + (q->first + q->count++) % q->depth * q->item, item, q->item);
    return pdTRUE;
}

inline BaseType_t xQueueReceive(QueueHandle_t q, void* item, int) {
    if (q->count == 0) return pdFALSE;
    std::memcpy(item, q->storage + q->first * q->item, q->item);
    q->first = (q->first + 1) % q->depth;
    --q->count;
    return pdTRUE;
}
