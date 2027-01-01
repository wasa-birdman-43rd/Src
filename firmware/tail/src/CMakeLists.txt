idf_component_register(
    SRCS "main.cpp" "logic/steering.cpp"
    INCLUDE_DIRS "." "../../common"
    PRIV_REQUIRES esp_driver_gpio esp_app_format nvs_flash
)
