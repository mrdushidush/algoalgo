from adx.api.gate import ClientGate, SnapshotCache, TokenBuckets, TTLCache, ip_key


def test_gate_caps_per_ip_and_in_all():
    g = ClientGate(max_total=3, max_per_ip=2)
    assert g.admit("a") and g.admit("a")
    assert not g.admit("a")          # this IP is full
    assert g.admit("b")
    assert not g.admit("c")          # the feed is full
    assert len(g) == 3 and g.refused == 2
    g.release("a")
    assert g.admit("c")              # room again
    assert not g.admit("a")          # still full overall


def test_gate_release_is_safe_and_exact():
    g = ClientGate(max_total=10, max_per_ip=1)
    g.release("nobody")              # never admitted: no-op
    assert len(g) == 0
    assert g.admit("a")
    g.release("a")
    g.release("a")                   # twice: still not negative
    assert len(g) == 0
    assert g.admit("a")


def test_snapshot_built_once_a_round_or_when_stale():
    state = {"round": 1, "now": 0.0, "n": 0}

    def build():
        state["n"] += 1
        return {"round": state["round"], "n": state["n"]}

    c = SnapshotCache(build, lambda: state["round"], max_age=2.0, clock=lambda: state["now"])
    first = c.text()
    assert c.text() is first and c.builds == 1          # same round, fresh: cached
    state["now"] = 1.5
    assert c.text() is first and c.builds == 1
    state["round"] = 2                                  # a new block: rebuilt
    assert '"round":2' in c.text() and c.builds == 2
    state["now"] = 4.0                                  # same round, too old: rebuilt
    c.text()
    assert c.builds == 3


def test_gate_paces_each_ips_opens():
    now = [0.0]
    g = ClientGate(max_total=100, max_per_ip=100, per_minute=12, burst=3, clock=lambda: now[0])
    assert all(g.admit("a") for _ in range(3))
    assert not g.admit("a") and g.throttled == 1      # the burst is spent
    assert g.admit("b")                               # another IP has its own
    now[0] = 5.0                                      # 12 a minute: one more per 5 s
    assert g.admit("a") and not g.admit("a")


def test_ip_keys():
    assert ip_key("203.0.113.9") == "203.0.113.9"
    assert ip_key("::ffff:203.0.113.9") == "203.0.113.9"
    # A subscriber's whole IPv6 /64 is one key.
    assert ip_key("2001:db8:1:2::1") == ip_key("2001:db8:1:2:ffff::9") == "2001:db8:1:2::/64"
    assert ip_key("2001:db8:1:3::1") != ip_key("2001:db8:1:2::1")
    assert ip_key("not-an-ip") == ip_key("") == "?"


def test_token_buckets_drop_idle_keys_when_full():
    now = [0.0]
    b = TokenBuckets(per_minute=60, burst=2, clock=lambda: now[0])
    b.MAX_KEYS = 3
    for k in "abcd":
        b.take(k)
    now[0] = 10.0                                     # all refilled: forgotten on the next add
    b.take("e")
    assert len(b) == 1


def test_ttl_cache():
    now = [0.0]
    c = TTLCache(5.0, max_items=2, clock=lambda: now[0])
    c.put("k", 1)
    assert c.get("k") == 1
    now[0] = 6.0
    assert c.get("k") is None


def test_ttl_cache_drops_expired_and_oldest_and_counts_bytes():
    now = [0.0]
    c = TTLCache(5.0, max_items=3, max_bytes=800, clock=lambda: now[0])
    c.put("a", (b"x" * 100, 200))
    now[0] = 1.0
    c.put("b", (b"x" * 100, 200))
    now[0] = 5.5                                  # "a" expired: gone at the next put
    c.put("c", (b"x" * 100, 200))
    assert len(c) == 2 and c.bytes == 200 and c.get("b") is not None
    c.put("d", (b"x" * 100, 200))
    c.put("e", (b"x" * 100, 200))                 # 3 at most: the oldest ("b") goes
    assert c.get("b") is None and len(c) == 3
    c.put("c", (b"x" * 50, 200))                  # a key put again moves to the end
    assert c.bytes == 250 and list(c._items) == ["d", "e", "c"]
    c.put("big", (b"x" * 101, 200))               # over max_bytes / 8: not kept
    assert c.get("big") is None and len(c) == 3
    c = TTLCache(5.0, max_items=100, max_bytes=800, clock=lambda: now[0])
    for k in range(10):
        c.put(k, (b"x" * 100, 200))               # bytes: only the newest 8 fit
    assert c.bytes == 800 and c.get(0) is None and c.get(1) is None and c.get(9) is not None


def test_body_size():
    from fastapi.responses import Response

    from adx.api.gate import body_size

    assert body_size((b"abc", 200)) == 3
    assert body_size(Response(b"abcd")) == 4
    assert body_size(7) == 0
