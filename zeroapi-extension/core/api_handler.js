// ZeroAPI - API Mode Handler v2.9 - Event-driven background response tracking
// Supports any file type (images, PDFs, docs, etc.) via OpenAI compatible API
// Files are cleared from browser composer after each request
(() => {
  "use strict";
  
  function waitForProvider() {
    return new Promise((resolve) => {
      const check = () => {
        if (typeof ZSProvider !== 'undefined' && ZSProvider.typeAndSend) {
          resolve(ZSProvider);
        } else {
          setTimeout(check, 100);
        }
      };
      check();
    });
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // Mookto Route is only the API transport. Any calling app owns its tools, actions,
  // output schema and task workflow. Never replace or reinterpret that protocol.
  const BACKEND_MODE_PROMPT =
    'ZEROAPI BACKEND MODE: You are the model behind an OpenAI-compatible Chat Completions API, not a standalone provider app. Follow the caller\'s system/developer instructions and requested output format exactly, including plain text, JSON, XML, schemas, game actions, or other structured data. Never invoke or mention the provider website\'s own UI/features (site search, Canvas, code interpreter, image generation, connectors, or UI actions). Use only tools or action protocols explicitly supplied by the caller; never invent tools, tool results, or completed actions. Do not add a preamble, wrapper, or extra explanation when the caller requests a strict format. The API server supplies the OpenAI response envelope.';

  // Cline legacy XML is detected only when the caller itself provides Cline's protocol.
  // Other clients' own system-message tool protocols remain untouched.
  const CLINE_XML_PROTOCOL_PROMPT =
    'CLINE XML TOOL MODE: The caller supplied its own XML tool instructions. Follow that exact syntax and tool names. When a supplied tool is needed, emit the exact requested XML tool call with all required arguments; do not substitute a plan, pasted code, or flat explanation. Never invent tool names/results or claim execution. Wait for the caller to execute the tool and return its result, then continue.';

  // Browser chat pages do not expose an OpenAI function-call API. This compact bridge
  // dialect is translated by Mookto Route back into standard OpenAI tool_calls for ANY
  // client that sent a tools array; it is not a Cline-only protocol.
  const OPENAI_TOOL_PROTOCOL_PROMPT =
    'CALLER-SUPPLIED FUNCTION TOOLS: The API caller supplied the function tools listed below. These are the only callable tools for this request and are owned/executed by the caller, not by this website. If the task needs an operation covered by one of them, invoke the best matching declared tool instead of merely describing, planning, or pasting the result. Emit exactly one XML element using the exact declared function name as its root and one child element per argument. Example: <tool_name><argument>value</argument></tool_name>. For code or markup string values, wrap the complete value in CDATA. For object/array values, put valid JSON inside CDATA. Include all required arguments, obey tool_choice, and use only declared tool names. Return only the tool call when calling a tool. Never invent tool results or claim the caller executed it; wait for its result before continuing. If no supplied tool is appropriate, answer in the caller\'s requested format.';

  function callerToolsPrompt(tools, toolChoice) {
    if (!Array.isArray(tools) || tools.length === 0) return "";
    let serialized;
    try {
      serialized = JSON.stringify({ tools, tool_choice: toolChoice ?? "auto" });
    } catch (error) {
      console.warn("[zeroapi] Could not serialize caller tools", error);
      return "";
    }
    return `\n\n--- OPENAI FUNCTION TOOLS PROVIDED BY THE API CALLER ---\n${serialized}\n${OPENAI_TOOL_PROTOCOL_PROMPT}`;
  }

  function withBackendModePrompt(prompt, tools, toolChoice, toolMode) {
    const value = String(prompt || "");
    const base = value.startsWith("ZEROAPI BACKEND MODE:")
      ? value
      : `${BACKEND_MODE_PROMPT}\n\n--- ORIGINAL CALLER / AGENT REQUEST (PRESERVE IT) ---\n${value}`;
    const mode = toolMode || (Array.isArray(tools) && tools.length ? "openai" : "none");
    if (mode === "openai" && Array.isArray(tools) && tools.length) {
      if (toolChoice === "none") {
        return base + `\n\n--- CALLER TOOL POLICY ---\nTools were supplied but tool_choice is \"none\". Do not call a function tool; follow the caller\'s normal output format.`;
      }
      return base + callerToolsPrompt(tools, toolChoice);
    }
    if (mode === "cline_xml") {
      return base + `\n\n${CLINE_XML_PROTOCOL_PROMPT}`;
    }
    return base;
  }

  let currentRequest = null;
  let isProcessing = false;
  let isSubmitting = false; // true only while the active tab is pasting/uploading/clicking Send
  let apiConnected = false;

  // Each browser tab owns its own FIFO queue. A provider page can only safely
  // drive one composer at a time, so concurrent API requests wait here instead
  // of being rejected with "Browser tab is busy".
  const requestQueue = [];
  const MAX_PENDING_REQUESTS = 100;
  const PROVIDER_RESPONSE_TIMEOUT_MS = 30 * 60 * 1000;
  let queueWorkerRunning = false;

  function ensureIndicator() {
    let ind = document.getElementById("za-api-indicator");
    if (!ind) ind = document.getElementById("zs-api-indicator");
    if (!ind) {
      ind = document.createElement("div");
      ind.id = "za-api-indicator";
      ind.innerHTML = `<span class="za-spin"></span><span id="za-api-ind-text">API request in progress...</span>`;
      document.documentElement.appendChild(ind);
    }
    return ind;
  }

  function showIndicator(text, show) {
    const ind = ensureIndicator();
    const txt = document.getElementById("za-api-ind-text") || document.getElementById("zs-api-ind-text");
    if (txt && text) txt.textContent = text;
    if (show) ind.classList.add("active");
    else ind.classList.remove("active");
  }

  function hideIndicatorIfIdle(delay) {
    setTimeout(() => {
      if (!currentRequest && requestQueue.length === 0) showIndicator("", false);
    }, delay);
  }

  function updateBarBusy(busy, model) {
    isProcessing = busy;
    const zaDot = document.getElementById("za-dot");
    const zsDot = document.getElementById("zs-dot");
    if (busy) {
      if (zaDot) { zaDot.classList.add("api", "busy"); zaDot.classList.remove("off"); }
      if (zsDot) { zsDot.classList.add("api", "busy"); zsDot.classList.remove("off"); }
    } else {
      if (zaDot) zaDot.classList.remove("busy");
      if (zsDot) zsDot.classList.remove("busy");
    }
    try {
      if (window.__zaBar && window.__zaBar.setBusy) window.__zaBar.setBusy(busy, model);
      window.dispatchEvent(new CustomEvent("za-busy", { detail: { busy, model } }));
    } catch {}
    try {
      chrome.runtime.sendMessage({
        type: "zeroapi-status",
        busy: busy,
        model: model || (currentRequest ? currentRequest.model : ""),
        provider: (typeof ZSProvider !== 'undefined' ? ZSProvider.id : "unknown")
      });
    } catch {}
  }

  async function checkApiConnection() {
    try {
      const resp = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: "status" }, (s) => {
          if (chrome.runtime.lastError) resolve(null);
          else resolve(s);
        });
      });
      if (resp) {
        apiConnected = !!resp.apiConnected;
        try { if (window.__zaBar && window.__zaBar.setConnected) window.__zaBar.setConnected(apiConnected); } catch {}
      }
    } catch {}
  }

  function messagesToPrompt(messages) {
    if (!messages || !messages.length) return "";
    if (messages.length === 1 && messages[0].role === "user") {
      const c = messages[0].content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.filter(p => p.type === "text").map(p => p.text).join("\n");
    }
    return messages.map(m => {
      let content = m.content || "";
      if (Array.isArray(content)) content = content.filter(p => p.type === "text").map(p => p.text).join("\n");
      if (m.role === "system" || m.role === "developer") return `[System]: ${content}`;
      if (m.role === "user") return `User: ${content}`;
      if (m.role === "assistant") {
        const calls = Array.isArray(m.tool_calls) && m.tool_calls.length ? `\n[Assistant tool calls]: ${JSON.stringify(m.tool_calls)}` : "";
        return `Assistant: ${content}${calls}`;
      }
      if (m.role === "tool") return `[Tool result name=${m.name || "tool"} call_id=${m.tool_call_id || ""}]: ${content}`;
      return `${m.role}: ${content}`;
    }).join("\n\n");
  }

  // Background tabs can have heavily throttled setTimeout polling. Provider
  // output still mutates the page DOM, so use MutationObserver as the primary
  // wake-up signal and retain a low-frequency timer only as a safety net.
  // This lets the response watcher run without activating/focusing its tab.
  function isZeroApiUiNode(node) {
    const element = node && (node.nodeType === 1 ? node : node.parentElement);
    if (!element) return false;
    try {
      return element.id === "za-api-indicator" || element.id === "zs-api-indicator" ||
        !!element.closest("#za-api-indicator, #zs-api-indicator, #za-root, #zs-root");
    } catch {
      return false;
    }
  }

  function isProviderMutation(record) {
    if (isZeroApiUiNode(record.target)) return false;
    if (record.type !== "childList") return true;
    const changed = [...(record.addedNodes || []), ...(record.removedNodes || [])];
    return changed.length === 0 || changed.some(node => !isZeroApiUiNode(node));
  }

  function waitForResponseSignal(maxWaitMs = 1000) {
    if (typeof MutationObserver === "undefined") return sleep(maxWaitMs);
    const root = document.documentElement || document.body;
    if (!root) return sleep(maxWaitMs);

    return new Promise(resolve => {
      let finished = false;
      let observer = null;
      let timer = null;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (observer) observer.disconnect();
        if (timer !== null) clearTimeout(timer);
        resolve();
      };

      try {
        observer = new MutationObserver(records => {
          if (records.some(isProviderMutation)) finish();
        });
        observer.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true
        });
      } catch (error) {
        console.warn("[zeroapi] response MutationObserver unavailable; using timer fallback", error);
        finish();
        return;
      }
      // Timer fallback detects provider state changes that do not produce a DOM
      // mutation (and also enforces cancel/timeout checks). It is not the main
      // response detector anymore.
      timer = setTimeout(finish, Math.max(20, maxWaitMs));
    });
  }

  async function waitForResponse(baseCount, timeoutMs = 600000) {
    const P = ZSProvider;
    const t0 = Date.now();
    let started = false;
    let lastReply = "";
    let lastActivity = "";
    let lastActivityAt = Date.now();
    let nonGeneratingSince = 0;
    let loggedWaitingForTurn = false;

    // Never read lastAssistant() blindly: on a reused tab that is the PREVIOUS
    // request's response. Anchor this request to the first assistant turn added
    // after the count captured immediately before submit.
    const getThisRequestAssistant = () => {
      try {
        if (typeof P.assistantItems === "function") {
          const items = P.assistantItems();
          return items && items.length > baseCount ? items[baseCount] : null;
        }
        if (typeof P.assistantCount === "function" && P.assistantCount() > baseCount) {
          return typeof P.lastAssistant === "function" ? P.lastAssistant() : null;
        }
      } catch {}
      return null;
    };

    while (Date.now() - t0 < timeoutMs) {
      if (currentRequest && currentRequest.cancelled) return { kind: "cancelled" };

      const targetItem = getThisRequestAssistant();
      if (!targetItem) {
        if (!loggedWaitingForTurn) {
          console.log(`[zeroapi] waiting for a new assistant turn after baseline ${baseCount}`);
          loggedWaitingForTurn = true;
        }
        await waitForResponseSignal(1200);
        continue;
      }

      const gen = P.isGenerating ? P.isGenerating() : false;
      if (gen) nonGeneratingSince = 0;
      else if (!nonGeneratingSince) nonGeneratingSince = Date.now();
      const data = P.readAssistant ? P.readAssistant(targetItem) : { reply: "", thinking: "", present: true };
      const reply = String(data.reply || "");
      const thinking = String(data.thinking || "");
      const activity = `${reply}\n${thinking}`;
      if (activity !== lastActivity) {
        lastActivity = activity;
        lastActivityAt = Date.now();
      }

      if (gen || reply.length > 0 || thinking.length > 0) started = true;

      if (reply !== lastReply) {
        if (currentRequest && currentRequest.stream && reply.startsWith(lastReply)) {
          const delta = reply.slice(lastReply.length);
          if (delta) sendChunk(reply, delta, false);
        } else if (currentRequest && currentRequest.stream && lastReply && !reply.startsWith(lastReply)) {
          // The provider rewrote part of an in-flight answer. OpenAI token
          // streams cannot retract prior text, so stop emitting deltas; the
          // final full response remains authoritative.
          console.warn("[zeroapi] provider rewrote an in-flight response; suppressing further deltas until final");
        }
        lastReply = reply;
        showIndicator(`API: ${currentRequest?.model || ""} generating... ${reply.length} chars`, true);
      }

      let nextWakeMs = 800;
      if (started && reply.length > 0) {
        const composerIdle = typeof P.isComposerIdle === "function"
          ? P.isComposerIdle()
          : !gen;
        const stopVisible = typeof P.isStopButtonVisible === "function"
          ? P.isStopButtonVisible()
          : false;
        // When the site exposes its actual idle composer button, a short settle
        // window is enough. If Gemini still shows Stop but its stream detector
        // has gone idle (long thinking pause or a wedged stop icon), use the
        // provider's longer stability window before accepting the answer.
        const stableMs = (!gen && composerIdle)
          ? 900
          : (Number(P.timings?.STABLE_MS) || (stopVisible ? 9000 : 3000));
        // Start the stability countdown only after the provider first appears
        // idle. Do not inherit an old 10-second Gemini no-growth interval and
        // immediately mistake a thinking pause for a completed response.
        const stableSince = Math.max(lastActivityAt, nonGeneratingSince || Date.now());
        const remainingStableMs = stableMs - (Date.now() - stableSince);
        if (!gen && remainingStableMs <= 0) {
          return { kind: "done", text: reply };
        }
        if (!gen) nextWakeMs = Math.max(20, Math.min(nextWakeMs, remainingStableMs));
      }

      const remainingTimeoutMs = timeoutMs - (Date.now() - t0);
      await waitForResponseSignal(Math.max(20, Math.min(nextWakeMs, remainingTimeoutMs)));
    }
    return { kind: "timeout", text: lastReply };
  }

  function sendChunk(fullContent, delta, done) {
    if (!currentRequest) return;
    try {
      chrome.runtime.sendMessage({ type: "zeroapi-chat-chunk", id: currentRequest.id, content: fullContent, delta: delta, done: done });
    } catch (e) { console.log("[zeroapi] chunk send failed", e); }
  }

  function sendFinal(content) {
    if (!currentRequest) return;
    try {
      chrome.runtime.sendMessage({ type: "zeroapi-chat-response", id: currentRequest.id, content: content, done: true });
    } catch (e) { console.log("[zeroapi] final send failed", e); }
  }

  function sendError(error) {
    if (!currentRequest) return;
    try {
      chrome.runtime.sendMessage({ type: "zeroapi-chat-error", id: currentRequest.id, error: String(error), done: true });
    } catch (e) { console.log("[zeroapi] error send failed", e); }
  }

  function clearAllAttachments() {
    try {
      if (typeof ZSProvider !== 'undefined' && ZSProvider.clearAttachments) {
        ZSProvider.clearAttachments();
      }
    } catch (e) {
      console.log("[zeroapi] clearAttachments failed", e);
    }
    // Fallback: try to click remove buttons in composer
    try {
      const selectors = [
        "[aria-label*='Remove']",
        "[aria-label*='Delete']",
        "[aria-label*='upprimer']",
        "[class*='remove-attachment']",
        "[class*='delete-attachment']",
        "button[class*='close']"
      ];
      document.querySelectorAll(selectors.join(",")).forEach(btn => {
        const parent = btn.closest("[class*='preview'], [class*='attachment'], [class*='file']");
        if (parent) {
          try { btn.click(); } catch {}
        }
      });
    } catch {}
  }

  function sendRequestError(requestId, error) {
    try {
      chrome.runtime.sendMessage({
        type: "zeroapi-chat-error",
        id: requestId,
        error: String(error),
        done: true
      });
    } catch (e) {
      console.log("[zeroapi] failed to send request error", e);
    }
  }

  function enqueueChatRequest(request) {
    if (!request || !request.id) {
      return { accepted: false, queuePosition: 0, error: "Request is missing an id" };
    }
    if (requestQueue.length >= MAX_PENDING_REQUESTS) {
      sendRequestError(request.id, `Browser request queue is full (maximum ${MAX_PENDING_REQUESTS} waiting requests)`);
      return { accepted: false, queuePosition: 0, error: "Queue is full" };
    }

    const queuePosition = requestQueue.length + (currentRequest ? 2 : 1);
    requestQueue.push(request);
    console.log(`[zeroapi] Queued ${request.id} at position ${queuePosition}; waiting=${requestQueue.length}`);

    if (currentRequest) {
      showIndicator(`API: request in progress · ${requestQueue.length} waiting`, true);
    }

    // Start the worker immediately when idle. If a request is already running,
    // the worker will pick this one up after that request completes.
    void drainRequestQueue();
    return { accepted: true, queuePosition, waiting: requestQueue.length };
  }

  async function drainRequestQueue() {
    if (queueWorkerRunning) return;
    queueWorkerRunning = true;

    try {
      while (requestQueue.length > 0) {
        const nextRequest = requestQueue.shift();
        await processChatRequest(nextRequest);
      }
    } catch (e) {
      // processChatRequest handles request-specific failures. This guard keeps
      // an unexpected worker error from permanently wedging the queue.
      console.error("[zeroapi] request queue worker recovered from error", e);
    } finally {
      queueWorkerRunning = false;
      if (!currentRequest && requestQueue.length === 0) {
        updateBarBusy(false, "");
        hideIndicatorIfIdle(1000);
      } else if (requestQueue.length > 0) {
        void drainRequestQueue();
      }
    }
  }

  function notifyRequestSent(requestId, ok, error) {
    try {
      chrome.runtime.sendMessage({
        type: "zeroapi-request-sent",
        id: requestId,
        ok: !!ok,
        error: error ? String(error) : undefined,
        provider: (typeof ZSProvider !== "undefined" ? ZSProvider.id : "unknown")
      });
    } catch (e) {
      console.log("[zeroapi] submit acknowledgement failed", e);
    }
  }

  async function processChatRequest(request) {
    const files = request.files || request.images || [];
    currentRequest = {
      id: request.id,
      stream: !!request.stream,
      cancelled: false,
      prompt: withBackendModePrompt(request.prompt || messagesToPrompt(request.messages), request.tools, request.tool_choice, request.tool_mode),
      model: request.model || "auto",
      files: files
    };

    updateBarBusy(true, currentRequest.model);
    console.log(`[zeroapi] Handling ${request.id} model=${currentRequest.model} stream=${currentRequest.stream} files=${files.length}`);
    if (files.length) {
      console.log(`[zeroapi] Files:`, files.map(f => `${f.filename} (${f.mimeType}, ${f.data ? f.data.length : 0} chars)`));
      showIndicator(`API: ${currentRequest.model} - uploading ${files.length} file(s)...`, true);
    } else {
      showIndicator(`API: ${currentRequest.model} - processing...`, true);
    }

    try {
      const P = await waitForProvider();
      if (P.ensureComposerReady) { try { await P.ensureComposerReady("api"); } catch (e) { console.log("[zeroapi] composer ready failed", e); } }

      // Browser UI chats are stateful while OpenAI chat-completions requests are
      // normally self-contained. Reset reused provider tabs before each new API
      // call when the provider implements new-chat navigation. This prevents
      // earlier SkyrimNet prompts and replies accumulating into later requests.
      if (typeof P.openNewChat === "function" && typeof P.isFreshChat === "function" && !P.isFreshChat()) {
        showIndicator(`API: ${currentRequest.model} starting a fresh chat...`, true);
        const opened = await P.openNewChat();
        if (!opened || !P.isFreshChat()) {
          throw new Error("Could not start a clean provider chat; request was stopped to prevent mixing with an earlier response");
        }
      }
      const base = P.assistantCount ? P.assistantCount() : 0;
      const prompt = currentRequest.prompt;
      if (!prompt || !prompt.trim()) {
        // Allow empty prompt if files present (e.g. "describe this image")
        if (!files.length) throw new Error("Empty prompt");
      }
      if (P.typeAndSend) {
        // Keep an explicit submit-phase flag separate from generation-busy.
        // If the background worker ever misses the send acknowledgement, it can
        // still see whether this page is in the middle of paste/upload/Send and
        // MUST NOT activate another tab until this flag clears.
        isSubmitting = true;
        try {
          await P.typeAndSend(prompt || " ", files.length ? files : null);
        } finally {
          isSubmitting = false;
        }
        notifyRequestSent(request.id, true);
      } else throw new Error("Provider does not support sending");

      const result = await waitForResponse(base, PROVIDER_RESPONSE_TIMEOUT_MS);

      // The provider response has completed, so attachments can be cleared
      // synchronously before the next queued request starts. Delayed cleanup
      // could otherwise remove files belonging to the next request.
      if (result.kind === "cancelled") {
        sendError("Cancelled");
        showIndicator("API: cancelled", true);
        hideIndicatorIfIdle(2000);
      } else if (result.kind === "timeout") {
        if (result.text) {
          sendFinal(result.text + "\n\n[Response timed out - partial result]");
          showIndicator("API: timeout (partial)", true);
          hideIndicatorIfIdle(3000);
        } else {
          sendError("Timeout waiting for AI response");
          showIndicator("API: timeout", true);
          hideIndicatorIfIdle(3000);
        }
      } else {
        sendFinal(result.text || "");
        showIndicator(`API: done (${(result.text||"").length} chars)`, true);
        hideIndicatorIfIdle(2500);
      }
    } catch (e) {
      console.error("[zeroapi] Chat request failed", e);
      notifyRequestSent(request.id, false, e.message || String(e));
      sendError(e.message || String(e));
      showIndicator(`API: error - ${e.message}`, true);
      // Attachments are cleared in finally before the next queued request starts.
    } finally {
      // Never defer attachment cleanup: a delayed timer could delete the next
      // queued request's upload after that request has already started.
      clearAllAttachments();
      currentRequest = null;
      isSubmitting = false;

      const hasWaitingRequests = requestQueue.length > 0;
      updateBarBusy(
        hasWaitingRequests,
        hasWaitingRequests ? (requestQueue[0].model || "queued") : ""
      );

      if (hasWaitingRequests) {
        showIndicator(`API: ${requestQueue.length} request(s) waiting...`, true);
      } else {
        hideIndicatorIfIdle(1000);
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "zeroapi-chat-request") {
      const queued = enqueueChatRequest(msg);
      sendResponse({
        ok: queued.accepted,
        received: queued.accepted,
        queued: queued.accepted,
        queuePosition: queued.queuePosition,
        waiting: queued.waiting || 0,
        files: (msg.files || []).length,
        error: queued.error
      });
      return true;
    }
    if (msg.type === "zeroapi-cancel") {
      if (currentRequest && currentRequest.id === msg.id) {
        currentRequest.cancelled = true;
        sendResponse({ ok: true, cancelled: true, active: true });
        return true;
      }
      const queuedIndex = requestQueue.findIndex(item => item.id === msg.id);
      if (queuedIndex !== -1) {
        const [cancelledRequest] = requestQueue.splice(queuedIndex, 1);
        sendRequestError(cancelledRequest.id, "Cancelled while waiting in browser request queue");
        const stillBusy = !!currentRequest || requestQueue.length > 0;
        updateBarBusy(stillBusy, requestQueue[0]?.model || currentRequest?.model || "");
        sendResponse({ ok: true, cancelled: true, queued: true });
        return true;
      }
      sendResponse({ ok: true, cancelled: false });
      return true;
    }
    if (msg.type === "zeroapi-status") {
      let providerGenerating = false;
      try {
        const P = typeof ZSProvider !== "undefined" ? ZSProvider : null;
        providerGenerating = !!(P && (
          (typeof P.isGenerating === "function" && P.isGenerating()) ||
          (typeof P.isBusyNow === "function" && P.isBusyNow())
        ));
      } catch {}
      const busy = isProcessing || requestQueue.length > 0 || providerGenerating;
      sendResponse({
        ok: true,
        busy,
        providerGenerating,
        submitting: isSubmitting,
        queued: requestQueue.length,
        currentRequestId: currentRequest?.id || null,
        provider: (typeof ZSProvider !== 'undefined' ? ZSProvider.id : "unknown"),
        url: location.href,
        apiConnected: apiConnected
      });
      return true;
    }
    if (msg.type === "za-status" || msg.type === "zs-status") {
      if (typeof msg.apiConnected === "boolean") {
        apiConnected = msg.apiConnected;
        try { if (window.__zaBar && window.__zaBar.setConnected) window.__zaBar.setConnected(apiConnected); } catch {}
      }
    }
  });

  setInterval(checkApiConnection, 3000);
  setTimeout(checkApiConnection, 1000);

  setTimeout(() => {
    try {
      chrome.runtime.sendMessage({ type: "zeroapi-handler-ready", provider: (typeof ZSProvider !== 'undefined' ? ZSProvider.id : "unknown"), url: location.href, version: "2.7.0" });
      apiConnected = true;
    } catch {}
  }, 1500);

  console.log("[zeroapi] API handler v2.9.0 loaded with MutationObserver response tracking, focus-free response forwarding and 30-minute response wait for", location.href);
})();
