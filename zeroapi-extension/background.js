// Mookto Route Background v2.9 - Focus-safe submit lock and provider pool
// Reuses idle tabs and creates fresh same-provider tabs on demand (up to five).

const API_PORT = 8000;
const API_URL = `ws://127.0.0.1:${API_PORT}/ws`;

const PROVIDER_URLS = [
  "https://chat.deepseek.com/*",
  "https://deepseek.com/*",
  "https://chatgpt.com/*",
  "https://chat.openai.com/*",
  "https://gemini.google.com/*",
  "https://www.kimi.ai/*",
  "https://kimi.ai/*",
  "https://chat.z.ai/*",
  "https://chat.qwen.ai/*",
  "https://arena.ai/*",
  "https://www.meta.ai/*",
  "https://meta.ai/*"
];

const PROVIDER_DOMAINS = {
  deepseek: "https://chat.deepseek.com",
  chatgpt: "https://chatgpt.com",
  gemini: "https://gemini.google.com",
  kimi: "https://www.kimi.ai",
  glm: "https://chat.z.ai",
  qwen: "https://chat.qwen.ai",
  meta: "https://www.meta.ai",
  arena: "https://arena.ai"
};

// Opening a provider's home/new-chat route creates a separate conversation
// while sharing the same signed-in Chrome profile/cookies as existing tabs.
const PROVIDER_NEW_CHAT_URLS = {
  deepseek: "https://chat.deepseek.com/",
  chatgpt: "https://chatgpt.com/",
  gemini: "https://gemini.google.com/app",
  kimi: "https://www.kimi.ai/",
  glm: "https://chat.z.ai/",
  qwen: "https://chat.qwen.ai/",
  meta: "https://www.meta.ai/",
  arena: "https://arena.ai/"
};

const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 8000;
const HEARTBEAT_MS = 12000;
const STALE_SOCKET_MS = 30000;

let apiWs = null;
let apiConnected = false;
let apiReconnectDelay = RECONNECT_MIN;
let apiReconnectTimer = null;
let apiHeartbeatTimer = null;
let apiLastMessageAt = 0;
let apiClientId = `za-${Math.random().toString(36).slice(2,10)}`;

let activeTabInfo = null;
let zaSettings = { autoSwitch: true, autoOpen: false, notifySwitch: true, maxProviderTabs: 5 };

// Provider-level FIFO queues feed a small pool of independent browser tabs.
// A provider may run up to five requests in parallel, but each individual tab
// is leased to exactly one request at a time. Idle tabs are always reused first.
const providerSchedulers = new Map();
// Five stable API channels. Each channel is pinned to exactly one browser tab
// and owns a FIFO queue; different channels can generate concurrently.
const channelAssignments = new Map(); // channel number -> {tabId, provider}
const channelTabReservations = new Set(); // protects in-flight first-time assignments
const channelQueues = new Map(); // channel number -> {pending, pumping}
// The original /v1/chat/completions route is the Universal lane. It has its own
// provider-specific tab assignment and FIFO queue, separate from Channels 1-5.
const universalAssignments = new Map(); // provider -> {tabId, provider}
const universalTabReservations = new Set();
const universalQueues = new Map(); // provider -> {pending, pumping}
const CHANNEL_COUNT = 5;
const CHANNEL_QUEUE_LIMIT = 100;
const UNIVERSAL_QUEUE_LIMIT = 100;
const channelAssignmentsReady = new Promise(resolve => {
  try {
    chrome.storage.local.get(["zaChannelAssignments", "zaUniversalAssignments"], data => {
      const savedChannels = data?.zaChannelAssignments || {};
      for (const [key, value] of Object.entries(savedChannels)) {
        const n = Number(key);
        if (n >= 1 && n <= CHANNEL_COUNT && value && Number.isInteger(value.tabId) && typeof value.provider === "string") {
          channelAssignments.set(n, value);
        }
      }
      const savedUniversal = data?.zaUniversalAssignments || {};
      for (const [provider, value] of Object.entries(savedUniversal)) {
        if (value && Number.isInteger(value.tabId) && typeof value.provider === "string") {
          universalAssignments.set(provider.toLowerCase(), value);
        }
      }
      resolve();
    });
  } catch { resolve(); }
});
const leasedTabRequests = new Map();
const managedPoolTabIds = new Set();
const warmingProviderTabs = new Map(); // tabId -> provider while its content script initializes
const tabRequestTails = new Map();
const browserRequestCompletions = new Map();
// Gemini's UI may accept composer text in an inactive tab but fail to submit it.
// Serialize only the short foreground/send phase; generation remains parallel
// in background tabs after the page confirms that the message was submitted.
const requestSendAcks = new Map();
let visibleSendTail = Promise.resolve();
// Provider switching updates metadata only. It must never focus a tab outside
// the serialized submit transaction, otherwise a parallel request can steal
// focus while another tab is still pasting/clicking Send.
let providerAnchorTail = Promise.resolve();
const SEND_ACK_TIMEOUT_MS = 300000; // allow large prompts/files to finish the submit handshake
const MAX_PROVIDER_QUEUE = 100;
const DEFAULT_MAX_PROVIDER_TABS = 5;
const MAX_ALLOWED_PROVIDER_TABS = 5;
const REQUEST_COMPLETION_TIMEOUT_MS = 30 * 60 * 1000;
const TAB_IDLE_POLL_MS = 400;
const TAB_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const NEW_TAB_READY_TIMEOUT_MS = 90000;
const PROVIDER_QUEUE_RETRY_MS = 900;

function enqueueTabDispatch(tabId, task) {
  const previous = tabRequestTails.get(tabId) || Promise.resolve();
  const job = previous.catch(() => {}).then(task);
  const settled = job.finally(() => {
    if (tabRequestTails.get(tabId) === settled) tabRequestTails.delete(tabId);
  });
  tabRequestTails.set(tabId, settled);
  return settled;
}

function getRequestQueueKey(msg) {
  const requested = String(msg.provider || "auto").toLowerCase();
  if (requested !== "auto") return requested;
  const activeProvider = String(activeTabInfo?.provider || detectProviderFromUrl(activeTabInfo?.url) || "auto").toLowerCase();
  return activeProvider && activeProvider !== "auto" ? activeProvider : "auto";
}

function getProviderScheduler(provider) {
  let scheduler = providerSchedulers.get(provider);
  if (!scheduler) {
    scheduler = { pending: [], pumping: false, retryTimer: null };
    providerSchedulers.set(provider, scheduler);
  }
  return scheduler;
}

function getMaxProviderTabs() {
  const configured = Number(zaSettings.maxProviderTabs || DEFAULT_MAX_PROVIDER_TABS);
  return Math.max(1, Math.min(MAX_ALLOWED_PROVIDER_TABS, Number.isFinite(configured) ? Math.floor(configured) : DEFAULT_MAX_PROVIDER_TABS));
}

function scheduleProviderPump(provider, delay = PROVIDER_QUEUE_RETRY_MS) {
  const scheduler = getProviderScheduler(provider);
  if (scheduler.retryTimer || !scheduler.pending.length) return;
  scheduler.retryTimer = setTimeout(() => {
    scheduler.retryTimer = null;
    void pumpProviderQueue(provider);
  }, delay);
}

function enqueueProviderRequest(msg) {
  const key = getRequestQueueKey(msg);
  const scheduler = getProviderScheduler(key);
  if (scheduler.pending.length >= MAX_PROVIDER_QUEUE) {
    sendAPIError(msg.id, `Provider request queue is full (maximum ${MAX_PROVIDER_QUEUE} waiting requests)`);
    return;
  }
  scheduler.pending.push(msg);
  log(`[pool:${key}] queued request ${msg.id}; pending=${scheduler.pending.length}; tabLimit=${getMaxProviderTabs()}`);
  void pumpProviderQueue(key);
}

async function createProviderTab(provider) {
  const url = PROVIDER_NEW_CHAT_URLS[provider];
  if (!url) throw new Error(`Cannot automatically open a browser tab for provider '${provider}'`);
  return new Promise((resolve, reject) => {
    try {
      chrome.tabs.create({ url, active: false }, tab => {
        const error = chrome.runtime.lastError?.message;
        if (error || !tab?.id) reject(new Error(error || `Failed to create ${provider} tab`));
        else resolve(tab);
      });
    } catch (error) {
      reject(error);
    }
  });
}

async function waitForProviderTabReady(tabId, provider) {
  const started = Date.now();
  while (Date.now() - started < NEW_TAB_READY_TIMEOUT_MS) {
    if (!(await tabExists(tabId))) throw new Error(`New ${provider} tab ${tabId} was closed before its Mookto Route script became ready`);
    const status = await readTabStatus(tabId);
    if (status && (!status.provider || status.provider === "unknown" || status.provider === provider)) {
      log(`[pool:${provider}] new tab ${tabId} is ready`);
      return status;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for the Mookto Route extension to load in new ${provider} tab ${tabId}`);
}

function resolveAutoProvider(tabs) {
  const activeId = activeTabInfo?.tabId;
  const active = (tabs || []).find(tab => tab.id === activeId);
  const preferred = active || (tabs || []).find(tab => tab.active) || (tabs || [])[0];
  return detectProviderFromUrl(preferred?.url || activeTabInfo?.url || "");
}

async function pumpProviderQueue(providerKey) {
  const scheduler = getProviderScheduler(providerKey);
  if (scheduler.pumping || !scheduler.pending.length) return;
  scheduler.pumping = true;

  try {
    while (scheduler.pending.length) {
      const allTabs = await queryProviderTabs();
      const provider = providerKey === "auto" ? resolveAutoProvider(allTabs) : providerKey;
      if (!provider || provider === "auto") {
        const request = scheduler.pending.shift();
        sendAPIError(request.id, "No active provider tab found. Open a supported AI website and click 'Use this chat for API'.");
        continue;
      }

      const channelPinnedTabIds = new Set([...channelAssignments.values()].map(value => value.tabId));
      const universalPinnedTabIds = new Set([...universalAssignments.values()].map(value => value.tabId));
      const providerTabs = allTabs
        .filter(tab => providerMatchesUrl(provider, tab.url)
          && !channelPinnedTabIds.has(tab.id)
          && !universalPinnedTabIds.has(tab.id)
          && !channelTabReservations.has(tab.id)
          && !universalTabReservations.has(tab.id))
        .sort((a, b) => a.id - b.id); // oldest tabs are preferred for reuse
      const warmingIds = [...warmingProviderTabs.entries()]
        .filter(([, warmingProvider]) => warmingProvider === provider)
        .map(([tabId]) => tabId);
      const poolTabIds = new Set([...providerTabs.map(tab => tab.id), ...warmingIds]);
      const poolTabCount = poolTabIds.size;

      if (!providerTabs.length && warmingIds.length === 0) {
        const request = scheduler.pending.shift();
        sendAPIError(request.id, `No chat tabs open for provider '${provider}'. Open ${PROVIDER_NEW_CHAT_URLS[provider] || PROVIDER_DOMAINS[provider] || provider} and sign in first.`);
        continue;
      }

      let idleTab = null;
      let unknownTabs = 0;
      let knownBusyTabs = 0;
      for (const tab of providerTabs) {
        if (leasedTabRequests.has(tab.id) || warmingProviderTabs.has(tab.id)) continue;
        const status = await readTabStatus(tab.id);
        if (!status) {
          unknownTabs += 1;
          continue;
        }
        if (status.provider && status.provider !== "unknown" && status.provider !== provider) continue;
        if (!status.busy) {
          idleTab = tab;
          break;
        }
        knownBusyTabs += 1;
      }

      if (idleTab) {
        const request = scheduler.pending.shift();
        leasedTabRequests.set(idleTab.id, request.id); // reserve synchronously before dispatch
        log(`[pool:${provider}] assigning request ${request.id} to idle tab ${idleTab.id}; pending=${scheduler.pending.length}`);
        void dispatchRequestToTab(request, idleTab, provider)
          .catch(error => {
            log(`[pool:${provider}] request ${request.id} failed on tab ${idleTab.id}`, error);
            sendAPIError(request.id, error?.message || String(error));
          })
          .finally(() => {
            if (leasedTabRequests.get(idleTab.id) === request.id) leasedTabRequests.delete(idleTab.id);
            log(`[pool:${provider}] released tab ${idleTab.id} after request ${request.id}`);
            void pumpProviderQueue(providerKey);
          });
        // Continue allocating while other tabs are idle or there is capacity
        // to create another tab. The leased set prevents duplicate assignment.
        continue;
      }

      const tabLimit = getMaxProviderTabs();
      if (poolTabCount < tabLimit) {
        // Warm new tabs concurrently. Waiting for each page load serially made
        // bursts of SkyrimNet requests start one tab at a time, even though the
        // provider pool supports parallel generation.
        try {
          const newTab = await createProviderTab(provider);
          managedPoolTabIds.add(newTab.id);
          warmingProviderTabs.set(newTab.id, provider);
          try {
            chrome.storage.local.set({ zaManagedPoolTabs: Array.from(managedPoolTabIds) });
          } catch {}
          log(`[pool:${provider}] created fresh chat tab ${newTab.id}; warming pool slot ${poolTabCount + 1}/${tabLimit}`);
          void waitForProviderTabReady(newTab.id, provider).then(() => {
            warmingProviderTabs.delete(newTab.id);
            log(`[pool:${provider}] warm tab ${newTab.id} ready`);
            void pumpProviderQueue(providerKey);
          }).catch(error => {
            warmingProviderTabs.delete(newTab.id);
            managedPoolTabIds.delete(newTab.id);
            try { chrome.tabs.remove(newTab.id); } catch {}
            try { chrome.storage.local.set({ zaManagedPoolTabs: Array.from(managedPoolTabIds) }); } catch {}
            log(`[pool:${provider}] warm tab ${newTab.id} failed`, error);
            scheduleProviderPump(providerKey, 500);
          });
          // Continue immediately: create other pool slots without waiting for
          // this Gemini/ChatGPT page to finish loading.
          continue;
        } catch (error) {
          const request = scheduler.pending.shift();
          log(`[pool:${provider}] could not create another tab`, error);
          sendAPIError(request.id, error?.message || String(error));
          continue;
        }
      }

      // Pool is full and every loaded tab is busy (or the remaining slots are
      // still warming). Do not dispatch to an unknown/loading tab.
      if (warmingIds.length > 0) {
        log(`[pool:${provider}] waiting for ${warmingIds.length} pool tab(s) to finish loading; ${scheduler.pending.length} request(s) waiting`);
        scheduleProviderPump(providerKey, 350);
        break;
      }

      // Pool is full and every tab is busy. Keep the request queued; a tab's
      // completion callback will pump immediately, and this poll also notices
      // tabs that become idle after a manual (non-API) generation.
      log(`[pool:${provider}] all ${providerTabs.length}/${tabLimit} tabs busy; ${scheduler.pending.length} request(s) waiting`);
      scheduleProviderPump(providerKey);
      break;
    }
  } catch (error) {
    log(`[pool:${providerKey}] scheduler error`, error);
    scheduleProviderPump(providerKey, 1200);
  } finally {
    scheduler.pumping = false;
    if (scheduler.pending.length && !scheduler.retryTimer) scheduleProviderPump(providerKey, 250);
  }
}

function createBrowserRequestCompletion(requestId, tabId) {
  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  const timer = setTimeout(() => {
    const entry = browserRequestCompletions.get(requestId);
    if (entry) {
      browserRequestCompletions.delete(requestId);
      entry.resolve({ ok: false, timeout: true, error: "Timed out waiting for the browser tab to finish this request" });
    }
  }, REQUEST_COMPLETION_TIMEOUT_MS);

  browserRequestCompletions.set(requestId, {
    tabId,
    resolve: (result) => {
      clearTimeout(timer);
      browserRequestCompletions.delete(requestId);
      resolvePromise(result);
    }
  });
  return promise;
}

function settleBrowserRequest(requestId, tabId, result) {
  const entry = browserRequestCompletions.get(requestId);
  if (!entry || (tabId != null && entry.tabId !== tabId)) return false;
  entry.resolve(result);
  return true;
}

function browserRequestBelongsToTab(requestId, tabId) {
  const entry = browserRequestCompletions.get(requestId);
  return !!entry && tabId != null && entry.tabId === tabId;
}

function queryProviderTabs() {
  return new Promise(resolve => {
    chrome.tabs.query({ url: PROVIDER_URLS }, tabs => resolve(tabs || []));
  });
}

function sendMessageToTab(tabId, message) {
  return new Promise(resolve => {
    try {
      chrome.tabs.sendMessage(tabId, message, response => {
        const error = chrome.runtime.lastError?.message || null;
        resolve({ ok: !error, response: response || null, error });
      });
    } catch (error) {
      resolve({ ok: false, response: null, error: error?.message || String(error) });
    }
  });
}

function readTabStatus(tabId) {
  return new Promise(resolve => {
    try {
      chrome.tabs.sendMessage(tabId, { type: "zeroapi-status" }, response => {
        const error = chrome.runtime.lastError?.message || null;
        resolve(error || !response ? null : response);
      });
    } catch {
      resolve(null);
    }
  });
}

function tabExists(tabId) {
  return new Promise(resolve => {
    try {
      chrome.tabs.get(tabId, tab => resolve(!chrome.runtime.lastError && !!tab));
    } catch {
      resolve(false);
    }
  });
}

async function waitForTabIdle(tabId, requestId, phase) {
  const started = Date.now();
  let loggedWaiting = false;
  while (Date.now() - started < TAB_IDLE_TIMEOUT_MS) {
    if (!(await tabExists(tabId))) {
      throw new Error(`Browser tab ${tabId} closed while ${phase} request ${requestId}`);
    }
    const status = await readTabStatus(tabId);
    if (!status) {
      // Give a newly-loaded tab a short grace period to finish injecting the
      // content script, but do not silently send into an unknown state.
      if (Date.now() - started > 15000) {
        throw new Error(`Cannot read Mookto Route status from browser tab ${tabId}; refresh the provider tab`);
      }
    } else if (!status.busy) {
      if (loggedWaiting) log(`[queue] tab ${tabId} is idle; dispatching request ${requestId}`);
      return;
    } else if (!loggedWaiting) {
      loggedWaiting = true;
      log(`[queue] waiting for tab ${tabId} to finish its previous request before ${requestId}`);
    }
    await new Promise(resolve => setTimeout(resolve, TAB_IDLE_POLL_MS));
  }
  throw new Error(`Timed out waiting for browser tab ${tabId} to become idle before request ${requestId}`);
}

async function waitForTabSubmitIdle(tabId, requestId, timeoutMs = 15 * 60 * 1000) {
  const started = Date.now();
  let loggedWaiting = false;
  while (Date.now() - started < timeoutMs) {
    if (!(await tabExists(tabId))) {
      throw new Error(`Browser tab ${tabId} closed during the Send phase for request ${requestId}`);
    }
    const status = await readTabStatus(tabId);
    if (status && status.submitting === false) {
      if (loggedWaiting) log(`[submit-lock] tab ${tabId} left submit phase for ${requestId}`);
      return true;
    }
    // A missing status is not proof that it is safe to switch tabs. Fail closed
    // and keep the serialized send lock until the page responds or times out.
    if (!loggedWaiting) {
      loggedWaiting = true;
      log(`[submit-lock] holding foreground-send lock for tab ${tabId}; request ${requestId} has not confirmed submission`);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Tab ${tabId} did not leave the submit phase within ${Math.round(timeoutMs / 60000)} minutes for request ${requestId}; refusing to switch focus during an unconfirmed Send`);
}

function log(...a) { console.log("[zeroapi-bg]", ...a); }

chrome.storage.local.get(["zaActiveTab", "zaSettings", "zaManagedPoolTabs"], (r) => {
  if (r.zaActiveTab) activeTabInfo = r.zaActiveTab;
  if (r.zaSettings) zaSettings = { ...zaSettings, ...r.zaSettings };
  if (Array.isArray(r.zaManagedPoolTabs)) for (const id of r.zaManagedPoolTabs) managedPoolTabIds.add(id);
  log("Loaded settings", zaSettings, "active", activeTabInfo);
});

function detectProviderFromUrl(url) {
  const u = (url || "").toLowerCase();
  if (u.includes("deepseek")) return "deepseek";
  if (u.includes("chatgpt") || u.includes("openai")) return "chatgpt";
  if (u.includes("gemini")) return "gemini";
  if (u.includes("kimi")) return "kimi";
  if (u.includes("z.ai")) return "glm";
  if (u.includes("qwen")) return "qwen";
  if (u.includes("meta.ai")) return "meta";
  if (u.includes("arena.ai")) return "arena";
  return "auto";
}

function getProviderDisplayName(provider) {
  const map = { deepseek: "DeepSeek", chatgpt: "ChatGPT", gemini: "Gemini", kimi: "Kimi", glm: "GLM", qwen: "Qwen", meta: "Meta AI", arena: "Arena", auto: "Auto" };
  return map[provider] || provider;
}

function getAvailableProviders(tabs) {
  const providers = new Set();
  for (const tab of tabs) {
    const p = detectProviderFromUrl(tab.url);
    if (p !== "auto") providers.add(p);
  }
  return Array.from(providers);
}

function providerMatchesUrl(provider, url) {
  const u = (url || "").toLowerCase();
  const p = (provider || "").toLowerCase();
  if (p === "auto") return true;
  if (p === "deepseek") return u.includes("deepseek");
  if (p === "chatgpt") return u.includes("chatgpt") || u.includes("openai");
  if (p === "gemini") return u.includes("gemini");
  if (p === "kimi") return u.includes("kimi");
  if (p === "glm") return u.includes("z.ai");
  if (p === "qwen") return u.includes("qwen");
  if (p === "meta") return u.includes("meta.ai");
  if (p === "arena") return u.includes("arena.ai");
  return u.includes(p);
}

function connectAPI() {
  if (apiWs && (apiWs.readyState === WebSocket.OPEN || apiWs.readyState === WebSocket.CONNECTING)) return;
  clearTimeout(apiReconnectTimer);
  try {
    apiWs = new WebSocket(API_URL);
  } catch (e) {
    log("API WS ctor failed", e);
    scheduleAPIReconnect();
    return;
  }

  apiWs.onopen = async () => {
    apiConnected = true;
    apiReconnectDelay = RECONNECT_MIN;
    apiLastMessageAt = Date.now();
    log("connected to Mookto Route server", API_URL, "clientId", apiClientId);
    startAPIHeartbeat();
    
    // Get available providers from tabs for registration
    chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
      const providers = getAvailableProviders(tabs || []);
      const hello = {
        type: "register",
        client_id: apiClientId,
        provider: providers.length === 1 ? providers[0] : "auto",
        providers: providers,
        url: "extension-background",
        version: chrome.runtime.getManifest().version,
        capabilities: ["chat", "stream", "auto-switch"],
        settings: zaSettings,
        activeTab: activeTabInfo
      };
      try { apiWs.send(JSON.stringify(hello)); } catch {}
      log("Sent hello with providers", providers);
    });
    
    broadcastStatus();
  };

  apiWs.onmessage = async (ev) => {
    apiLastMessageAt = Date.now();
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    await handleAPIMessage(msg);
  };

  apiWs.onclose = () => {
    apiConnected = false;
    stopAPIHeartbeat();
    broadcastStatus();
    scheduleAPIReconnect();
  };

  apiWs.onerror = () => {
    try { apiWs.close(); } catch {}
  };
}

function scheduleAPIReconnect() {
  clearTimeout(apiReconnectTimer);
  apiReconnectTimer = setTimeout(connectAPI, apiReconnectDelay);
  apiReconnectDelay = Math.min(apiReconnectDelay * 1.6, RECONNECT_MAX);
}

function startAPIHeartbeat() {
  stopAPIHeartbeat();
  apiHeartbeatTimer = setInterval(() => {
    if (apiConnected) {
      if (apiLastMessageAt && Date.now() - apiLastMessageAt > STALE_SOCKET_MS) {
        log("API socket stale, reconnecting");
        try { apiWs.close(); } catch {}
        return;
      }
      // Update available providers in heartbeat
      chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
        const providers = getAvailableProviders(tabs || []);
        try { 
          apiWs.send(JSON.stringify({ 
            type: "ping", 
            client_id: apiClientId,
            providers: providers,
            activeTab: activeTabInfo
          })); 
        } catch {}
      });
    }
  }, HEARTBEAT_MS);
}

function stopAPIHeartbeat() {
  clearInterval(apiHeartbeatTimer);
  apiHeartbeatTimer = null;
}

function saveChannelAssignments() {
  const data = Object.fromEntries(channelAssignments.entries());
  try { chrome.storage.local.set({ zaChannelAssignments: data }); } catch {}
}

function saveUniversalAssignments() {
  const data = Object.fromEntries(universalAssignments.entries());
  try { chrome.storage.local.set({ zaUniversalAssignments: data }); } catch {}
}

async function getOrAssignChannelTab(channelId, requestedProvider) {
  await channelAssignmentsReady;
  const channel = Number(channelId);
  if (!Number.isInteger(channel) || channel < 1 || channel > CHANNEL_COUNT) {
    throw new Error(`Invalid API channel ${channelId}; expected 1-${CHANNEL_COUNT}`);
  }
  const provider = requestedProvider === "auto" ? null : requestedProvider;
  const existing = channelAssignments.get(channel);
  if (existing && (!provider || existing.provider === provider) && await tabExists(existing.tabId)) {
    const tab = await new Promise(resolve => chrome.tabs.get(existing.tabId, t => resolve(chrome.runtime.lastError ? null : t)));
    if (tab && providerMatchesUrl(existing.provider, tab.url)) return { tab, provider: existing.provider };
  }

  const reserved = new Set([...channelAssignments.entries()]
    .filter(([id]) => id !== channel)
    .map(([, value]) => value.tabId));
  for (const tabId of channelTabReservations) reserved.add(tabId);
  for (const value of universalAssignments.values()) reserved.add(value.tabId);
  for (const tabId of universalTabReservations) reserved.add(tabId);
  const tabs = await queryProviderTabs();
  const targetProvider = provider || resolveAutoProvider(tabs);
  if (!targetProvider || targetProvider === "auto") {
    throw new Error(`Channel ${channel} cannot resolve a provider. Set model to gemini, chatgpt, deepseek, kimi, glm, qwen, meta or arena.`);
  }

  let target = tabs
    .filter(tab => !reserved.has(tab.id) && providerMatchesUrl(targetProvider, tab.url) && !leasedTabRequests.has(tab.id))
    .sort((a,b) => a.id-b.id)[0];
  if (target) {
    // Reserve synchronously before awaiting status so two channels cannot
    // race and select the same previously-unassigned tab.
    channelTabReservations.add(target.id);
    const status = await readTabStatus(target.id);
    if (!status || status.busy) {
      channelTabReservations.delete(target.id);
      target = null;
    }
  }
  if (!target) {
    const created = await createProviderTab(targetProvider);
    target = created;
    channelTabReservations.add(target.id);
    await waitForProviderTabReady(created.id, targetProvider);
  }
  channelAssignments.set(channel, { tabId: target.id, provider: targetProvider });
  channelTabReservations.delete(target.id);
  saveChannelAssignments();
  log(`[channel:${channel}] pinned to tab ${target.id} (${targetProvider})`);
  return { tab: target, provider: targetProvider };
}

async function getOrAssignUniversalTab(requestedProvider) {
  await channelAssignmentsReady;
  const provider = String(requestedProvider || "auto").toLowerCase();
  if (!provider || provider === "auto") {
    throw new Error("Universal endpoint could not determine a provider. Set model to gemini, chatgpt, deepseek, kimi, glm, qwen, meta or arena.");
  }

  const existing = universalAssignments.get(provider);
  const channelPinnedIds = new Set([...channelAssignments.values()].map(value => value.tabId));
  if (existing && existing.provider === provider && !channelPinnedIds.has(existing.tabId) && await tabExists(existing.tabId)) {
    const tab = await new Promise(resolve => chrome.tabs.get(existing.tabId, t => resolve(chrome.runtime.lastError ? null : t)));
    if (tab && providerMatchesUrl(provider, tab.url)) return { tab, provider };
  }
  if (existing) universalAssignments.delete(provider);

  const reserved = new Set([...channelAssignments.values()].map(value => value.tabId));
  for (const value of universalAssignments.values()) reserved.add(value.tabId);
  for (const tabId of channelTabReservations) reserved.add(tabId);
  for (const tabId of universalTabReservations) reserved.add(tabId);
  // Tabs managed by the legacy dynamic pool are deliberately not borrowed by
  // Universal, so the two routing systems can never lease the same tab.
  for (const tabId of managedPoolTabIds) reserved.add(tabId);

  const tabs = await queryProviderTabs();
  let target = tabs
    .filter(tab => !reserved.has(tab.id)
      && !leasedTabRequests.has(tab.id)
      && providerMatchesUrl(provider, tab.url))
    .sort((a, b) => a.id - b.id)[0];

  if (target) {
    universalTabReservations.add(target.id);
    const status = await readTabStatus(target.id);
    if (!status || status.busy) {
      universalTabReservations.delete(target.id);
      target = null;
    }
  }

  if (!target) {
    target = await createProviderTab(provider);
    universalTabReservations.add(target.id);
    try {
      await waitForProviderTabReady(target.id, provider);
    } catch (error) {
      universalTabReservations.delete(target.id);
      throw error;
    }
  }

  universalAssignments.set(provider, { tabId: target.id, provider });
  universalTabReservations.delete(target.id);
  saveUniversalAssignments();
  log(`[universal:${provider}] pinned to separate tab ${target.id}`);
  return { tab: target, provider };
}

function enqueueUniversalRequest(msg) {
  let provider = String(msg.provider || "auto").toLowerCase();
  if (provider === "auto") {
    const tabsPromise = queryProviderTabs();
    tabsPromise.then(tabs => {
      const resolved = resolveAutoProvider(tabs);
      if (!resolved || resolved === "auto") {
        sendAPIError(msg.id, "Universal endpoint could not detect an active AI provider. Set the model explicitly, for example 'gemini'.");
        return;
      }
      enqueueUniversalRequest({ ...msg, provider: resolved });
    }).catch(error => sendAPIError(msg.id, error?.message || String(error)));
    return;
  }

  let queue = universalQueues.get(provider);
  if (!queue) { queue = { pending: [], pumping: false }; universalQueues.set(provider, queue); }
  if (queue.pending.length >= UNIVERSAL_QUEUE_LIMIT) {
    sendAPIError(msg.id, `Universal ${provider} queue is full (${UNIVERSAL_QUEUE_LIMIT} waiting requests)`);
    return;
  }
  queue.pending.push(msg);
  log(`[universal:${provider}] queued ${msg.id}; waiting=${queue.pending.length}`);
  void pumpUniversalQueue(provider);
}

async function pumpUniversalQueue(provider) {
  const queue = universalQueues.get(provider);
  if (!queue || queue.pumping) return;
  queue.pumping = true;
  try {
    while (queue.pending.length) {
      const msg = queue.pending[0];
      try {
        const assigned = await getOrAssignUniversalTab(provider);
        queue.pending.shift();
        await dispatchRequestToTab(msg, assigned.tab, assigned.provider);
      } catch (error) {
        queue.pending.shift();
        log(`[universal:${provider}] request ${msg.id} failed`, error);
        sendAPIError(msg.id, error?.message || String(error));
      }
    }
  } finally {
    queue.pumping = false;
    if (queue.pending.length) void pumpUniversalQueue(provider);
  }
}

function enqueueChannelRequest(msg) {
  const channel = Number(msg.channel_id);
  if (!Number.isInteger(channel) || channel < 1 || channel > CHANNEL_COUNT) {
    sendAPIError(msg.id, `Invalid channel_id '${msg.channel_id}'`);
    return;
  }
  let queue = channelQueues.get(channel);
  if (!queue) { queue = { pending: [], pumping: false }; channelQueues.set(channel, queue); }
  if (queue.pending.length >= CHANNEL_QUEUE_LIMIT) {
    sendAPIError(msg.id, `Channel ${channel} queue is full (${CHANNEL_QUEUE_LIMIT} waiting requests)`);
    return;
  }
  queue.pending.push(msg);
  log(`[channel:${channel}] queued ${msg.id}; waiting=${queue.pending.length}`);
  void pumpChannelQueue(channel);
}

async function pumpChannelQueue(channel) {
  const queue = channelQueues.get(channel);
  if (!queue || queue.pumping) return;
  queue.pumping = true;
  try {
    while (queue.pending.length) {
      const msg = queue.pending.shift();
      try {
        let provider = String(msg.provider || "auto").toLowerCase();
        if (provider === "auto") {
          const tabs = await queryProviderTabs();
          provider = resolveAutoProvider(tabs);
        }
        const assigned = await getOrAssignChannelTab(channel, provider);
        // dispatchRequestToTab owns request-ID validation and waits for the
        // final response. This channel does not dequeue until its tab is free.
        await dispatchRequestToTab(msg, assigned.tab, assigned.provider);
      } catch (error) {
        log(`[channel:${channel}] request ${msg.id} failed`, error);
        sendAPIError(msg.id, error?.message || String(error));
      }
    }
  } finally {
    queue.pumping = false;
    if (queue.pending.length) void pumpChannelQueue(channel);
  }
}

async function handleAPIMessage(msg) {
  const type = msg.type;
  if (type === "pong" || type === "registered" || type === "heartbeat") return;

  if (type === "chat_request") {
    if (msg.channel_id != null) enqueueChannelRequest(msg);
    else if (msg.route_mode === "universal") enqueueUniversalRequest(msg);
    else enqueueProviderRequest(msg); // compatibility with older server payloads
  }
}

function enqueueVisibleSend(task) {
  const job = visibleSendTail.catch(() => {}).then(task);
  visibleSendTail = job.catch(() => {});
  return job;
}

function createRequestSendAck(requestId, tabId) {
  let resolvePromise;
  const promise = new Promise(resolve => { resolvePromise = resolve; });
  const timer = setTimeout(() => {
    const entry = requestSendAcks.get(requestId);
    if (entry) {
      requestSendAcks.delete(requestId);
      entry.resolve({ ok: false, timeout: true, error: `Timed out waiting for browser tab ${tabId} to submit request ${requestId}` });
    }
  }, SEND_ACK_TIMEOUT_MS);
  requestSendAcks.set(requestId, {
    tabId,
    resolve: result => {
      clearTimeout(timer);
      requestSendAcks.delete(requestId);
      resolvePromise(result);
    }
  });
  return promise;
}

function settleRequestSendAck(requestId, tabId, result) {
  const entry = requestSendAcks.get(requestId);
  if (!entry || entry.tabId !== tabId) return false;
  entry.resolve(result);
  return true;
}

function getFocusedTabSnapshot() {
  return new Promise(resolve => {
    try {
      chrome.windows.getLastFocused({ populate: false }, win => {
        const windowId = win?.id;
        if (chrome.runtime.lastError || windowId == null) {
          resolve(null);
          return;
        }
        chrome.tabs.query({ active: true, windowId }, tabs => {
          resolve({ windowId, tabId: tabs?.[0]?.id ?? null });
        });
      });
    } catch {
      resolve(null);
    }
  });
}

function focusWindow(windowId) {
  return new Promise(resolve => {
    if (windowId == null) return resolve(false);
    try {
      chrome.windows.update(windowId, { focused: true }, win => {
        resolve(!chrome.runtime.lastError && !!win);
      });
    } catch {
      resolve(false);
    }
  });
}

function activateTab(tabId) {
  return new Promise(resolve => {
    try {
      chrome.tabs.update(tabId, { active: true }, tab => {
        const error = chrome.runtime.lastError?.message;
        resolve({ ok: !error && !!tab, error: error || null, tab: tab || null });
      });
    } catch (error) {
      resolve({ ok: false, error: error?.message || String(error), tab: null });
    }
  });
}

async function waitUntilTabActive(tabId, windowId, timeoutMs = 5000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const active = await new Promise(resolve => {
      chrome.tabs.query({ active: true, windowId }, tabs => resolve((tabs || [])[0]?.id === tabId));
    });
    if (active) return true;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  return false;
}

async function restoreFocusedTab(previous, targetTabId, targetWindowId) {
  if (!previous || previous.tabId == null || previous.windowId == null) return;
  try {
    // Do not steal focus back if the user deliberately switched tabs/windows
    // while the provider was submitting its prompt.
    const current = await getFocusedTabSnapshot();
    if (!current || current.windowId !== targetWindowId || current.tabId !== targetTabId) return;
    if (!(await tabExists(previous.tabId))) return;
    await focusWindow(previous.windowId);
    await activateTab(previous.tabId);
    log(`[pool] restored previously active tab ${previous.tabId}`);
  } catch (error) {
    log(`[pool] could not restore previous tab after sending`, error);
  }
}

async function sendRequestThroughActiveTab(msg, targetTab, targetProvider, switchReason) {
  return enqueueVisibleSend(async () => {
    const previousFocus = await getFocusedTabSnapshot();
    const tabInfo = await new Promise(resolve => {
      chrome.tabs.get(targetTab.id, tab => resolve(chrome.runtime.lastError ? null : tab));
    });
    if (!tabInfo) return { ok: false, error: `Target browser tab ${targetTab.id} no longer exists` };

    const ackPromise = createRequestSendAck(msg.id, targetTab.id);
    let ackConsumed = false;
    try {
      // Bring the exact pool tab forward just for prompt submission. The
      // provider generation itself continues in the background, so multiple
      // tabs can still generate in parallel.
      await focusWindow(tabInfo.windowId);
      const activated = await activateTab(targetTab.id);
      if (!activated.ok) return { ok: false, error: activated.error || `Could not activate browser tab ${targetTab.id}` };
      const isActive = await waitUntilTabActive(targetTab.id, tabInfo.windowId);
      if (!isActive) return { ok: false, error: `Browser tab ${targetTab.id} did not become active; prompt was not sent` };
      await new Promise(resolve => setTimeout(resolve, 70));

      const dispatched = await sendMessageToTab(targetTab.id, {
        type: "zeroapi-chat-request",
        id: msg.id,
        model: msg.model,
        provider: targetProvider,
        messages: msg.messages,
        prompt: msg.prompt,
        stream: !!msg.stream,
        temperature: msg.temperature,
        max_tokens: msg.max_tokens,
        tools: msg.tools || [],
        tool_choice: msg.tool_choice || "auto",
        tool_mode: msg.tool_mode || (msg.tools && msg.tools.length ? "openai" : "none"),
        files: msg.files || msg.images || [],
        images: msg.images || msg.files || [],
        autoSwitched: !!switchReason,
        switchReason
      });

      if (!dispatched.ok) return { ok: false, error: `Failed to communicate with browser tab ${targetTab.id}: ${dispatched.error}` };
      if (dispatched.response && dispatched.response.ok === false) {
        return { ok: false, error: dispatched.response.error || "Browser tab refused the request" };
      }

      const ack = await ackPromise;
      ackConsumed = true;
      if (!ack.ok) {
        if (ack.timeout) {
          // The acknowledgement timer is only a warning, not permission to
          // switch tabs. Hold the foreground lock until the target content script
          // confirms that its paste/upload/Send phase has actually stopped.
          await waitForTabSubmitIdle(targetTab.id, msg.id);
          return { ok: false, error: ack.error };
        }
        // The content script also reports the provider error through the normal
        // chat_error channel. Do not turn a failed click into a false success.
        return { ok: false, pageReported: true, error: ack.error || "Provider did not submit the prompt" };
      }
      log(`[pool:${targetProvider}] tab ${targetTab.id} confirmed submission for request ${msg.id}`);
      return { ok: true };
    } finally {
      if (!ackConsumed) {
        // Resolve/clear a pending acknowledgement when activation or dispatch
        // fails early, so no stale entry remains in the map.
        settleRequestSendAck(msg.id, targetTab.id, { ok: false, error: "Request dispatch ended before submission confirmation" });
      }
      await restoreFocusedTab(previousFocus, targetTab.id, tabInfo.windowId);
    }
  });
}

async function ensureProviderAnchor(msg, targetTab, targetProvider) {
  // Serialize provider metadata changes. Multiple requests can be allocated in
  // the same scheduler tick; without this lock they all observe the old provider
  // and race to update the anchor. Most importantly, this function NEVER changes
  // browser focus. Only sendRequestThroughActiveTab may activate a tab, while it
  // owns the global visible-send lock.
  const job = providerAnchorTail.catch(() => {}).then(async () => {
    if (activeTabInfo?.provider === targetProvider) return null;

    const oldProvider = activeTabInfo?.provider || "none";
    const allProviderTabs = await queryProviderTabs();
    const anchorTab = allProviderTabs
      .filter(tab => providerMatchesUrl(targetProvider, tab.url) && !managedPoolTabIds.has(tab.id))
      .sort((a, b) => a.id - b.id)[0] || targetTab;
    const switchReason = `Auto-switch: ${getProviderDisplayName(oldProvider)} → ${getProviderDisplayName(targetProvider)} for model ${msg.model}`;

    activeTabInfo = {
      tabId: anchorTab.id,
      provider: targetProvider,
      url: anchorTab.url || targetTab.url,
      timestamp: Date.now(),
      autoSwitched: true,
      previousProvider: oldProvider
    };
    try { chrome.storage.local.set({ zaActiveTab: activeTabInfo, zaActiveProvider: targetProvider }); } catch {}

    chrome.tabs.query({ url: PROVIDER_URLS }, allTabs => {
      for (const tab of (allTabs || [])) {
        try {
          chrome.tabs.sendMessage(tab.id, {
            type: "za-active-update",
            active: tab.id === anchorTab.id,
            provider: targetProvider,
            autoSwitched: true,
            reason: switchReason
          });
        } catch {}
      }
    });
    broadcastStatus();

    // Deliberately do not auto-focus the anchor here. The actual request tab is
    // activated later inside the serialized submit transaction. Focusing an
    // anchor here was the race that could steal focus between paste and Send.
    if (zaSettings.notifySwitch && switchReason && !managedPoolTabIds.has(anchorTab.id)) {
      try {
        chrome.tabs.sendMessage(anchorTab.id, {
          type: "za-auto-switch-notify",
          from: oldProvider,
          to: targetProvider,
          reason: switchReason,
          model: msg.model
        });
      } catch {}
    }
    log(`Updated provider anchor metadata: ${oldProvider} -> ${targetProvider} (tab ${anchorTab.id}); focus unchanged`);
    return switchReason;
  });

  providerAnchorTail = job.then(() => undefined, () => undefined);
  return job;
}

async function dispatchRequestToTab(msg, targetTab, targetProvider) {
  const id = msg.id;
  const switchReason = await ensureProviderAnchor(msg, targetTab, targetProvider);

  log(`Routing chat ${id} -> tab ${targetTab.id} ${targetTab.url} provider=${targetProvider}`);

  // A second, per-tab safety net remains in place even though the provider pool
  // assigns distinct tabs for parallel requests.
  await enqueueTabDispatch(targetTab.id, async () => {
    await waitForTabIdle(targetTab.id, id, "before");
    const completion = createBrowserRequestCompletion(id, targetTab.id);
    const dispatched = await sendRequestThroughActiveTab(msg, targetTab, targetProvider, switchReason);

    if (!dispatched.ok && !dispatched.pageReported) {
      settleBrowserRequest(id, targetTab.id, { ok: false, error: dispatched.error });
      sendAPIError(id, dispatched.error);
    }

    const result = await completion;
    if (result.timeout) {
      sendAPIError(id, result.error);
      return;
    }
    if (!result.ok) log(`[pool:${targetProvider}] request ${id} completed with provider error: ${result.error}`);
    else log(`[pool:${targetProvider}] request ${id} completed successfully on tab ${targetTab.id}`);
    await waitForTabIdle(targetTab.id, id, "after");
  });
}

function sendAPIError(id, error) {
  if (!apiConnected || !apiWs || apiWs.readyState !== WebSocket.OPEN) return;
  const msg = { type: "chat_error", id: id, error: String(error), done: true };
  try { apiWs.send(JSON.stringify(msg)); } catch (e) { log("sendAPIError failed", e); }
}

function statusObj() {
  return {
    type: "za-status",
    apiConnected: apiConnected,
    apiClientId: apiClientId,
    activeTab: activeTabInfo,
    settings: zaSettings,
    connected: false,
    tools: 0,
    servers: [],
    zaActive: activeTabInfo
  };
}

function broadcastStatus() {
  const status = statusObj();
  const legacyStatus = { ...status, type: "zs-status", connected: false, apiConnected: apiConnected };
  try { chrome.runtime.sendMessage(status); } catch {}
  try { chrome.runtime.sendMessage(legacyStatus); } catch {}
  chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
    if (!tabs) return;
    for (const t of tabs) {
      try { chrome.tabs.sendMessage(t.id, status); } catch {}
      try { chrome.tabs.sendMessage(t.id, legacyStatus); } catch {}
    }
  });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "za-set-active") {
      const tabId = sender.tab ? sender.tab.id : msg.tabId;
      const provider = msg.provider || detectProviderFromUrl(msg.url || sender.tab?.url || "");
      activeTabInfo = {
        tabId: tabId,
        provider: provider,
        url: msg.url || sender.tab?.url || "",
        timestamp: Date.now(),
        manual: true
      };
      try { chrome.storage.local.set({ zaActiveTab: activeTabInfo, zaActiveProvider: provider }); } catch {}
      log("Active tab set manually", activeTabInfo);
      chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
        if (!tabs) return;
        for (const t of tabs) {
          const isActive = t.id === tabId;
          try { chrome.tabs.sendMessage(t.id, { type: "za-active-update", active: isActive, provider: provider }); } catch {}
        }
      });
      broadcastStatus();
      sendResponse({ ok: true, activeTab: activeTabInfo });
      return;
    }

    if (msg.type === "za-set-settings") {
      zaSettings = { ...zaSettings, ...msg.settings };
      try { chrome.storage.local.set({ zaSettings: zaSettings }); } catch {}
      log("Settings updated", zaSettings);
      broadcastStatus();
      sendResponse({ ok: true, settings: zaSettings });
      return;
    }

    if (msg.type === "za-get-settings") {
      sendResponse({ ok: true, settings: zaSettings, activeTab: activeTabInfo });
      return;
    }

    if (msg.type === "zeroapi-handler-ready" || msg.type === "zs-provider-info") {
      // Update available providers when a handler becomes ready
      chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
        const providers = getAvailableProviders(tabs || []);
        if (apiConnected && apiWs && apiWs.readyState === WebSocket.OPEN) {
          try {
            apiWs.send(JSON.stringify({
              type: "providers_update",
              client_id: apiClientId,
              providers: providers,
              activeTab: activeTabInfo
            }));
          } catch {}
        }
      });
      sendResponse({ ok: true });
      broadcastStatus();
      return;
    }

    if (msg.type === "zeroapi-request-sent") {
      const senderTabId = sender.tab?.id;
      const accepted = senderTabId != null && settleRequestSendAck(msg.id, senderTabId, {
        ok: msg.ok !== false,
        error: msg.error || null
      });
      if (accepted) log(`[pool] tab ${senderTabId} reported request ${msg.id} ${msg.ok === false ? "send failure" : "submitted"}`);
      sendResponse({ ok: accepted });
      return;
    }

    if (msg.type === "zeroapi-chat-chunk") {
      const senderTabId = sender.tab?.id;
      if (!browserRequestBelongsToTab(msg.id, senderTabId)) {
        log(`[route] dropped stale/mismatched chunk id=${msg.id} senderTab=${senderTabId}`);
        sendResponse({ ok: false, ignored: true });
        return;
      }
      if (apiConnected && apiWs && apiWs.readyState === WebSocket.OPEN) {
        try {
          apiWs.send(JSON.stringify({
            type: "chat_chunk",
            id: msg.id,
            // The content script provides an incremental delta separately from
            // the cumulative content snapshot. Never substitute the snapshot
            // for the delta: that duplicates/garbles streamed NPC responses.
            delta: msg.delta || "",
            content: msg.content || "",
            delta_is_incremental: true,
            done: false
          }));
        } catch (e) { log("forward chunk failed", e); }
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "zeroapi-chat-response") {
      const senderTabId = sender.tab?.id;
      const accepted = settleBrowserRequest(msg.id, senderTabId, { ok: true });
      if (!accepted) {
        log(`[route] dropped stale/mismatched final response id=${msg.id} senderTab=${senderTabId}`);
        sendResponse({ ok: false, ignored: true });
        return;
      }
      if (apiConnected && apiWs && apiWs.readyState === WebSocket.OPEN) {
        try {
          apiWs.send(JSON.stringify({ type: "chat_response", id: msg.id, content: msg.content || "", done: true }));
        } catch (e) { log("forward response failed", e); }
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "zeroapi-chat-error") {
      const senderTabId = sender.tab?.id;
      const accepted = settleBrowserRequest(msg.id, senderTabId, { ok: false, error: msg.error || "Unknown browser error" });
      if (!accepted) {
        log(`[route] dropped stale/mismatched error id=${msg.id} senderTab=${senderTabId}`);
        sendResponse({ ok: false, ignored: true });
        return;
      }
      if (apiConnected && apiWs && apiWs.readyState === WebSocket.OPEN) {
        try {
          apiWs.send(JSON.stringify({ type: "chat_error", id: msg.id, error: msg.error || "Unknown error", done: true }));
        } catch (e) { log("forward error failed", e); }
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "status" || msg.type === "za-status") {
      if (!apiConnected) connectAPI();
      // Include available providers in status
      chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
        const providers = getAvailableProviders(tabs || []);
        const status = { ...statusObj(), availableProviders: providers, tabsCount: (tabs || []).length };
        sendResponse(status);
      });
      return true; // async response
    }

    if (msg.type === "reconnect" || msg.type === "za-reconnect") {
      apiReconnectDelay = RECONNECT_MIN;
      connectAPI();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "za-get-active") {
      chrome.tabs.query({ url: PROVIDER_URLS }, (tabs) => {
        const providers = getAvailableProviders(tabs || []);
        sendResponse({ ok: true, activeTab: activeTabInfo, availableProviders: providers, settings: zaSettings });
      });
      return true;
    }

    sendResponse({ ok: false, error: "unknown message" });
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const [requestId, entry] of requestSendAcks.entries()) {
    if (entry.tabId === tabId) entry.resolve({ ok: false, error: `Browser tab ${tabId} closed before submitting request ${requestId}` });
  }
  managedPoolTabIds.delete(tabId);
  warmingProviderTabs.delete(tabId);
  let channelMapChanged = false;
  channelTabReservations.delete(tabId);
  for (const [channel, assignment] of channelAssignments.entries()) {
    if (assignment.tabId === tabId) { channelAssignments.delete(channel); channelMapChanged = true; }
  }
  if (channelMapChanged) saveChannelAssignments();
  let universalMapChanged = false;
  for (const [provider, assignment] of universalAssignments.entries()) {
    if (assignment.tabId === tabId) { universalAssignments.delete(provider); universalMapChanged = true; }
  }
  if (universalMapChanged) saveUniversalAssignments();
  leasedTabRequests.delete(tabId);
  try { chrome.storage.local.set({ zaManagedPoolTabs: Array.from(managedPoolTabIds) }); } catch {}
  for (const [requestId, entry] of browserRequestCompletions.entries()) {
    if (entry.tabId === tabId) {
      entry.resolve({ ok: false, error: `Browser tab ${tabId} was closed before request ${requestId} completed` });
    }
  }
});

chrome.runtime.onStartup.addListener(() => { connectAPI(); });
chrome.runtime.onInstalled.addListener(() => { connectAPI(); });

connectAPI();

log(`Mookto Route background v${chrome.runtime.getManifest().version} started with five fixed API channels + separate Universal endpoint tabs + legacy provider pool (maxTabs=${getMaxProviderTabs()}), clientId=${apiClientId}`);
