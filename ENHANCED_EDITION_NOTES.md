# Mookto Route v1.7.7 — Release Notes

## What changed in v1.6.0 — Background response tracking

- Replaced the provider page's 180 ms response polling loop with `MutationObserver`-driven wake-ups. Provider DOM changes now wake the response tracker directly, even while its browser tab is inactive; a low-frequency timer remains only as a fallback for cancellation, timeouts and provider state changes that do not mutate the DOM.
- Incremental response deltas are forwarded through the extension background worker as soon as the provider page detects them. The background worker continues validating both request ID and owning tab ID before forwarding data to the local API WebSocket.
- Final responses are delivered through the background worker without activating or focusing the provider tab. Foreground focus is still used only during the short prompt paste/upload/Send phase, because some providers (notably Gemini) can fail to submit from an inactive tab.
- The observer ignores Mookto Route's own status UI so status-label updates do not cause needless response scans.
- Added regression coverage for event-driven response detection and for forwarding a completed response while its provider tab is inactive.


## What changed in v1.5.0 — Focus-safe submit locking and stream keepalives

- Removed the provider-switch auto-focus side effect. Provider switching now updates active-provider metadata only; it cannot activate an anchor tab while another request is pasting or clicking Send.
- Serialized provider-anchor updates so parallel requests across providers cannot race while reading/updating the active provider.
- Added an explicit `submitting` state to each content-script tab. This state covers paste, attachment upload and the Send action, separate from the much longer model-generation state.
- If a send acknowledgement is delayed, the background worker checks the tab's `submitting` state and keeps the global foreground-send lock until the page confirms the submit phase has ended. This prevents it from switching to another tab in the middle of a paste/send operation.
- Increased the send-acknowledgement window to five minutes for large prompts and attachments.
- Increased the browser-side provider response wait from 10 to 30 minutes, matching the server's default request timeout.
- Added SSE comment keepalives every 10 seconds while a streaming request waits in the tab queue or a provider is thinking without visible output. These comments are transport-only and do not enter the model prompt or response text.
- Added `Cache-Control: no-cache, no-transform` and `X-Accel-Buffering: no` headers to streaming endpoints.
- Removed the obsolete Auto-focus-tab popup toggle. Mookto Route now borrows focus only for the exact prompt submission and restores the previous tab after acknowledgement.
- Added regression tests proving that a ChatGPT request cannot steal focus while a Gemini request is still submitting, and that silent streams emit keepalive events.

## What changed in v1.4.0 — Request isolation, response ownership and faster pool startup

- Fixed stale-response collection by anchoring each request to the first assistant turn created after its baseline assistant count.
- Reused Gemini/ChatGPT tabs start a fresh chat before each stateless API request, reducing conversation contamination and history growth.
- The background worker validates request ID plus owning tab ID for every streamed chunk, final response and error.
- Streaming forwards incremental deltas separately from cumulative content snapshots.
- The provider pool warms multiple tabs concurrently up to the five-tab cap.

## What changed in v1.3.1 — Foreground submit handshake

- Pool tabs are temporarily activated before prompt submission.
- After the provider confirms submission, the previous tab is restored; generation continues in the background.
- Gemini send-button detection verifies that a new user turn or generation has started.

## Upgrade instructions

1. Stop the Mookto Route server.
2. Extract this ZIP into a new permanent folder; do not overwrite a folder Chrome is currently loading.
3. Open `chrome://extensions`. Remove the previous unpacked Mookto Route extension entry.
4. Click **Load unpacked** and select the new `zeroapi-extension` folder. Verify Chrome shows extension version **1.7.7**.
5. Close all ChatGPT/Gemini provider tabs, then reopen fresh logged-in tabs.
6. Start the server with `start_api.bat`.
7. The tab pool opens additional provider tabs on demand up to five per provider and reuses idle tabs.
8. Keep the API URL and key: `http://127.0.0.1:8000/v1`, key `zeroapi`.

## Verification performed

- JavaScript syntax checks for all extension scripts and regression tests.
- Python compilation and the complete server test suite (17 tests passed).
- Content-script FIFO and stale-assistant-turn tests.
- Five-tab pool scheduling, wrong-tab response rejection and idle-tab reuse tests.
- Cross-provider focus-lock regression test: a ChatGPT request arriving during Gemini's paste/Send phase cannot activate the ChatGPT tab before Gemini confirms submission.
- Event-driven response tracker test: a provider DOM mutation wakes response detection immediately without waiting for the timer fallback.
- Inactive-tab response forwarding test: final responses from inactive provider tabs reach the local API WebSocket without activating those tabs.
- Stream-heartbeat test: silent stream periods yield transport heartbeat events and clean up correctly.
- ZIP integrity validation.

A live test against the user's signed-in Gemini account and SkyrimNet is not available in this build environment. SSE heartbeat comments usually prevent idle-read timeouts, but they cannot override a client-side total request deadline. Provider rate limits and parallel-session restrictions also remain outside Mookto Route's control.


## v1.7.0 — Five fixed API channels

- Added `/v1/channel/1/chat/completions` through `/v1/channel/5/chat/completions`.
- Added one persistent tab assignment and FIFO queue per channel.
- Channel assignments persist in extension storage and are cleared when a pinned tab closes.
- `/v1/chat/completions` is now the Universal lane, with its own persistent provider tab and FIFO queue separate from Channels 1–5. This normally gives six independent browser tabs when all five fixed channels are in use.
- Independent channel generation is parallel; short foreground paste/submit remains globally serialized for provider UI safety.


## v1.7.1 — Universal endpoint isolation

- Converted the default `POST /v1/chat/completions` route into a dedicated Universal lane.
- Universal maintains a provider-specific pinned browser tab and FIFO queue, separate from Channels 1–5.
- When all five fixed Gemini channels are already pinned, the first Universal request creates/claims a sixth Gemini tab.
- Channel and Universal assignments are persisted independently and cleaned up when tabs close.
- Added regression tests for default-route Universal metadata and six-tab routing isolation.


## v1.7.2 — Backend-only provider mode
- Added a compact backend-mode instruction to every provider request through the shared API handler.
- Tells providers not to invoke browser/provider tools or UI features such as web search, Canvas, code interpreter, image generation, connectors, or file actions.
- Preserves caller-defined output schemas, including JSON/XML/game-action text, while instructing the model to return assistant content only; the API server creates the OpenAI-compatible response envelope.
- Applies consistently to all supported provider tabs, Channels 1–5, and the Universal endpoint.


## v1.7.5 — Cline-compatible XML tool bridge

- Replaced the provider-facing private JSON marker instruction with a familiar Cline-style XML tool-call format when OpenAI `tools` are supplied.
- The extension injects the exact caller tool names, descriptions and argument schemas into the Gemini browser prompt. For workspace actions it instructs the model to return `<exact_tool_name><argument>...</argument></exact_tool_name>` instead of pasting a complete file as a chat answer.
- Code/HTML/XML argument values are instructed to use CDATA so markup inside file content is not mistaken for tool syntax.
- The server parses returned XML, validates tool names and required arguments against the original OpenAI schema, then converts calls into standard `message.tool_calls` / `finish_reason: tool_calls` (or streaming `delta.tool_calls`).
- Previous Mookto Route JSON marker / JSON tool-call response formats remain accepted for backward compatibility.
- Cline XML-only mode (`tools=[]`, Cline's own tool instructions present) is preserved as-is; Mookto Route does not replace Cline's legacy XML protocol.
- Added warnings when Cline sends tool schemas but the browser model still returns plain text. Server diagnostics continue to show `tool_mode` and tool count.

### Cline + Gemini setup and diagnosis

- Use Cline **Act mode** for tasks that must read or modify the workspace. Plan mode can intentionally omit action tools.
- In Cline's OpenAI-compatible model configuration, enable the tool/function-calling capability (shown as Computer Use / tool calling where available). If Cline sends native tools, the Mookto Route log should show `tool_mode=openai tools=N` with `N > 0`.
- With Native Tool Calling enabled, Mookto Route relays the schema to the browser model using XML-style instructions, then converts the model's XML tool block into a real OpenAI tool call for Cline to execute.
- If using Cline's legacy XML mode, the log should show `tool_mode=cline_xml tools=0` and the original Cline XML tool instructions are preserved.
- If the log shows `tool_mode=none tools=0`, Cline sent neither native tool definitions nor XML tool instructions. This is a Cline configuration/capability issue; a prompt inside Mookto Route cannot reconstruct tools that the client did not send.
- Some Cline 4.1.11/4.1.12 custom OpenAI-compatible model configurations have been reported to silently omit tool definitions due to persisted capability state. The reported workaround is to back up and rebuild Cline's `providers.json` and `models.json` settings as described in Cline issue #13463; do not delete `globalState.json`. Check the issue and your installed Cline version before changing those files.

Cline itself executes workspace tools and returns the results. Mookto Route only translates the browser model's XML tool request into the OpenAI-compatible API response; Mookto Route never executes Cline's tools.

### v1.7.5 verification

- 37 Python tests passed, including XML-to-OpenAI conversion, multiple calls, CDATA file content, required-argument validation and legacy JSON compatibility.
- All JavaScript regression tests passed, including provider prompt construction.
- Python compilation and extension syntax checks passed.
- ZIP integrity checked after packaging.
- No live test against the user's logged-in Gemini and Cline session was possible in this environment; the server diagnostic must be checked after installation.


## v1.7.6 — Cline XML-mode reliability fix

- Defined the missing legacy `CLINE_XML_PROTOCOL_PROMPT` constant so XML-only Cline requests cannot fail in the extension prompt builder.
- Strengthened the native OpenAI-tools prompt: one exact declared XML tool call per response for workspace actions; no flat code dump, plan, or prose instead of the tool call.
- Kept the provider-site tool block separate from caller/agent tools. Cline's tools remain authorized; Gemini website tools remain prohibited.
- Updated package/version metadata and troubleshooting guidance.

### Diagnose before changing more prompts

Enable Mookto Route logs with `L` in the CMD window, then send one small Act-mode Cline task such as “Create `zeroapi-tool-test.txt` containing `tool test`.” Read the request line:

- `tool_mode=openai tools=N` where `N > 0`: Cline sent native tool schemas. If Gemini still emits a flat answer, the browser model ignored the XML tool-call instruction; Mookto Route logs this explicitly.
- `tool_mode=cline_xml tools=0`: Cline sent its legacy XML instructions; Mookto Route preserves that protocol and adds a reminder.
- `tool_mode=none tools=0`: Cline sent neither native schemas nor XML tool instructions. This is upstream Cline configuration/capability or mode behavior; no Mookto Route prompt can reconstruct missing workspace tools. Use Act mode and enable tool/function-calling support in the custom OpenAI-compatible model configuration.

Cline's custom OpenAI-compatible models have had a reported capability-state regression that silently omits `tools`; see [Cline issue #13463](https://github.com/cline/cline/issues/13463). The reported settings rebuild workaround is version-specific: back up `providers.json` and `models.json`, do not delete `globalState.json`, and follow the issue only if the installed Cline version matches.

A browser model that does not reliably follow tool protocols may continue returning plain text even when schemas are present. This is a provider-model limitation, not something a prompt can guarantee away. No live Cline/Gemini account test was possible in this build environment.


## v1.7.7 — Universal caller protocol and SkyrimNet preservation

- Replaced workspace/Cline-specific native-tool wording with a generic OpenAI function-tool bridge that applies to any client sending a `tools` array.
- Backend-mode instruction now preserves the caller's exact system/developer instructions and output schema, including SkyrimNet JSON/XML/game-action payloads. It blocks only provider-website UI features.
- No tool protocol is injected into plain Chat Completions calls with no caller-provided tools. This prevents SkyrimNet's prompt-driven NPC action responses from being rewritten as code-agent tool calls.
- Kept Cline legacy XML compatibility as an optional detected path; it no longer defines the overall product behavior.
- Added regression tests for SkyrimNet-style JSON and XML action payload preservation without an OpenAI tools array.
- Updated server banners, extension manifest, documentation and setup instructions to version 1.7.7.

### Universal compatibility notes

Mookto Route implements OpenAI-style Chat Completions and streaming, not every OpenAI API family (for example, `/v1/responses`). Browser chat pages may not honor every API sampling parameter. Function tool calls are adapted by prompting the browser model for schema-bound XML and converting the result to standard OpenAI `tool_calls`; the client executes its own tools. This is not native tool calling inside the provider website, and reliability still depends on the selected browser model.

### SkyrimNet notes

SkyrimNet supports OpenAI-style API endpoints and uses separate task models/prompts for dialogue, action selection, memory, vision and other jobs. Its NPC action system is separate from code-agent workspace tools; this release preserves SkyrimNet's request output when no OpenAI `tools` array is supplied. The README includes full Universal + five-channel Gemini endpoint examples. No live test against the user's SkyrimNet installation or provider account was possible in this environment.
