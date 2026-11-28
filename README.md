<div align="center">

# Mookto Route

### Your browser. One local AI gateway. Multiple providers.

A lightweight, OpenAI-compatible bridge that connects supported browser AI sessions to local applications through a single API.

<p>
  <img alt="Version 1.7.7" src="https://img.shields.io/badge/version-1.7.7-2563eb?style=for-the-badge">
  <img alt="Python 3.9+" src="https://img.shields.io/badge/Python-3.9%2B-3776ab?style=for-the-badge&logo=python&logoColor=white">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Browser_Extension-Manifest_V3-16a34a?style=for-the-badge">
  <img alt="GPL 3.0" src="https://img.shields.io/badge/License-GPL--3.0-7c3aed?style=for-the-badge">
</p>

[Features](#-features) · [Quick Start](#-quick-start) · [API](#-api-reference) · [Configuration](#-configuration) · [Security](#-security-notes) · [Contributing](#-contributing)

</div>

---

## What is Mookto Route?

**Mookto Route** connects supported AI chat websites already open in your browser to a local API server. It provides a familiar OpenAI-style Chat Completions interface, allowing desktop applications, scripts, developer tools and other compatible clients to send requests to browser sessions.

Instead of configuring a separate provider integration in every client, point your applications to one local endpoint. Mookto Route handles provider routing, browser-tab selection, request queues, response collection and optional streaming.

The project has three main parts:

1. **Local API server** — accepts compatible requests and coordinates work.
2. **Browser extension** — connects the server to supported chat tabs.
3. **Client applications** — use the local API as a custom OpenAI-compatible provider.

Mookto Route uses sessions you have already signed in to. It does not create provider accounts, grant subscriptions or provide official provider API access.

## ✨ Features

- **One familiar API** — OpenAI-compatible Chat Completions for applications that support a custom base URL.
- **Multiple browser providers** — route requests to DeepSeek, ChatGPT, Gemini, Kimi, GLM, Qwen, Meta AI or Arena.
- **Six independent request lanes** — five fixed channels plus a separate Universal endpoint.
- **Isolated queues** — each fixed channel has its own FIFO queue; Universal requests are queued separately by provider.
- **Parallel work** — separate tabs can process requests concurrently, while each individual tab handles one prompt at a time.
- **Background response tracking** — responses are correlated with their originating request and browser tab, including while the tab is inactive.
- **Server-sent events** — stream response chunks in OpenAI-style SSE format, with periodic keep-alive comments during quiet periods.
- **Caller-defined tool bridge** — adapts supported OpenAI function-tool requests to a structured browser response and converts recognised calls back into OpenAI-style tool calls.
- **Image and file message parts** — forwards supported attachment formats through the browser extension; actual file support depends on the selected website.
- **Built-in dashboard** — view server status, connected providers, models, endpoints and tunnel information.
- **Optional tunnel support** — work with Cloudflare Tunnel, ngrok, LocalTunnel, bore or a custom command.
- **Simple configuration** — manage the host, port, timeout and tunnel options in one JSON file.

## 🌐 Supported providers

Use the model ID shown below in the <code>model</code> field of your API request.

| Model ID | Browser provider | Website |
|---|---|---|
| <code>deepseek</code> | DeepSeek | [chat.deepseek.com](https://chat.deepseek.com/) |
| <code>chatgpt</code> | ChatGPT | [chatgpt.com](https://chatgpt.com/) |
| <code>gemini</code> | Gemini | [gemini.google.com](https://gemini.google.com/) |
| <code>kimi</code> | Kimi | [kimi.ai](https://www.kimi.ai/) |
| <code>glm</code> | GLM / Z.ai | [chat.z.ai](https://chat.z.ai/) |
| <code>qwen</code> | Qwen | [chat.qwen.ai](https://chat.qwen.ai/) |
| <code>meta</code> | Meta AI | [meta.ai](https://www.meta.ai/) |
| <code>arena</code> | Arena | [arena.ai](https://arena.ai/) |
| <code>auto</code> | Any available provider | Selected automatically |

Additional aliases are available for compatibility, including <code>deepseek-chat</code>, <code>deepseek-reasoner</code>, <code>gpt-4o</code>, <code>gpt-4o-mini</code>, <code>gemini-2.0-flash</code>, <code>kimi-k2</code>, <code>glm-4</code> and <code>qwen-turbo</code>.

**Important:** Model IDs are routing aliases. The actual model, version, features and availability are determined by the provider website and the account currently signed in to that browser session. An alias does not unlock or guarantee access to a specific paid model.

## 🧭 How it works

~~~mermaid
flowchart TD
    A["Compatible client<br/>Desktop app / script / agent"] -->|"OpenAI-style HTTP request"| B["Mookto Route API server"]
    B <-->|"WebSocket messages"| C["Browser extension"]
    C --> D["Tab selection<br/>Queues and request tracking"]
    D --> E["Supported AI chat website"]
    E -->|"Generated response"| D
    D --> C
    C --> B
    B -->|"JSON response or SSE stream"| A
~~~

1. Your application sends a Chat Completions request to the local server.
2. The server resolves the requested model to a browser provider.
3. The extension selects the relevant tab or lane and submits the prompt.
4. The extension observes the provider response and associates it with the request ID.
5. The server returns a standard response or streams chunks to your application.

Browser focus is used for the short prompt-submission stage when required by a provider website. Response tracking continues in the background, and the previously active tab is restored after submission when possible.

## 🚀 Quick Start

### Requirements

- Windows, macOS or Linux
- Python 3.9 or newer
- Google Chrome or a compatible Chromium-based browser that supports Manifest V3 extensions
- An account signed in to a supported provider website
- An internet connection

### 1. Download the project

Download and extract this repository, or clone it:

~~~bash
git clone https://github.com/Mookto-Official/Mookto-Route.git
cd Mookto-Route
~~~

### 2. Start the local server

**Windows**

Double-click <code>start_api.bat</code>, or run:

~~~powershell
python -m pip install -r requirements.txt
python zeroapi.py
~~~

**macOS / Linux**

~~~bash
chmod +x start_api.sh
./start_api.sh
~~~

You can also start the server directly:

~~~bash
python zeroapi.py
~~~

The default port is **8000**. Once started, open:

- Dashboard: [http://127.0.0.1:8000/](http://127.0.0.1:8000/)
- Health check: [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health)
- Model list: [http://127.0.0.1:8000/v1/models](http://127.0.0.1:8000/v1/models)

### 3. Install the browser extension

1. Open <code>chrome://extensions</code> in your Chromium-based browser.
2. Turn on **Developer mode**.
3. Select **Load unpacked**.
4. Choose the <code>zeroapi-extension</code> folder from the project.
5. Keep the extension enabled.

The extension folder name is retained for compatibility with the existing project layout.

### 4. Connect a provider tab

1. Open a supported provider website in the same browser profile.
2. Sign in to the provider website.
3. Wait for the Mookto Route extension indicator to appear.
4. Select **Use this chat** when the tab is not yet active in the extension.
5. Check the local dashboard and confirm that the browser/provider is connected.

Repeat these steps for any other provider you plan to use. Keep the relevant browser tabs open while sending requests.

### 5. Send a test request

First, check that the server can list models:

~~~bash
curl http://127.0.0.1:8000/v1/models
~~~

Then send a chat request:

~~~bash
curl http://127.0.0.1:8000/v1/chat/completions -H "Content-Type: application/json" -H "Authorization: Bearer zeroapi" -d "{\"model\":\"deepseek\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello from Mookto Route\"}],\"stream\":false}"
~~~

The request is routed to a connected browser session matching the requested provider.

## 🔀 API routing: five channels + Universal

Mookto Route provides six separate request lanes.

| Lane | Endpoint | Behaviour |
|---|---|---|
| Universal | <code>/v1/chat/completions</code> | Separate provider-specific lane, managed independently from the fixed channels |
| Channel 1 | <code>/v1/channel/1/chat/completions</code> | Dedicated tab assignment and FIFO queue |
| Channel 2 | <code>/v1/channel/2/chat/completions</code> | Dedicated tab assignment and FIFO queue |
| Channel 3 | <code>/v1/channel/3/chat/completions</code> | Dedicated tab assignment and FIFO queue |
| Channel 4 | <code>/v1/channel/4/chat/completions</code> | Dedicated tab assignment and FIFO queue |
| Channel 5 | <code>/v1/channel/5/chat/completions</code> | Dedicated tab assignment and FIFO queue |

### Why use separate channels?

A single shared endpoint can become a bottleneck when several applications send requests at the same time. Fixed channels provide separate queues and persistent tab assignments, helping keep workloads apart.

- Requests sent to the same channel are processed in that channel's queue.
- Different channels can work independently.
- A channel is assigned a provider tab based on the requested model/provider.
- Changing the requested provider can cause the channel to be assigned a matching tab.
- Universal has its own separate routing and queue behaviour.

These lanes organise local browser work. They do **not** create separate provider accounts, increase provider quotas or bypass website rate limits.

### Python example — Universal endpoint

Install the OpenAI Python client:

~~~bash
python -m pip install openai
~~~

~~~python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8000/v1",
    api_key="zeroapi"
)

response = client.chat.completions.create(
    model="gemini",
    messages=[
        {"role": "system", "content": "You are a helpful assistant."},
        {"role": "user", "content": "Explain how a local API gateway works."}
    ]
)

print(response.choices[0].message.content)
~~~

### Python example — dedicated channel

Change the base URL to the channel you want to use:

~~~python
from openai import OpenAI

client = OpenAI(
    base_url="http://127.0.0.1:8000/v1/channel/1",
    api_key="zeroapi"
)

response = client.chat.completions.create(
    model="deepseek",
    messages=[{"role": "user", "content": "Hello from channel 1"}],
    stream=True
)

for chunk in response:
    if chunk.choices and chunk.choices[0].delta.content:
        print(chunk.choices[0].delta.content, end="", flush=True)
~~~

For other lanes, replace <code>/channel/1</code> with <code>/channel/2</code> through <code>/channel/5</code>.

## ⚡ Streaming and request handling

When <code>"stream": true</code> is included in a Chat Completions request, Mookto Route returns Server-Sent Events (SSE) in the OpenAI Chat Completions chunk format.

The extension tracks responses using request IDs and the originating browser tab. Incremental response updates are forwarded to the server, while the server sends separate content deltas to the client.

During periods when a browser request is queued or the provider is thinking without producing visible text, the stream sends a periodic SSE comment heartbeat. The default request timeout is **1,800 seconds (30 minutes)** and can be changed in configuration.

Actual response speed, parallel availability and maximum throughput still depend on the selected provider website, browser performance, account limits and network conditions.

## 🧰 Tool-call compatibility

Mookto Route can adapt caller-supplied OpenAI function tools.

When a request includes a <code>tools</code> array:

1. The server forwards the declared tool names, descriptions, parameter schemas and tool-choice setting.
2. The browser model is asked to return a compact structured representation of a tool call.
3. Mookto Route checks the returned structure against the caller's declared schema.
4. A recognised call is returned in the OpenAI-style <code>message.tool_calls</code> field, with <code>finish_reason: "tool_calls"</code>.
5. The calling application executes the tool and sends its result in a follow-up request.

This is a compatibility bridge, **not native function calling inside the provider website**. The selected model must follow the supplied tool instructions and return a recognisable structured call. A model may return ordinary text instead, and tool-call reliability can vary by model.

Mookto Route does not execute tools belonging to the calling application.

## 🔌 Client integrations

Any application that supports a custom OpenAI-compatible Chat Completions base URL can potentially connect to Mookto Route.

Examples include:

- OpenAI Python SDK and compatible SDKs
- OpenCode
- Kilo Code
- Cline
- Aider
- LangChain integrations using an OpenAI-compatible chat client
- Open WebUI and other self-hosted chat frontends

Compatibility depends on the features each client uses. A custom base URL does not imply support for every API endpoint or every advanced feature of that client.

### OpenCode example

The repository includes an example configuration file: <code>opencode.mookto-route.example.json</code>.

Copy it to <code>opencode.json</code> if you want to use the supplied example as your starting point:

~~~bash
cp opencode.mookto-route.example.json opencode.json
~~~

Review the selected model and local URL before starting OpenCode. Keep your existing configuration backed up before replacing or merging settings.

For additional client configuration examples, see the example files in the repository and the official documentation for your chosen client.

## 📚 API reference

### Core endpoints

| Method | Endpoint | Description |
|---|---|---|
| GET | <code>/</code> | Local dashboard |
| GET | <code>/health</code> | Health and connection status |
| GET | <code>/status</code> | HTML status page |
| GET | <code>/api/status</code> | Server status data |
| GET | <code>/v1/models</code> | Primary model IDs |
| GET | <code>/v1/models/all</code> | Full model and alias list |
| GET | <code>/v1/models/active</code> | Active models and browser status |
| GET | <code>/api/active-models</code> | Active provider/model details |
| POST | <code>/v1/chat/completions</code> | Universal Chat Completions |
| POST | <code>/v1/channel/1-5/chat/completions</code> | Five dedicated channel endpoints |
| POST | <code>/v1/completions</code> | Legacy completion format |
| GET | <code>/api/tunnels</code> | Tunnel status and configuration |
| POST | <code>/api/tunnels/start</code> | Tunnel start helper |
| GET | <code>/api/tools</code> | Registered external tool information |

See [docs/API.md](docs/API.md) for request formats, streaming examples, model routing and WebSocket message details.

### Common Chat Completions fields

The server accepts the common OpenAI Chat Completions structure, including:

- <code>model</code>
- <code>messages</code>
- <code>stream</code>
- <code>temperature</code>
- <code>max_tokens</code>
- <code>tools</code>
- <code>tool_choice</code>

Support for optional parameters depends on the provider website. Some parameters may be accepted by the API but ignored or interpreted differently by the browser model.

## ⚙️ Configuration

Edit <code>zeroapi_config.json</code> in the project root.

~~~json
{
  "host": "127.0.0.1",
  "port": 8000,
  "api_key": "change-this-local-client-value",
  "log_enabled": false,
  "theme": "dark",
  "auto_clear_files": true,
  "allowed_origins": ["*"],
  "default_model": "deepseek",
  "auto_switch_tabs": true,
  "notify_on_switch": true,
  "tunnel_auto_detect": true,
  "tunnel_url": "",
  "public_url": "",
  "external_urls": [],
  "tunnel": {
    "enabled": false,
    "provider": "cloudflare",
    "auto_start": false,
    "port": null,
    "subdomain": "",
    "custom_command": "",
    "extra_args": "",
    "url_file": ""
  },
  "models": [
    "deepseek",
    "chatgpt",
    "gemini",
    "kimi",
    "glm",
    "qwen",
    "meta",
    "arena",
    "auto"
  ],
  "chat_timeout_seconds": 1800
}
~~~

The example above uses <code>127.0.0.1</code> so the service listens only on the local machine. Review the host value in your local configuration before starting the server.

### Main settings

| Setting | Purpose |
|---|---|
| <code>host</code> | Network interface to bind, such as <code>127.0.0.1</code> or <code>0.0.0.0</code> |
| <code>port</code> | Local HTTP/WebSocket server port |
| <code>api_key</code> | Client compatibility value used in SDK configuration |
| <code>log_enabled</code> | Enable or disable server access logging |
| <code>default_model</code> | Default model label used by the configuration |
| <code>auto_switch_tabs</code> | Allow extension-side provider/tab switching |
| <code>notify_on_switch</code> | Show provider-switch notifications |
| <code>tunnel_auto_detect</code> | Detect supported tunnel URLs |
| <code>chat_timeout_seconds</code> | Maximum request wait time in seconds |
| <code>tunnel</code> | Optional tunnel provider and auto-start settings |

### Environment variables

The server recognises these environment variables:

| Variable | Purpose |
|---|---|
| <code>ZEROAPI_HOST</code> | Bind address |
| <code>ZEROAPI_PORT</code> | HTTP/WebSocket port |
| <code>ZEROAPI_API_KEY</code> | Client compatibility value |
| <code>ZEROAPI_CHAT_TIMEOUT</code> | Request timeout in seconds |
| <code>ZEROAPI_TUNNEL_URL</code> | Public tunnel URL |
| <code>ZEROAPI_PUBLIC_URL</code> | Public service URL |
| <code>ZEROAPI_TUNNEL_PROVIDER</code> | Tunnel provider |
| <code>ZEROAPI_WS_PORT</code> | WebSocket port |

### Command-line options

~~~bash
python zeroapi.py --port 8000
python zeroapi.py --host 127.0.0.1 --port 8000
python zeroapi.py --api-key local-client-value
python zeroapi.py --no-ui
python zeroapi.py --reload
python zeroapi.py --tunnel-provider cloudflare --tunnel-autostart
~~~

## 🌍 Optional public access with tunnels

Mookto Route can detect or start supported tunnel services so a remote client can reach your local server.

Examples:

~~~bash
# Cloudflare Tunnel
cloudflared tunnel --url http://127.0.0.1:8000

# ngrok
ngrok http 8000

# LocalTunnel
lt --port 8000

# bore
bore local 8000 --to bore.pub
~~~

Tunnel auto-start can be configured in <code>zeroapi_config.json</code>:

~~~json
{
  "tunnel": {
    "enabled": true,
    "provider": "cloudflare",
    "auto_start": true
  }
}
~~~

Use public tunnels only after reviewing the security notes below. A tunnel makes the service reachable from outside your computer; it does not automatically add authentication or access control.

## 🔐 Security notes

Please read before sharing the service with another device or exposing it through a tunnel.

- **The current API key field is not an authentication boundary.** In this release, it is a compatibility value for client configuration; requests are not protected by API-key verification. Do not rely on changing this value to secure the server.
- For local-only use, bind the server to <code>127.0.0.1</code>.
- Binding to <code>0.0.0.0</code> can make the service reachable from other devices on your network, depending on firewall rules.
- Do not expose the server directly to the public internet. Use a properly authenticated reverse proxy, VPN or other access-control layer before allowing remote access.
- Do not commit personal configuration, provider credentials, cookies, session data, private tunnel URLs or logs.
- Keep your browser and provider sessions private. Anyone with access to the connected browser profile may be able to use its signed-in sessions.
- Respect the rules and rate limits of each provider website.

## 🛠️ Troubleshooting

| Symptom | What to check |
|---|---|
| Dashboard does not open | Confirm the server is running and the configured port is correct. |
| No browser connected | Enable the extension, open a supported provider website and activate the chat tab. |
| Provider unavailable | Check that the matching provider tab is open and signed in. |
| Request waits in queue | Check whether the assigned tab is already handling another request. |
| Request times out | The provider may still be generating, a queue may be busy, or the website may have changed. Review the configured timeout and server logs. |
| Extension does not detect a page | Refresh the provider tab and confirm the extension has permission to run on that website. |
| Response is incomplete or duplicated | Reload the provider tab, check the extension/server versions and retry with a fresh chat. |
| Tool call returned as text | Confirm the client sent a non-empty <code>tools</code> array and try a model that follows the supplied schema reliably. |
| A model alias does not behave as expected | Remember that aliases route to websites; actual model selection is controlled by the provider session. |

Provider websites can change their interfaces without notice. A change to a site's page structure, login flow or response UI may require an adapter update.

## 🧪 Development and tests

Install the runtime dependencies:

~~~bash
python -m pip install -r requirements.txt
~~~

Start the server in development mode:

~~~bash
python zeroapi.py --reload
~~~

Python tests use pytest:

~~~bash
python -m pip install pytest
python -m pytest -q tests
~~~

The browser-extension regression scripts use Node.js. Run an individual script with:

~~~bash
node tests/test_universal_lane.js
~~~

Run the other JavaScript test files in the <code>tests</code> directory in the same way.

When reporting a bug, include the Mookto Route version, operating system, Python version, browser name/version, relevant redacted log lines and steps to reproduce. Remove private URLs, account details, cookies and other sensitive data first.

## 📁 Project structure

~~~text
Mookto-Route/
├── docs/                       # API and technical documentation
├── examples/                   # API client examples
├── server/                     # FastAPI server and WebSocket manager
├── tests/                      # Python and JavaScript regression tests
├── zeroapi-extension/          # Chromium Manifest V3 extension
│   ├── core/                   # Extension request handling
│   └── providers/              # Website-specific provider adapters
├── run_server.py               # Server launcher and terminal UI
├── zeroapi.py                  # Main entry point
├── zeroapi_config.json         # Local server configuration
├── requirements.txt            # Python dependencies
├── start_api.bat               # Windows launcher
├── start_api.sh                # macOS/Linux launcher
├── Dockerfile                  # Container build definition
└── docker-compose.yml          # Docker Compose example
~~~

## 🤝 Contributing

Community contributions are welcome.

- Search existing issues before opening a new one.
- Include clear reproduction steps and relevant, redacted logs.
- Keep provider-specific changes isolated where practical.
- Add or update regression tests when changing routing, queues, streaming or tool-call handling.
- Do not submit credentials, cookies, browser profiles, private configuration or personal data.
- Keep upstream license and attribution notices intact.

For larger changes, open an issue first so the intended behaviour can be discussed before implementation.

## 📜 License and acknowledgements

Mookto Route is distributed under the **GNU General Public License v3.0 (GPL-3.0)**. See the [LICENSE](LICENSE) file for the applicable terms.

This repository is a branded distribution of the existing ZeroAPI browser bridge and retains attribution to the earlier ZeroScript work by **sebattfg**. The upstream project is available at [RubCut/ZeroAPI](https://github.com/RubCut/ZeroAPI).

Mookto Route's branding does not claim original authorship of upstream components. Please retain the applicable copyright, license and attribution notices when redistributing or modifying the project.

---

<div align="center">

**Mookto Route · Built for a more connected browser workflow**

[Repository](https://github.com/Mookto-Official/Mookto-Route) · [Issues](https://github.com/Mookto-Official/Mookto-Route/issues) · [License](LICENSE)

<sub>Version 1.7.7</sub>

</div>
