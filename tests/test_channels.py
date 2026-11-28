import json
"""Regression tests for the five fixed API channel routes."""
from fastapi.testclient import TestClient
from server.main import app

client = TestClient(app)


def test_all_five_channel_routes_exist():
    payload = {"model": "gemini", "messages": [{"role": "user", "content": "hello"}]}
    for channel in range(1, 6):
        response = client.post(f"/v1/channel/{channel}/chat/completions", json=payload)
        # With no browser extension connected the route must fail explicitly,
        # not fall through to a 404 or accidentally use the shared endpoint.
        assert response.status_code == 503
        assert "service_unavailable" in response.text


def test_channel_out_of_range_is_rejected():
    payload = {"model": "gemini", "messages": [{"role": "user", "content": "hello"}]}
    response = client.post("/v1/channel/6/chat/completions", json=payload)
    assert response.status_code == 404
    assert "between 1 and 5" in response.text


def test_default_endpoint_uses_universal_route_mode(monkeypatch):
    """The original OpenAI route must be sent to the separate Universal tab lane."""
    from types import SimpleNamespace
    from server import main as server_main

    captured = {}
    dummy_client = SimpleNamespace(id="test-client", provider="gemini", to_dict=lambda: {"id": "test-client"})

    async def fake_select_client(_provider=None):
        return dummy_client

    async def fake_send_chat_request(_client, _request_id, payload, timeout=None):
        captured.update(payload)
        return {"type": "chat_response", "content": '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}</ZEROAPI_TOOL_CALLS>'}

    monkeypatch.setattr(server_main.ws_manager, "select_client", fake_select_client)
    monkeypatch.setattr(server_main.ws_manager, "send_chat_request", fake_send_chat_request)

    tools = [{"type": "function", "function": {"name": "read_file", "description": "Read a project file.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}}]
    response = client.post("/v1/chat/completions", json={
        "model": "gemini",
        "messages": [{"role": "user", "content": "Read the README."}],
        "tools": tools,
        "tool_choice": "auto"
    })
    assert response.status_code == 200, response.text
    data = response.json()
    assert data["choices"][0]["finish_reason"] == "tool_calls"
    call = data["choices"][0]["message"]["tool_calls"][0]
    assert call["function"]["name"] == "read_file"
    assert json.loads(call["function"]["arguments"]) == {"path": "README.md"}
    assert captured["tools"] == tools
    assert captured["tool_choice"] == "auto"
    assert captured["tool_mode"] == "openai"
    assert captured["route_mode"] == "universal"
    assert captured["channel_id"] is None


def test_fixed_channel_endpoint_uses_dedicated_route_mode(monkeypatch):
    """Fixed channel requests must keep their own pinned-tab routing mode."""
    from types import SimpleNamespace
    from server import main as server_main

    captured = {}
    dummy_client = SimpleNamespace(id="test-client", provider="gemini", to_dict=lambda: {"id": "test-client"})

    async def fake_select_client(_provider=None):
        return dummy_client

    async def fake_send_chat_request(_client, _request_id, payload, timeout=None):
        captured.update(payload)
        return {"type": "chat_response", "content": "channel-ok"}

    monkeypatch.setattr(server_main.ws_manager, "select_client", fake_select_client)
    monkeypatch.setattr(server_main.ws_manager, "send_chat_request", fake_send_chat_request)

    response = client.post("/v1/channel/3/chat/completions", json={
        "model": "gemini",
        "messages": [{"role": "user", "content": "hello"}]
    })
    assert response.status_code == 200, response.text
    assert captured["route_mode"] == "dedicated"
    assert captured["channel_id"] == 3


def test_default_stream_endpoint_uses_universal_route_mode(monkeypatch):
    """The streaming default route must use the same isolated Universal lane."""
    from types import SimpleNamespace
    from server import main as server_main

    captured = {}
    dummy_client = SimpleNamespace(id="test-client", provider="gemini", to_dict=lambda: {"id": "test-client"})

    async def fake_select_client(_provider=None):
        return dummy_client

    tool_marker = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}</ZEROAPI_TOOL_CALLS>'
    async def fake_send_chat_request_stream(_client, _request_id, payload, timeout=None):
        captured.update(payload)
        yield {"type": "chat_chunk", "delta": tool_marker, "delta_is_incremental": True}
        yield {"type": "chat_done", "content": tool_marker}

    monkeypatch.setattr(server_main.ws_manager, "select_client", fake_select_client)
    monkeypatch.setattr(server_main.ws_manager, "send_chat_request_stream", fake_send_chat_request_stream)

    tools = [{"type": "function", "function": {"name": "read_file", "description": "Read file", "parameters": {"type": "object"}}}]
    response = client.post("/v1/chat/completions", json={
        "model": "gemini",
        "messages": [{"role": "user", "content": "Read the README."}],
        "tools": tools,
        "tool_choice": "auto",
        "stream": True
    })
    assert response.status_code == 200, response.text
    assert '"tool_calls"' in response.text
    assert '"finish_reason": "tool_calls"' in response.text
    assert "ZEROAPI_TOOL_CALLS" not in response.text
    assert "[DONE]" in response.text
    assert captured["tools"] == tools
    assert captured["tool_choice"] == "auto"
    assert captured["route_mode"] == "universal"
    assert captured["channel_id"] is None


def test_default_stream_endpoint_preserves_cline_xml_mode(monkeypatch):
    """Legacy Cline XML tool calls must stream as content, not private markers."""
    from types import SimpleNamespace
    from server import main as server_main

    captured = {}
    dummy_client = SimpleNamespace(id="test-client", provider="gemini", to_dict=lambda: {"id": "test-client"})

    async def fake_select_client(_provider=None):
        return dummy_client

    xml_call = "<read_file>\n<path>src/main.py</path>\n</read_file>"
    async def fake_send_chat_request_stream(_client, _request_id, payload, timeout=None):
        captured.update(payload)
        yield {"type": "chat_chunk", "delta": xml_call, "delta_is_incremental": True}
        yield {"type": "chat_done", "content": xml_call}

    monkeypatch.setattr(server_main.ws_manager, "select_client", fake_select_client)
    monkeypatch.setattr(server_main.ws_manager, "send_chat_request_stream", fake_send_chat_request_stream)

    response = client.post("/v1/chat/completions", json={
        "model": "gemini",
        "messages": [
            {"role": "system", "content": "You are Cline.\nTOOL USE\nTool Use Formatting\n<read_file>"},
            {"role": "user", "content": "Read src/main.py"}
        ],
        "stream": True
    })
    assert response.status_code == 200, response.text
    chunks = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: {")]
    content_deltas = [chunk["choices"][0]["delta"].get("content") for chunk in chunks]
    assert xml_call in content_deltas
    assert "ZEROAPI_TOOL_CALLS" not in response.text
    assert '"finish_reason": "stop"' in response.text
    assert captured["tool_mode"] == "cline_xml"
    assert captured["tools"] is None
    assert captured["route_mode"] == "universal"
