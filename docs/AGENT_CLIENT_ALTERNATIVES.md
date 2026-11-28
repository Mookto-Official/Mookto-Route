# Agent clients that can use Mookto Route

Mookto Route exposes an OpenAI-compatible Chat Completions endpoint. These clients can use that endpoint as a custom provider, but agent features depend on each client's protocol and the selected browser model's ability to follow it.

## 1. Kilo Code — closest IDE-style alternative to Cline

Kilo Code supports custom OpenAI-compatible providers. In its Providers settings, choose **OpenAI Compatible** and enter:

- Base URL: `http://127.0.0.1:8000/v1`
- API key: `zeroapi`
- Model ID: `gemini`

For a custom model, Kilo's model configuration has a `tool_call` capability flag. Set it to `true` for the model so Kilo includes its agent tool definitions in requests. A ready-to-edit example is included as [`kilo.mookto-route.example.jsonc`](../kilo.mookto-route.example.jsonc). Merge its provider/model entry into your existing `kilo.jsonc` (do not overwrite unrelated settings):

```jsonc
{
  "$schema": "https://app.kilo.ai/config.json",
  "model": "openai-compatible/gemini",
  "provider": {
    "openai-compatible": {
      "options": {
        "apiKey": "zeroapi",
        "baseURL": "http://127.0.0.1:8000/v1"
      },
      "models": {
        "gemini": {
          "name": "Gemini via Mookto Route",
          "tool_call": true
        }
      }
    }
  }
}
```

Set `limit.context` and `limit.output` to the actual context/output limits of the Gemini model currently used by your browser account; do not guess those numbers. Kilo documents `tool_call` as the switch for a model's tool/function-calling support. Mookto Route adapts a caller-supplied `tools` schema into its browser XML bridge and converts a recognized call back to standard OpenAI `tool_calls`; this is not native tool execution by Gemini's website.

Official guide: https://kilo.ai/docs/ai-providers/openai-compatible

## 2. OpenCode — best terminal-first general agent

This package includes a current custom-provider configuration in `opencode.json`. Set the environment key before launching OpenCode:

PowerShell (current terminal):

```powershell
$env:ZEROAPI_API_KEY = "zeroapi"
```

Then launch OpenCode in your project directory. The checked-in config selects `zeroapi/gemini` and uses `http://127.0.0.1:8000/v1`. The model ID can be changed to another Mookto Route provider alias.

Official guide: https://opencode.ai/docs/providers

## 3. Aider — simple Git-oriented coding assistant

Aider supports any OpenAI-compatible API endpoint. In Windows PowerShell, set the endpoint and key for the current terminal, then run it in your repository:

```powershell
$env:OPENAI_API_BASE = "http://127.0.0.1:8000/v1"
$env:OPENAI_API_KEY = "zeroapi"
aider --model openai/gemini
```

Aider is a terminal pair-programmer with Git-based editing workflows; it is not a Cline-style VS Code side-panel clone. Its editing approach is not identical to Cline’s per-tool IDE actions, so verify the selected Gemini browser model returns the edit format Aider expects.

Official guide: https://aider.chat/docs/llms/openai-compat.html

## SkyrimNet is a separate use case

SkyrimNet does not need a coding-agent client. Configure its OpenAI-compatible model endpoint directly as described in the main README. Keep SkyrimNet's own NPC prompts and action output format; the Mookto Route tool bridge is only activated when an API request actually contains an OpenAI `tools` array.

## Compatibility notes

- Use Universal (`/v1/chat/completions`) for general clients unless you explicitly want a dedicated tab.
- Use `/v1/channel/1` through `/v1/channel/5` when you need fixed, separate tabs.
- OpenAI-compatible means the Chat Completions API shape, not every OpenAI product API. Mookto Route does not implement `/v1/responses`.
- Tool calls are a bridge: the web model must follow the caller's tool schema instructions and emit a recognized call. A prompt cannot guarantee tool behavior from a model that ignores tools. SkyrimNet’s own prompt-driven actions are a separate protocol and do not depend on Cline/Kilo function calling.
