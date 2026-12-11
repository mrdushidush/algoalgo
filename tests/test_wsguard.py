"""The WebSocket guard (adx.api.wsguard) in a real uvicorn: a page's traffic
passes, a flood is cut at the transport. Fails if uvicorn's internals move."""

import asyncio

import pytest
import uvicorn
import websockets

from adx.api.wsguard import CLOSE_TIMEOUT, RX_BYTES_PER_SECOND, GuardedWebSocket


async def echo(scope, receive, send):
    assert scope["type"] == "websocket"
    await receive()                                    # websocket.connect
    await send({"type": "websocket.accept"})
    while True:
        m = await receive()
        if m["type"] == "websocket.disconnect":
            return
        await send({"type": "websocket.send", "text": m["text"]})


@pytest.fixture
async def port():
    server = uvicorn.Server(uvicorn.Config(echo, host="127.0.0.1", port=0, ws=GuardedWebSocket,
                                           lifespan="off", log_level="warning"))
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.01)
    yield server.servers[0].sockets[0].getsockname()[1]
    server.should_exit = True
    await task


async def test_a_pages_messages_pass(port):
    async with websockets.connect(f"ws://127.0.0.1:{port}") as ws:
        for msg in ('{"t":"hello","vid":"' + "a" * 32 + '"}', '{"t":"watch","asset":31566704}'):
            await ws.send(msg)
            assert await ws.recv() == msg
        assert ws.protocol.state.name == "OPEN"


async def test_a_flood_is_cut_at_the_transport(port):
    before = GuardedWebSocket.cut
    # Uncompressed, so the bytes on the wire are what's sent. (Deflated, a
    # frame still costs ~8 wire bytes: the budget still bounds the frames.)
    async with websockets.connect(f"ws://127.0.0.1:{port}", compression=None) as ws:
        with pytest.raises(websockets.ConnectionClosed):
            for _ in range(4 * RX_BYTES_PER_SECOND // 100):
                await ws.send("x" * 100)
            await asyncio.wait_for(ws.recv(), 5)
            while True:   # echoes of what got in before the cut
                await asyncio.wait_for(ws.recv(), 5)
    assert GuardedWebSocket.cut == before + 1


async def test_the_close_handshake_is_short():
    assert CLOSE_TIMEOUT < 10
    proto = GuardedWebSocket(config=uvicorn.Config(echo), server_state=uvicorn.server.ServerState(),
                             app_state={})
    assert proto.close_timeout == CLOSE_TIMEOUT
