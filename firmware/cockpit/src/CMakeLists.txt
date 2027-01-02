idf_component_register(
    SRCS "main.cpp" "logic/input_monitor.cpp" "logic/steering.cpp" "logic/trim.cpp"
    INCLUDE_DIRS "." "../../common"
    PRIV_REQUIRES esp_driver_gpio esp_driver_spi esp_driver_twai esp_app_format esp_timer nvs_flash
)
