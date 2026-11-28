#!/usr/bin/env node
/*
 * Lightweight VM test for the content-script FIFO queue.
 * No Chrome installation or external packages are required.
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'zeroapi-extension', 'core', 'api_handler.js'),
  'utf8'
);

const listeners = [];
const forwardedMessages = [];
const elements = new Map();

function makeElement(id = '') {
  return {
    id,
    innerHTML: '',
    textContent: '',
    classList: {
      add() {},
      remove() {},
      toggle() {}
    }
  };
}

const document = {
  getElementById(id) {
    return elements.get(id) || null;
  },
  createElement() {
    const element = makeElement();
    return element;
  },
  documentElement: {
    appendChild(element) {
      elements.set(element.id, element);
    }
  },
  querySelectorAll() {
    return [];
  }
};

let activeSends = 0;
let maxConcurrentSends = 0;
let generating = false;
// A reused tab has old conversation turns. The API must never return these.
const assistantTurns = [{ reply: 'STALE PREVIOUS ANSWER', thinking: '' }];
const ZSProvider = {
  id: 'gemini',
  timings: { STABLE_MS: 30 },
  assistantItems: () => assistantTurns,
  assistantCount: () => assistantTurns.length,
  async typeAndSend(prompt) {
    activeSends += 1;
    maxConcurrentSends = Math.max(maxConcurrentSends, activeSends);
    const turn = { reply: '', thinking: '' };
    assistantTurns.push(turn);
    generating = true;
    await new Promise(resolve => setTimeout(resolve, 40));
    // The real provider sees the Mookto Route backend-mode instruction as a prefix;
    // this echo-style mock returns content based on the caller section only.
    const callerPrompt = String(prompt).split("\n--- ORIGINAL CALLER / AGENT REQUEST (PRESERVE IT) ---\n").pop();
    turn.reply = `reply:${callerPrompt}`;
    generating = false;
    activeSends -= 1;
  },
  isGenerating: () => generating,
  isComposerIdle: () => !generating,
  readAssistant: item => ({ reply: item?.reply || '', thinking: item?.thinking || '', present: !!item }),
  clearAttachments() {}
};

const chrome = {
  runtime: {
    lastError: null,
    onMessage: {
      addListener(listener) {
        listeners.push(listener);
      }
    },
    sendMessage(message, callback) {
      forwardedMessages.push(message);
      if (typeof callback === 'function') callback({ apiConnected: true });
    }
  }
};

const sandbox = {
  console,
  chrome,
  document,
  location: { href: 'https://gemini.google.com/app' },
  window: { dispatchEvent() {}, __zaBar: { setBusy() {}, setConnected() {} } },
  CustomEvent: function CustomEvent() {},
  ZSProvider,
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval,
  Date,
  Promise
};

vm.runInNewContext(source, sandbox, { filename: 'api_handler.js' });
assert.strictEqual(listeners.length, 1, 'content script should register one message listener');

function submit(id, prompt) {
  let acknowledgement = null;
  listeners[0]({
    type: 'zeroapi-chat-request',
    id,
    model: 'gemini',
    prompt,
    stream: false,
    files: []
  }, {}, response => { acknowledgement = response; });
  return acknowledgement;
}

async function main() {
  const acks = [
    submit('queue-test-1', 'first'),
    submit('queue-test-2', 'second'),
    submit('queue-test-3', 'third')
  ];

  assert.deepStrictEqual(acks.map(a => a.queuePosition), [1, 2, 3]);
  assert(acks.every(a => a.ok && a.queued), 'all requests should be accepted');

  const expectedIds = ['queue-test-1', 'queue-test-2', 'queue-test-3'];
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const completed = forwardedMessages.filter(m => m.type === 'zeroapi-chat-response');
    if (completed.length === expectedIds.length) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  const completed = forwardedMessages.filter(m => m.type === 'zeroapi-chat-response');
  assert.deepStrictEqual(completed.map(m => m.id), expectedIds, 'responses must complete in FIFO order');
  assert.deepStrictEqual(completed.map(m => m.content), [
    'reply:first', 'reply:second', 'reply:third'
  ], 'each response must match its own prompt and must not reuse the stale previous answer');
  assert(!completed.some(m => m.content === 'STALE PREVIOUS ANSWER'), 'a reused tab must never return the previous chat turn');
  assert.strictEqual(maxConcurrentSends, 1, 'one tab must never send two prompts concurrently');
  assert(!forwardedMessages.some(m => m.type === 'zeroapi-chat-error' && /busy processing another request/i.test(m.error || '')),
    'the old busy rejection must not be emitted');

  console.log("PASS: three concurrent requests were accepted in FIFO order; each response was anchored to its own new assistant turn, not the tab's stale previous answer.");
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
