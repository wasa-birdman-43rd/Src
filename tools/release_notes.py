#!/usr/bin/env python3
"""リリースの説明に入れる変更点を、CHANGELOG.md から取り出す。

使い方: python3 tools/release_notes.py <版> [公開済みのタグ ...]

その版の見出しが無ければ、「未リリース」の中身を使う。
公開済みのタグに見出しの無いものがあれば止まる。前の版の変更点が、もう一度入るため。
"""

import re
import sys
from pathlib import Path

CHANGELOG = Path(__file__).resolve().parents[1] / "CHANGELOG.md"
UNRELEASED = "未リリース"


def release_notes(text, tag, published=()):
    # 見出しの版は、空白か括弧の前まで。「## v0.2.0（2027-01-02）」なら v0.2.0
    parts = re.split(r"^## +([^\s（(]+).*$", text, flags=re.MULTILINE)
    sections = dict(zip(parts[1::2], parts[2::2]))
    for old in published:
        if old not in sections:
            raise SystemExit(
                f"CHANGELOG.md に、公開済みの {old} の見出しが無い。"
                f"「{UNRELEASED}」のうち {old} に入った変更を、「## {old}（日付）」の節にする"
            )
    name = tag if tag in sections else UNRELEASED
    notes = sections.get(name, "").strip()
    if not re.search(r"^[^#\s]", notes, flags=re.MULTILINE):  # 小見出しだけでも空とみなす
        raise SystemExit(f"CHANGELOG.md の「{name}」が空か、見出しが無い。変更点を書いてからやり直す")
    return notes


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    print(release_notes(CHANGELOG.read_text(encoding="utf-8"), sys.argv[1], sys.argv[2:]))
