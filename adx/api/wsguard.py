"""uvicorn's WebSocket protocol, with two limits it lacks.

uvicorn reads a socket as fast as the peer sends and queues every message
for the app, with no backpressure. After the app closes a socket, it keeps
reading (and parsing) that socket's frames until the peer answers the close,
for up to 10 s. So one socket sending tiny frames fills the app's CPU, no
matter how soon the app gives up on it (12 such sockets took /v1/health from
~10 ms to 9 s under the 0.2-core cap).

Here a socket that sends more than RX_BYTES_PER_SECOND in a second is cut at
the transport, before its frames are parsed (the page sends ~100 bytes a
minute), and the close handshake waits CLOSE_TIMEOUT.

This reaches into uvicorn's sans-I/O protocol (`data_received`, `transport`,
`close_timeout`): tests/test_wsguard.py fails if those change.
"""

import time

from uvicorn.protocols.websockets.websockets_sansio_impl import WebSocketsSansIOProtocol

RX_BYTES_PER_SECOND = 16 * 1024   # the upgrade request included
CLOSE_TIMEOUT = 1.0


class GuardedWebSocket(WebSocketsSansIOProtocol):
    cut = 0   # sockets cut for sending too much, since the start

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.close_timeout = CLOSE_TIMEOUT
        self._rx_at = time.monotonic()
        self._rx = 0

    def data_received(self, data: bytes) -> None:
        now = time.monotonic()
        if now - self._rx_at >= 1.0:
            self._rx_at, self._rx = now, 0
        self._rx += len(data)
        if self._rx > RX_BYTES_PER_SECOND:
            if not self.transport.is_closing():
                GuardedWebSocket.cut += 1
                self.transport.abort()
            return
        super().data_received(data)
