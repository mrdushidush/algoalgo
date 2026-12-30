"""Write adx/market/confusables.py from Unicode's list of look-alike
characters (UTS #39):

    curl -O https://www.unicode.org/Public/security/latest/confusables.txt
    python scripts/make_confusables.py confusables.txt

Kept: single characters that read as ASCII letters or digits, and that
adx.market.lookalike doesn't already reach by itself (compatibility forms
such as full-width letters, accents, upper case).
"""

import re
import sys
import unicodedata
from collections import defaultdict
from pathlib import Path

OUT = Path(__file__).parent.parent / "adx" / "market" / "confusables.py"
# Small capitals: the list maps lower-case Cyrillic and Greek to some of
# these, not to the letter they are.
SMALL_CAPS = dict(zip("ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ", "abcdefghijklmnoprstuvwyz"))

HEADER = '''"""Characters that read as ASCII letters or digits: {{what they read as:
the characters}}. Written by scripts/make_confusables.py; don't edit.

From Unicode's confusables.txt, version {version} (UTS #39, Unicode Security
Mechanisms). Copyright © 1991-2026 Unicode, Inc. Used under the Unicode
License v3: https://www.unicode.org/license.txt
"""

CONFUSABLES = {{
'''


def read(path: str) -> tuple[str, dict[str, str]]:
    text = Path(path).read_text(encoding="utf-8-sig")
    version = re.search(r"^# Version: (\S+)", text, re.M)[1]
    table = {chr(int(src, 16)): "".join(chr(int(c, 16)) for c in dst.split())
             for src, dst in re.findall(r"^\s*([0-9A-F]+) ;\s*([0-9A-F ]+?) ;\s*MA", text, re.M)}
    return version, table


def main(path: str) -> None:
    version, table = read(path)

    def ascii_of(ch: str, depth: int = 0) -> str | None:
        """What one character reads as, through its other case if need be."""
        if ch.isascii():
            return ch.casefold() if ch.isalnum() else None
        if ch in SMALL_CAPS:
            return SMALL_CAPS[ch]
        if depth > 4:
            return None
        for form in (ch, ch.upper(), ch.lower()):
            to = table.get(form)
            if not to or to == ch:
                continue
            parts = [ascii_of(c, depth + 1) for c in unicodedata.normalize("NFKD", to)
                     if not unicodedata.category(c).startswith("M")]
            if parts and None not in parts:
                return "".join(parts)
        return None

    out = defaultdict(list)
    for cp in range(0x80, 0x20000):
        ch = chr(cp)
        if unicodedata.category(ch)[0] not in "LNS":
            continue
        if unicodedata.normalize("NFKD", ch).casefold() != ch:
            continue        # reached through its folded form
        to = ascii_of(ch)
        if to is not None:
            out[to].append(ch)

    lines = []
    for to in sorted(out):
        line = f'    "{to}": "'
        for ch in out[to]:
            esc = f"\\u{ord(ch):04x}" if ord(ch) < 0x10000 else f"\\U{ord(ch):08x}"
            if len(line) + len(esc) > 96:
                lines.append(line + '"')
                line = " " * (8 + len(to)) + '"'
            line += esc
        lines.append(line + '",')
    OUT.write_text(HEADER.format(version=version) + "\n".join(lines) + "\n}\n",
                   encoding="utf-8", newline="\n")
    print(f"{OUT}: {sum(map(len, out.values()))} characters")


if __name__ == "__main__":
    main(sys.argv[1])
