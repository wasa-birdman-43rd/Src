#!/usr/bin/env python3
"""tools/measurement_log.py の試験。記録は、ファームウェアと同じC++の処理で作る（g++が必要）。

使い方: python3 tests/test_measurement_log.py
"""

import csv
import os
import struct
import subprocess
import sys
import tempfile
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import measurement_log  # noqa: E402

SOURCES = [
    ROOT / "tests/host/test_measurement.cpp",
    ROOT / "firmware/measurement/src/logic/flight_sensors.cpp",
]
INCLUDES = [ROOT / "firmware/common", ROOT / "firmware/measurement/src"]


class MeasurementLog(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.directory = tempfile.TemporaryDirectory()
        work = Path(cls.directory.name)
        command = [os.environ.get("CXX", "g++"), "-std=gnu++20", *map(str, SOURCES)]
        command += [f"-I{path}" for path in INCLUDES] + ["-o", str(work / "make_log")]
        subprocess.run(command, check=True)
        subprocess.run([str(work / "make_log"), str(work / "log.bin")], check=True)
        cls.log = (work / "log.bin").read_bytes()

    @classmethod
    def tearDownClass(cls):
        cls.directory.cleanup()

    def convert(self, data, name="00000007.BIN"):
        """(Boot, {CSVの名前: 行}) を返す。"""
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "WASA"
            source.mkdir()
            (source / name).write_bytes(data)
            (source / "MEMO.TXT").write_text("関係のないファイル", encoding="utf-8")
            boots = measurement_log.convert(source, Path(directory) / "out")
            if not boots:
                return None, {}
            (boot,) = boots.values()
            rows = {}
            for path in boot.folder.glob("*.csv"):
                with path.open(newline="", encoding="utf-8") as file:
                    rows[path.stem] = list(csv.DictReader(file))
            return boot, rows

    def test_values(self):
        boot, rows = self.convert(self.log)
        self.assertEqual((boot.version, boot.gaps, boot.dropped), ("abc1234", 0, 0))
        self.assertEqual(boot.folder.name, "00000007_abcd1234")
        pressure = rows["diff_pressure"]
        self.assertEqual(len(pressure), 100)
        self.assertEqual([float(row["pa"]) for row in pressure], [-i for i in range(100)])
        self.assertEqual(float(pressure[99]["time_s"]), 1.0)
        self.assertEqual(float(pressure[0]["celsius"]), 25.0)

        first, last = rows["imu"]
        self.assertEqual((float(first["time_s"]), float(last["time_s"])), (1.995, 2.0))
        self.assertEqual((float(first["ax_g"]), float(last["ay_g"])), (1.0, -1.0))
        self.assertAlmostEqual(float(last["gz_dps"]), 100, places=2)

        a, b = rows["pulses"]
        self.assertEqual((a["channel"], float(b["ticks_s"]) - float(a["ticks_s"])), ("1", 1.0))

    def test_broken(self):
        middle = bytearray(self.log)
        middle[512 + 100] ^= 1
        boot, rows = self.convert(bytes(middle))
        self.assertEqual(boot.gaps, 1)  # 壊れたページだけを捨てる
        self.assertLess(len(rows["diff_pressure"]), 100)

        boot, _ = self.convert(self.log[: 512 * 2 + 100] + bytes(4096))
        self.assertEqual((boot.pages, boot.gaps), (2, 0))  # 途中で電源が切れた

        # 先に確保した場所に残っている、前のファイルのページは読まない。
        boot, _ = self.convert(self.log, "00000008.BIN")
        self.assertIsNone(boot)

    def test_rewritten(self):
        # 2ページ目までは書けたのに失敗になり、次のファイルに先頭から書き直した。
        segment_at = 12
        again = bytearray(self.log)
        for at in range(0, len(again), 512):
            struct.pack_into("<I", again, at + segment_at, 8)
            struct.pack_into("<I", again, at + 508, zlib.crc32(again[at : at + 508]))
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "WASA"
            source.mkdir()
            (source / "00000007.BIN").write_bytes(self.log[:1024] + bytes(4096))
            (source / "00000008.BIN").write_bytes(again)
            (boot,) = measurement_log.convert(source, Path(directory) / "out").values()
            with (boot.folder / "diff_pressure.csv").open(newline="", encoding="utf-8") as file:
                self.assertEqual(len(list(csv.DictReader(file))), 100)
            self.assertEqual((boot.pages, boot.gaps), (len(self.log) // 512, 0))

    def test_pulses_before_boot(self):
        with tempfile.TemporaryDirectory() as directory:
            boot = measurement_log.Boot(Path(directory))
            boot.add_record(measurement_log.PULSES, 0.5, b"\0" + struct.pack("<I", 40))
            boot.add_record(measurement_log.BOOT, 1.0, struct.pack("<II32s", 80, 1, b"v"))
            boot.close()
            self.assertIn("0.5,0,0.5", (Path(directory) / "pulses.csv").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
