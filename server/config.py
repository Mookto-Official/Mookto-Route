import os
import json
from pathlib import Path
from typing import Dict

# Load from zeroapi_config.json if exists
CONFIG_JSON_PATH = Path(__file__).parent.parent / "zeroapi_config.json"
_json_cfg = {}
if CONFIG_JSON_PATH.exists():
    try:
        with open(CONFIG_JSON_PATH, 'r', encoding='utf-8') as f:
            _json_cfg = json.load(f)
    except:
        _json_cfg = {}

# Server config - priority: env var > json config > default
HOST = os.environ.get("ZEROAPI_HOST", _json_cfg.get("host", "0.0.0.0"))
PORT = int(os.environ.get("ZEROAPI_PORT", str(_json_cfg.get("port", "8000"))))
WS_PORT = int(os.environ.get("ZEROAPI_WS_PORT", str(_json_cfg.get("port", "8000"))))
API_KEY = os.environ.get("ZEROAPI_API_KEY", _json_cfg.get("api_key", "zeroapi"))
TUNNEL_URL = os.environ.get("ZEROAPI_TUNNEL_URL", os.environ.get("TUNNEL_URL", _json_cfg.get("tunnel_url", "")))
PUBLIC_URL = os.environ.get("ZEROAPI_PUBLIC_URL", os.environ.get("PUBLIC_URL", _json_cfg.get("public_url", "")))
EXTERNAL_URLS = _json_cfg.get("external_urls", [])
TUNNEL_AUTO_DETECT = _json_cfg.get("tunnel_auto_detect", True)
TUNNEL_CONFIG = _json_cfg.get("tunnel", {})
TUNNEL_ENABLED = TUNNEL_CONFIG.get("enabled", False) or TUNNEL_CONFIG.get("auto_start", False)
TUNNEL_PROVIDER = TUNNEL_CONFIG.get("provider", "cloudflare")
TUNNEL_AUTO_START = TUNNEL_CONFIG.get("auto_start", False)

# For backward compat
BRIDGE_PORT = int(os.environ.get("ZS_BRIDGE_PORT", "17613"))

# Model -> Provider mapping
MODEL_PROVIDER_MAP: Dict[str, str] = {
    # DeepSeek
    "deepseek-chat": "deepseek",
    "deepseek-reasoner": "deepseek",
    "deepseek": "deepseek",
    "deepseek-v3": "deepseek",
    "deepseek-r1": "deepseek",
    # ChatGPT / OpenAI
    "gpt-4": "chatgpt",
    "gpt-4o": "chatgpt",
    "gpt-4o-mini": "chatgpt",
    "gpt-3.5-turbo": "chatgpt",
    "chatgpt": "chatgpt",
    "o1": "chatgpt",
    "o1-mini": "chatgpt",
    "o3-mini": "chatgpt",
    # Gemini
    "gemini": "gemini",
    "gemini-pro": "gemini",
    "gemini-1.5-pro": "gemini",
    "gemini-2.0-flash": "gemini",
    # Kimi
    "kimi": "kimi",
    "moonshot": "kimi",
    "kimi-k2": "kimi",
    # GLM
    "glm": "glm",
    "glm-4": "glm",
    "zhipu": "glm",
    # Qwen
    "qwen": "qwen",
    "qwen2": "qwen",
    "qwen-turbo": "qwen",
    # Arena
    "arena": "arena",
    # Meta
    "meta": "meta",
    "llama": "meta",
    "llama-3": "meta",
}

# Reverse map provider -> default model name (simple site names per v2.2.1)
PROVIDER_DEFAULT_MODEL = {
    "deepseek": "deepseek",
    "chatgpt": "chatgpt",
    "gemini": "gemini",
    "kimi": "kimi",
    "glm": "glm",
    "qwen": "qwen",
    "arena": "arena",
    "meta": "meta",
}

# Provider -> chat domain for routing
PROVIDER_DOMAINS = {
    "deepseek": "https://chat.deepseek.com",
    "chatgpt": "https://chatgpt.com",
    "gemini": "https://gemini.google.com",
    "kimi": "https://www.kimi.com",
    "glm": "https://chat.z.ai",
    "qwen": "https://chat.qwen.ai",
    "arena": "https://arena.ai",
    "meta": "https://www.meta.ai",
}

# All available models for /v1/models endpoint
# Includes both simple site names (deepseek, gemini, chatgpt) and full names for compatibility
ALL_MODELS = [
    # Simple site names — primary (user requested: gemini not gemini-2.0-flash)
    {"id": "deepseek", "object": "model", "owned_by": "deepseek", "provider": "deepseek"},
    {"id": "chatgpt", "object": "model", "owned_by": "openai", "provider": "chatgpt"},
    {"id": "gemini", "object": "model", "owned_by": "google", "provider": "gemini"},
    {"id": "kimi", "object": "model", "owned_by": "moonshot", "provider": "kimi"},
    {"id": "glm", "object": "model", "owned_by": "zhipu", "provider": "glm"},
    {"id": "qwen", "object": "model", "owned_by": "qwen", "provider": "qwen"},
    {"id": "meta", "object": "model", "owned_by": "meta", "provider": "meta"},
    {"id": "arena", "object": "model", "owned_by": "arena", "provider": "arena"},
    # Full names for compatibility
    {"id": "deepseek-chat", "object": "model", "owned_by": "deepseek", "provider": "deepseek"},
    {"id": "deepseek-reasoner", "object": "model", "owned_by": "deepseek", "provider": "deepseek"},
    {"id": "gpt-4o", "object": "model", "owned_by": "openai", "provider": "chatgpt"},
    {"id": "gpt-4o-mini", "object": "model", "owned_by": "openai", "provider": "chatgpt"},
    {"id": "gpt-4", "object": "model", "owned_by": "openai", "provider": "chatgpt"},
    {"id": "gpt-3.5-turbo", "object": "model", "owned_by": "openai", "provider": "chatgpt"},
    {"id": "gemini-2.0-flash", "object": "model", "owned_by": "google", "provider": "gemini"},
    {"id": "gemini-1.5-pro", "object": "model", "owned_by": "google", "provider": "gemini"},
    {"id": "kimi-k2", "object": "model", "owned_by": "moonshot", "provider": "kimi"},
    {"id": "glm-4", "object": "model", "owned_by": "zhipu", "provider": "glm"},
    {"id": "qwen-turbo", "object": "model", "owned_by": "qwen", "provider": "qwen"},
    {"id": "llama-3", "object": "model", "owned_by": "meta", "provider": "meta"},
    # Generic aliases
    {"id": "auto", "object": "model", "owned_by": "zeroapi", "provider": "auto"},
]

# Timeouts. Queue wait time is included, so this should cover both the wait
# in the browser-tab FIFO queue and the provider's generation time.
CHAT_TIMEOUT = int(os.environ.get("ZEROAPI_CHAT_TIMEOUT", str(_json_cfg.get("chat_timeout_seconds", 1800))))
STREAM_POLL_INTERVAL = 0.2
