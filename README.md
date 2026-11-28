# Mookto Route — OpenAI-Compatible Browser AI Bridge

Mookto Route connects ChatGPT, DeepSeek, Gemini, Kimi, GLM, Qwen, Meta AI, and Arena browser sessions to a local OpenAI-compatible API. Your signed-in browser sessions power the requests.

![Version](https://img.shields.io/badge/version-1.7.7-blue)
![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)
![License](https://img.shields.io/badge/license-GPL--3.0-blue)

Mookto Route is the branded release of the existing ZeroAPI browser bridge, built on the earlier ZeroScript work by sebattfg. Upstream attribution and the original GPL-3.0 license are retained; this release changes the project identity and presentation, not the underlying behavior.

## Project identity

**Mookto Route** is the product name for this distribution. It remains compatible with the existing API routes, model IDs, configuration keys, and browser-extension internals so existing setups continue to work. This is a rebrand of the existing project, not a claim that the upstream code was authored from scratch. The original ZeroAPI / ZeroScript lineage and GPL-3.0 license are preserved.

Upstream reference: [RubCut/ZeroAPI](https://github.com/RubCut/ZeroAPI).

## Features

- OpenAI-compatible: Works with OpenAI SDK, SkyrimNet, OpenCode, Kilo Code, Aider, Cline, LangChain, OpenWebUI, and other OpenAI Chat Completions clients (subject to client/model feature support).
- Site names as models: `deepseek`, `chatgpt`, `gemini`, `kimi`, `glm`, `qwen`, `meta`, `arena`, `auto`
- File support: Any file type via `image_url` or `file` parts, auto-cleared after insertion
- Provider routing: Each model request is assigned to an idle tab for its matching provider
- Tunnel detection + auto-start: Detects public URLs from ngrok, Cloudflare, localtunnel, bore; can auto-start tunnel from config
- Compact UI: Clean console with server URLs, models, controls
- Same-provider tab pool: automatically opens up to five separate fresh-chat tabs on demand, uses any idle tab, and reuses older tabs as soon as they become free
- Queue-aware timeout: default 30 minutes, configurable with `chat_timeout_seconds` or `ZEROAPI_CHAT_TIMEOUT`
- Config file: `zeroapi_config.json` for ports, keys, models, tunnels

## Universal OpenAI-compatible API: five fixed channels + Universal lane (v1.7.7)

### Caller-aware backend mode + generic function-tool bridge (v1.7.7)
Every request is treated as an OpenAI Chat Completions request from an external caller. Mookto Route tells the browser model to preserve the caller's system/developer instructions and exact output format (plain text, JSON, XML, game-action payloads, or other structured formats). It blocks only the provider website's own UI features and tools, such as its built-in Canvas/search/code interpreter; it does not disable tools or action protocols supplied by the caller.

When a client sends an OpenAI `tools` array, Mookto Route passes the declared names, descriptions, schemas and `tool_choice` to the browser model. Since browser chat pages do not expose a native OpenAI function-call API, the model is asked to emit a compact, schema-bound XML call. Mookto Route validates that call against the caller's tool schema and returns a standard OpenAI `message.tool_calls` response with `finish_reason: "tool_calls"` (or a streaming `delta.tool_calls`). The calling application—not Mookto Route—executes its tools and sends tool results on the next turn. This adapter is generic; it is not tied to Cline.

When no OpenAI `tools` array is supplied, Mookto Route does not invent or force a tool protocol. It preserves the caller's own instructions and structured output. This is important for SkyrimNet, whose NPC dialogue, action selection, memory and other tasks use SkyrimNet's own prompt templates and output formats. Cline's legacy XML instructions are only specially recognized when they are actually present in the incoming request.


Each provider has its own pool of up to five browser tabs. Mookto Route first checks every open tab for that provider and sends a request to the oldest idle tab. If all current tabs are busy, it opens fresh provider tabs on demand in the same Chrome profile and uses the same signed-in account. New pool slots are warmed concurrently instead of waiting for each page load serially.

When an older tab finishes, it becomes eligible for the next request and is reused; pool tabs stay open instead of being discarded. If all five are busy, later requests wait in a FIFO queue until a tab becomes idle. Each individual browser tab handles one prompt at a time, while different tabs can generate in parallel. Different providers have independent pools.

For providers that support it, a reused tab starts a fresh chat before every API request. This keeps OpenAI-style requests isolated instead of accidentally appending each new request to the previous browser conversation. The response collector reads only the assistant turn created after that request's baseline count. Responses and chunks are accepted only from the browser tab that owns that request ID. Streaming deltas are forwarded separately from cumulative content snapshots to avoid duplicated/garbled text.

Pool tabs are briefly activated for prompt submission and the previously active tab is restored after the provider confirms the send action; generation then continues in the background. The foreground send phase has one global lock. Provider-switch metadata updates never activate a tab, so a new request cannot steal focus while another tab is still pasting, uploading, or clicking Send. If a send acknowledgement times out, the background worker checks the tab's explicit `submitting` state before releasing the focus lock.

Streaming responses emit an SSE comment heartbeat every 10 seconds while the browser is queued or a model is thinking without producing visible tokens. This keeps idle-read timeouts in client applications from expiring during long silent periods. The browser-side response wait is 30 minutes, matching the server's default 1800-second request timeout. Provider websites can still apply their own rate limits or restrict parallel sessions; Mookto Route's five-tab pool is a local scheduling limit.

Response tracking is event-driven: a `MutationObserver` watches the provider page for reply text and generation-state changes, then the content script sends deltas/final output to the extension background worker. The worker validates the request ID and owning tab ID, then forwards the response to the local API WebSocket even when the provider tab is inactive. Browser focus is borrowed only for the short prompt-submission phase; it is not required to read or deliver the response.


### Five independent API channels + Universal endpoint (v1.7.7)

The original `/v1/chat/completions` endpoint is the **Universal** lane: it gets its own provider-specific browser tab, separate from the five fixed channels. Requests to the same provider are queued on that Universal tab, and a different provider gets its own Universal tab when needed. This makes the default route usable alongside all five dedicated channels.

Five fixed channel endpoints are also available:

- `POST /v1/channel/1/chat/completions`
- `POST /v1/channel/2/chat/completions`
- `POST /v1/channel/3/chat/completions`
- `POST /v1/channel/4/chat/completions`
- `POST /v1/channel/5/chat/completions`

Each channel is pinned to one browser tab and has its own FIFO request queue. Its tab is selected on the first request using the requested model/provider (for example `gemini` or `chatgpt`) and reused for later requests on that channel. Different channels can generate in parallel; prompt submission remains serialized briefly because provider sites may require the target tab to be foreground during paste/Send. A channel never borrows another channel's tab. Assignments are persisted in Chrome storage and cleared when their tab closes. If a channel's provider changes, that channel is assigned a new matching tab. The first request may open a new provider tab if no unassigned idle tab is available.

Example (OpenAI SDK):

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8000/v1/channel/1", api_key="zeroapi")
response = client.chat.completions.create(
    model="gemini",
    messages=[{"role": "user", "content": "Hello from channel 1"}],
    stream=True,
)
for chunk in response:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
```

Use a different base URL ending in `/v1/channel/2` through `/v1/channel/5` for other independent tabs. The default `/v1/chat/completions` URL uses a separate Universal tab, so the intended layout is five channel tabs plus one Universal tab. These routes isolate local browser requests; they do not create separate provider accounts or bypass provider rate limits.


## SkyrimNet setup (Gemini + six independent routes)

SkyrimNet documents support for any OpenAI-style API. Use the full completion URL `http://127.0.0.1:8000/v1/chat/completions`, API key `zeroapi`, and model `gemini` for the Universal route. To isolate high-traffic SkyrimNet task categories, set their individual model endpoint to one of the fixed channel URLs below (same key and model):

| SkyrimNet task | Endpoint | Purpose |
|---|---|---|
| Dialogue | `http://127.0.0.1:8000/v1/channel/1/chat/completions` | Main NPC conversations |
| GameMaster | `http://127.0.0.1:8000/v1/channel/2/chat/completions` | Scene direction |
| Memory | `http://127.0.0.1:8000/v1/channel/3/chat/completions` | Long-term memory tasks |
| Meta | `http://127.0.0.1:8000/v1/channel/4/chat/completions` | Context / speaker analysis |
| Decisions | `http://127.0.0.1:8000/v1/channel/5/chat/completions` | Mood and speaker decisions |
| Other / low-use tasks | `http://127.0.0.1:8000/v1/chat/completions` | Shared Universal lane |

Use `gemini` and `zeroapi` for all six routes. If SkyrimNet presents a separate Base URL field and appends `/chat/completions` itself, enter the matching base (`http://127.0.0.1:8000/v1` or `.../v1/channel/N`) instead of the full URL. Keep SkyrimNet's original task prompts and output templates: Mookto Route does not convert in-game action-selection text into Cline workspace tools when no OpenAI `tools` array is present.

The five fixed channels each own a separate Gemini tab, and the Universal route owns a sixth. Requests queued on the same route are processed sequentially; different routes can generate concurrently. Provider/account rate limits still apply.

### Compatibility scope and honest limits

- Implements OpenAI-style **Chat Completions** at `/v1/chat/completions`, `/v1/models`, and the five channel variants; streaming uses SSE.
- OpenAI function tools are adapted through a browser-model XML representation and converted back into standard `tool_calls`. This is a compatibility shim, not native function calling inside the provider website; the model must follow the tool-call instruction.
- It is not a complete clone of every OpenAI API: `/v1/responses` is not implemented. Browser UI providers may not honor all sampling controls (such as `top_p`, penalties, or token limits) even when a client sends them.
- SkyrimNet NPC action selection is distinct from a code agent's file/terminal tools. Mookto Route preserves SkyrimNet's prompt-driven structured outputs; the MCP tools SkyrimNet exposes on port 8889 are for external AI assistants, not automatically executed by Mookto Route.

## Coding-agent alternatives

Mookto Route is not tied to Cline. See [`docs/AGENT_CLIENT_ALTERNATIVES.md`](docs/AGENT_CLIENT_ALTERNATIVES.md) for setup examples for **Kilo Code** (closest IDE-style alternative), **OpenCode** (terminal-first agent), and **Aider** (Git-oriented CLI). The included `opencode.json` is configured for the local Universal endpoint.

## Supported Models

| Model ID | Provider | Site |
|----------|----------|------|
| `deepseek` | DeepSeek | chat.deepseek.com |
| `chatgpt` | ChatGPT | chatgpt.com |
| `gemini` | Gemini | gemini.google.com |
| `kimi` | Kimi K2 | kimi.ai |
| `glm` | GLM-4 | chat.z.ai |
| `qwen` | Qwen Turbo | chat.qwen.ai |
| `meta` | Meta AI | meta.ai |
| `arena` | Arena | arena.ai |
| `auto` | Any active tab | — |

Aliases also work: `deepseek-chat`, `deepseek-reasoner`, `gpt-4o`, `gpt-4o-mini`, `gemini-2.0-flash`, etc.

## Quick Start

### 1. Run Server

Windows: double-click `start_api.bat`

macOS/Linux: `./start_api.sh` or `python zeroapi.py`

```
 Mookto Route v1.7.7 | OpenAI-Compatible API Server
 ------------------------------------------------------------
 Status: RUNNING | Port: 8000 | Browsers: 0
 ------------------------------------------------------------

 Server
   Local:   http://localhost:8000
   Network: http://192.168.1.50:8000
   Public:  (none)

 Auth
   API Key: zeroapi

 Models
   deepseek  chatgpt  gemini  kimi  glm  qwen  meta  arena
   0 browsers, 0 providers, auto-switch: on

 Endpoints
   /  /v1/models  /v1/chat/completions  /v1/channel/1-5/chat/completions  /api/tunnels  /health
   Dashboard: http://localhost:8000/

 Logs: OFF | Tunnels: 0 | Providers: none
 ------------------------------------------------------------
 [L] Logs  [T] Tunnels  [S] Tunnel Start/Stop  [R] Reload  [C] Clear  [Q] Quit
 ------------------------------------------------------------
```

### 2. Install Extension

- Open `chrome://extensions` in Chrome/Edge/Brave
- Enable Developer mode
- Click Load unpacked
- Select `zeroapi-extension/` folder from this repo

### 3. Open AI Chat

Open https://chat.deepseek.com and log in.

### Upgrade from an older Enhanced Edition

For v1.7.7, remove the old unpacked Mookto Route entry in `chrome://extensions`, then use **Load unpacked** on this release's `zeroapi-extension` folder. Verify Chrome shows extension version **1.7.7**. Close all existing provider tabs (Gemini/ChatGPT/etc.) and reopen them so no old content script remains loaded. Five fixed channel tabs remain separate, and the default Universal endpoint owns an additional provider tab (six concurrent Gemini tabs when all five channels plus Universal are used).

Extension bar at bottom shows: `Mookto Route [deepseek] Active`. If not active, click `Use this chat`.

For other providers, open their sites in separate tabs.

### 4. Test API

```bash
curl http://localhost:8000/v1/models
```

```python
from openai import OpenAI

client = OpenAI(base_url="http://localhost:8000/v1", api_key="zeroapi")

resp = client.chat.completions.create(
    model="deepseek",
    messages=[{"role": "user", "content": "Hello!"}]
)
print(resp.choices[0].message.content)
```

## Tutorial: opencode + DeepSeek via Mookto Route

This is the recommended setup for local coding agent using your DeepSeek browser session.

### What is opencode?

opencode is an open-source AI coding agent that supports OpenAI-compatible providers. With Mookto Route, you can use DeepSeek (or any browser chat) as its engine without API keys.

### Step 1: Install opencode

https://opencode.ai

```bash
# macOS / Linux
curl -fsSL https://opencode.ai/install | bash

# or npm
npm i -g opencode-ai
```

Verify:

```bash
opencode --version
```

### Step 2: Start Mookto Route + DeepSeek

1. Run server: `python zeroapi.py` or `start_api.bat`
2. Load extension in browser
3. Open https://chat.deepseek.com, log in, make sure tab shows `Mookto Route [deepseek] Active`
4. Check dashboard http://localhost:8000/ — should show 1 browser connected, provider `deepseek`

### Step 3: Configure opencode to use Mookto Route

In your project root, create `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "zeroapi": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Mookto Route (local browser)",
      "options": {
        "baseURL": "http://localhost:8000/v1",
        "apiKey": "zeroapi"
      },
      "models": {
        "deepseek": {
          "name": "DeepSeek"
        }
      }
    }
  }
}
```

Or use the example file from this repo:

```bash
cp opencode.mookto-route.example.json opencode.json
```

If you want all models available, use this expanded version:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "zeroapi": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Mookto Route",
      "options": {
        "baseURL": "http://localhost:8000/v1",
        "apiKey": "zeroapi"
      },
      "models": {
        "deepseek": { "name": "DeepSeek" },
        "chatgpt": { "name": "ChatGPT" },
        "gemini": { "name": "Gemini" },
        "auto": { "name": "Auto" }
      }
    }
  },
  "model": "zeroapi/deepseek"
}
```

Set default model:

```json
{
  "model": "zeroapi/deepseek"
}
```

### Step 4: Run opencode

```bash
opencode
# or
opencode run "Explain this codebase"
```

opencode will now:

1. Call `http://localhost:8000/v1/chat/completions` with `model: deepseek`
2. Mookto Route server forwards prompt to your DeepSeek browser tab via WebSocket
3. Extension types prompt into chat.deepseek.com and reads response
4. Response streams back to opencode as OpenAI-compatible chunks

You should see streaming in opencode TUI, and in browser tab you will see messages appearing.

### Step 5: Tips for DeepSeek

- Keep DeepSeek tab visible (not minimized) — Chrome throttles background tabs
- DeepSeek has strong reasoning, good for code. Use `deepseek` model id.
- For files: opencode sends file context automatically, Mookto Route injects them via `image_url` parts and auto-clears after.
- If you request `gemini` but only `deepseek` tab open, Mookto Route will use `deepseek` anyway (or auto-switch if you have both tabs open and auto-switch enabled).

### Troubleshooting opencode

- `No browser connected`: Make sure extension shows Active and server shows Browsers: 1
- `Timeout`: DeepSeek may be thinking — wait 30s, check browser tab for errors
- `Model not found`: Check `opencode.json` provider id matches `zeroapi` and model is `deepseek`
- Browser tab not typing: Refresh chat.deepseek.com, click `Use this chat` again
- Want public URL for remote opencode: enable tunnel in `zeroapi_config.json` (see Tunnels section)

## Other Integrations

### OpenAI Python SDK

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8000/v1", api_key="zeroapi")
client.chat.completions.create(model="deepseek", messages=[{"role":"user","content":"hi"}])
```

### OpenWebUI

Settings -> Connections -> OpenAI -> Base URL: `http://localhost:8000/v1`, API Key: `zeroapi`

### LangChain

```python
from langchain_openai import ChatOpenAI
llm = ChatOpenAI(base_url="http://localhost:8000/v1", api_key="zeroapi", model="deepseek")
```

## Configuration

`zeroapi_config.json`:

```json
{
  "host": "0.0.0.0",
  "port": 8000,
  "api_key": "zeroapi",
  "log_enabled": false,
  "auto_switch_tabs": true,
  "notify_on_switch": true,
  "tunnel_auto_detect": true,
  "tunnel": {
    "enabled": false,
    "provider": "cloudflare",
    "auto_start": false,
    "port": null,
    "subdomain": "",
    "custom_command": "",
    "extra_args": ""
  },
  "models": ["deepseek", "chatgpt", "gemini", "kimi", "glm", "qwen", "meta", "arena", "auto"]
}
```

CLI args:

```bash
python zeroapi.py --port 8000 --api-key mykey --tunnel-provider cloudflare --tunnel-autostart
python zeroapi.py --no-ui
```

Env vars:

```bash
ZEROAPI_PORT=8000 ZEROAPI_API_KEY=zeroapi ZEROAPI_TUNNEL_URL=https://xxx.trycloudflare.com python zeroapi.py
```

## Tunnels — Public URL

Make local API public:

```bash
# Cloudflare (recommended)
cloudflared tunnel --url http://localhost:8000

# ngrok
ngrok http 8000

# localtunnel
lt --port 8000

# bore
bore local 8000 --to bore.pub
```

Auto-detection: Mookto Route auto-detects tunnel URLs from ngrok API (4040), cloudflared logs, env vars.

Auto-start from config:

```json
{
  "tunnel": {
    "enabled": true,
    "provider": "cloudflare",
    "auto_start": true
  }
}
```

Providers: `cloudflare`, `ngrok`, `localtunnel`, `bore`, `custom`

Then UI shows:

```
   Public:  https://abc.trycloudflare.com [cloudflare]
            https://abc.trycloudflare.com/v1/chat/completions
```

Use public URL in opencode.json:

```json
{
  "options": {
    "baseURL": "https://abc.trycloudflare.com/v1",
    "apiKey": "zeroapi"
  }
}
```

## API Endpoints

- `GET /` — Dashboard
- `GET /v1/models` — 9 simple models (site names)
- `GET /v1/models/all` — 21 models with aliases
- `GET /api/active-models` — active browsers
- `GET /api/tunnels` — tunnels + autostart config
- `POST /api/tunnels/start` — get start command for provider
- `GET /health` — health, tunnels, providers, auto_switch
- `GET /api/status` — status
- `POST /v1/chat/completions` — Universal OpenAI-compatible endpoint; uses a separate extra provider tab, streaming supported
- `POST /v1/completions` — legacy completions
- `POST /v1/embeddings` — dummy embeddings (1536 dim)

## How it Works

```
opencode / OpenAI Client
      |
      v
Mookto Route Server (FastAPI :8000) -- WebSocket :8000/ws
      |
      v
Extension (content script + background)
      |
      v
AI Chat Site (chat.deepseek.com, etc.)
```

Server selects browser tab by provider (model -> provider map). Extension uses provider-specific DOM logic to type prompt and read response. Streaming via incremental text diff.

## Development

```bash
pip install -r requirements.txt
python tests/test_server.py
python zeroapi.py --reload
```

## License

GPL-3.0 — Based on ZeroScript by sebattfg


## Caller tool compatibility (v1.7.7)

When any client sends an OpenAI `tools` array, Mookto Route passes the exact schema and asks the browser model for a compact XML tool-call representation that can be converted back to standard OpenAI `tool_calls`, such as:

```xml
<write_to_file>
  <path>index.html</path>
  <content><![CDATA[<!doctype html>...]]></content>
</write_to_file>
```

Mookto Route validates the XML call against the original schema and returns a standard OpenAI `tool_calls` response with `finish_reason: "tool_calls"`. The client—not Mookto Route—executes the requested tool and returns the result on the next turn. Legacy JSON tool-call responses remain supported.

### Client / agent diagnostics

1. Check that the client is sending a non-empty OpenAI `tools` array when native tool calling is enabled.
2. The server log should show `tool_mode=openai tools=N` where `N > 0`; Mookto Route cannot invent tools the client did not send.
3. `tool_mode=cline_xml tools=0` means the incoming system prompt contained Cline's legacy XML protocol, which Mookto Route preserves.
4. `tool_mode=none tools=0` is normal for plain chat and for SkyrimNet prompts that use their own output format; it is not an error by itself.

The browser model may still ignore a function-tool request. If schemas are present but it returns flat text, Mookto Route logs that no structured tool call was detected. Tool-call reliability depends on the selected model and the caller's protocol.


## Publish to GitHub

Create an empty repository named `mookto-route` under your GitHub account, then run these commands from this project folder:

```bash
git init -b main
git add .
git commit -m "Initial release: Mookto Route v1.7.7"
git remote add origin https://github.com/Mookto-Official/mookto-route.git
git push -u origin main
```
