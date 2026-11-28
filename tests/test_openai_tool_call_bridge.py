"""Tests for translating browser-model responses into OpenAI tool calls."""
import json
import pytest

from server.main import parse_provider_tool_calls, messages_to_prompt_and_files, detect_tool_mode
from server.openai_models import ChatMessage

TOOLS = [{
    "type": "function",
    "function": {
        "name": "read_file",
        "description": "Read a workspace file.",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"]
        }
    }
}]


def test_provider_marker_becomes_openai_tool_calls():
    raw = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"read_file","arguments":{"path":"README.md"}}]}</ZEROAPI_TOOL_CALLS>'
    calls, content = parse_provider_tool_calls(raw, TOOLS, "auto")
    assert content is None
    assert len(calls) == 1
    assert calls[0]["type"] == "function"
    assert calls[0]["function"]["name"] == "read_file"
    assert json.loads(calls[0]["function"]["arguments"]) == {"path": "README.md"}
    assert calls[0]["id"].startswith("call_")


def test_provider_accepts_openai_shaped_inner_function_call():
    raw = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}}]}</ZEROAPI_TOOL_CALLS>'
    calls, _ = parse_provider_tool_calls(raw, TOOLS)
    assert json.loads(calls[0]["function"]["arguments"]) == {"path": "a.txt"}


def test_undeclared_tool_is_rejected():
    raw = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"delete_everything","arguments":{}}]}</ZEROAPI_TOOL_CALLS>'
    with pytest.raises(ValueError, match="undeclared caller tool"):
        parse_provider_tool_calls(raw, TOOLS)


def test_required_tool_choice_rejects_flat_answer():
    with pytest.raises(ValueError, match="requires a caller tool call"):
        parse_provider_tool_calls("I can help with that.", TOOLS, "required")


def test_named_tool_choice_is_enforced():
    raw = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}</ZEROAPI_TOOL_CALLS>'
    with pytest.raises(ValueError, match="tool_choice requires"):
        parse_provider_tool_calls(raw, TOOLS, {"type": "function", "function": {"name": "write_file"}})


def test_tool_choice_none_does_not_create_tool_calls():
    raw = '<ZEROAPI_TOOL_CALLS>{"tool_calls":[{"name":"read_file","arguments":{}}]}</ZEROAPI_TOOL_CALLS>'
    calls, content = parse_provider_tool_calls(raw, TOOLS, "none")
    assert calls == []
    assert content == raw


def test_tool_history_is_preserved_for_next_model_turn():
    messages = [
        ChatMessage(role="assistant", content=None, tool_calls=[{
            "id": "call_123", "type": "function",
            "function": {"name": "read_file", "arguments": '{"path":"README.md"}'}
        }]),
        ChatMessage(role="tool", name="read_file", tool_call_id="call_123", content="file contents")
    ]
    prompt, _ = messages_to_prompt_and_files(messages)
    assert "[Assistant caller-tool calls]" in prompt
    assert '"name":"read_file"' in prompt
    assert "[Caller tool result] (read_file) [call_id=call_123]: file contents" in prompt


def test_detect_tool_mode_prefers_openai_tools_when_present():
    messages = [ChatMessage(role="system", content="You are Cline. TOOL USE\nTool Use Formatting") ]
    assert detect_tool_mode(messages, TOOLS) == "openai"


def test_detect_tool_mode_uses_cline_xml_when_tools_array_is_missing():
    messages = [ChatMessage(role="system", content="You are Cline. TOOL USE\nTool Use Formatting\n<read_file>")]
    assert detect_tool_mode(messages, None) == "cline_xml"


def test_detect_tool_mode_is_none_for_plain_chat():
    messages = [ChatMessage(role="user", content="Hello") ]
    assert detect_tool_mode(messages, None) == "none"


def test_provider_bare_openai_json_tool_calls_are_recovered():
    raw = json.dumps({"tool_calls": [{"type": "function", "function": {"name": "read_file", "arguments": json.dumps({"path": "src/main.py"})}}]})
    calls, content = parse_provider_tool_calls(raw, TOOLS)
    assert content is None
    assert calls[0]["function"]["name"] == "read_file"
    assert json.loads(calls[0]["function"]["arguments"]) == {"path": "src/main.py"}


def test_cline_xml_mode_content_is_not_rewritten_when_no_openai_tools_exist():
    raw = "<read_file>\n<path>src/main.py</path>\n</read_file>"
    calls, content = parse_provider_tool_calls(raw, None, "auto")
    assert calls == []
    assert content == raw


def test_cline_style_xml_tool_call_becomes_openai_tool_call():
    tools = [{
        "type": "function",
        "function": {
            "name": "write_to_file",
            "description": "Create or update a workspace file.",
            "parameters": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "content": {"type": "string"}
                },
                "required": ["path", "content"]
            }
        }
    }]
    raw = """<write_to_file>
<path>index.html</path>
<content><![CDATA[<!DOCTYPE html>
<html><body><h1>Hello</h1></body></html>
]]></content>
</write_to_file>"""
    calls, content = parse_provider_tool_calls(raw, tools, "auto")
    assert content is None
    assert len(calls) == 1
    assert calls[0]["function"]["name"] == "write_to_file"
    args = json.loads(calls[0]["function"]["arguments"])
    assert args["path"] == "index.html"
    assert args["content"] == "<!DOCTYPE html>\n<html><body><h1>Hello</h1></body></html>"


def test_cline_style_xml_tool_calls_can_include_multiple_calls():
    tools = [
        {"type": "function", "function": {"name": "read_file", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}}},
        {"type": "function", "function": {"name": "run_command", "parameters": {"type": "object", "properties": {"command": {"type": "string"}}, "required": ["command"]}}},
    ]
    raw = "<read_file><path>README.md</path></read_file>\n<run_command><command>pytest -q</command></run_command>"
    calls, content = parse_provider_tool_calls(raw, tools, "auto")
    assert content is None
    assert [call["function"]["name"] for call in calls] == ["read_file", "run_command"]
    assert json.loads(calls[0]["function"]["arguments"]) == {"path": "README.md"}
    assert json.loads(calls[1]["function"]["arguments"]) == {"command": "pytest -q"}


def test_skyrimnet_style_action_output_is_preserved_without_openai_tools():
    """SkyrimNet uses caller prompts/action formats; do not rewrite them as code-agent tools."""
    game_action = """{\"action\":\"FollowPlayer\",\"actor\":\"Lydia\",\"parameters\":{\"distance\":250}}"""
    calls, content = parse_provider_tool_calls(game_action, None, "auto")
    assert calls == []
    assert content == game_action


def test_skyrimnet_custom_xml_action_is_preserved_without_tool_schema():
    game_action = "<npc_action><type>follow</type><actor>Lydia</actor></npc_action>"
    calls, content = parse_provider_tool_calls(game_action, [], "auto")
    assert calls == []
    assert content == game_action
