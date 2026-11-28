"""Regression test: streaming bridge emits transport heartbeats during model silence."""
import asyncio

from server import ws_manager as ws_manager_module
from server.ws_manager import BrowserClient, WSManager


class FakeWebSocket:
    async def send_text(self, _payload):
        return None


def test_stream_heartbeat_during_idle_period():
    async def exercise():
        original = ws_manager_module.STREAM_HEARTBEAT_SECONDS
        ws_manager_module.STREAM_HEARTBEAT_SECONDS = 0.02
        try:
            manager = WSManager()
            browser = BrowserClient("heartbeat-browser", FakeWebSocket(), "gemini", "https://gemini.google.com")

            async def no_op_send(_client, _payload):
                return None

            manager.send_to_client = no_op_send
            stream = manager.send_chat_request_stream(
                browser,
                "heartbeat-request",
                {"type": "chat_request", "id": "heartbeat-request"},
                timeout=2,
            )

            first = await anext(stream)
            assert first["type"] == "stream_heartbeat"
            assert first["id"] == "heartbeat-request"

            queue = manager.stream_queues["heartbeat-request"]
            await queue.put({"type": "chat_chunk", "id": "heartbeat-request", "delta": "Hi"})
            chunk = await anext(stream)
            assert chunk["type"] == "chat_chunk"
            assert chunk["delta"] == "Hi"

            await stream.aclose()
            assert "heartbeat-request" not in manager.stream_queues
            assert "heartbeat-request" not in browser.active_request_ids
        finally:
            ws_manager_module.STREAM_HEARTBEAT_SECONDS = original

    asyncio.run(exercise())
    print("PASS: streaming request yields transport heartbeat events during idle waits and cleans up correctly.")


if __name__ == "__main__":
    test_stream_heartbeat_during_idle_period()
