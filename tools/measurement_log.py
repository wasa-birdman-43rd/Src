#!/usr/bin/env python3
"""計測基板のmicroSDの記録を、CSVに変換する。

使い方: python3 tools/measurement_log.py <WASAフォルダか.BINファイル> <出力フォルダ>

起動ごとにフォルダを分け、種類ごとに1つのCSVを作る。時刻は、起動してからの秒。
電源が切れて途中で終わった記録も読める。形式の正本は
firmware/measurement/src/logic/log_format.hpp。
"""

import csv
import struct
import sys
import zlib
from pathlib import Path

PAGE_SIZE = 512
HEADER = struct.Struct("<IHHIIIIq")
RECORD = struct.Struct("<BBi")
MAGIC = 0x474C4D57
VERSIONS = (1, 2)  # 1には、CANの記録が無い

BOOT, IMU, DIFF_PRESSURE, PRESSURE, ALTITUDE, PULSES, POWER, HEALTH, CAN, CAN_COUNT = range(1, 11)
SENSOR_TIME_S = 39.0625e-6

# CANのIDと中身。正本は firmware/common/protocol/can_messages.hpp で、変えたらここも直す。
CAN_VERSION = 1
CAN_POWER = {
    0x221: "cockpit_batt",
    0x223: "cockpit_vdd",
    0x224: "cockpit_buck",
    0x241: "tail_batt",
    0x243: "tail_vdd",
    0x244: "tail_buck",
    0x246: "tail_rudder",
    0x247: "tail_elevator",
}
CAN_STEERING = {0x020: "stick", 0x021: "trim", 0x245: "tail_trim"}

COLUMNS = {
    "imu": ["time_s", "sensor_time", "ax_g", "ay_g", "az_g", "gx_dps", "gy_dps", "gz_dps"],
    "diff_pressure": ["time_s", "pa", "celsius"],
    "pressure": ["time_s", "pa", "celsius"],
    "altitude": ["time_s", "cm"],
    "pulses": ["time_s", "channel", "ticks_s"],
    "power": ["time_s"] + [f"{n}_{u}" for n in ("batt", "v5", "v3") for u in ("v", "shunt_mv")],
    "health": ["time_s"]
    + [f"{s}_{k}" for s in ("imu", "dp", "p") for k in ("samples", "errors", "restarts")]
    + ["imu_lost", "alt_samples", "pulses_dropped", "write_max_us", "write_errors", "free_heap"],
    "can_power": ["time_s", "place", "v", "a", "sequence"],
    # bit0とbit1は、stickではラダーとエレベーターの有効、tail_trimでは、Cockpitから受けた値か、
    # 発進時の値か。どれも0の値は、使われていない。trimでは使わない。
    "can_steering": ["time_s", "message", "rudder_percent", "elevator_percent", "sequence"]
    + ["bit0", "bit1"],
    "can_other": ["time_s", "id", "data"],
    "can_count": ["time_s", "received", "lost"],
}


def read_pages(path):
    """正しいページを順に返す。前に消したファイルの残りと、壊れたページは除く。"""
    segment = int(path.stem)
    with path.open("rb") as file:
        while len(data := file.read(PAGE_SIZE)) == PAGE_SIZE:
            header = HEADER.unpack_from(data)
            if header[0] != MAGIC or header[4] != segment:
                continue
            if zlib.crc32(data[:-4]) != struct.unpack_from("<I", data, PAGE_SIZE - 4)[0]:
                continue
            if header[1] not in VERSIONS:
                raise ValueError(f"{path.name}: 形式の版 {header[1]} は読めない")
            yield header, data[HEADER.size : HEADER.size + header[2]]


def read_records(base, data):
    """ページの中の (種類, 時刻 [s], 中身) を返す。"""
    at = 0
    while at < len(data):
        kind, size, delta = RECORD.unpack_from(data, at)
        at += RECORD.size
        yield kind, (base + delta) / 1e6, data[at : at + size]
        at += size


class Boot:
    """1回の起動の記録。"""

    def __init__(self, folder):
        self.folder = folder
        self.folder.mkdir(parents=True, exist_ok=True)
        self.version = None
        self.capture_hz = None
        self.pages = self.gaps = self.dropped = 0
        self.next_page = None
        self.waiting = []  # 捕捉の周波数が分かる前の回転数
        self.files, self.writers = {}, {}

    def row(self, name, values):
        if name not in self.writers:
            file = (self.folder / f"{name}.csv").open("w", newline="", encoding="utf-8")
            self.files[name], self.writers[name] = file, csv.writer(file)
            self.writers[name].writerow(COLUMNS[name])
        self.writers[name].writerow(values)

    def add_page(self, header, data):
        _, _, _, _, _, page, dropped, base = header
        if self.next_page is not None and page < self.next_page:
            return  # 書込みに失敗した後に書き直した分。前のファイルにもある
        if self.next_page is not None and page != self.next_page:
            self.gaps += 1
        self.next_page = page + 1
        self.pages += 1
        self.dropped = dropped
        for kind, time_s, payload in read_records(base, data):
            self.add_record(kind, round(time_s, 6), payload)

    def add_record(self, kind, t, data):
        if kind == BOOT:
            self.capture_hz, _, version = struct.unpack("<II32s", data)
            self.version = version.split(b"\0")[0].decode()
            self.write_waiting()
        elif kind == IMU:
            frames = list(struct.iter_unpack("<6hH", data))
            for frame in frames:
                if frame[0] == 0x7F01 or frame[3] == 0x7F02:
                    continue
                # 読み出した時刻から、センサーの時刻の差だけ戻す。
                age = ((frames[-1][6] - frame[6]) & 0xFFFF) * SENSOR_TIME_S
                acc = [round(v / 8190, 5) for v in frame[:3]]
                gyr = [round(v / 131.072, 4) for v in frame[3:6]]
                self.row("imu", [round(t - age, 6), frame[6], *acc, *gyr])
        elif kind == DIFF_PRESSURE:
            pressure, celsius, scale = struct.unpack("<3h", data)
            self.row("diff_pressure", [t, round(pressure / scale, 4), celsius / 200])
        elif kind == PRESSURE:
            pressure, celsius = struct.unpack("<Ii", data)
            self.row("pressure", [t, pressure / 64, round(celsius / 65536, 4)])
        elif kind == ALTITUDE:
            self.row("altitude", [t, *struct.unpack("<H", data)])
        elif kind == PULSES:
            self.waiting += [(t, data[0], ticks) for (ticks,) in struct.iter_unpack("<I", data[1:])]
            if self.capture_hz:
                self.write_waiting()
        elif kind == POWER:
            values = struct.unpack("<hHhHhHH", data)
            row = []
            for i in range(3):
                shunt, bus = values[i * 2 : i * 2 + 2]
                valid = values[6] >> i & 1
                row += [round(bus * 1.25e-3, 5), round(shunt * 2.5e-3, 5)] if valid else ["", ""]
            self.row("power", [t, *row])
        elif kind == HEALTH:
            self.row("health", [t, *struct.unpack("<" + "IHH" * 3 + "6I", data)])
        elif kind == CAN:
            self.add_can(t, *struct.unpack_from("<H", data), data[2:])
        elif kind == CAN_COUNT:
            self.row("can_count", [t, *struct.unpack("<2I", data)])

    def add_can(self, t, can_id, data):
        flags = struct.unpack_from("<H", data, 6)[0] if len(data) == 8 else 0
        if flags >> 12 == CAN_VERSION:
            bits = [flags & 1, flags >> 1 & 1]
            if can_id in CAN_POWER:
                millivolts, milliamps, sequence = struct.unpack_from("<HhH", data)
                values = [millivolts / 1000, milliamps / 1000] if bits[0] else ["", ""]
                self.row("can_power", [t, CAN_POWER[can_id], *values, sequence])
                return
            rudder, elevator, sequence = struct.unpack_from("<hhH", data)
            if can_id in CAN_STEERING and max(abs(rudder), abs(elevator)) <= 10000:
                values = [rudder / 100, elevator / 100]
                self.row("can_steering", [t, CAN_STEERING[can_id], *values, sequence, *bits])
                return
        self.row("can_other", [t, f"0x{can_id:03X}", data.hex(" ")])

    def write_waiting(self):
        for t, channel, ticks in self.waiting:
            seconds = round(ticks / self.capture_hz, 9) if self.capture_hz else ""
            self.row("pulses", [t, channel, seconds])
        self.waiting = []

    def close(self):
        self.write_waiting()
        for file in self.files.values():
            file.close()


def convert(source, out):
    """変換して、{起動の番号: Boot} を返す。"""
    paths = [source] if source.is_file() else source.iterdir()
    paths = [p for p in paths if p.suffix.upper() == ".BIN" and p.stem.isdigit()]
    boots = {}
    for path in sorted(paths, key=lambda p: int(p.stem)):
        for header, data in read_pages(path):
            boot_id = header[3]
            if boot_id not in boots:
                boots[boot_id] = Boot(out / f"{int(path.stem):08d}_{boot_id:08x}")
            boots[boot_id].add_page(header, data)
    for boot in boots.values():
        boot.close()
    return boots


def main():
    if len(sys.argv) != 3:
        print(__doc__)
        return 2
    boots = convert(Path(sys.argv[1]), Path(sys.argv[2]))
    for boot in boots.values():
        print(
            f"{boot.folder.name}: 版 {boot.version or '不明'}、{boot.pages}ページ、"
            f"途切れ {boot.gaps}か所、捨てたレコード {boot.dropped}"
        )
    if not boots:
        print("読める記録が無い")
    return 0 if boots else 1


if __name__ == "__main__":
    sys.exit(main())
