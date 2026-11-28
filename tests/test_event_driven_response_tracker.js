#!/usr/bin/env node
/*
 * Regression test: a response DOM mutation wakes the browser-side response
 * tracker immediately instead of waiting for a throttled background-tab timer.
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'zeroapi-extension', 'core', 'api_handler.js'),
  'utf8'
);
const start = source.indexOf('  function isZeroApiUiNode(node) {');
const end = source.indexOf('\n  function sendChunk(', start);
assert(start >= 0 && end > start, 'response tracker source block must exist');
const trackerSource = source.slice(start, end);

const observers = [];
class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.active = false;
    observers.push(this);
  }
  observe() { this.active = true; }
  disconnect() { this.active = false; }
}
function emitProviderMutation() {
  const record = {
    type: 'characterData',
    target: { nodeType: 3, parentElement: { nodeType: 1, id: 'model-response', closest() { return null; } } },
    addedNodes: [],
    removedNodes: []
  };
  for (const observer of observers.slice()) {
    if (observer.active) observer.callback([record]);
  }
}

let answer = '';
const chunks = [];
const assistantItem = {};
const sandbox = {
  MutationObserver: FakeMutationObserver,
  document: { documentElement: {} },
  Date,
  Promise,
  setTimeout,
  clearTimeout,
  console: { log() {}, warn() {} },
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
  currentRequest: { id: 'request-bg-1', stream: true, model: 'test-model', cancelled: false },
  ZSProvider: {
    assistantItems: () => answer ? [assistantItem] : [],
    isGenerating: () => false,
    readAssistant: () => ({ reply: answer, thinking: '' }),
    isComposerIdle: () => true,
    isStopButtonVisible: () => false,
    timings: { STABLE_MS: 900 }
  },
  sendChunk: (content, delta) => chunks.push({ content, delta, at: Date.now() }),
  showIndicator() {}
};

const { waitForResponse } = vm.runInNewContext(
  `${trackerSource}\n;({ waitForResponse });`,
  sandbox,
  { filename: 'api_handler_response_tracker.js' }
);

async function main() {
  const resultPromise = waitForResponse(0, 4000);
  await new Promise(resolve => setTimeout(resolve, 80));

  const changedAt = Date.now();
  answer = 'A response arrived while this tab is inactive.';
  emitProviderMutation();

  const deltaDeadline = Date.now() + 400;
  while (chunks.length === 0 && Date.now() < deltaDeadline) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.strictEqual(chunks.length, 1, 'the response DOM mutation should immediately emit its first delta');
  assert(Date.now() - changedAt < 400, 'delta delivery must not wait for the slow polling fallback');
  assert.strictEqual(chunks[0].delta, answer);

  const result = await resultPromise;
  assert.strictEqual(result.kind, 'done');
  assert.strictEqual(result.text, answer);
  console.log('PASS: MutationObserver wakes the response tracker immediately; final completion is detected without tab activation.');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
