#!/usr/bin/env python3
"""pins.hpp のGPIO割当が、Docsの仕様書の表と一致するか調べる。

使い方: python3 tests/check_docs_pins.py <Docsをクローンした場所>
"""

import re
import sys
from pathlib import Path

PINS = Path(__file__).resolve().parents[1] / "firmware" / "common" / "board" / "pins.hpp"

# 仕様書の「機能」欄の名前と、pins.hppの定数名の対応。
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
}

SPECS = {
    "Cockpit": ("specifications/cockpit_control_board_spec.md", "## 5.2 GPIO割当", 2),
    "Tail": ("specifications/tail_control_board_spec.md", "## 13. GPIO割当", 1),
}


def code_pins():
    text = PINS.read_text(encoding="utf-8")
    common, rest = text.split("#if defined(BOARD_COCKPIT)", 1)
    cockpit, rest = rest.split("#elif defined(BOARD_TAIL)", 1)
    tail = rest.split("#else", 1)[0]

    def parse(part):
        return {name: int(gpio) for name, gpio in re.findall(r"X\((k\w+), (\d+)\)", part)}

    shared = parse(common)
    return {"Cockpit": {**shared, **parse(cockpit)}, "Tail": {**shared, **parse(tail)}}


def spec_pins(docs, name, start, column):
    """仕様書のGPIO表を {定数名: GPIO} にする。読めない行は問題として返す。"""
    pins, problems = {}, []
    lines = (docs / name).read_text(encoding="utf-8").splitlines()
    begin = next((i for i, line in enumerate(lines) if line.startswith(start)), None)
    if begin is None:
        return pins, [f"{name} に見出し「{start}」がない"]

    for line in lines[begin + 1 :]:
        if line.startswith("#"):
            break
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if not re.fullmatch(r"\d+( / \d+)?", cells[0]) or len(cells) <= column:
            continue
        function = cells[column].replace("−", "-")
        if function == "予備":
            continue
        if function == "UART0 TX / RX":
            tx, rx = cells[0].split(" / ")
            pins.update(kUart0Tx=int(tx), kUart0Rx=int(rx))
        elif function in NAMES:
            pins[NAMES[function]] = int(cells[0])
        else:
            problems.append(f"{name} のGPIO{cells[0]}「{function}」に対応する定数名が未登録")
    if not pins:
        problems.append(f"{name} のGPIO表を読み取れない")
    return pins, problems


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    docs, code, failed = Path(sys.argv[1]), code_pins(), False
    for board, (name, start, column) in SPECS.items():
        spec, problems = spec_pins(docs, name, start, column)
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
