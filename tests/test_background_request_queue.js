#!/usr/bin/env node
/*
 * VM test for the provider tab pool. No Chrome install is required.
 * It verifies on-demand tab creation, per-tab exclusivity, bounded parallelism,
 * and reuse of the oldest tab after it becomes idle.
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
const dispatchOrder = [];
const tabStates = new Map();
let nextTabId = 78;
let activeRequests = 0;
let maxActiveRequests = 0;
let maxTabsObserved = 0;

const initialTab = {
  id: 77,
  url: 'https://gemini.google.com/app',
  windowId: 1,
  active: true
};
const tabs = [initialTab];
tabStates.set(initialTab.id, { busy: false, active: 0, manualBusyUntil: Date.now() + 140 });

const chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
    onStartup: { addListener() {} },
    onInstalled: { addListener() {} },
    getManifest() { return { version: '1.3.1' }; },
    sendMessage() {}
  },
  storage: {
    local: {
      get(_keys, cb) {
        cb({
          zaActiveTab: { tabId: 77, provider: 'deepseek', url: 'https://chat.deepseek.com/' },
          zaSettings: { autoSwitch: true, autoFocus: true, notifySwitch: false, maxProviderTabs: 5 }
        });
      },
      set() {}
    }
  },
  tabs: {
    onRemoved: { addListener() {} },
    query(query, cb) {
      maxTabsObserved = Math.max(maxTabsObserved, tabs.length);
      let result = tabs.slice();
      if (query?.active) result = result.filter(t => t.active);
      if (query?.windowId != null) result = result.filter(t => t.windowId === query.windowId);
      cb(result);
    },
    get(tabId, cb) {
      const found = tabs.find(t => t.id === tabId) || null;
      if (!found) chrome.runtime.lastError = { message: 'No tab with id' };
      else chrome.runtime.lastError = null;
      cb(found);
      chrome.runtime.lastError = null;
    },
    create(options, cb) {
      const tab = { id: nextTabId++, url: options.url, windowId: 1, active: !!options.active };
      tabs.push(tab);
      tabStates.set(tab.id, { busy: false, active: 0, manualBusyUntil: 0 });
      maxTabsObserved = Math.max(maxTabsObserved, tabs.length);
      cb(tab);
    },
    update(id, options, cb) {
      const tab = tabs.find(t => t.id === id) || null;
      if (tab && options?.active) {
        for (const other of tabs) if (other.windowId === tab.windowId) other.active = false;
        tab.active = true;
      }
      cb?.(tab);
    },
    sendMessage(tabId, msg, cb) {
      const tab = tabs.find(t => t.id === tabId);
      const state = tabStates.get(tabId);
      if (!tab || !state) {
        chrome.runtime.lastError = { message: 'Unknown tab' };
        cb?.();
        chrome.runtime.lastError = null;
        return;
      }
      if (msg.type === 'zeroapi-status') {
        cb({ ok: true, busy: state.busy || Date.now() < state.manualBusyUntil, provider: 'gemini' });
        return;
      }
      if (msg.type === 'za-active-update' || msg.type === 'za-auto-switch-notify') {
        cb?.({ ok: true });
        return;
      }
      if (msg.type === 'zeroapi-chat-request') {
        if (state.busy) {
          dispatchOrder.push({ id: `OVERLAP:${msg.id}`, tabId });
          cb?.({ ok: false, error: 'Browser tab is busy processing another request' });
          return;
        }
        assert.strictEqual(tab.active, true, 'the pool tab must be foreground-active during prompt submission');
        state.busy = true;
        state.active += 1;
        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        dispatchOrder.push({ id: msg.id, tabId });
        cb?.({ ok: true, queued: true });

        // Simulate the content script confirming the send button action after
        // it successfully submits the prompt in the foreground tab.
        setTimeout(() => {
          for (const listener of runtimeListeners) {
            listener(
              { type: 'zeroapi-request-sent', id: msg.id, ok: true },
              { tab },
              () => {}
            );
          }
        }, 20);

        // Simulate a site generation. The final response arrives before the
        // content script clears its busy state, as in the real extension.
        setTimeout(() => {
          // A stale/misrouted response from another tab must not complete this
          // request or release the tab lease. Only the assigned tab may answer.
          for (const listener of runtimeListeners) {
            listener(
              { type: 'zeroapi-chat-response', id: msg.id, content: 'WRONG TAB RESPONSE' },
              { tab: { id: 9999 } },
              () => {}
            );
          }
          setTimeout(() => {
            for (const listener of runtimeListeners) {
              listener(
                { type: 'zeroapi-chat-response', id: msg.id, content: `reply:${msg.prompt}` },
                { tab },
                () => {}
              );
            }
          }, 10);
          setTimeout(() => {
            state.busy = false;
            state.active -= 1;
            activeRequests -= 1;
          }, 30);
        }, 180);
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
  chrome,
  WebSocket: FakeWebSocket,
  console: { log() {}, error() {} },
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

const requests = Array.from({ length: 7 }, (_, index) => ({
  type: 'chat_request',
  id: `req-${index + 1}`,
  provider: 'gemini',
  model: 'gemini',
  prompt: `prompt-${index + 1}`
}));

async function main() {
  for (const request of requests) await sandbox.handleAPIMessage(request);

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const dispatched = dispatchOrder.filter(item => !item.id.startsWith('OVERLAP:')).length;
    if (dispatched === requests.length && activeRequests === 0) break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await new Promise(resolve => setTimeout(resolve, 150));

  const realDispatches = dispatchOrder.filter(item => !item.id.startsWith('OVERLAP:'));
  const overlaps = dispatchOrder.filter(item => item.id.startsWith('OVERLAP:'));
  assert.strictEqual(realDispatches.length, 7, 'all seven requests should complete');
  assert.strictEqual(overlaps.length, 0, 'no tab should receive overlapping requests');
  assert.strictEqual(maxTabsObserved, 5, 'the pool should grow to, but not exceed, five Gemini tabs');
  assert(maxActiveRequests > 1, 'different tabs should process requests in parallel');
  assert(maxActiveRequests <= 5, 'provider concurrency must never exceed the five-tab cap');
  assert.strictEqual(tabs.find(t => t.id === 77).active, true, 'the original active tab should be restored after each prompt has been submitted');

  const firstFiveTabIds = new Set(realDispatches.slice(0, 5).map(item => item.tabId));
  assert.strictEqual(firstFiveTabIds.size, 5, 'the first five simultaneous requests should use five distinct tabs');
  assert.notStrictEqual(realDispatches[0].tabId, 77, 'when the original tab is busy, the first request must open/use a fresh tab');
  assert(
    realDispatches.some((item, index) => index > 0 && item.tabId === 77),
    'the original/oldest tab should be reused after it becomes idle'
  );

  console.log('PASS: five-tab pool runs requests in parallel, reuses idle tabs, and rejects a response from the wrong browser tab without releasing the request lease.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
