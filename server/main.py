"""
Mookto Route Server - OpenAI-Compatible Browser AI Bridge
v1.7.7 - Universal OpenAI-compatible browser bridge
"""

import asyncio
import json
import time
import uuid
import os
import re
import logging
import threading
from typing import List, Optional, Dict, Any
from contextlib import asynccontextmanager

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, Request, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse, HTMLResponse
from fastapi.middleware.cors import CORSMiddleware

from .config import HOST, PORT, MODEL_PROVIDER_MAP, ALL_MODELS, PROVIDER_DEFAULT_MODEL, CHAT_TIMEOUT, PROVIDER_DOMAINS
from .openai_models import (
    ModelCard, ModelList, ChatCompletionRequest, ChatCompletionResponse,
    ChatCompletionResponseChoice, ChatMessage, ChatCompletionStreamResponse,
    ChatCompletionStreamChoice, DeltaMessage, CompletionRequest, CompletionResponse,
    CompletionResponseChoice
)
from .ws_manager import ws_manager, BrowserClient
from .mcp_manager import mcp_manager

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
logger = logging.getLogger("zeroapi")

@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        await asyncio.to_thread(mcp_manager.load_config)
        def _start():
            try:
                mcp_manager.start_all()
            except Exception as e:
                logger.warning(f"MCP start failed (optional): {e}")
        threading.Thread(target=_start, daemon=True).start()
    except Exception as e:
        logger.warning(f"MCP init failed: {e}")
    logger.info(f"Mookto Route Server v1.7.7 starting on {HOST}:{PORT}")
    yield
    for client in mcp_manager.clients.values():
        try:
            client.stop()
        except:
            pass

app = FastAPI(
    title="Mookto Route - OpenAI-Compatible Server",
    description="OpenAI-compatible API server powered by browser automation. Site names as model ids: deepseek, gemini, chatgpt, kimi, glm, qwen, meta, arena.",
    version="1.7.7",
    lifespan=lifespan
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# --- Helpers ---
def is_valid_model(model: str) -> bool:
    ml = model.lower()
    if ml == "auto":
        return True
    if ml in MODEL_PROVIDER_MAP:
        return True
    for m in ALL_MODELS:
        if m["id"].lower() == ml:
            return True
    for key in MODEL_PROVIDER_MAP.keys():
        if ml.startswith(key):
            return True
    return False

def get_provider_for_model(model: str) -> str:
    model_lower = model.lower()
    if model_lower in MODEL_PROVIDER_MAP:
        return MODEL_PROVIDER_MAP[model_lower]
    for key, prov in MODEL_PROVIDER_MAP.items():
        if model_lower.startswith(key):
            return prov
    return "auto"

def extract_files_from_content(content) -> tuple[list[str], list[dict]]:
    """Extract text parts and file parts (image_url, file, input_file) from OpenAI content array"""
    texts = []
    files = []
    if isinstance(content, str):
        texts.append(content)
        return texts, files
    if not isinstance(content, list):
        return texts, files
    for part in content:
        if not isinstance(part, dict):
            continue
        t = part.get("type")
        if t == "text":
            txt = part.get("text","")
            if txt:
                texts.append(txt)
        elif t == "image_url":
            img = part.get("image_url", {})
            url = img.get("url","") if isinstance(img, dict) else str(img)
            if url.startswith("data:"):
                try:
                    header, b64 = url.split(",",1)
                    mime = "image/jpeg"
                    if ";" in header and ":" in header:
                        mime = header.split(";")[0].split(":")[1]
                    ext = mime.split("/")[-1].split(";")[0] or "jpg"
                    files.append({"data": b64, "mimeType": mime, "filename": f"image_{len(files)}.{ext}", "type": "image"})
                except Exception as e:
                    logger.warning(f"Failed to parse image_url data uri: {e}")
            else:
                # Remote URL — keep as url for extension to download? For now store url
                files.append({"url": url, "mimeType": "image/jpeg", "filename": f"image_{len(files)}.jpg", "type": "image"})
        elif t in ("file", "input_file"):
            fobj = part.get("file") or part.get("input_file") or {}
            if isinstance(fobj, dict):
                filename = fobj.get("filename") or fobj.get("name") or f"file_{len(files)}"
                file_data = fobj.get("file_data") or fobj.get("data") or fobj.get("url") or ""
                mime = fobj.get("mime_type") or fobj.get("mimeType") or "application/octet-stream"
                if file_data.startswith("data:"):
                    try:
                        header, b64 = file_data.split(",",1)
                        if ":" in header:
                            mime_parsed = header.split(";")[0].split(":")[1]
                            if mime_parsed:
                                mime = mime_parsed
                        files.append({"data": b64, "mimeType": mime, "filename": filename, "type": "file"})
                    except Exception as e:
                        logger.warning(f"Failed to parse file data uri: {e}")
                elif file_data:
                    # base64 without data: prefix?
                    files.append({"data": file_data, "mimeType": mime, "filename": filename, "type": "file"})
        elif t == "document":  # some custom
            pass
    return texts, files

def messages_to_prompt(messages: List[ChatMessage]) -> str:
    prompt, _ = messages_to_prompt_and_files(messages)
    return prompt

def _message_text_for_detection(message: Any) -> str:
    """Extract plain text from a chat message for agent-protocol detection."""
    content = getattr(message, "content", None)
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "\n".join(parts)
    return ""


def detect_tool_mode(messages: List[ChatMessage], tools: Optional[List[Dict[str, Any]]] = None) -> str:
    """Detect which tool protocol the client actually supplied.

    OpenAI function tools take precedence. Cline legacy XML is identified only
    when the caller explicitly includes Cline tool instructions. Never infer
    tool availability merely from a model name.
    """
    if isinstance(tools, list) and len(tools) > 0:
        return "openai"
    system_text = "\n".join(
        _message_text_for_detection(message)
        for message in messages
        if getattr(message, "role", None) in {"system", "developer"}
    ).lower()
    cline_signals = (
        "tool use formatting",
        "====\ntool use",
        "# tool use",
        "<execute_command>",
        "<read_file>",
        "<write_to_file>",
        "<apply_diff>",
        "<use_mcp_tool>",
        "<browser_action>",
        "<read_files>",
        "<run_commands>",
        "<apply_patch>",
        "<editor>",
        "you are cline",
    )
    if any(signal in system_text for signal in cline_signals):
        return "cline_xml"
    return "none"


def messages_to_prompt_and_files(messages: List[ChatMessage]) -> tuple[str, list[dict]]:
    """Returns (prompt_text, files_list) where files are dicts with data/mimeType/filename"""
    if not messages:
        return "", []
    all_texts = []
    all_files = []
    # Single user message optimization
    if len(messages) == 1 and messages[0].role == "user":
        content = messages[0].content
        if isinstance(content, str):
            return content, []
        elif isinstance(content, list):
            texts, files = extract_files_from_content(content)
            return "\n".join(texts), files

    for msg in messages:
        role = msg.role
        content = msg.content or ""
        if isinstance(content, list):
            texts, files = extract_files_from_content(content)
            txt = "\n".join(texts)
        elif isinstance(content, str):
            texts = [content]
            files = []
            txt = content
        else:
            texts = []
            files = []
            txt = str(content) if content else ""
        if files:
            all_files.extend(files)
        if role in {"system", "developer"}:
            all_texts.append(f"[System Instructions]: {txt}")
        elif role == "user":
            all_texts.append(f"User: {txt}")
        elif role == "assistant":
            if txt:
                all_texts.append(f"Assistant: {txt}")
            tool_calls = getattr(msg, "tool_calls", None) or []
            if tool_calls:
                all_texts.append("[Assistant caller-tool calls]: " + json.dumps(tool_calls, ensure_ascii=False, separators=(",", ":")))
        elif role == "tool":
            tool_label = f" ({msg.name})" if getattr(msg, "name", None) else ""
            call_id = f" [call_id={msg.tool_call_id}]" if getattr(msg, "tool_call_id", None) else ""
            all_texts.append(f"[Caller tool result]{tool_label}{call_id}: {txt}")
        else:
            if txt:
                all_texts.append(f"{role}: {txt}")
    return "\n\n".join(all_texts), all_files


def _extract_tool_call_payload(original: str) -> tuple[Optional[dict], Optional[tuple[int, int]]]:
    """Accept Mookto Route's explicit wrapper plus common JSON tool-call renderings."""
    marker = re.search(r"<ZEROAPI_TOOL_CALLS>\s*(.*?)\s*</ZEROAPI_TOOL_CALLS>", original, flags=re.DOTALL)
    if marker:
        return json.loads(marker.group(1)), marker.span()

    # Some browser models omit the wrapper but still return the requested
    # OpenAI-shaped JSON. Parse only objects that clearly identify tool calls.
    patterns = (
        r"<tool_call>\s*(\{.*?\})\s*</tool_call>",
        r"<function_call>\s*(\{.*?\})\s*</function_call>",
        r"```(?:json)?\s*(\{[\s\S]*?\})\s*```",
    )
    for pattern in patterns:
        match = re.search(pattern, original, flags=re.IGNORECASE | re.DOTALL)
        if match:
            try:
                payload = json.loads(match.group(1))
            except json.JSONDecodeError:
                continue
            if isinstance(payload, dict) and any(key in payload for key in ("tool_calls", "tool_call", "function_call", "name")):
                return payload, match.span()

    decoder = json.JSONDecoder()
    for index, char in enumerate(original):
        if char != "{":
            continue
        try:
            payload, consumed = decoder.raw_decode(original[index:])
        except json.JSONDecodeError:
            continue
        if not isinstance(payload, dict):
            continue
        if any(key in payload for key in ("tool_calls", "tool_call", "function_call")):
            return payload, (index, index + consumed)
    return None, None


def _tool_schema_map(tools: Optional[List[Dict[str, Any]]]) -> Dict[str, Dict[str, Any]]:
    declared: Dict[str, Dict[str, Any]] = {}
    for item in tools or []:
        if not isinstance(item, dict):
            continue
        fn = item.get("function") if item.get("type") == "function" else item
        if isinstance(fn, dict) and isinstance(fn.get("name"), str):
            declared[fn["name"]] = fn
    return declared


def _xml_argument_value(node: Any, schema: Optional[Dict[str, Any]] = None) -> Any:
    """Convert one XML argument element into a JSON-compatible value."""
    import xml.etree.ElementTree as ET

    schema = schema if isinstance(schema, dict) else {}
    expected = schema.get("type")
    if isinstance(expected, list):
        expected = next((kind for kind in expected if kind != "null"), "string")

    raw = node.text or ""
    children = list(node)
    if expected in {"object", "array"}:
        trimmed = raw.strip()
        if trimmed:
            try:
                value = json.loads(trimmed)
            except json.JSONDecodeError as exc:
                raise ValueError(f"XML argument {node.tag!r} must contain valid JSON for type {expected}") from exc
            if expected == "object" and not isinstance(value, dict):
                raise ValueError(f"XML argument {node.tag!r} must be a JSON object")
            if expected == "array" and not isinstance(value, list):
                raise ValueError(f"XML argument {node.tag!r} must be a JSON array")
            return value
        if expected == "object":
            properties = schema.get("properties") or {}
            result = {}
            for child in children:
                result[child.tag] = _xml_argument_value(child, properties.get(child.tag, {}))
            return result
        return [_xml_argument_value(child, {}) for child in children]

    if children:
        # Permit nested XML for object-like arguments when schemas are partial.
        properties = schema.get("properties") or {}
        return {child.tag: _xml_argument_value(child, properties.get(child.tag, {})) for child in children}

    # Remove XML pretty-print line breaks, but retain meaningful indentation
    # and all interior newlines in CDATA/source-code arguments.
    if raw.startswith("\r\n"):
        raw = raw[2:]
    elif raw.startswith("\n"):
        raw = raw[1:]
    if raw.endswith("\r\n"):
        raw = raw[:-2]
    elif raw.endswith("\n"):
        raw = raw[:-1]

    if expected in {"integer", "number", "boolean"}:
        try:
            value = json.loads(raw.strip())
        except json.JSONDecodeError as exc:
            raise ValueError(f"XML argument {node.tag!r} must be valid {expected} JSON") from exc
        if expected == "boolean" and not isinstance(value, bool):
            raise ValueError(f"XML argument {node.tag!r} must be a boolean")
        if expected == "integer" and (not isinstance(value, int) or isinstance(value, bool)):
            raise ValueError(f"XML argument {node.tag!r} must be an integer")
        if expected == "number" and (not isinstance(value, (int, float)) or isinstance(value, bool)):
            raise ValueError(f"XML argument {node.tag!r} must be a number")
        return value
    return raw.strip() if expected != "string" else raw


def _extract_xml_tool_calls(original: str, declared: Dict[str, Dict[str, Any]]) -> tuple[Optional[list], list[tuple[int, int]]]:
    """Parse declared function-tool XML emitted by a browser-backed model."""
    import xml.etree.ElementTree as ET

    matches = []
    for name, function in declared.items():
        # Tool names come from the caller's schema, never from untrusted model text.
        pattern = re.compile(rf"<{re.escape(name)}(?:\s[^>]*)?>(.*?)</{re.escape(name)}\s*>", re.DOTALL)
        for match in pattern.finditer(original):
            matches.append((match.start(), match.end(), name, function, match.group(0)))
    if not matches:
        return None, []

    matches.sort(key=lambda item: item[0])
    calls = []
    spans = []
    for start, end, name, function, xml_text in matches:
        try:
            root = ET.fromstring(xml_text)
        except ET.ParseError as exc:
            raise ValueError(f"Malformed XML tool call for {name!r}: {exc}") from exc

        properties = ((function.get("parameters") or {}).get("properties") or {})
        arguments = {}
        for child in list(root):
            if child.tag in {"arguments", "input"} and not list(child):
                raw_json = (child.text or "").strip()
                if raw_json:
                    try:
                        json_args = json.loads(raw_json)
                    except json.JSONDecodeError as exc:
                        raise ValueError(f"Tool {name!r} arguments XML must contain valid JSON") from exc
                    if not isinstance(json_args, dict):
                        raise ValueError(f"Tool {name!r} arguments must be a JSON object")
                    arguments.update(json_args)
                    continue
            if child.tag not in properties and properties:
                raise ValueError(f"Tool {name!r} returned undeclared argument: {child.tag!r}")
            arguments[child.tag] = _xml_argument_value(child, properties.get(child.tag, {}))

        required_args = (function.get("parameters") or {}).get("required") or []
        missing = [arg for arg in required_args if arg not in arguments]
        if missing:
            raise ValueError(f"Tool {name!r} is missing required arguments: {', '.join(missing)}")
        calls.append({"name": name, "arguments": arguments})
        spans.append((start, end))

    return calls, spans


def parse_provider_tool_calls(content: str, tools: Optional[List[Dict[str, Any]]], tool_choice: Any = "auto") -> tuple[list[dict], Optional[str]]:
    """Translate browser-model XML/JSON tool-call text into OpenAI calls."""
    original = str(content or "")
    if not tools or tool_choice == "none":
        return [], original

    required = (
        tool_choice == "required"
        or (isinstance(tool_choice, dict) and tool_choice.get("mode") == "required")
        or (isinstance(tool_choice, dict) and bool((tool_choice.get("function") or {}).get("name")))
    )
    declared = _tool_schema_map(tools)
    raw_calls = None
    payload_span = None
    xml_spans: list[tuple[int, int]] = []

    # Prefer the compact caller-tool XML bridge form. Keep JSON forms as
    # compatibility fallbacks for clients and prompts that already use them.
    xml_calls, xml_spans = _extract_xml_tool_calls(original, declared)
    if xml_calls:
        raw_calls = xml_calls
    else:
        try:
            payload, payload_span = _extract_tool_call_payload(original)
        except json.JSONDecodeError as exc:
            raise ValueError(f"Malformed provider tool-call JSON: {exc}") from exc
        if payload is not None:
            raw_calls = payload.get("tool_calls") if isinstance(payload, dict) else None
            if raw_calls is None and isinstance(payload, dict):
                raw_single = payload.get("tool_call") or payload.get("function_call")
                if raw_single is None and isinstance(payload.get("name"), str):
                    raw_single = payload
                raw_calls = [raw_single] if isinstance(raw_single, dict) else None

    if not isinstance(raw_calls, list) or not raw_calls:
        if required:
            raise ValueError("The request requires a caller tool call, but the model returned a normal text response instead")
        return [], original

    required_name = None
    if isinstance(tool_choice, dict):
        required_name = (tool_choice.get("function") or {}).get("name")

    normalized = []
    for call in raw_calls:
        if not isinstance(call, dict):
            raise ValueError("Each caller tool call must be a JSON object")
        fn_obj = call.get("function") if isinstance(call.get("function"), dict) else {}
        name = fn_obj.get("name") or call.get("name")
        if not isinstance(name, str) or name not in declared:
            raise ValueError(f"Model requested undeclared caller tool: {name!r}")
        if required_name and name != required_name:
            raise ValueError(f"tool_choice requires {required_name!r}, but model selected {name!r}")
        arguments = fn_obj.get("arguments", call.get("arguments", {}))
        if isinstance(arguments, str):
            try:
                arguments = json.loads(arguments)
            except json.JSONDecodeError as exc:
                raise ValueError(f"Tool {name!r} returned invalid JSON arguments: {exc}") from exc
        if not isinstance(arguments, dict):
            raise ValueError(f"Tool {name!r} arguments must be a JSON object")
        required_args = (declared[name].get("parameters") or {}).get("required") or []
        missing = [arg for arg in required_args if arg not in arguments]
        if missing:
            raise ValueError(f"Tool {name!r} is missing required arguments: {', '.join(missing)}")
        normalized.append({
            "id": f"call_{uuid.uuid4().hex[:24]}",
            "type": "function",
            "function": {
                "name": name,
                "arguments": json.dumps(arguments, ensure_ascii=False, separators=(",", ":"))
            }
        })

    # Remove only the recognized tool-call markup/payload, leaving optional
    # assistant preamble text intact (normally there should be none).
    spans = xml_spans or ([payload_span] if payload_span else [])
    clean = original
    for start, end in sorted(spans, reverse=True):
        clean = clean[:start] + clean[end:]
    clean = clean.strip() or None
    return normalized, clean

def estimate_tokens(text: str) -> int:
    return max(1, len(text) // 4)

def detect_tunnels_server(port):
    """Detect tunnels on server side - for health endpoint"""
    tunnels = []
    # Env vars
    import re, os
    for env_key in ["ZEROAPI_TUNNEL_URL", "ZEROAPI_PUBLIC_URL", "TUNNEL_URL", "PUBLIC_URL", "EXTERNAL_URL", "CLOUDFLARE_TUNNEL_URL", "NGROK_URL", "LT_URL"]:
        url = os.environ.get(env_key, "")
        if url and url.startswith("https://"):
            tunnels.append({"name": env_key.lower(), "url": url.strip(), "type": "custom", "provider": "env", "source": env_key})
    
    # Config file
    try:
        from .config import TUNNEL_URL, PUBLIC_URL
        if TUNNEL_URL and TUNNEL_URL.startswith("https://") and TUNNEL_URL not in [t["url"] for t in tunnels]:
            tunnels.append({"name": "config", "url": TUNNEL_URL, "type": "custom", "provider": "config", "source": "config tunnel_url"})
        if PUBLIC_URL and PUBLIC_URL.startswith("https://") and PUBLIC_URL not in [t["url"] for t in tunnels]:
            tunnels.append({"name": "public", "url": PUBLIC_URL, "type": "custom", "provider": "config", "source": "config public_url"})
    except:
        pass
    
    # ngrok API
    try:
        import httpx
        for api_port in [4040, 4041, 4042]:
            try:
                r = httpx.get(f"http://127.0.0.1:{api_port}/api/tunnels", timeout=1.0)
                if r.status_code == 200:
                    data = r.json()
                    for t in data.get("tunnels", []):
                        public_url = t.get("public_url", "")
                        config = t.get("config", {})
                        addr = str(config.get("addr", ""))
                        if public_url.startswith("https://") and (str(port) in addr or len(data.get("tunnels", [])) == 1 or f":{port}" in addr):
                            if public_url not in [x["url"] for x in tunnels]:
                                tunnels.append({"name": "ngrok", "url": public_url, "type": "ngrok", "provider": "ngrok", "addr": addr})
                    if tunnels:
                        break
            except:
                continue
    except:
        pass
    
    # Deduplicate
    seen = set()
    deduped = []
    for t in tunnels:
        url = t["url"].rstrip("/")
        if url not in seen:
            seen.add(url)
            deduped.append(t)
    return deduped

def get_active_providers() -> set:
    clients = ws_manager.get_all_clients()
    return set(c.provider for c in clients)

def get_active_models_data():
    """Return models filtered by active browsers, plus provider status"""
    clients = ws_manager.get_all_clients()
    active_providers = get_active_providers()
    # If no clients, all models are considered available (for listing), but none active
    if not clients:
        return ALL_MODELS, active_providers, []
    # Filter: only models whose provider is connected
    # Prioritize simple site-name models first
    simple_ids = {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"}
    active_models = [m for m in ALL_MODELS if m["provider"] in active_providers or m["provider"] == "auto"]
    # Sort: simple names first, then active providers
    active_models.sort(key=lambda m: (0 if m["id"] in simple_ids else 1, m["id"]))
    return active_models, active_providers, clients

# --- WebSocket endpoint for browser extension ---
@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    client_id = None
    client: Optional[BrowserClient] = None
    try:
        while True:
            try:
                data_text = await websocket.receive_text()
                data = json.loads(data_text)
            except WebSocketDisconnect:
                break
            except Exception as e:
                logger.warning(f"WS receive error: {e}")
                continue
            msg_type = data.get("type")
            if msg_type in ("register", "hello"):
                client_id = data.get("client_id") or f"browser-{uuid.uuid4().hex[:8]}"
                client = await ws_manager.register_client(websocket, data)
                client_id = client.id
                await websocket.send_text(json.dumps({
                    "type": "registered",
                    "client_id": client_id,
                    "server": "Mookto Route v1.7.7",
                    "message": f"Registered as {client.provider} client"
                }))
                continue
            if client is None:
                client_id = data.get("client_id") or f"browser-{uuid.uuid4().hex[:8]}"
                client = await ws_manager.register_client(websocket, data)
                client_id = client.id
            if client:
                client.last_seen = time.time()
            if client:
                await ws_manager.handle_client_message(client, data)
            if msg_type == "ping":
                await websocket.send_text(json.dumps({"type": "pong", "id": data.get("id")}))
            elif msg_type == "studio_status":
                await websocket.send_text(json.dumps({
                    "type": "studio_status",
                    "id": data.get("id"),
                    "studio": True,
                    "studio_app": True,
                    "ok": True
                }))
            elif msg_type == "list_tools":
                tools = mcp_manager.list_tools()
                await websocket.send_text(json.dumps({
                    "type": "tools",
                    "id": data.get("id"),
                    "tools": tools,
                    "mcp_alive": len(mcp_manager.clients) > 0,
                    "servers": mcp_manager.health(),
                    "studio": True,
                    "studio_app": True,
                }))
            elif msg_type == "call_tool":
                name = data.get("name")
                args = data.get("arguments") or {}
                timeout = float(data.get("timeout", 120000)) / 1000.0
                try:
                    result = await asyncio.to_thread(mcp_manager.call, name, args, timeout)
                    await websocket.send_text(json.dumps({
                        "type": "tool_result",
                        "id": data.get("id"),
                        "ok": True,
                        "text": result["text"],
                        "images": result["images"]
                    }))
                except Exception as e:
                    await websocket.send_text(json.dumps({
                        "type": "tool_result",
                        "id": data.get("id"),
                        "ok": False,
                        "error": str(e),
                        "kind": type(e).__name__
                    }))
    except WebSocketDisconnect:
        logger.info(f"Browser client {client_id} disconnected")
    except Exception as e:
        logger.error(f"WS error for {client_id}: {e}")
    finally:
        if client_id:
            await ws_manager.unregister_client(client_id)

# --- Dashboard ---
@app.get("/", response_class=HTMLResponse)
async def dashboard():
    clients = ws_manager.get_all_clients()
    active_models, active_providers, _ = get_active_models_data()
    tunnels = detect_tunnels_server(PORT)
    
    client_rows = ""
    for c in clients:
        status = "Busy" if c.busy else "Ready"
        provs = ", ".join(c.providers) if c.providers else c.provider
        client_rows += f"<tr><td>{c.id}</td><td><code>{provs}</code></td><td>{status}</td><td>{c.url[:60]}</td><td>{time.strftime('%H:%M:%S', time.localtime(c.last_seen))}</td></tr>"
    if not client_rows:
        client_rows = "<tr><td colspan='5' style='text-align:center; color:#888;'>No browsers connected. Install extension and open chat.deepseek.com or chatgpt.com<br>Then click 'Use this chat' in bar</td></tr>"

    simple_models = [m for m in ALL_MODELS if m["id"] in {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"}]

    tunnel_html = ""
    if tunnels:
        tunnel_rows = "".join(f'<tr><td><span class="badge green">{t["type"]}</span></td><td><a href="{t["url"]}" target="_blank">{t["url"]}</a></td><td><code>{t["url"]}/v1/chat/completions</code></td><td>{t.get("source","auto")}</td></tr>' for t in tunnels)
        tunnel_html = f"""
    <div class="card" style="border-color:#0a2;">
        <h3>Active Tunnels — Public URLs (auto-detected)</h3>
        <p style="color:#6ee7b7;">Your API is publicly accessible via these tunnels! Use them for phone, other devices, or sharing.</p>
        <table>
            <tr><th>Type</th><th>Public URL</th><th>API Endpoint</th><th>Source</th></tr>
            {tunnel_rows}
        </table>
        <p style="color:#888; font-size:0.9em;">Set via <code>zeroapi_config.json</code> <code>tunnel_url</code> or env <code>ZEROAPI_TUNNEL_URL</code> or run <code>ngrok http {PORT}</code> / <code>cloudflared tunnel --url http://localhost:{PORT}</code> / <code>lt --port {PORT}</code></p>
    </div>
        """
    else:
        tunnel_html = f"""
    <div class="card" style="border-color:#333; opacity:0.8;">
        <h3>Tunnels — No public tunnels detected</h3>
        <p style="color:#888;">Your API is only available locally and via LAN. To make it public:</p>
        <div style="background:#111; padding:12px; border-radius:6px; font-family:monospace; font-size:0.9em;">
            ngrok http {PORT}  # auto-detected via http://127.0.0.1:4040<br>
            cloudflared tunnel --url http://localhost:{PORT}<br>
            lt --port {PORT}  # localtunnel<br>
            bore local {PORT} --to bore.pub<br>
            # Or set in zeroapi_config.json: {{"tunnel_url": "https://xxx.trycloudflare.com"}}<br>
            # Or env: ZEROAPI_TUNNEL_URL=https://xxx.ngrok.io
        </div>
        <p style="margin-top:10px;"><a href="/api/tunnels">Check /api/tunnels for details</a></p>
    </div>
        """

    html = f"""
<!DOCTYPE html>
<html>
<head>
    <title>Mookto Route - OpenAI-Compatible Server</title>
    <meta charset="utf-8">
    <style>
        body {{ font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 1100px; margin: 0 auto; padding: 20px; background: #0a0a0a; color: #e0e0e0; }}
        h1 {{ color: #fff; border-bottom: 1px solid #333; padding-bottom: 10px; }}
        .card {{ background: #1a1a1a; border: 1px solid #333; border-radius: 10px; padding: 20px; margin: 20px 0; }}
        table {{ width: 100%; border-collapse: collapse; }}
        th, td {{ text-align: left; padding: 10px; border-bottom: 1px solid #333; }}
        th {{ color: #888; font-weight: 600; }}
        code {{ background: #222; padding: 2px 6px; border-radius: 4px; font-size: 0.9em; }}
        .badge {{ display: inline-block; padding: 3px 10px; border-radius: 12px; font-size: 0.85em; background: #222; border: 1px solid #333; margin: 2px; }}
        .badge.green {{ background: #0a2; color: #fff; border-color: #0a2; }}
        .badge.blue {{ background: #0a84ff22; color: #0a84ff; border-color: #0a84ff44; }}
        .endpoint {{ display: flex; align-items: center; gap: 10px; margin: 10px 0; flex-wrap: wrap; }}
        .method {{ background: #0a84ff; color: white; padding: 2px 8px; border-radius: 4px; font-size: 0.8em; font-weight: bold; }}
        .method.get {{ background: #30d158; }}
        a {{ color: #0a84ff; text-decoration: none; }}
        a:hover {{ text-decoration: underline; }}
        .logo {{ font-size: 1.5em; margin-right: 10px; }}
        .active-dot {{ width: 8px; height: 8px; border-radius: 50%; background: #30d158; display: inline-block; margin-right: 6px; box-shadow: 0 0 6px #30d158; }}
        .inactive-dot {{ width: 8px; height: 8px; border-radius: 50%; background: #666; display: inline-block; margin-right: 6px; }}
    </style>
</head>
<body>
    <h1> Mookto Route Server v1.7.7 — site names as models + auto-switch + tunnels</h1>
    <p>OpenAI-compatible API. Use <code>model="deepseek"</code> / <code>gemini</code> / <code>chatgpt</code> etc. — simple site names. Auto-switches tabs when different model requested. Tunnel URLs auto-detected.</p>
    
    {tunnel_html}

    <div class="card">
        <h3>Connected Browsers ({len(clients)}) — Active providers: {', '.join(active_providers) if active_providers else 'none'} — Auto-switch: ON</h3>
        <table>
            <tr><th>ID</th><th>Providers (auto-switch)</th><th>Status</th><th>URL</th><th>Last Seen</th></tr>
            {client_rows}
        </table>
    </div>

    <div class="card">
        <h3>Active Models (site names)</h3>
        <p>These are the models your plugin should show. Only connected browsers are listed as active.</p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; margin:12px 0;">
            {"".join(f'<span class="badge {"green" if m["provider"] in active_providers else ""}"><span class="{"active-dot" if m["provider"] in active_providers else "inactive-dot"}"></span>{m["id"]} → {m["provider"]} {"[active]" if m["provider"] in active_providers else "[offline]"}</span>' for m in simple_models)}
        </div>
        <p style="color:#888; font-size:0.9em;">Fetch via <code>GET /v1/models</code> or <code>GET /api/active-models</code> or <code>GET /zeroapi/&lt;model&gt;</code> | Auto-switches between tabs when different model requested</p>
    </div>

    <div class="card">
        <h3>API Endpoints — Test & Fetch</h3>
        <div class="endpoint"><span class="method get">GET</span> <code>/v1/models</code> - List active models</div>
        <div class="endpoint"><span class="method get">GET</span> <code>/api/tunnels</code> - List active tunnels (ngrok, cloudflare, lt) — <a href="/api/tunnels">/api/tunnels</a></div>
        <div class="endpoint"><span class="method get">GET</span> <code>/v1/models/active</code> / <code>/api/active-models</code> - Only active models</div>
        <div class="endpoint"><span class="method get">GET</span> <code>/zeroapi/&lt;model&gt;</code> - Test API for model, e.g. <a href="/zeroapi/deepseek">/zeroapi/deepseek</a></div>
        <div class="endpoint"><span class="method get">GET</span> <code>/api/test</code> - Quick test all providers</div>
        <div class="endpoint"><span class="method">POST</span> <code>/api/test</code> - Test chat</div>
        <div class="endpoint"><span class="method get">GET</span> <code>/test</code> - Interactive test page</div>
        <div class="endpoint"><span class="method">POST</span> <code>/v1/chat/completions</code> - Universal OpenAI-compatible endpoint (uses a separate extra browser tab)</div>
        {''.join(f'<div class="endpoint"><span class="method">POST</span> <code>/v1/channel/{channel_id}/chat/completions</code> - Dedicated channel {channel_id}</div>' for channel_id in range(1, 6))}
        <div class="endpoint"><span class="method get">GET</span> <code>/health</code> - Status with tunnels and auto-switch</div>
    </div>

    <div class="card">
        <h3>Usage Example</h3>
        <pre style="background:#111; padding:15px; border-radius:6px; overflow-x:auto;"><code>// 1. Fetch active models
fetch('http://localhost:{PORT}/api/active-models').then(r=>r.json()).then(console.log)

// 2. Check tunnels
fetch('http://localhost:{PORT}/api/tunnels').then(r=>r.json()).then(console.log)
// Returns public_url like https://xxx.trycloudflare.com

// 3. Use as OpenAI API (local or via tunnel)
import openai
client = openai.OpenAI(base_url="http://localhost:{PORT}/v1", api_key="x")
// Or via tunnel: base_url="https://xxx.trycloudflare.com/v1"
resp = client.chat.completions.create(model="deepseek", messages=[{{"role":"user","content":"Summarize"}}])
</code></pre>
    </div>

    <div class="card" style="text-align:center; color:#666; font-size:0.85em;">
        Mookto Route v1.7.7 | Universal OpenAI-compatible API | providers: deepseek, gemini, chatgpt, kimi, glm, qwen, meta, arena<br>
        <a href="https://github.com/RubCut/ZeroAPI">Upstream source</a> | <a href="/test">Test</a> | <a href="/v1/models">Models</a> | <a href="/api/active-models">Active</a> | <a href="/api/tunnels">Tunnels</a> | <a href="/health">Health</a>
    </div>
    <script>setTimeout(()=>location.reload(), 5000);</script>
</body>
</html>
    """
    return HTMLResponse(content=html)

@app.get("/status", response_class=HTMLResponse)
async def legacy_status_page():
    return await dashboard()

@app.get("/health")
async def health():
    clients = ws_manager.get_all_clients()
    active_providers = list(get_active_providers())
    all_available_providers = set(active_providers)
    for c in clients:
        for p in c.providers:
            all_available_providers.add(p)
    tunnels = detect_tunnels_server(PORT)
    # Also include tunnels reported by clients? No, client tunnels are browser tabs, not server tunnels
    return {
        "status": "ok",
        "version": "1.7.7",
        "browsers_connected": len(clients),
        "active_providers": active_providers,
        "available_providers": list(all_available_providers),
        "auto_switch": True,
        "tunnels": tunnels,
        "tunnel_urls": [t["url"] for t in tunnels],
        "public_url": tunnels[0]["url"] if tunnels else None,
        "active_models": [m["id"] for m in ALL_MODELS if m["provider"] in all_available_providers or m["id"] in all_available_providers],
        "endpoints": {
            "default_chat": "POST /v1/chat/completions (Universal; separate extra browser tab)",
            "channels": {str(channel_id): f"POST /v1/channel/{channel_id}/chat/completions" for channel_id in range(1, 6)},
            "models": "GET /v1/models",
            "health": "GET /health"
        },
        "browsers": [c.to_dict() for c in clients],
        "mcp_servers": mcp_manager.health(),
        "uptime": time.time(),
    }

@app.get("/api/status")
async def api_status():
    data = await health()
    data["connected_clients"] = data.get("browsers_connected", 0)
    data["total_requests"] = 0
    return data

# --- Models endpoints with active filtering ---

@app.get("/v1/models")
async def list_models(active_only: bool = False, simple: bool = False):
    """
    For AI News plugin compatibility:
    - Default: return simple site-name models (deepseek, chatgpt, gemini...) always, so plugin dropdown shows all options
    - ?active_only=true: only models with connected browsers
    - ?simple=true: only simple 8 models + auto (for minimal UI)
    - ?simple=false (default false but we still prioritize simple): if no ?active_only, return simple models + auto (8) for plugin, full list for OpenAI SDK compatibility via ?simple=false&active_only=false returns all
    """
    clients = ws_manager.get_all_clients()
    active_providers = get_active_providers()
    
    SIMPLE_IDS = {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena","auto"}
    
    if active_only:
        if not clients:
            filtered = [m for m in ALL_MODELS if m["id"] in SIMPLE_IDS]
        else:
            filtered = [m for m in ALL_MODELS if (m["provider"] in active_providers or m["id"] in active_providers) and m["id"] in SIMPLE_IDS]
            if not filtered:
                filtered = [m for m in ALL_MODELS if m["id"] in SIMPLE_IDS and (m["provider"] in active_providers or m["id"] in active_providers)]
    else:
        if simple:
            filtered = [m for m in ALL_MODELS if m["id"] in SIMPLE_IDS]
        else:
            # Default for AI News plugin: return simple models always (so dropdown shows all), not filtered
            # This ensures fetch models works even if only 1 browser connected
            filtered = [m for m in ALL_MODELS if m["id"] in SIMPLE_IDS]
            # If client explicitly wants all, they can use ?simple=false&all=true? For now keep simple as default for plugin
            # To get full list, use /v1/models?simple=false&all=true via custom handling — we return simple for now for better UX

    # Sort simple first in defined order
    order = ["deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena","auto"]
    filtered.sort(key=lambda m: order.index(m["id"]) if m["id"] in order else 99)

    cards = []
    for m in filtered:
        cards.append(ModelCard(id=m["id"], owned_by=m["owned_by"]))
    return ModelList(data=cards)

@app.get("/v1/models/all")
async def list_all_models():
    """Full list for OpenAI SDK compatibility"""
    cards = [ModelCard(id=m["id"], owned_by=m["owned_by"]) for m in ALL_MODELS]
    return ModelList(data=cards)

@app.get("/v1/models/active")
async def list_active_models_v1():
    active_models, active_providers, clients = get_active_models_data()
    cards = [ModelCard(id=m["id"], owned_by=m["owned_by"]) for m in active_models]
    return {
        "object": "list",
        "data": [c.model_dump() for c in cards],
        "active_providers": list(active_providers),
        "active_models": [m["id"] for m in active_models],
        "browsers": [c.to_dict() for c in clients],
    }

@app.get("/api/active-models")
async def api_active_models():
    active_models, active_providers, clients = get_active_models_data()
    simple = [m for m in active_models if m["id"] in {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena","auto"}]
    return {
        "active_providers": list(active_providers),
        "active_models": [m["id"] for m in simple] if clients else [m["id"] for m in ALL_MODELS if m["id"] in {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena","auto"}],
        "all_active_models": [m["id"] for m in active_models],
        "models_detailed": active_models,
        "browsers": [c.to_dict() for c in clients],
        "browsers_count": len(clients),
        "timestamp": time.time(),
    }

@app.get("/api/models/active")
async def api_models_active_alias():
    return await api_active_models()

# --- Mookto Route test endpoints: /zeroapi/<model> like user requested ---
@app.get("/zeroapi")
async def zeroapi_root():
    active_models, active_providers, clients = get_active_models_data()
    return {
        "message": "Mookto Route test endpoints — use /zeroapi/{model} like /zeroapi/deepseek",
        "available_models": [m["id"] for m in ALL_MODELS if m["id"] in {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"}],
        "active_models": [m["id"] for m in active_models if m["id"] in {"deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"}] if clients else [],
        "active_providers": list(active_providers),
        "browsers_connected": len(clients),
        "examples": {
            "deepseek": "/zeroapi/deepseek",
            "gemini": "/zeroapi/gemini",
            "chatgpt": "/zeroapi/chatgpt",
            "test_all": "/api/test",
            "models": "/v1/models",
            "active": "/api/active-models"
        }
    }

@app.get("/zeroapi/{model_id}")
async def zeroapi_model_test(model_id: str):
    model_id = model_id.lower()
    if not is_valid_model(model_id):
        raise HTTPException(status_code=404, detail={"error": f"Model '{model_id}' not found. Available: deepseek, gemini, chatgpt, kimi, glm, qwen, meta, arena"})
    
    provider = get_provider_for_model(model_id)
    clients = ws_manager.get_all_clients()
    active_providers = get_active_providers()
    
    # Find browsers for this provider
    provider_clients = [c for c in clients if c.provider == provider]
    is_active = provider in active_providers
    
    # Domain hint
    domain = PROVIDER_DOMAINS.get(provider, f"https://{provider}.com")
    
    return {
        "model": model_id,
        "provider": provider,
        "status": "active" if is_active else "offline",
        "is_active": is_active,
        "browsers_for_provider": len(provider_clients),
        "browsers": [c.to_dict() for c in provider_clients],
        "all_active_providers": list(active_providers),
        "total_browsers": len(clients),
        "test": {
            "curl": f'curl http://localhost:{PORT}/v1/chat/completions -H "Content-Type: application/json" -d \'{{"model":"{model_id}","messages":[{{"role":"user","content":"Hello!"}}]}}\'',
            "openai_sdk": f'openai.OpenAI(base_url="http://localhost:{PORT}/v1", api_key="x").chat.completions.create(model="{model_id}", messages=[{{"role":"user","content":"Hello"}}])',
            "fetch_test": f"POST /api/test with {{\"model\":\"{model_id}\",\"prompt\":\"Hello\"}}"
        },
        "domain": domain,
        "message": f"Model {model_id} is {'ready [active]' if is_active else 'offline [offline] - open '+domain+' with extension and click Use this chat'}",
    }

@app.get("/api/test/{model_id}")
async def api_test_model_alias(model_id: str):
    return await zeroapi_model_test(model_id)

# --- General test API ---
@app.get("/api/test")
async def api_test_all():
    clients = ws_manager.get_all_clients()
    active_providers = get_active_providers()
    by_provider = {}
    for c in clients:
        by_provider[c.provider] = by_provider.get(c.provider, 0) + 1
    
    simple_models = ["deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"]
    test_results = []
    for m in simple_models:
        prov = get_provider_for_model(m)
        is_active = prov in active_providers
        test_results.append({
            "model": m,
            "provider": prov,
            "status": "active" if is_active else "offline",
            "browsers": by_provider.get(prov, 0),
            "test_url": f"/zeroapi/{m}",
            "ready": is_active
        })
    
    return {
        "status": "ok" if clients else "no_browsers",
        "message": f"{len(clients)} browsers connected, {len(active_providers)} providers active" if clients else "No browsers connected — open chat site with extension",
        "browsers_connected": len(clients),
        "active_providers": list(active_providers),
        "by_provider": by_provider,
        "models": test_results,
        "browsers": [c.to_dict() for c in clients],
        "endpoints": {
            "models": "/v1/models",
            "active_models": "/api/active-models",
            "test_model": "/zeroapi/{model} e.g. /zeroapi/deepseek",
            "chat": "POST /v1/chat/completions with model=deepseek/gemini/chatgpt",
            "channels": {str(channel_id): f"POST /v1/channel/{channel_id}/chat/completions" for channel_id in range(1, 6)}
        }
    }

@app.post("/api/test")
async def api_test_post(request: Request):
    try:
        data = await request.json()
    except:
        data = {}
    model = data.get("model", "deepseek")
    prompt = data.get("prompt", "Hello! Say hi in one sentence.")
    
    if not is_valid_model(model):
        raise HTTPException(status_code=400, detail={"error": f"Invalid model {model}"})
    
    provider = get_provider_for_model(model)
    client = await ws_manager.select_client(provider if provider != "auto" else None)
    if not client:
        return JSONResponse(status_code=503, content={
            "ok": False,
            "model": model,
            "provider": provider,
            "error": f"No browser for {provider}. Open {PROVIDER_DOMAINS.get(provider, provider)} and click Use this chat",
            "active_providers": list(get_active_providers())
        })
    
    request_id = f"test-{uuid.uuid4().hex[:8]}"
    payload = {
        "type": "chat_request",
        "id": request_id,
        "model": model,
        "provider": provider,
        "messages": [{"role": "user", "content": prompt}],
        "prompt": prompt,
        "stream": False,
    }
    try:
        result = await ws_manager.send_chat_request(client, request_id, payload, timeout=CHAT_TIMEOUT)
        if result.get("type") == "chat_error":
            return JSONResponse(status_code=500, content={"ok": False, "model": model, "error": result.get("error")})
        content = result.get("content", "") or result.get("text", "")
        return {
            "ok": True,
            "model": model,
            "provider": provider,
            "prompt": prompt,
            "response": content,
            "client": client.to_dict()
        }
    except asyncio.TimeoutError:
        return JSONResponse(status_code=504, content={"ok": False, "error": "Timeout — browser didn't respond"})
    except Exception as e:
        return JSONResponse(status_code=500, content={"ok": False, "error": str(e)})

@app.get("/test", response_class=HTMLResponse)
async def test_page():
    clients = ws_manager.get_all_clients()
    active = list(get_active_providers())
    options = "".join(f'<option value="{m}">{m} {"[active]" if m in active else "[offline]"}</option>' for m in ["deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"])
    return HTMLResponse(content=f"""
<!DOCTYPE html>
<html>
<head><title>Mookto Route Test</title><meta charset="utf-8">
<style>
body{{font-family:system-ui;max-width:800px;margin:0 auto;padding:20px;background:#0a0a0a;color:#e0e0e0}}
.card{{background:#1a1a1a;border:1px solid #333;border-radius:10px;padding:20px;margin:15px 0}}
input,select,textarea{{background:#222;border:1px solid #333;color:#fff;padding:8px 12px;border-radius:6px;width:100%;margin:5px 0}}
button{{background:#0a84ff;color:#fff;border:none;padding:10px 20px;border-radius:8px;cursor:pointer;font-weight:600}}
button:hover{{background:#0066cc}}
pre{{background:#111;padding:15px;border-radius:6px;overflow-x:auto;white-space:pre-wrap}}
.badge{{display:inline-block;padding:2px 8px;border-radius:10px;background:#222;border:1px solid #333;margin:2px;font-size:0.85em}}
.badge.active{{background:#0a2;color:#fff}}
</style>
</head>
<body>
<h1> Mookto Route Test — /zeroapi/deepseek style</h1>
<div class="card">
<h3>Active: {', '.join(active) if active else 'none — open chat tabs'} | Browsers: {len(clients)}</h3>
<div>{''.join(f'<span class="badge {"active" if m in active else ""}">{m} {"[active]" if m in active else "[offline]"}</span>' for m in ["deepseek","chatgpt","gemini","kimi","glm","qwen","meta","arena"])}</div>
<p>Fetch active models: <code>GET /api/active-models</code> | <code>GET /v1/models</code></p>
<p>Test model: <code>GET /zeroapi/deepseek</code> | <code>GET /zeroapi/gemini</code></p>
</div>
<div class="card">
<h3>Quick Test Chat</h3>
<label>Model (site name):</label>
<select id="model">{options}</select>
<label>Prompt:</label>
<textarea id="prompt" rows="3">Hello! Who are you? Reply in one sentence.</textarea>
<button onclick="testChat()">Test API (POST /api/test)</button>
<pre id="result">Result will appear here...</pre>
</div>
<div class="card">
<h3>Fetch Active Models (for AI News plugin)</h3>
<button onclick="fetchModels()">Fetch /api/active-models</button>
<pre id="models"></pre>
</div>
<script>
async function testChat(){{
  const model=document.getElementById('model').value;
  const prompt=document.getElementById('prompt').value;
  const resEl=document.getElementById('result');
  resEl.textContent='Sending to '+model+'...';
  try{{
    const r=await fetch('/api/test',{{method:'POST',headers:{{'Content-Type':'application/json'}},body:JSON.stringify({{model,prompt}})}});
    const j=await r.json();
    resEl.textContent=JSON.stringify(j,null,2);
  }}catch(e){{resEl.textContent='Error: '+e}}
}}
async function fetchModels(){{
  const el=document.getElementById('models');
  el.textContent='Fetching...';
  try{{
    const r=await fetch('/api/active-models'); const j=await r.json();
    el.textContent=JSON.stringify(j,null,2);
  }}catch(e){{el.textContent='Error: '+e}}
}}
fetchModels();
</script>
</body>
</html>
""")

@app.get("/v1/models/{model_id}")
async def get_model(model_id: str):
    for m in ALL_MODELS:
        if m["id"] == model_id:
            return ModelCard(id=m["id"], owned_by=m["owned_by"])
    # Generic if provider exists
    if is_valid_model(model_id):
        return ModelCard(id=model_id, owned_by="zeroapi")
    raise HTTPException(status_code=404, detail={"error": f"Model {model_id} not found"})

def normalize_stream_delta(chunk_msg: dict, accumulated: str) -> tuple[str, str]:
    """Return (new_delta, updated_accumulated) for bridge stream chunks.

    New extensions mark true incremental deltas explicitly. Older extension
    builds sent cumulative snapshots in the `delta` field, so keep compatibility
    with that shape while avoiding duplicate/mangled chunks from new builds.
    """
    delta_text = str(chunk_msg.get("delta", "") or "")
    if chunk_msg.get("delta_is_incremental"):
        return delta_text, accumulated + delta_text
    if not delta_text:
        delta_text = str(chunk_msg.get("content", "") or "")
    if not delta_text:
        return "", accumulated
    if len(delta_text) > len(accumulated) and delta_text.startswith(accumulated):
        return delta_text[len(accumulated):], delta_text
    return delta_text, accumulated + delta_text


async def handle_chat_completion(request: ChatCompletionRequest, channel_id: Optional[int] = None) -> Dict[str, Any]:
    if not is_valid_model(request.model):
        raise HTTPException(
            status_code=400,
            detail={
                "error": {
                    "message": f"Invalid model '{request.model}'. Available: {[m['id'] for m in ALL_MODELS if m['id'] in {'deepseek','chatgpt','gemini','kimi','glm','qwen','meta','arena','auto'}]}",
                    "type": "invalid_request_error",
                    "code": "model_not_found"
                }
            }
        )
    provider = request.provider or get_provider_for_model(request.model)
    client = await ws_manager.select_client(provider if provider != "auto" else None)
    if not client:
        raise HTTPException(
            status_code=503,
            detail={
                "error": {
                    "message": f"No browser connected for provider '{provider}'. Open {PROVIDER_DOMAINS.get(provider, provider)} in browser with Mookto Route extension installed and click 'Use this chat'. Active: {list(get_active_providers())}",
                    "type": "service_unavailable",
                    "code": "no_browser_connected",
                    "available_browsers": [c.to_dict() for c in ws_manager.get_all_clients()],
                    "active_providers": list(get_active_providers())
                }
            }
        )
    prompt, files = messages_to_prompt_and_files(request.messages)
    tool_mode = detect_tool_mode(request.messages, request.tools)
    request_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
    payload = {
        "type": "chat_request",
        "id": request_id,
        "model": request.model,
        "provider": provider,
        "messages": [m.model_dump() for m in request.messages],
        "prompt": prompt,
        "stream": request.stream,
        "temperature": request.temperature,
        "max_tokens": request.max_tokens,
        "session_id": request.session_id,
        "channel_id": channel_id,
        "route_mode": "dedicated" if channel_id is not None else "universal",
        "tools": request.tools,
        "tool_choice": request.tool_choice,
        "tool_mode": tool_mode,
        "files": files,
        "images": files,
    }
    if files:
        logger.info(f"Request {request_id} has {len(files)} file(s): {[f.get('filename') for f in files]}")
    logger.info(f"Routing chat request {request_id} model={request.model} provider={provider} tool_mode={tool_mode} tools={len(request.tools or [])} files={len(files)} -> client {client.id} ({client.provider})")
    if tool_mode == "none":
        logger.debug(f"Request {request_id} has no caller-supplied function tools; preserving the caller prompt/output protocol")
    if request.stream:
        return client, request_id, payload
    else:
        try:
            result = await ws_manager.send_chat_request(client, request_id, payload, timeout=CHAT_TIMEOUT)
            if result.get("type") == "chat_error":
                raise HTTPException(status_code=500, detail={"error": {"message": result.get("error", "Browser error"), "type": "browser_error"}})
            content = result.get("content", "") or result.get("text", "") or ""
            tool_calls, content = parse_provider_tool_calls(content, request.tools, request.tool_choice)
            if request.tools and not tool_calls and request.tool_choice != "none":
                logger.warning(f"Request {request_id}: provider returned plain text although {len(request.tools)} caller function tools were supplied; check client tool mode and provider tool compliance")
            choice = ChatCompletionResponseChoice(
                index=0,
                message=ChatMessage(role="assistant", content=content, tool_calls=tool_calls or None),
                finish_reason="tool_calls" if tool_calls else "stop"
            )
            prompt_tokens = estimate_tokens(prompt)
            completion_meter = content or (json.dumps(tool_calls, ensure_ascii=False) if tool_calls else "")
            completion_tokens = estimate_tokens(completion_meter)
            response = ChatCompletionResponse(
                model=request.model,
                choices=[choice],
                usage={
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens
                }
            )
            return response.model_dump()
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail={"error": {"message": "Browser timeout - no response from AI provider", "type": "timeout"}})
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Chat completion error: {e}")
            raise HTTPException(status_code=500, detail={"error": {"message": str(e), "type": "internal_error"}})

@app.post("/v1/chat/completions")
@app.post("/v1/channel/{channel_id}/chat/completions")
async def chat_completions(request: ChatCompletionRequest, channel_id: Optional[int] = None):
    if channel_id is not None and not 1 <= channel_id <= 5:
        raise HTTPException(status_code=404, detail={"error": {"message": "Channel must be between 1 and 5", "type": "invalid_request_error"}})
    if not is_valid_model(request.model):
        raise HTTPException(
            status_code=400,
            detail={
                "error": {
                    "message": f"Invalid model '{request.model}'. Use /v1/models to list available: deepseek, gemini, chatgpt, kimi, glm, qwen, meta, arena",
                    "type": "invalid_request_error",
                    "code": "model_not_found"
                }
            }
        )
    if request.stream:
        provider = request.provider or get_provider_for_model(request.model)
        client = await ws_manager.select_client(provider if provider != "auto" else None)
        if not client:
            raise HTTPException(status_code=503, detail={"error": {"message": f"No browser connected for provider '{provider}'", "type": "service_unavailable", "active": list(get_active_providers())}})
        prompt, files = messages_to_prompt_and_files(request.messages)
        tool_mode = detect_tool_mode(request.messages, request.tools)
        request_id = f"chatcmpl-{uuid.uuid4().hex[:12]}"
        payload = {
            "type": "chat_request",
            "id": request_id,
            "model": request.model,
            "provider": provider,
            "messages": [m.model_dump() for m in request.messages],
            "prompt": prompt,
            "stream": True,
            "temperature": request.temperature,
            "max_tokens": request.max_tokens,
            "channel_id": channel_id,
            "route_mode": "dedicated" if channel_id is not None else "universal",
            "tools": request.tools,
            "tool_choice": request.tool_choice,
            "tool_mode": tool_mode,
            "files": files,
            "images": files,
        }
        logger.info(f"Routing streaming request {request_id} model={request.model} provider={provider} tool_mode={tool_mode} tools={len(request.tools or [])} files={len(files)} -> client {client.id} ({client.provider})")
        if tool_mode == "none":
            logger.debug(f"Request {request_id} has no caller-supplied function tools; preserving the caller prompt/output protocol")
        async def event_generator():
            chat_id = f"chatcmpl-{uuid.uuid4().hex[:24]}"
            created = int(time.time())
            full_content = ""
            try:
                async for chunk_msg in ws_manager.send_chat_request_stream(client, request_id, payload, timeout=CHAT_TIMEOUT):
                    msg_type = chunk_msg.get("type")
                    if msg_type == "chat_chunk":
                        new_delta, full_content = normalize_stream_delta(chunk_msg, full_content)
                        # Buffer tool-enabled output until the final XML/JSON
                        # tool block can be validated and emitted as OpenAI deltas.
                        if new_delta and not request.tools:
                            chunk = ChatCompletionStreamResponse(
                                id=chat_id,
                                created=created,
                                model=request.model,
                                choices=[ChatCompletionStreamChoice(
                                    index=0,
                                    delta=DeltaMessage(content=new_delta),
                                    finish_reason=None
                                )]
                            )
                            yield f"data: {json.dumps(chunk.model_dump())}\n\n"
                    elif msg_type == "chat_done":
                        final_content = chunk_msg.get("content", full_content) or full_content
                        if request.tools:
                            tool_calls, clean_content = parse_provider_tool_calls(final_content, request.tools, request.tool_choice)
                            if tool_calls:
                                tool_delta = []
                                for index, call in enumerate(tool_calls):
                                    tool_delta.append({"index": index, **call})
                                chunk = ChatCompletionStreamResponse(
                                    id=chat_id, created=created, model=request.model,
                                    choices=[ChatCompletionStreamChoice(index=0, delta=DeltaMessage(tool_calls=tool_delta), finish_reason=None)]
                                )
                                yield f"data: {json.dumps(chunk.model_dump())}\n\n"
                                finish_reason = "tool_calls"
                            else:
                                logger.warning(f"Request {request_id}: provider returned plain text although {len(request.tools)} caller function tools were supplied; no structured tool call was detected")
                                if clean_content:
                                    chunk = ChatCompletionStreamResponse(
                                        id=chat_id, created=created, model=request.model,
                                        choices=[ChatCompletionStreamChoice(index=0, delta=DeltaMessage(content=clean_content), finish_reason=None)]
                                    )
                                    yield f"data: {json.dumps(chunk.model_dump())}\n\n"
                                finish_reason = "stop"
                        else:
                            if final_content and len(final_content) > len(full_content):
                                remaining = final_content[len(full_content):]
                                if remaining:
                                    chunk = ChatCompletionStreamResponse(
                                        id=chat_id,
                                        created=created,
                                        model=request.model,
                                        choices=[ChatCompletionStreamChoice(
                                            index=0,
                                            delta=DeltaMessage(content=remaining),
                                            finish_reason=None
                                        )]
                                    )
                                    yield f"data: {json.dumps(chunk.model_dump())}\n\n"
                            finish_reason = "stop"
                        final_chunk = ChatCompletionStreamResponse(
                            id=chat_id,
                            created=created,
                            model=request.model,
                            choices=[ChatCompletionStreamChoice(
                                index=0,
                                delta=DeltaMessage(),
                                finish_reason=finish_reason
                            )]
                        )
                        yield f"data: {json.dumps(final_chunk.model_dump())}\n\n"
                        yield "data: [DONE]\n\n"
                        break
                    elif msg_type == "stream_heartbeat":
                        # SSE comment: keeps idle-read timeouts in clients from
                        # expiring during long model-thinking or browser-queue waits.
                        yield ": zeroapi-keepalive\n\n"
                    elif msg_type == "chat_error":
                        error_msg = chunk_msg.get("error", "Unknown browser error")
                        err_chunk = ChatCompletionStreamResponse(
                            id=chat_id,
                            created=created,
                            model=request.model,
                            choices=[ChatCompletionStreamChoice(
                                index=0,
                                delta=DeltaMessage(content=f"Error: {error_msg}"),
                                finish_reason="stop"
                            )]
                        )
                        yield f"data: {json.dumps(err_chunk.model_dump())}\n\n"
                        yield "data: [DONE]\n\n"
                        break
            except Exception as e:
                logger.error(f"Streaming error: {e}")
                err_chunk = ChatCompletionStreamResponse(
                    id=chat_id,
                    created=created,
                    model=request.model,
                    choices=[ChatCompletionStreamChoice(
                        index=0,
                        delta=DeltaMessage(content=f"Error: {str(e)}"),
                        finish_reason="stop"
                    )]
                )
                yield f"data: {json.dumps(err_chunk.model_dump())}\n\n"
                yield "data: [DONE]\n\n"
        return StreamingResponse(
            event_generator(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"}
        )
    else:
        result = await handle_chat_completion(request, channel_id=channel_id)
        if isinstance(result, dict):
            return JSONResponse(content=result)
        else:
            client, req_id, payload = result
            try:
                res = await ws_manager.send_chat_request(client, req_id, payload, timeout=CHAT_TIMEOUT)
                content = res.get("content", "") or res.get("text", "") or ""
                tool_calls, content = parse_provider_tool_calls(content, request.tools, request.tool_choice)
                choice = ChatCompletionResponseChoice(
                    index=0,
                    message=ChatMessage(role="assistant", content=content, tool_calls=tool_calls or None),
                    finish_reason="tool_calls" if tool_calls else "stop"
                )
                prompt_text = payload["prompt"]
                response = ChatCompletionResponse(
                    model=request.model,
                    choices=[choice],
                    usage={
                        "prompt_tokens": estimate_tokens(prompt_text),
                        "completion_tokens": estimate_tokens(content),
                        "total_tokens": estimate_tokens(prompt_text) + estimate_tokens(content)
                    }
                )
                return JSONResponse(content=response.model_dump())
            except Exception as e:
                raise HTTPException(status_code=500, detail={"error": {"message": str(e)}})

@app.post("/v1/completions")
async def completions(request: CompletionRequest):
    prompt = request.prompt if isinstance(request.prompt, str) else "\n".join(request.prompt)
    chat_req = ChatCompletionRequest(
        model=request.model,
        messages=[ChatMessage(role="user", content=prompt)],
        max_tokens=request.max_tokens,
        temperature=request.temperature,
        stream=request.stream
    )
    if request.stream:
        provider = get_provider_for_model(request.model)
        client = await ws_manager.select_client(provider if provider != "auto" else None)
        if not client:
            raise HTTPException(status_code=503, detail={"error": {"message": "No browser connected"}})
        request_id = f"cmpl-{uuid.uuid4().hex[:12]}"
        payload = {
            "type": "chat_request",
            "id": request_id,
            "model": request.model,
            "prompt": prompt,
            "messages": [{"role": "user", "content": prompt}],
            "stream": True,
        }
        async def gen():
            async for chunk_msg in ws_manager.send_chat_request_stream(client, request_id, payload, timeout=CHAT_TIMEOUT):
                if chunk_msg.get("type") == "stream_heartbeat":
                    yield ": zeroapi-keepalive\n\n"
                elif chunk_msg.get("type") == "chat_chunk":
                    delta = chunk_msg.get("delta", "")
                    resp = {
                        "id": request_id,
                        "object": "text_completion",
                        "created": int(time.time()),
                        "model": request.model,
                        "choices": [{"text": delta, "index": 0, "finish_reason": None}]
                    }
                    yield f"data: {json.dumps(resp)}\n\n"
                elif chunk_msg.get("type") == "chat_done":
                    resp = {
                        "id": request_id,
                        "object": "text_completion",
                        "created": int(time.time()),
                        "model": request.model,
                        "choices": [{"text": "", "index": 0, "finish_reason": "stop"}]
                    }
                    yield f"data: {json.dumps(resp)}\n\n"
                    yield "data: [DONE]\n\n"
                    break
        return StreamingResponse(
            gen(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"}
        )
    else:
        chat_req = ChatCompletionRequest(
            model=request.model,
            messages=[ChatMessage(role="user", content=prompt)],
            max_tokens=request.max_tokens,
            temperature=request.temperature,
            stream=False
        )
        result = await handle_chat_completion(chat_req)
        if isinstance(result, dict):
            content = result["choices"][0]["message"]["content"]
            comp_resp = CompletionResponse(
                model=request.model,
                choices=[CompletionResponseChoice(text=content, index=0, finish_reason="stop")],
                usage=result.get("usage", {})
            )
            return JSONResponse(content=comp_resp.model_dump())
        else:
            raise HTTPException(status_code=500, detail={"error": "Unexpected streaming response for non-streaming request"})

@app.post("/chat/completions")
async def chat_completions_legacy(request: ChatCompletionRequest):
    return await chat_completions(request)

@app.post("/api/tool/call")
async def tool_call(request: Request):
    data = await request.json()
    name = data.get("name")
    arguments = data.get("arguments", {})
    timeout = data.get("timeout", 120)
    try:
        result = await asyncio.to_thread(mcp_manager.call, name, arguments, timeout)
        return JSONResponse(content={"ok": True, **result})
    except Exception as e:
        return JSONResponse(content={"ok": False, "error": str(e)}, status_code=500)

@app.get("/api/browsers")
async def list_browsers():
    return {"browsers": [c.to_dict() for c in ws_manager.get_all_clients()], "active_providers": list(get_active_providers())}

@app.get("/api/tunnels")
async def list_tunnels():
    tunnels = detect_tunnels_server(PORT)
    from .config import TUNNEL_CONFIG, TUNNEL_ENABLED, TUNNEL_PROVIDER, TUNNEL_AUTO_START
    return {
        "tunnels": tunnels,
        "count": len(tunnels),
        "public_url": tunnels[0]["url"] if tunnels else None,
        "port": PORT,
        "autostart": {
            "enabled": TUNNEL_ENABLED,
            "provider": TUNNEL_PROVIDER,
            "auto_start": TUNNEL_AUTO_START,
            "config": TUNNEL_CONFIG
        },
        "message": f"{len(tunnels)} tunnel(s) active" if tunnels else "No tunnels detected. Enable autostart in zeroapi_config.json tunnel.enabled=true",
        "how_to": {
            "ngrok": f"ngrok http {PORT} (auto-detected via http://127.0.0.1:4040)",
            "cloudflare": f"cloudflared tunnel --url http://localhost:{PORT}",
            "localtunnel": f"lt --port {PORT} or npx localtunnel --port {PORT}",
            "bore": f"bore local {PORT} --to bore.pub",
            "manual": "Set tunnel_url in zeroapi_config.json or env ZEROAPI_TUNNEL_URL=https://xxx.trycloudflare.com",
            "autostart": {
                "description": "Set in zeroapi_config.json to auto-start tunnel on server start",
                "example": {
                    "tunnel": {
                        "enabled": True,
                        "provider": "cloudflare",
                        "auto_start": True,
                        "port": None,
                        "subdomain": "",
                        "custom_command": "",
                        "extra_args": ""
                    }
                },
                "providers": ["cloudflare", "ngrok", "localtunnel", "bore", "custom"],
                "cli": f"--tunnel-provider cloudflare --tunnel-autostart"
            }
        }
    }

@app.post("/api/tunnels/start")
async def start_tunnel_api(request: Request):
    """API to get autostart command - actual start is done by run_server.py"""
    try:
        data = await request.json()
    except:
        data = {}
    provider = data.get("provider", "cloudflare")
    port = data.get("port", PORT)
    
    commands = {
        "cloudflare": f"cloudflared tunnel --url http://localhost:{port}",
        "ngrok": f"ngrok http {port}",
        "localtunnel": f"lt --port {port}",
        "bore": f"bore local {port} --to bore.pub"
    }
    
    return {
        "provider": provider,
        "command": commands.get(provider, f"custom command for {provider}"),
        "port": port,
        "message": f"To auto-start, set in zeroapi_config.json: tunnel.enabled=true, provider={provider}, auto_start=true. Then restart server. Or run command manually.",
        "config_example": {
            "tunnel": {
                "enabled": True,
                "provider": provider,
                "auto_start": True,
                "port": port
            }
        }
    }

@app.get("/api/stats")
async def api_stats():
    clients = ws_manager.get_all_clients()
    by_provider = {}
    for c in clients:
        by_provider[c.provider] = by_provider.get(c.provider, 0) + 1
    return {
        "total_requests": ws_manager.total_requests if hasattr(ws_manager, 'total_requests') else 0,
        "connected_clients": len(clients),
        "active_providers": list(by_provider.keys()),
        "by_provider": by_provider,
        "browsers": [c.to_dict() for c in clients],
        "uptime": time.time()
    }

@app.get("/api/tools")
async def list_tools():
    return {"tools": mcp_manager.list_tools(), "servers": mcp_manager.health()}

@app.post("/v1/embeddings")
async def embeddings(request: Request):
    data = await request.json()
    model = data.get("model", "text-embedding-ada-002")
    input_text = data.get("input", "")
    import hashlib, random
    texts = input_text if isinstance(input_text, list) else [input_text]
    embeddings_data = []
    for idx, txt in enumerate(texts):
        h = hashlib.md5(txt.encode()).hexdigest()
        random.seed(int(h[:8], 16))
        emb = [random.uniform(-1, 1) for _ in range(1536)]
        norm = sum(x*x for x in emb) ** 0.5
        emb = [x/norm for x in emb] if norm else emb
        embeddings_data.append({"object": "embedding","index": idx,"embedding": emb})
    return {
        "object": "list",
        "data": embeddings_data,
        "model": model,
        "usage": {"prompt_tokens": sum(estimate_tokens(t) for t in texts),"total_tokens": sum(estimate_tokens(t) for t in texts)}
    }

@app.post("/v1/images/generations")
async def image_generations(request: Request):
    return JSONResponse(
        status_code=501,
        content={"error": {"message": "Image generation not supported in browser mode. Use chat with image generation capability via chat completions.", "type": "not_supported","code": "image_generation_not_supported"}}
    )

@app.get("/v1/engines")
async def list_engines():
    return await list_models()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
