#!/usr/bin/env node
/*
 * Verifies Gemini's provider adapter can reset a reused tab to a new chat and
 * exposes item-scoped assistant reads, using a small DOM stub (no Chrome needed).
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'zeroapi-extension', 'providers', 'gemini.js'),
  'utf8'
);

let turns = [{ tagName: 'USER-QUERY' }, { tagName: 'MODEL-RESPONSE', reply: 'old answer' }];
const editor = { isConnected: true, textContent: '', closest() { return null; } };
const newChatButton = {
  isConnected: true,
  getAttribute(name) { return name === 'aria-label' ? 'New chat' : null; },
  textContent: '',
  closest() { return null; },
  click() { turns = []; }
};

const document = {
  querySelector(selector) {
    if (selector.includes('new-chat') || selector.includes('new chat')) return newChatButton;
    return null;
  },
  querySelectorAll(selector) {
    if (selector.includes('user-query') || selector.includes('model-response')) {
      return turns.filter(item => selector.includes(item.tagName.toLowerCase()));
    }
    if (selector.includes('.ql-editor')) return [editor];
    if (selector.includes('button, a')) return [newChatButton];
    return [];
  },
  addEventListener() {}
};

const sandbox = {
  document,
  window: { getSelection() { return null; } },
  location: { pathname: '/app/old-chat' },
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval,
  Date,
  Promise,
  console
};

const provider = vm.runInNewContext(`${source}\nZSProvider;`, sandbox, { filename: 'gemini.js' });

async function main() {
  assert.strictEqual(provider.isFreshChat(), false, 'fixture must start with old conversation turns');
  assert.strictEqual(provider.assistantCount(), 1);
  const reset = await provider.openNewChat();
  assert.strictEqual(reset, true, 'New chat click should reset the reused tab');
  assert.strictEqual(provider.isFreshChat(), true);
  assert.strictEqual(provider.assistantCount(), 0);

  const markdown = {
    nodeType: 1,
    childNodes: [{ nodeType: 3, nodeValue: 'this request only' }],
    closest() { return null; },
    matches() { return false; }
  };
  const scoped = {
    querySelector(selector) { return selector === 'message-content' ? markdown : null; }
  };
  const read = provider.readAssistant(scoped);
  assert.strictEqual(read.item, scoped);
  assert.strictEqual(read.present, true);
  assert.strictEqual(read.reply, 'this request only');
  console.log('PASS: reused Gemini tab starts a clean chat and provider reads the specific assistant item passed by the request tracker.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
