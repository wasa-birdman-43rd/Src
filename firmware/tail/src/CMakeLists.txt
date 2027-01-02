idf_component_register(
    SRCS "main.cpp" "logic/maintenance.cpp" "logic/steering.cpp"
    INCLUDE_DIRS "." "../../common"
    PRIV_REQUIRES esp_driver_gpio esp_driver_twai esp_driver_uart esp_app_format esp_timer nvs_flash
)
