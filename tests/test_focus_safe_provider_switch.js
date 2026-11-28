#!/usr/bin/env node
/*
 * Regression test for the reported bug: a second provider request must not
 * steal browser focus while the first provider tab is still pasting/clicking
 * Send. It also verifies that the second tab is focused only after the first
 * tab has acknowledged submission.
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'zeroapi-extension', 'background.js'),
  'utf8'
);

const runtimeListeners = [];
const tabs = [
  { id: 101, url: 'https://gemini.google.com/app', windowId: 1, active: true },
  { id: 202, url: 'https://chatgpt.com/', windowId: 1, active: false }
];
const states = new Map([
  [101, { busy: false, provider: 'gemini' }],
  [202, { busy: false, provider: 'chatgpt' }]
]);
let submittingTabId = null;
const focusStealsDuringSubmit = [];
const submitted = [];
const completed = [];
const inactiveResponseArrivals = [];

function notifyRuntime(message, tab) {
  for (const listener of runtimeListeners) {
    listener(message, { tab }, () => {});
  }
}

const chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    getManifest() { return { version: '1.6.0' }; },
    sendMessage() {}
  },
  storage: {
    local: {
      get(_keys, cb) {
        cb({
          zaActiveTab: { tabId: 999, provider: 'deepseek', url: 'https://chat.deepseek.com/' },
          zaSettings: { autoSwitch: true, autoFocus: true, notifySwitch: false, maxProviderTabs: 5 },
          zaManagedPoolTabs: []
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
      const tab = tabs.find(item => item.id === tabId) || null;
      chrome.runtime.lastError = tab ? null : { message: 'No such tab' };
      cb(tab);
      chrome.runtime.lastError = null;
    },
    create(_options, cb) { throw new Error('The test pre-creates both provider tabs'); },
    update(tabId, options, cb) {
      const tab = tabs.find(item => item.id === tabId) || null;
      if (tab && options?.active) {
        if (submittingTabId != null && submittingTabId !== tabId) {
          focusStealsDuringSubmit.push({ from: submittingTabId, to: tabId });
        }
        for (const other of tabs) if (other.windowId === tab.windowId) other.active = false;
        tab.active = true;
      }
      cb?.(tab);
    },
    sendMessage(tabId, msg, cb) {
      const tab = tabs.find(item => item.id === tabId);
      const state = states.get(tabId);
      if (!tab || !state) {
        chrome.runtime.lastError = { message: 'Unknown tab' };
        cb?.();
        chrome.runtime.lastError = null;
        return;
      }
      if (msg.type === 'zeroapi-status') {
        cb({ ok: true, busy: state.busy, submitting: submittingTabId === tabId, provider: state.provider });
        return;
      }
      if (msg.type === 'za-active-update' || msg.type === 'za-auto-switch-notify') {
        cb?.({ ok: true });
        return;
      }
      if (msg.type === 'zeroapi-chat-request') {
        assert.strictEqual(tab.active, true, `target tab ${tabId} must be active during its submit phase`);
        assert.strictEqual(state.busy, false, `tab ${tabId} must not receive overlapping work`);
        state.busy = true;
        submittingTabId = tabId;
        cb?.({ ok: true, queued: true });

        // Keep the Send phase open long enough for the second provider request
        // to arrive and attempt its provider-anchor switch.
        setTimeout(() => {
          submitted.push({ id: msg.id, tabId });
          submittingTabId = null;
          notifyRuntime({ type: 'zeroapi-request-sent', id: msg.id, ok: true }, tab);
          setTimeout(() => {
            state.busy = false;
            completed.push({ id: msg.id, tabId });
            // Simulate provider generation finishing after the user is already
            // looking at another browser tab. The response must still reach the
            // API WebSocket; no activation/focus operation is allowed here.
            tab.active = false;
            inactiveResponseArrivals.push({ id: msg.id, tabId, active: tab.active });
            notifyRuntime({ type: 'zeroapi-chat-response', id: msg.id, content: `answer:${msg.prompt}`, done: true }, tab);
          }, 80);
        }, 260);
      }
    }
  },
  windows: {
    getLastFocused(_options, cb) { cb({ id: 1 }); },
    update(_id, _options, cb) { cb?.({ id: 1 }); }
  }
};

class FakeWebSocket {
  constructor() { this.readyState = 0; this.sent = []; FakeWebSocket.instance = this; }
  send(payload) { this.sent.push(JSON.parse(payload)); }
  close() {}
}
FakeWebSocket.OPEN = 1;
FakeWebSocket.CONNECTING = 0;

const sandbox = {
  chrome,
  WebSocket: FakeWebSocket,
  console: { log() {}, warn() {}, error() {} },
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval,
  Promise,
  Map,
  Set,
  Date,
  Math,
  JSON
};

vm.runInNewContext(source, sandbox, { filename: 'background.js' });
// Open the worker-to-local-API WebSocket so this regression can inspect
// response forwarding, not only the browser-side completion callback.
FakeWebSocket.instance.readyState = FakeWebSocket.OPEN;
FakeWebSocket.instance.onopen();

async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return false;
}

async function main() {
  await sandbox.handleAPIMessage({ type: 'chat_request', id: 'gemini-1', provider: 'gemini', model: 'gemini', prompt: 'Serana line' });
  assert(await waitUntil(() => submittingTabId === 101), 'Gemini should enter the foreground Send phase');

  // Arrive while Gemini tab 101 has pasted the first prompt but has not yet
  // clicked/confirmed Send. The ChatGPT provider switch must not focus tab 202.
  await sandbox.handleAPIMessage({ type: 'chat_request', id: 'chatgpt-1', provider: 'chatgpt', model: 'chatgpt', prompt: 'Other NPC line' });

  assert(await waitUntil(() => completed.length === 2), 'both provider requests should complete');
  assert.strictEqual(focusStealsDuringSubmit.length, 0, 'a provider switch must never steal focus during another tab\'s Send phase');
  assert.deepStrictEqual(submitted.map(item => item.id).sort(), ['chatgpt-1', 'gemini-1']);
  assert.deepStrictEqual(completed.map(item => item.id).sort(), ['chatgpt-1', 'gemini-1']);
  assert.strictEqual(tabs.find(tab => tab.id === 101).active, true, 'the original active tab should be restored after both sends');
  assert.strictEqual(inactiveResponseArrivals.length, 2, 'both providers should complete while their tabs are inactive');
  assert(inactiveResponseArrivals.every(item => item.active === false), 'final responses must be received from inactive tabs');
  const forwarded = FakeWebSocket.instance.sent.filter(item => item.type === 'chat_response');
  assert.strictEqual(forwarded.length, 2, 'both inactive-tab final responses must reach the local API WebSocket');
  assert.deepStrictEqual(forwarded.map(item => item.id).sort(), ['chatgpt-1', 'gemini-1']);
  console.log('PASS: provider response tracking/forwarding works while tabs are inactive; focus is used only for prompt submission.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
