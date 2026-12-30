"""Characters that read as ASCII letters or digits: {what they read as:
the characters}. Written by scripts/make_confusables.py; don't edit.

From Unicode's confusables.txt, version 18.0.0 (UTS #39, Unicode Security
Mechanisms). Copyright © 1991-2026 Unicode, Inc. Used under the Unicode
License v3: https://www.unicode.org/license.txt
"""

CONFUSABLES = {
    "10": "\u23e8",
    "2": "\u01a8\u01bb\u03e9\u10f7\u14bf\u1616\u1d24\u2d27\ua645\ua6ef\ua75b",
    "3": "\u021d\u025c\u0292\u0437\u0499\u04e1\u0969\u0ae9\u10d5\u10f3\u1702\u1d08\u2c9d\u2cc5"
         "\u2ccd\ua76b\ua8f6\U000118ca\U00016f3b\U0001d206",
    "4": "\u13ce\U000118cf\U00016e82",
    "5": "\U000118db",
    "6": "\u0431\u13ee\u2cd3\u2cdd\ua543\U000118d5",
    "7": "\u172a\U000104fa\U000118c6\U00016e8a\U0001d212",
    "8": "\u0223\u09ea\u0a6a\ua589\U0001031a\U000169fe\U0001e8cb",
    "9": "\u09ed\u0a67\u0b68\u0d6d\u2ccb\ua76f\U000118cc\U000118d6\U000169c1\U0001e2f2",
    "a": "\u0251\u03b1\u0430\u13aa\u15c5\u1d00\u2376\u237a\ua4ee\uab64\U000102a0\U00016f40",
    "aa": "\ua733",
    "ae": "\u00e6\u04d5",
    "ao": "\ua735",
    "ar": "\U0001f707",
    "au": "\ua737",
    "av": "\ua739\ua73b",
    "ay": "\ua73d",
    "b": "\u0180\u0183\u0185\u0253\u0299\u03b2\u0432\u044c\u0463\u048d\u07d5\u13cf\u13f4\u1472"
         "\u1473\u15af\u15f7\u2c83\ua4d0\ua557\ua7b5\U00010282\U000102a1\U00010301\U0001031c"
         "\U0001d207",
    "bi": "\u044b",
    "c": "\u00a2\u023c\u0441\u04ab\u1004\u105a\u13df\u1d04\u20a1\u2ca5\ua4da\U000102a2\U00010302"
         "\U0001043d\U0001051b\U000118e9\U000118f2\U0001d134\U0001f16e\U0001f74c",
    "cc": "\U0001f16d",
    "co": "\uab43\uab44",
    "d": "\u00f0\u0111\u018c\u0256\u0257\u0501\u13a0\u13e7\u146f\u15de\u15ea\u1d05\u20ab\ua4d2"
         "\ua4d3\U0001018b",
    "d3": "\u02a4",
    "dz": "\u02a3",
    "e": "\u0247\u03b5\u0435\u04bd\u04bf\u13ac\u1d07\u212e\u22ff\u2d39\ua4f0\ua5cb\uab32"
         "\U00010286\U000118ce",
    "f": "\u0192\u0284\u03dd\u0584\u07d3\u15b4\u1d6e\u1e9d\u20bd\u2cc1\u2ce8\ua4dd\ua730\ua799"
         "\uab35\U0001017e\U000101a0\U00010287\U000102a5\U00010525\U000118c2\U0001d213",
    "fn": "\u02a9",
    "g": "\u018d\u01e5\u0260\u0261\u0262\u050d\u0581\u13c0\u13f3\u1d83\ua4d6",
    "h": "\u0127\u0266\u029c\u043d\u045b\u04a3\u04bb\u04c8\u04ca\u0570\u13bb\u13c2\u13f2\u157c"
         "\u2c68\u2c8f\u2d19\ua4e7\ua695\U000102cf\U000104f5",
    "i": "\u0131\u0268\u0269\u026a\u03b9\u0456\u0582\u13a5\u1d7b\u1d7c\u2373\u2378\u2c93\ua647"
         "\U000118c3",
    "j": "\u0237\u0249\u025f\u029d\u03f3\u0458\u0575\u13ab\u148d\u1d0a\ua4d9",
    "k": "\u0199\u03ba\u043a\u049b\u049f\u13e6\u16d5\u1d0b\u20ad\u2c6a\u2c95\ua4d7\ua741"
         "\U00010518",
    "l": "\u0142\u019a\u01c0\u026b\u026d\u029f\u04cf\u05d5\u05df\u0627\u0661\u0673\u06f1\u07ca"
         "\u13de\u14aa\u16c1\u16c5\u16d0\u21bf\u2223\u23fd\u2502\u2503\u2cd1\u2d4a\u2d4f\ua4e1"
         "\ua4f2\ua56f\ua781\ua7fe\ua830\U0001028a\U00010309\U00010320\U00010443\U0001050e"
         "\U00010526\U00010926\U00010c3e\U00010ce5\U00010cfa\U000118d2\U00016ae4\U00016d63"
         "\U00016f16\U00016f28\U0001d100\U0001d22a\U0001d377\U0001e141\U0001e8c7\U0001ed01",
    "l3": "\u026e",
    "ll": "\u01c1\u05f0\u1efb\u2225\U00010199",
    "lll": "\ua516",
    "lls": "\U00010198",
    "lo": "\u044e",
    "ls": "\u02aa",
    "lt": "\u20b6",
    "lz": "\u02ab",
    "m": "\u03bc\u03fb\u043c\u04ce\u13b7\u15f0\u16d6\u1d0d\u2c99\ua4df\U000102b0\U00010311"
         "\U00010c21",
    "mb": "\U0001f76b",
    "n": "\u014b\u019e\u0272\u0273\u0274\u03b7\u0572\u0578\u057c\u1260\u144e\u1d70\u2229\u22c2"
         "\u2c9b\ua4e0\ua4f5\U0001018e\U00010513\U00011abe\U00016ad1\U0001d245",
    "o": "\u00f8\u0275\u03b8\u03bf\u03c3\u03ed\u043e\u0473\u04e9\u0585\u05e1\u0629\u0647\u0665"
         "\u06be\u06c1\u06c3\u06d5\u06f5\u06ff\u07c0\u07cb\u0840\u0966\u09e6\u0a66\u0ae6\u0b20"
         "\u0b66\u0be6\u0c66\u0ce6\u0d20\u0d66\u0e50\u0ed0\u1010\u101d\u1040\u10d7\u10ff\u110b"
         "\u11bc\u12d0\u1340\u13a4\u13be\u13eb\u17e0\u1a32\u1a45\u1a80\u1a90\u1d0f\u1d11\u2205"
         "\u2296\u229d\u2300\u2365\u236c\u2c91\u2c9f\u2d31\u2d41\u2d54\u3007\ua4f3\ua6a2\ua74b"
         "\uab3d\uab3e\U00010292\U000102ab\U0001030f\U0001042c\U000104ea\U00010516\U0001051e"
         "\U0001092c\U00010c17\U00010d07\U00011116\U00011124\U000114d0\U000118c8\U000118d7"
         "\U000118e0\U0001699b\U00016ae9\U00016e80\U0001d21a\U0001e140\U0001e2f0\U0001f714",
    "oe": "\u0153\u0276",
    "oo": "\u1147\u11ee\u221e\ua699\ua74f",
    "oy": "\u0479",
    "p": "\u00fe\u01a5\u01bf\u03c1\u03f8\u0440\u13e2\u146d\u16a6\u1d18\u1d29\u1d7d\u2374\u2ca3"
         "\u2ccf\ua4d1\U00010295\U000104ec\U000169d6",
    "q": "\u02a0\u051b\u0563\u0566\u2d55",
    "qe": "\U0001f700",
    "r": "\u024d\u027c\u027d\u0280\u0433\u0493\u13a1\u13d2\u1587\u1d26\u1d72\u2c85\ua4e3\uab47"
         "\uab48\U000104dc\U00016a19\U00016f35\U0001d216",
    "rn": "\u0271\u0560\u1d6f\u20a5\uab51\U00011700\U000118e3",
    "s": "\u01bd\u0282\u0455\u057f\u0d1f\u10fd\u13d5\u13da\u1d74\u2d1d\ua4e2\ua576\ua731"
         "\U00010296\U00010448\U000118c1\U00016ad6\U00016f3a",
    "sss": "\U0001f75c",
    "t": "\u0167\u01ab\u01ad\u0288\u03c4\u0442\u04ad\u07e0\u13a2\u13bf\u1d1b\u1d75\u20ae\u22a4"
         "\u2361\u27d9\u2c66\u2ca7\u3112\u4e05\ua4d4\ua50b\ua68d\U00010297\U000102b1\U00010315"
         "\U00016f0a\U0001d373\U0001f768",
    "t3": "\ua729",
    "tf": "\ua777",
    "ts": "\u02a6",
    "u": "\u0289\u028b\u03c5\u045f\u057d\u1200\u13cc\u144c\u1d1c\u1d7e\u222a\u22c3\ua4f4\ua79f"
         "\uab4e\uab52\U000104f6\U000118d8\U00016f42",
    "ue": "\u1d6b",
    "uo": "\uab63",
    "v": "\u03bd\u0475\u05d8\u0667\u06f7\u13d9\u142f\u1d20\u2228\u22c1\u2d38\ua4e6\ua6df"
         "\U00010197\U0001051d\U00010c1f\U00011706\U000118c0\U00016f08\U0001d20d\U0001e145"
         "\U0001f708",
    "vb": "\U0001f76c",
    "w": "\u026f\u0448\u0461\u047d\u051d\u0561\u13b3\u13c7\u13d4\u15ef\u1d21\u20a9\u29e2\u2cbd"
         "\ua4ea\ua761\ua7fa\U000114c5\U0001170a\U0001170e\U0001170f\U000118e6\U000118ef"
         "\U0001d20c\U0001d222",
    "x": "\u00d7\u03c7\u0445\u04b3\u1541\u157d\u166d\u16b7\u1763\u1cf5\u2573\u292b\u292c\u2a2f"
         "\u2a30\u2cad\u2d5d\ua4eb\uab53\uab55\U00010196\U00010290\U000102b4\U00010317\U00010322"
         "\U00010527\U00010c13\U00010cc2\U00010cfc\U000118ec",
    "y": "\u00a5\u01b4\u024f\u0263\u028f\u03b3\u0443\u04af\u04b1\u07cc\u10e7\u13a9\u13b1\u13bd"
         "\u14a5\u1d8c\u1eff\u2ca9\u311a\u4e2b\ua4ec\ua6b2\uab5a\U000102b2\U0001050f\U00010c20"
         "\U000118c4\U000118dc\U00016f07\U00016f43",
    "z": "\u01b6\u0225\u0290\u03b6\u13c3\u1d22\u1d76\u2c6c\u2c8d\u2d2d\ua4dc\ua6c9\U000102f5"
         "\U00010507\U000118c9\U000118e5\U00011abc",
}
