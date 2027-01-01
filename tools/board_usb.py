#!/usr/bin/env python3
"""USBでつないだ基板に要求を1つ送り、応答を表示する。

使い方: python tools/board_usb.py ポート名 hello
        python tools/board_usb.py ポート名 status

pyserialが必要（pip install pyserial）。形式の正本は、Docsの maintenance_tool.md §11。
"""

import binascii
import sys
import time


def make_line(body):
    """CRCを付けて、送る1行にする。"""
    return f"${body}*{binascii.crc_hqx(body.encode('ascii'), 0xFFFF):04X}\n".encode("ascii")


def parse_reply(line, number):
    """その番号への応答なら (成否, {キー: 値}) を返す。ログや、CRCが合わない行ならNoneを返す。"""
    # 改行の無いログの切れ端が前に付くことがあるので、最後の $ から後ろを読む。
    _, dollar, text = line.decode("ascii", "ignore").strip().rpartition("$")
    body, star, crc = text.rpartition("*")
    if not dollar or not star or make_line(body).decode()[-5:-1] != crc.upper():
        return None
    answered, result, *pairs = body.split(" ")
    if answered != str(number):
        return None
    return result == "ok", dict(pair.split("=", 1) for pair in pairs)


def ask(port, command, timeout=2.0):
    """要求を送り、応答を待つ。timeout秒の間に届かなければ、TimeoutErrorを出す。"""
    number = time.time_ns() // 1_000_000 % 1_000_000  # 前の要求への応答と区別する
    port.timeout = 0.1
    # 前に送られて基板に残っている文字と混ざらないように、先に改行を送る。
    port.write(b"\n" + make_line(f"{number} {command}"))
    received = b""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        received += port.readline()
        if not received.endswith(b"\n"):
            continue
        reply = parse_reply(received, number)
        received = b""
        if reply:
            return reply
    raise TimeoutError("応答が無い")


def main():
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    import serial

    # DTRとRTSは両方とも有効のまま開く。片方だけを切り替えると、基板が再起動することがある。
    try:
        with serial.serial_for_url(sys.argv[1], baudrate=115200, write_timeout=2) as port:
            ok, values = ask(port, sys.argv[2])
    except (serial.SerialException, TimeoutError) as error:
        sys.exit(f"{sys.argv[1]} と通信できない: {error}")
    for key, value in values.items():
        print(f"{key}={value}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
