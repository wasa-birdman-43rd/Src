#!/usr/bin/env python3
"""pins.hpp のGPIO割当が、Docsの仕様書の表と一致するか調べる。

使い方: python3 tests/check_docs_pins.py <Docsをクローンした場所>
"""

import re
import sys
from pathlib import Path

PINS = Path(__file__).resolve().parents[1] / "firmware" / "common" / "board" / "pins.hpp"

# 仕様書の「信号名」欄（旧版は「機能」欄）の名前と、pins.hppの定数名の対応。
NAMES = {
    "BOOT": "kBoot",
    "CAN_TX": "kCanTx",
    "CAN_RX": "kCanRx",
    "CAN_STB": "kCanStb",
    "WDI": "kWdi",
    "I2C_SCL": "kI2cScl",
    "I2C_SDA": "kI2cSda",
    "USB_D-": "kUsbDm",
    "USB_D+": "kUsbDp",
    "TPS2116 ST": "kPowerMuxSt",
    "TPS2116_ST": "kPowerMuxSt",
    "ERROR LED": "kLedError",
    "ERROR LED（赤）": "kLedError",
    "STAT LED": "kLedStat",
    "STAT LED（緑）": "kLedStat",
    "TAIL_OK LED（緑）": "kLedTailOk",
    "デバッグ用UART TX": "kUart0Tx",
    "デバッグ用UART RX": "kUart0Rx",
    "SD_D3": "kSdD3",
    "SD_CLK": "kSdClk",
    "SD_CMD": "kSdCmd",
    "SD_D0": "kSdD0",
    "SD_PWR_EN": "kSdPowerEn",
    "SD_CD_N": "kSdCdN",
    "TRIM_UP": "kTrimUp",
    "TRIM_DOWN": "kTrimDown",
    "ADC_MISO": "kAdcMiso",
    "ADC_SCLK": "kAdcSclk",
    "ADC_MOSI": "kAdcMosi",
    "ADC_CS_N": "kAdcCsN",
    "ICS_TX": "kIcsTx",
    "ICS_EN": "kIcsEn",
    "ICS_RX": "kIcsRx",
    "RPM_PROP": "kRpmProp",
    "RPM_WIND": "kRpmWind",
    "LORA_RXD": "kLoraRx",
    "LORA_AUX": "kLoraAux",
    "LORA_TXD": "kLoraTx",
    "GNSS_TXD": "kGnssTx",
    "GNSS_RXD": "kGnssRx",
    "GNSS_PPS": "kGnssPps",
    "I2C_FLT_SDA": "kFlightSda",
    "I2C_FLT_SCL": "kFlightScl",
    "EXT_IO1": "kExtIo1",
    "EXT_IO2": "kExtIo2",
    "U0TXD": "kUart0Tx",
    "ALT_RXD": "kUart0Rx",
}

SPECS = {
    "Cockpit": "specifications/cockpit_control_board_spec.md",
    "Tail": "specifications/tail_control_board_spec.md",
    "計測": "specifications/measurement_board_spec.md",
}


def code_pins():
    text = PINS.read_text(encoding="utf-8")
    common, rest = text.split("#if defined(BOARD_COCKPIT)\n", 1)
    cockpit, rest = rest.split("#elif defined(BOARD_TAIL)", 1)
    tail, rest = rest.split("#elif defined(BOARD_MEASUREMENT)", 1)
    measurement = rest.split("#endif", 1)[0]

    def parse(part):
        return {name: int(gpio) for name, gpio in re.findall(r"X\((k\w+), (\d+)\)", part)}

    shared = parse(common)
    boards = {"Cockpit": cockpit, "Tail": tail, "計測": measurement}
    return {board: {**shared, **parse(part)} for board, part in boards.items()}


def split_row(line):
    return [cell.strip() for cell in line.strip().strip("|").split("|")]


def gpio_rows(lines):
    """「GPIO」と「信号名」（旧版は「機能」）の列を持つ最初の表から、(GPIO, 信号名) を順に返す。"""
    for i, line in enumerate(lines):
        header = split_row(line) if line.startswith("|") else []
        name = next((column for column in ("信号名", "機能") if column in header), None)
        if name is None or header[0] != "GPIO":
            continue
        for row in lines[i + 2 :]:
            if not row.startswith("|"):
                return
            cells = split_row(row)
            yield cells[0], cells[header.index(name)]
        return


def spec_pins(docs, name):
    """仕様書のGPIO表を {定数名: GPIO} にする。読めない行は問題として返す。"""
    pins, problems = {}, []
    for gpio, signal in gpio_rows((docs / name).read_text(encoding="utf-8").splitlines()):
        signal = signal.replace("−", "-")
        if signal == "予備":
            continue
        if signal == "UART0 TX / RX":
            tx, rx = gpio.split(" / ")
            pins.update(kUart0Tx=int(tx), kUart0Rx=int(rx))
        elif not gpio.isdigit():
            problems.append(f"{name} のGPIO表の「{gpio}」を番号として読めない")
        elif signal in NAMES:
            pins[NAMES[signal]] = int(gpio)
        else:
            problems.append(f"{name} のGPIO{gpio}「{signal}」に対応する定数名が未登録")
    if not pins:
        problems.append(f"{name} のGPIO表を読み取れない")
    return pins, problems


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    docs, code, failed = Path(sys.argv[1]), code_pins(), False
    for board, name in SPECS.items():
        spec, problems = spec_pins(docs, name)
        for pin in sorted(set(spec) | set(code[board])):
            if spec.get(pin) != code[board].get(pin):
                problems.append(f"{pin}: Docsは{spec.get(pin)}、pins.hppは{code[board].get(pin)}")
        print(f"{'FAIL' if problems else 'ok  '} {board}: {len(code[board])}ピン")
        for problem in problems:
            print(f"     {problem}")
        failed |= bool(problems)
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
