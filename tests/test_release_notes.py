#!/usr/bin/env python3
"""リリースの説明に入れる変更点の取り出しと、CHANGELOG.md の見出しを確かめる。"""

import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tools"))
from release_notes import CHANGELOG, release_notes  # noqa: E402

TEXT = """# リリースノート

- 書き方

## 未リリース

- 新しい変更

## v0.3.01（2027-03-02）

- 似た番号

## v0.3.0-rc.1（2027-02-01）

- 試しの版

## v0.2.0（2027-01-02）

### 小見出し

- 前の変更

## v0.1.0
"""


class ReleaseNotesTest(unittest.TestCase):
    def test_choose(self):
        for tag, expected in {
            "v0.2.0": "### 小見出し\n\n- 前の変更",
            "v0.3.0-rc.1": "- 試しの版",
            "v0.3.0": "- 新しい変更",  # 似た番号の見出しを使わない
        }.items():
            with self.subTest(tag):
                self.assertEqual(release_notes(TEXT, tag, ["v0.1.0", "v0.2.0"]), expected)

    def test_stop(self):
        for what, text, tag, published, message in (
            ("その版が空", TEXT, "v0.1.0", [], "「v0.1.0」が空"),
            ("未リリースが空", TEXT.replace("- 新しい変更", ""), "v0.4.0", [], "「未リリース」が空"),
            ("小見出しだけ", TEXT.replace("- 新しい変更", "### 小見出し"), "v0.4.0", [], "「未リリース」が空"),
            ("何も無い", "", "v0.4.0", [], "「未リリース」が空"),
            ("見出しの変え忘れ", TEXT, "v0.4.0", ["v0.2.0", "v0.3.0"], "公開済みの v0.3.0"),
        ):
            with self.subTest(what), self.assertRaisesRegex(SystemExit, message):
                release_notes(text, tag, published)

    def test_changelog(self):
        text = CHANGELOG.read_text(encoding="utf-8")
        first, *versions = re.findall(r"^##[^#].*$", text, flags=re.MULTILINE)
        self.assertEqual(first, "## 未リリース")
        for heading in versions:
            self.assertRegex(heading, r"^## v\d+\.\d+\.\d+（\d{4}-\d\d-\d\d）$")
            self.assertTrue(release_notes(text, heading[3:].split("（")[0]))


if __name__ == "__main__":
    unittest.main()
