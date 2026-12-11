"""Request checks in the API that need no server."""

import pytest
from fastapi import HTTPException

from adx.api.app import interval_seconds


def test_interval_takes_names_and_known_seconds_only():
    assert interval_seconds("5m") == 300
    assert interval_seconds("3600") == 3600
    for bad in ("²", "٣٠٠", "7", "", "1w"):   # superscript and Arabic-Indic digits pass isdigit()
        with pytest.raises(HTTPException):
            interval_seconds(bad)


def test_donation_address_must_be_valid():
    from algosdk import account

    from adx.api.app import donation_address

    _, addr = account.generate_account()
    assert donation_address(addr) == addr
    # The checksum catches it. (Not in the last character: its low 2 bits
    # are padding, so A<->B there can decode to the same bytes.)
    typo = addr[:20] + ("A" if addr[20] != "A" else "B") + addr[21:]
    assert donation_address(typo) == ""
    assert donation_address(addr.lower()) == ""
    assert donation_address("") == ""


def test_asset_text_and_logos_are_cleaned_for_the_page():
    from adx.market.assets import Asset

    fake = Asset(4242, "US​DC", "Claim‮ airdrop\u0000: x.xyz\n" + "y" * 200, 6,
                 logo="http://asa-list.tinyman.org/a.png")
    pub = fake.public()
    assert pub["ticker"] == "USDC" and pub["name"].startswith("Claim airdrop: x.xyz y")
    assert len(pub["name"]) == 64 and pub["logo"] is None          # not https
    assert Asset(1, "​", "", 0).public()["ticker"] == "#1"     # nothing left to show
    for url, ok in (("https://asa-list.tinyman.org/assets/1/icon.png", True),
                    ("https://algorand-wallet-mainnet.b-cdn.net/media/x.png", True),
                    ("https://evil.example/x.png", False),
                    ("https://asa-list.tinyman.org.evil.example/x.png", False),
                    ("javascript:alert(1)", False)):
        assert (Asset(1, "A", "A", 0, logo=url).public()["logo"] == url) is ok


def test_a_stored_swap_as_the_coin_page_shows_it():
    from datetime import UTC, datetime
    from decimal import Decimal

    from adx.api.app import swap_row
    from adx.market.assets import Asset

    assets = {7: Asset(7, "GOLD", "Gold", 2), 0: Asset(0, "ALGO", "Algo", 6)}
    row = {"ts": datetime(2026, 12, 6, 12, tzinfo=UTC), "round": 5, "txn_offset": 99, "grp": "G",
           "protocol_id": 2, "pool": "P", "trader": "T", "via_app": None,
           "asset_in": 0, "amount_in": Decimal(2_500_000), "asset_out": 7, "amount_out": Decimal(150),
           "usd": 0.3333}
    bought = swap_row(assets, lambda t: t == "T", 7, row)
    assert (bought["side"], bought["amount"], bought["other"], bought["venue"]) == ("buy", 1.5, [0, 2.5], "Tinyman")
    assert (bought["usd"], bought["bot"], bought["ts"], bought["id"]) == (0.33, True, 1796558400, 99)
    # The same swap from ALGO's page is a sale of ALGO; unknown decimals count as 0.
    sold = swap_row({}, lambda t: False, 0, row)
    assert (sold["side"], sold["amount"], sold["other"]) == ("sell", 2_500_000, [7, 150])
