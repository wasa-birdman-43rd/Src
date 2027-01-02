idf_component_register(
    SRCS "main.cpp" "logic/flight_sensors.cpp" "drivers/inputs.cpp" "drivers/sd_log.cpp"
    INCLUDE_DIRS "." "../../common"
    PRIV_REQUIRES esp_driver_gpio esp_driver_i2c esp_driver_mcpwm esp_driver_sdmmc esp_driver_twai
                  esp_driver_uart esp_app_format esp_timer fatfs nvs_flash sdmmc
)
