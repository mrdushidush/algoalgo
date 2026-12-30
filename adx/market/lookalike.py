"""Whether two token names read the same: "USDC", "USDС" (its last letter
Cyrillic), "ＵＳＤＣ", "U$DC" and "USDC🚀" do.

Anyone can name a token anything, so a name is compared by what a person
sees: its `skeletons`, after Unicode's own method (UTS #39), with case,
accents, invisible characters, punctuation and pictures left out.
"""

import unicodedata
from functools import lru_cache

from adx.market.confusables import CONFUSABLES

# Money signs that stand for a letter. "$" and the like are also written
# before a ticker ("$USDC"), so names are read both with and without them.
SIGNS = str.maketrans({"$": "s", "€": "e", "¢": "c", "£": "l", "₳": "a", "₿": "b", "₮": "t",
                       "@": "a", "|": "l", "!": "l"})
_LETTERS = {ord(ch): to for to, chars in CONFUSABLES.items() for ch in chars}
# ASCII characters that pass for one another.
_SAME = str.maketrans({"0": "o", "1": "l", "i": "l", "m": "rn"})


def _skeleton(s: str) -> str:
    s = unicodedata.normalize("NFKD", s).casefold()
    s = unicodedata.normalize("NFKD", s.translate(_LETTERS)).casefold()
    return "".join(ch for ch in s if ch.isascii() and ch.isalnum()).translate(_SAME)


@lru_cache(maxsize=1 << 13)     # every coin page asks for all the listed names
def skeletons(name: str | None) -> frozenset[str]:
    """What the name reads as (two readings if it holds a money sign); empty
    for a name with nothing in it that reads as a letter or a digit."""
    name = name or ""
    return frozenset(k for k in (_skeleton(name), _skeleton(name.translate(SIGNS))) if k)
