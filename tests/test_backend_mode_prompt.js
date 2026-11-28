#!/usr/bin/env node
/* Verify the shared provider handler adds the compact backend-only instruction
 * before every API prompt, while retaining the caller's original request. */
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(
  path.join(__dirname, '..', 'zeroapi-extension', 'core', 'api_handler.js'),
  'utf8'
);
const listeners = [];
const sentPrompts = [];
let submitted = 0;
let responseSent = false;

const fakeElement = () => ({
  id: '', innerHTML: '', textContent: '',
  classList: { add() {}, remove() {} },
  appendChild() {},
  closest() { return null; }
});
const document = {
  documentElement: { appendChild() {} },
  body: { appendChild() {} },
  getElementById() { return null; },
  createElement() { return fakeElement(); },
  querySelectorAll() { return []; }
};
const chrome = {
  runtime: {
    lastError: null,
    onMessage: { addListener(fn) { listeners.push(fn); } },
    sendMessage(message, callback) {
      if (message?.type === 'zeroapi-chat-response') responseSent = true;
      callback?.({ apiConnected: true });
    }
  }
};
const ZSProvider = {
  id: 'gemini',
  timings: { STABLE_MS: 10 },
  ensureComposerReady: async () => true,
  isFreshChat: () => true,
  assistantCount: () => submitted,
  assistantItems: () => Array.from({ length: submitted }, (_, index) => ({ reply: `backend test reply ${index + 1}` })),
  readAssistant: item => ({ reply: item.reply, thinking: '' }),
  isGenerating: () => false,
  isComposerIdle: () => true,
  typeAndSend: async prompt => {
    sentPrompts.push(prompt);
    submitted += 1;
  },
  clearAttachments() {}
};
const sandbox = {
  chrome, document, ZSProvider,
  location: { href: 'https://gemini.google.com/app' },
  window: { dispatchEvent() {} },
  CustomEvent: function CustomEvent() {},
  console: { log() {}, warn() {}, error() {} },
  setTimeout, clearTimeout,
  setInterval: () => 1, clearInterval,
  Promise, Map, Set, Date, Math, JSON
};

vm.runInNewContext(source, sandbox, { filename: 'api_handler.js' });

async function main() {
  const listener = listeners[0];
  assert(listener, 'API handler message listener must be registered');
  let accepted;
  listener({
    type: 'zeroapi-chat-request',
    id: 'backend-mode-test',
    model: 'gemini',
    prompt: 'Caller original prompt: inspect the project and use the provided tools when needed.',
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file from the workspace.',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] }
      }
    }],
    tool_choice: 'auto',
    tool_mode: 'openai',
    files: [],
    stream: false
  }, {}, value => { accepted = value; });
  assert(accepted?.ok, 'provider request should be accepted');

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline && (!sentPrompts.length || !responseSent)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }

  assert.strictEqual(sentPrompts.length, 1, 'one prompt should be submitted');
  const prompt = sentPrompts[0];
  assert(prompt.startsWith('ZEROAPI BACKEND MODE:'), 'backend instruction must be first in every provider prompt');
  assert(prompt.includes('Never invoke or mention the provider website'), 'prompt must prohibit provider-site native tools');
  assert(prompt.includes("caller's system/developer instructions"), 'backend mode must preserve caller instructions');
  assert(prompt.includes('Emit exactly one XML element using the exact declared function name'), 'native OpenAI mode must use the generic caller-tool bridge format');
  assert(prompt.includes('<tool_name><argument>value</argument></tool_name>'), 'tool prompt must show the generic XML call shape');
  assert(!prompt.includes('ZEROAPI_TOOL_CALLS'), 'new prompt must not force the private JSON marker');
  assert(prompt.includes('If the task needs an operation covered by one of them, invoke the best matching declared tool'), 'tool use should be tied to declared caller tools');
  assert(prompt.includes('OPENAI FUNCTION TOOLS PROVIDED BY THE API CALLER'), 'caller tool definitions must be added to the provider prompt');
  assert(prompt.includes('read_file') && prompt.includes('path'), 'caller tool name and JSON schema must reach the provider');
  assert(prompt.includes('tool_choice'), 'tool_choice must reach the provider');
  assert(prompt.includes('Canvas') && prompt.includes('code interpreter') && prompt.includes('image generation'), 'prompt must mention common provider tools');
  assert(prompt.includes('Follow the caller'), 'caller instructions must remain authoritative');
  assert(prompt.includes('Caller original prompt: inspect the project and use the provided tools when needed.'), 'original caller prompt must remain intact');
  assert(responseSent, 'mock provider response should complete normally');

  // Cline legacy XML mode has no OpenAI tools array. It must still build a
  // prompt safely and preserve the XML protocol instead of referencing an
  // undefined constant or crashing the provider handler.
  let legacyAccepted;
  listener({
    type: 'zeroapi-chat-request',
    id: 'cline-legacy-xml-test',
    model: 'gemini',
    prompt: 'System: You are Cline. Tool Use Formatting. Use <read_file> with <path>.\nUser: Read README.md.',
    tools: [],
    tool_choice: 'auto',
    tool_mode: 'cline_xml',
    files: [],
    stream: false
  }, {}, value => { legacyAccepted = value; });
  assert(legacyAccepted?.ok, 'legacy Cline XML request should be accepted');
  const legacyDeadline = Date.now() + 15000;
  while (Date.now() < legacyDeadline && (!sentPrompts[1] || !responseSent)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert(sentPrompts[1], 'legacy XML prompt should be submitted to provider');
  assert(sentPrompts[1].includes('CLINE XML TOOL MODE'), 'legacy XML mode reminder must be included');
  assert(sentPrompts[1].includes('<read_file>'), 'original Cline XML instructions must be retained');

  // SkyrimNet uses its own prompt-driven JSON/XML/game-action output, not a
  // code-agent workspace tool schema. No Cline or generic tool syntax may be
  // injected when no OpenAI tools were supplied.
  let skyrimAccepted;
  listener({
    type: 'zeroapi-chat-request',
    id: 'skyrimnet-action-format-test',
    model: 'gemini',
    prompt: 'System: Return only the required NPC action JSON. Never add prose.\nUser: Choose the action for Lydia.',
    tools: [],
    tool_choice: 'auto',
    tool_mode: 'none',
    files: [],
    stream: false
  }, {}, value => { skyrimAccepted = value; });
  assert(skyrimAccepted?.ok, 'SkyrimNet-style request should be accepted');
  const gameDeadline = Date.now() + 15000;
  while (Date.now() < gameDeadline && (!sentPrompts[2] || !responseSent)) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert(sentPrompts[2], 'SkyrimNet-style prompt should be submitted');
  assert(sentPrompts[2].includes('Return only the required NPC action JSON. Never add prose.'), 'SkyrimNet output contract must remain intact');
  assert(!sentPrompts[2].includes('CALLER-SUPPLIED FUNCTION TOOLS'), 'no generic tool bridge may be injected without tools');
  assert(!sentPrompts[2].includes('CLINE XML TOOL MODE'), 'no Cline-only tool reminder may leak into SkyrimNet requests');
  console.log('PASS: generic native-schema bridge, optional Cline XML, and SkyrimNet prompt preservation');
  process.exit(0);
}

main().catch(error => { console.error(error); process.exitCode = 1; });
