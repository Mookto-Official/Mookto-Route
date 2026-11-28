# Mookto Route Enhanced Edition Extension v1.7.7 - OpenAI Compatible Browser Bridge

Turn ChatGPT, DeepSeek, Gemini, Kimi, GLM, Qwen, Arena or Meta AI into an OpenAI-compatible API server. **No Roblox remnants, pure API mode.**

Based on ZeroScript providers, but completely rewritten UI for API usage.

## What changed in v2.1 (by user request)

- **Old Start button → "Use this chat for API"** — click to set this chat tab as active handler for API requests
- **ZeroScript compatibility** — uses `za-` prefix for DOM (`#za-bar`, `#za-dot`, `#za-api-indicator`) vs ZeroScript's `zs-` prefix. Both extensions can be installed side-by-side, bars stack vertically (ZeroScript on top, Mookto Route below)
- **Removed all ZeroScript remnants** — deleted `core/config.js`, `core/parser.js`, test files, Roblox/MCP UI, Ko-fi/Robux buttons. Only API logic remains: `core/main.js` (API bar), `core/api_handler.js` (chat handling), `providers/*.js` (DOM automation)
- **New popup** — shows available chat tabs, lets you click to activate, no Roblox tools

## How it works

```
Your App (OpenAI SDK) -> Mookto Route Server (localhost:8000) -> WS -> Extension (za-bar + api_handler) -> AI Chat DOM -> Response
```

Extension injects prompt via `ZSProvider.typeAndSend` and reads response via `readAssistant` / `isGenerating`.

## Setup

### 1. Server
```bash
pip install -r ../requirements.txt
python ../run_server.py
# Dashboard: http://localhost:8000/
```

### 2. Extension
- `chrome://extensions` → Developer mode → Load unpacked → select `zeroapi-extension` folder
- Open https://chat.deepseek.com (recommended) → bar appears at top: `Mookto Route v2.1 DeepSeek | Ready | API: ready | [Use this chat for API]`
- Click ** Use this chat for API** → button becomes ` Active for API`, badge ` Active for API`

### 3. Use SDK
```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:8000/v1", api_key="zeroapi")
resp = client.chat.completions.create(model="deepseek-chat", messages=[{"role":"user","content":"Hello!"}])
print(resp.choices[0].message.content)
```

## Bar UI

- **Dot**: gray offline, blue ready, green active, yellow pulse busy
- **State**: "Active for API (DeepSeek)" / "Ready - click to use"
- **Badge**: API: offline / ready / Active for API / busy
- **Button**: "Use this chat for API" → sets this tab as preferred in `chrome.storage.local` (`zaActiveTab`) and notifies background. Background routes all requests for that provider to this tab first.
- **Dashboard link** → http://localhost:8000/
- **Menu (⋯)**: status, how it works, models for this tab, links to dashboard/docs/models

If ZeroScript is also installed, its `#zs-bar` stays at top:0 (z-index 2147483647), Mookto Route's `#za-bar` at top:44px (z-index 2147483645) — stacked, no overlap.

## Popup

- Shows API Server connected/offline
- Shows active chat (provider + URL)
- Lists all open chat tabs with provider badges, click to activate
- Buttons: Use this chat (current tab), Dashboard, Docs, Reconnect
- Compatibility box: detects ZeroScript extension

## Models / Routing

Model name → provider → tab:

- `deepseek-chat`, `deepseek-reasoner` → DeepSeek
- `gpt-4o`, `gpt-4`, `gpt-3.5-turbo` → ChatGPT
- `gemini-2.0-flash`, `gemini-1.5-pro` → Gemini
- `kimi-k2`, `kimi` → Kimi
- `glm-4` → GLM (z.ai)
- `qwen-turbo` → Qwen
- `llama-3`, `meta` → Meta AI
- `arena` → Arena
- `auto` → any tab (or active tab)

For an explicit model/provider, the background scans every tab for that provider and picks the oldest idle tab. If all are busy, it opens a fresh chat tab (up to five per provider). The `auto` model uses the selected/active provider tab.

## Files (clean)

```
zeroapi-extension/
  manifest.json (v1.6.0, no parser/config)
  background.js (API-only, no legacy bridge)
  overlay.css (za- prefix, coexistence with zs-)
  popup.html/js (API-only, Use this chat)
  core/
    main.js (API bar, 400 lines, not 4000)
    api_handler.js (chat handling, za- UI)
  providers/
    deepseek.js, chatgpt.js, gemini.js, etc. (ZSProvider interface)
```

No `config.js`, `parser.js`, `test-*.js`, no Roblox/MCP/Ko-fi code.

## Compatibility with ZeroScript

Both can be installed:
- Different extension IDs → separate backgrounds
- Different DOM prefixes → `zs-` vs `za-` → no ID collision
- CSS stacking: `body:has(#zs-bar) #za-bar { top:44px }`
- Storage: Mookto Route uses `zaActiveTab`, ZeroScript uses `zs*` keys → no overlap

You can have ZeroScript controlling Roblox Studio on one tab and Mookto Route serving OpenAI requests on another, or even same provider different tabs.

## License

GPL-3.0 — Based on ZeroScript providers by sebattfg. Mookto Route transformation: OpenAI API layer.

## Request queue (Enhanced Edition)

Each provider tab has its own FIFO queue. Only one prompt is sent to a tab's web composer at a time. Additional API requests wait in arrival order and are processed automatically after the active response completes. A tab accepts up to 100 waiting requests. Queue position and waiting count are written to the page console.

Separate tabs remain independent, so another provider tab can continue working while one tab is busy. Attachments are cleared synchronously after each request to prevent cleanup timers from removing files attached by the next queued request.


## Request serialization (Enhanced Edition v1.2.0)

Requests are queued in the background service worker by provider and by actual Chrome tab. The next request is not sent to a tab until the prior request for that tab has returned a final response or error and the content script reports the composer idle. This is intentional: a busy tab is waited on, not skipped or sent another prompt. The content-script FIFO remains as a second safety layer.


## Isolated on-demand provider tab pool (Enhanced Edition v1.6.0)

- The background worker scans all open tabs for the requested provider and checks the Mookto Route busy status in each tab.
- It routes each new request to the oldest idle tab first.
- If every existing tab for that provider is busy, it opens a new chat tab in the same Chrome profile, so the existing signed-in account/session is reused.
- It creates tabs only when needed and stops at five tabs per provider.
- When any tab becomes idle, the next queued request reuses that tab. Tabs stay open for future work.
- Each tab processes only one request at a time; up to five same-provider requests may run in parallel in separate tabs.
- Requests beyond the five active tabs wait in FIFO order. Provider pools are independent.
- Auto-created tabs open in the background and do not repeatedly steal focus.

New-chat entry points are currently configured in `background.js` under `PROVIDER_NEW_CHAT_URLS`. Provider UI or routing changes may require updating those URLs.


## v1.4.0 request isolation

- Reused Gemini/ChatGPT tabs start a new conversation before each stateless API request.
- Response collection targets the first assistant turn after the request baseline instead of reading the previous `lastAssistant()` turn.
- The background worker validates each chunk/final response/error against the exact tab leased to the request ID.
- Streaming deltas are forwarded separately from cumulative content snapshots.


## v1.5.0 focus and streaming reliability

- Provider-anchor changes are serialized and update metadata only; they never focus a tab.
- Foreground tab activation is allowed only inside one global serialized submit transaction, preventing another provider request from stealing focus while paste/upload/Send is in progress.
- Each tab reports `submitting` separately from response-generation `busy`; delayed send acknowledgements keep the foreground lock until the page confirms the submit phase has ended.
- The submit-acknowledgement window is five minutes for large prompts and attachments.
- Browser-side response polling is 30 minutes, matching the server's default request timeout.
- SSE streaming emits transport-only keepalive comments every 10 seconds during browser queue waits and model-thinking pauses.

## v1.6.0 background response tracking

- Provider reply detection uses `MutationObserver` as its primary wake-up signal rather than a rapid `setTimeout` polling loop. This makes reply updates responsive while a provider tab is inactive and avoids relying on tab activation to notice completed output.
- Low-frequency timer wake-ups remain as a fallback for cancellation, total timeouts and state changes that do not mutate the page DOM.
- Detected response chunks and final answers are sent to the extension background worker. It verifies that the message's request ID belongs to the sending tab before forwarding it through the local API WebSocket.
- The response-forwarding phase never activates or focuses the provider tab. Focus is still borrowed briefly to submit prompts on providers where background-tab sending is unreliable.


## Universal caller / agent compatibility (v1.7.7)

The extension treats the browser model as a backend for the requesting application. It blocks provider-site UI tools but preserves the caller's instructions, output formats, and declared tools.

- OpenAI `tools` requests: forwards tool schemas and `tool_choice`; the browser model emits the generic XML bridge format and Mookto Route converts it to standard OpenAI tool-call fields.
- Clients with their own system-message/XML protocol: their original instructions remain intact. Cline's legacy XML reminder is added only when Cline's protocol is detected.
- Plain Chat Completions requests with no `tools` array: caller's text/JSON/XML/game-action response format is preserved; no tool protocol is invented.

Mookto Route never executes tools owned by an external client. The client receives the tool-call response, executes its own tools, then sends the tool results on the next request. SkyrimNet's prompt-driven NPC action output is preserved separately from editor-agent tools.
