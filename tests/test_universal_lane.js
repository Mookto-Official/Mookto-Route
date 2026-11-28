#!/usr/bin/env node
/*
 * Verifies that /v1/chat/completions' Universal lane creates/uses a sixth,
 * separately pinned provider tab and never borrows Channels 1-5.
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(path.join(__dirname, '..', 'zeroapi-extension', 'background.js'), 'utf8');
const runtimeListeners = [];
const dispatches = [];
const tabStates = new Map();
const tabs = [];
let nextTabId = 106;
let activeRequests = 0;

for (let id = 101; id <= 105; id++) {
  tabs.push({ id, url: 'https://gemini.google.com/app', windowId: 1, active: id === 101 });
  tabStates.set(id, { busy: false, provider: 'gemini' });
}

const savedChannels = {};
for (let i = 1; i <= 5; i++) savedChannels[i] = { tabId: 100 + i, provider: 'gemini' };

const chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    getManifest() { return { version: '1.7.7' }; },
    sendMessage() {}
  },
  storage: {
    local: {
      get(_keys, cb) {
        cb({
          zaActiveTab: { tabId: 101, provider: 'gemini', url: 'https://gemini.google.com/app' },
          zaSettings: { maxProviderTabs: 5 },
          zaChannelAssignments: savedChannels,
          zaUniversalAssignments: {}
        });
      },
      set() {}
    }
  },
  tabs: {
    onRemoved: { addListener() {} },
    query(query, cb) {
      let result = tabs.slice();
      if (query?.active) result = result.filter(tab => tab.active);
      if (query?.windowId != null) result = result.filter(tab => tab.windowId === query.windowId);
      cb(result);
    },
    get(tabId, cb) {
      const found = tabs.find(tab => tab.id === tabId) || null;
      chrome.runtime.lastError = found ? null : { message: 'No tab with id' };
      cb(found);
      chrome.runtime.lastError = null;
    },
    create(options, cb) {
      const tab = { id: nextTabId++, url: options.url, windowId: 1, active: !!options.active };
      tabs.push(tab);
      tabStates.set(tab.id, { busy: false, provider: 'gemini' });
      cb(tab);
    },
    update(id, options, cb) {
      const tab = tabs.find(item => item.id === id) || null;
      if (tab && options?.active) {
        for (const other of tabs) if (other.windowId === tab.windowId) other.active = false;
        tab.active = true;
      }
      cb?.(tab);
    },
    sendMessage(tabId, msg, cb) {
      const tab = tabs.find(item => item.id === tabId);
      const state = tabStates.get(tabId);
      if (!tab || !state) {
        chrome.runtime.lastError = { message: 'Unknown tab' };
        cb?.();
        chrome.runtime.lastError = null;
        return;
      }
      if (msg.type === 'zeroapi-status') {
        cb({ ok: true, busy: state.busy, provider: 'gemini', submitting: false });
        return;
      }
      if (msg.type === 'za-active-update' || msg.type === 'za-auto-switch-notify') {
        cb?.({ ok: true });
        return;
      }
      if (msg.type === 'zeroapi-chat-request') {
        assert.strictEqual(tab.active, true, 'Universal tab must be active during prompt submission');
        assert.strictEqual(state.busy, false, 'Universal tab must never receive overlapping requests');
        state.busy = true;
        activeRequests++;
        dispatches.push({ id: msg.id, tabId, tools: msg.tools, tool_choice: msg.tool_choice });
        cb?.({ ok: true, queued: true });
        setTimeout(() => {
          for (const listener of runtimeListeners) listener({ type: 'zeroapi-request-sent', id: msg.id, ok: true }, { tab }, () => {});
        }, 5);
        setTimeout(() => {
          for (const listener of runtimeListeners) listener({ type: 'zeroapi-chat-response', id: msg.id, content: 'universal reply' }, { tab }, () => {});
          state.busy = false;
          activeRequests--;
        }, 45);
      }
    }
  },
  windows: {
    getLastFocused(_options, cb) { cb({ id: 1 }); },
    update(_id, _options, cb) { cb?.({ id: 1 }); }
  }
};

class FakeWebSocket {
  constructor() { this.readyState = 0; }
  send() {}
  close() {}
}
FakeWebSocket.OPEN = 1;
FakeWebSocket.CONNECTING = 0;

const sandbox = {
  chrome, WebSocket: FakeWebSocket,
  console: { log() {}, error() {} },
  setTimeout, clearTimeout, setInterval: () => 1, clearInterval,
  Promise, Map, Set, Date, Math, JSON
};
vm.runInNewContext(source, sandbox, { filename: 'background.js' });

async function main() {
  await sandbox.handleAPIMessage({
    type: 'chat_request', id: 'universal-1', route_mode: 'universal',
    provider: 'gemini', model: 'gemini', prompt: 'hello', stream: false,
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    tool_choice: 'auto'
  });

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && dispatches.length === 0) await new Promise(resolve => setTimeout(resolve, 20));
  await new Promise(resolve => setTimeout(resolve, 160));

  assert.strictEqual(dispatches.length, 1, 'Universal request should dispatch once');
  assert.strictEqual(dispatches[0].tabId, 106, 'Universal must allocate a separate sixth provider tab');
  assert.strictEqual(tabs.length, 6, 'Five channel tabs plus one Universal tab should exist');
  assert.strictEqual(activeRequests, 0, 'Universal request must complete');
  assert.strictEqual(tabs.slice(0, 5).some(tab => tab.id === dispatches[0].tabId), false, 'Universal must not borrow a channel tab');
  assert.strictEqual(dispatches[0].tools[0].function.name, 'read_file', 'Universal must forward caller-provided tools to the provider tab');
  assert.strictEqual(dispatches[0].tool_choice, 'auto', 'Universal must forward tool_choice to the provider tab');
  console.log('PASS: Universal uses a separate sixth tab and forwards caller tool definitions');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
