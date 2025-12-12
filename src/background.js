const state = {
  // tabId -> { recording: boolean, debuggerAttached: boolean, steps: Step[] }
  tabs: new Map(),
};

const STORAGE_KEYS = {
  // { [tabId]: true }
  recordingTabs: 'recordingTabs',
  // { [tabId]: string }
  lastErrorByTab: 'lastErrorByTab',
  // number
  lastTargetTabId: 'lastTargetTabId',
  // Recording sessions
  // recordings: Array<{id,name,createdAt,tabId,url,title,stepsCount,steps}>
  recordings: 'recordings',
  // string
  lastSelectedRecordingId: 'lastSelectedRecordingId',
};

async function setLastError(tabId, errMsg) {
  const data = await chrome.storage.local.get([STORAGE_KEYS.lastErrorByTab]);
  const m = data[STORAGE_KEYS.lastErrorByTab] || {};
  if (errMsg) m[String(tabId)] = String(errMsg);
  else delete m[String(tabId)];
  await chrome.storage.local.set({ [STORAGE_KEYS.lastErrorByTab]: m });
}

async function getLastError(tabId) {
  const data = await chrome.storage.local.get([STORAGE_KEYS.lastErrorByTab]);
  const m = data[STORAGE_KEYS.lastErrorByTab] || {};
  return m[String(tabId)] || '';
}

async function setRecordingPersist(tabId, recording) {
  const data = await chrome.storage.local.get([STORAGE_KEYS.recordingTabs]);
  const m = data[STORAGE_KEYS.recordingTabs] || {};
  if (recording) m[String(tabId)] = true;
  else delete m[String(tabId)];
  await chrome.storage.local.set({ [STORAGE_KEYS.recordingTabs]: m });
}

async function getRecordings() {
  const data = await chrome.storage.local.get([STORAGE_KEYS.recordings]);
  const arr = data[STORAGE_KEYS.recordings];
  return Array.isArray(arr) ? arr : [];
}

async function setRecordings(recordings) {
  await chrome.storage.local.set({ [STORAGE_KEYS.recordings]: recordings });
}

function formatTs(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function ensureTab(tabId) {
  if (!state.tabs.has(tabId)) {
    state.tabs.set(tabId, {
      recording: false,
      debuggerAttached: false,
      steps: [],
      // requestId -> partial info
      pending: new Map(),
    });
  }
  return state.tabs.get(tabId);
}

function shouldKeepRequest(params) {
  // Only keep XHR/Fetch by default.
  const type = params?.type;
  if (!(type === 'XHR' || type === 'Fetch')) return false;
  const method = params?.request?.method;
  if (method && String(method).toUpperCase() === 'OPTIONS') return false;
  return true;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeHeaders(headersArr) {
  const headers = {};
  for (const h of headersArr || []) {
    if (!h?.name) continue;
    headers[h.name] = h.value ?? '';
  }
  return headers;
}

function normalizeHeadersObj(obj) {
  const headers = {};
  for (const [name, value] of Object.entries(obj || {})) {
    headers[name] = value == null ? '' : String(value);
  }
  return headers;
}

function mergeHeaders(a, b) {
  return { ...(a || {}), ...(b || {}) };
}

/**
 * Ensure content script is injected into the target tab.
 * This handles the case where the page was opened before the extension was installed/updated.
 * We first try to ping the content script; if it doesn't respond, we inject it programmatically.
 */
async function ensureContentScriptInjected(tabId) {
  // First, check if we can reach the content script by sending a ping
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    // Content script responded, no need to inject
    return;
  } catch {
    // Content script not present, need to inject
  }

  // Check if the tab URL allows script injection
  const tab = await chrome.tabs.get(tabId);
  const url = tab?.url || '';
  if (url.startsWith('chrome://') || url.startsWith('edge://') || url.startsWith('chrome-extension://') || url.startsWith('about:')) {
    throw new Error(`该页面不支持脚本注入：${url}`);
  }

  // Inject the content script programmatically
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['src/contentScript.js'],
    });
    // Wait a short moment for the script to initialize
    await new Promise((r) => setTimeout(r, 100));
  } catch (e) {
    throw new Error(`无法注入 content script：${e?.message || String(e)}`);
  }
}

async function attachDebugger(tabId) {
  const tabKey = ensureTab(tabId);
  if (tabKey.debuggerAttached) return;

  // Some pages can't be debug-attached; fail fast with explicit errors
  const tab = await chrome.tabs.get(tabId);
  const url = tab?.url || '';
  if (url.startsWith('chrome://') || url.startsWith('edge://') || url.startsWith('chrome-extension://')) {
    throw new Error(`该页面不允许录制：${url}`);
  }

  await chrome.debugger.attach({ tabId }, '1.3');
  tabKey.debuggerAttached = true;
  await chrome.debugger.sendCommand({ tabId }, 'Network.enable', {
    maxPostDataSize: 1024 * 1024,
  });
}

async function detachDebugger(tabId) {
  const tabKey = ensureTab(tabId);
  if (!tabKey.debuggerAttached) return;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore
  }
  tabKey.debuggerAttached = false;
}

chrome.debugger.onEvent.addListener(async (source, method, params) => {
  const tabId = source?.tabId;
  if (!tabId) return;
  const tabKey = ensureTab(tabId);
  if (!tabKey.recording) return;

  try {
    if (method === 'Network.requestWillBeSent') {
      if (!shouldKeepRequest(params)) return;

      const requestId = params.requestId;
      tabKey.pending.set(requestId, {
        requestId,
        type: params.type,
        url: params.request?.url,
        method: params.request?.method,
        requestHeaders: normalizeHeaders(params.request?.headers ? Object.entries(params.request.headers).map(([name, value]) => ({ name, value: String(value) })) : []),
        postData: params.request?.postData,
        timestamp: Date.now(),
      });
    }

    if (method === 'Network.requestWillBeSentExtraInfo') {
      // Provides more complete raw request headers (sometimes includes Cookie)
      const requestId = params.requestId;
      const p = tabKey.pending.get(requestId);
      if (!p) return;
      const extra = normalizeHeadersObj(params.headers);
      p.requestHeaders = mergeHeaders(p.requestHeaders, extra);
    }

    if (method === 'Network.responseReceived') {
      if (!shouldKeepRequest(params)) return;
      const requestId = params.requestId;
      const p = tabKey.pending.get(requestId);
      if (!p) return;
      p.status = params.response?.status;
      p.responseHeaders = normalizeHeaders(
        params.response?.headers
          ? Object.entries(params.response.headers).map(([name, value]) => ({ name, value: String(value) }))
          : []
      );
      p.mimeType = params.response?.mimeType;
    }

    if (method === 'Network.responseReceivedExtraInfo') {
      // Provides raw response headers (often includes Set-Cookie)
      const requestId = params.requestId;
      const p = tabKey.pending.get(requestId);
      if (!p) return;
      const extra = normalizeHeadersObj(params.headers);
      p.responseHeaders = mergeHeaders(p.responseHeaders, extra);
    }

    if (method === 'Network.loadingFinished') {
      const requestId = params.requestId;
      const p = tabKey.pending.get(requestId);
      if (!p) return;

      // Get response body
      let responseBodyText = null;
      try {
        const bodyRes = await chrome.debugger.sendCommand({ tabId }, 'Network.getResponseBody', { requestId });
        responseBodyText = bodyRes?.body ?? null;
        if (bodyRes?.base64Encoded) {
          // keep as base64 string
          p.responseBodyBase64 = responseBodyText;
          responseBodyText = null;
        }
      } catch {
        // some requests can't be read
      }

      const step = {
        id: crypto.randomUUID(),
        name: `${p.method || 'GET'} ${p.url || ''}`,
        request: {
          url: p.url,
          method: p.method,
          headers: p.requestHeaders || {},
          body: p.postData ?? null,
        },
        response: {
          status: p.status ?? null,
          headers: p.responseHeaders || {},
          body: responseBodyText,
          bodyBase64: p.responseBodyBase64 ?? null,
          mimeType: p.mimeType ?? null,
        },
        notes: '',
      };

      // Attempt to parse JSON bodies to make editing easier
      const reqJson = typeof step.request.body === 'string' ? safeJsonParse(step.request.body) : null;
      if (reqJson) step.request.bodyJson = reqJson;

      const respJson = typeof step.response.body === 'string' ? safeJsonParse(step.response.body) : null;
      if (respJson) step.response.bodyJson = respJson;

      tabKey.steps.push(step);
      tabKey.pending.delete(requestId);

      // persist latest to storage for options page
      await chrome.storage.local.set({ [`steps:${tabId}`]: tabKey.steps });
    }
  } catch {
    // ignore
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      // Forward RUN_LOG from content script to all extension pages (options page)
      if (msg?.type === 'RUN_LOG') {
        chrome.runtime.sendMessage({ type: 'RUN_LOG', line: msg.line }).catch(() => {});
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'RECORDINGS_LIST') {
        const recordings = await getRecordings();
        sendResponse({ recordings });
        return;
      }

      if (msg?.type === 'RECORDING_GET') {
        const recordings = await getRecordings();
        const rec = recordings.find((r) => r?.id === msg.recordingId) || null;
        sendResponse({ recording: rec });
        return;
      }

      if (msg?.type === 'RECORDING_DELETE') {
        const recordings = await getRecordings();
        const next = recordings.filter((r) => r?.id !== msg.recordingId);
        await setRecordings(next);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'RECORDING_UPDATE') {
        const recordings = await getRecordings();
        const i = recordings.findIndex((r) => r?.id === msg.recording?.id);
        if (i < 0) throw new Error('未找到录制会话');
        const next = recordings.slice();
        next[i] = { ...recordings[i], ...msg.recording };
        await setRecordings(next);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'RECORDINGS_IMPORT') {
        const incoming = Array.isArray(msg.recordings) ? msg.recordings : [];
        const current = await getRecordings();
        const byId = new Map(current.map((r) => [r?.id, r]));
        for (const r of incoming) {
          if (!r?.id) continue;
          byId.set(r.id, r);
        }
        const merged = Array.from(byId.values()).sort((a, b) => (b?.createdAt || 0) - (a?.createdAt || 0));
        await setRecordings(merged);
        sendResponse({ ok: true, count: merged.length });
        return;
      }

      if (msg?.type === 'LAST_SELECTED_RECORDING_GET') {
        const data = await chrome.storage.local.get([STORAGE_KEYS.lastSelectedRecordingId]);
        sendResponse({ recordingId: data[STORAGE_KEYS.lastSelectedRecordingId] || null });
        return;
      }
      if (msg?.type === 'LAST_SELECTED_RECORDING_SET') {
        await chrome.storage.local.set({ [STORAGE_KEYS.lastSelectedRecordingId]: msg.recordingId || null });
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'TARGET_TAB_GET') {
        const data = await chrome.storage.local.get([STORAGE_KEYS.lastTargetTabId]);
        const tabId = data[STORAGE_KEYS.lastTargetTabId] ?? null;
        sendResponse({ tabId });
        return;
      }

      if (msg?.type === 'REC_STATUS') {
        const tabKey = ensureTab(msg.tabId);
        const error = await getLastError(msg.tabId);
        sendResponse({ recording: tabKey.recording, stepsCount: tabKey.steps.length, error });
        return;
      }

      if (msg?.type === 'REC_START') {
        const tabId = msg.tabId;
        const tabKey = ensureTab(tabId);
        await setLastError(tabId, '');
        await chrome.storage.local.set({ [STORAGE_KEYS.lastTargetTabId]: tabId });
        tabKey.steps = [];
        tabKey.pending.clear();
        await chrome.storage.local.set({ [`steps:${tabId}`]: tabKey.steps });
        await attachDebugger(tabId);
        tabKey.recording = true;
        await setRecordingPersist(tabId, true);
        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === 'REC_STOP') {
        const tabId = msg.tabId;
        const tabKey = ensureTab(tabId);
        tabKey.recording = false;
        await setRecordingPersist(tabId, false);
        // keep debugger attached to allow immediate subsequent recording; detach after short delay
        setTimeout(() => detachDebugger(tabId), 1000);

        // Snapshot as a new recording session
        // MV3 service worker might restart; in-memory steps can be empty.
        // Always fallback to storage snapshot.
        const stored = await chrome.storage.local.get([`steps:${tabId}`]).catch(() => ({}));
        const storedSteps = stored?.[`steps:${tabId}`];
        const steps = (Array.isArray(storedSteps) && storedSteps.length ? storedSteps : tabKey.steps) || [];
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const createdAt = Date.now();
        const rec = {
          id: crypto.randomUUID(),
          createdAt,
          name: `${tab?.title || 'recording'} @ ${formatTs(createdAt)}`,
          tabId,
          url: tab?.url || '',
          title: tab?.title || '',
          stepsCount: steps.length,
          steps,
        };

        const recordings = await getRecordings();
        const next = [rec, ...recordings].slice(0, 50); // keep last 50 by default
        await setRecordings(next);
        await chrome.storage.local.set({ [STORAGE_KEYS.lastSelectedRecordingId]: rec.id });

        sendResponse({ ok: true, stepsCount: tabKey.steps.length, recordingId: rec.id });
        return;
      }

    if (msg?.type === 'STEPS_GET') {
      const tabId = msg.tabId;
      const data = await chrome.storage.local.get([`steps:${tabId}`]);
      sendResponse({ steps: data[`steps:${tabId}`] || [] });
      return;
    }

    if (msg?.type === 'STEPS_SET') {
      const tabId = msg.tabId;
      const steps = Array.isArray(msg.steps) ? msg.steps : [];
      const tabKey = ensureTab(tabId);
      tabKey.steps = steps;
      await chrome.storage.local.set({ [`steps:${tabId}`]: steps });
      sendResponse({ ok: true });
      return;
    }

      if (msg?.type === 'RUN_BATCH') {
        const tabId = msg.tabId;
        const payload = {
          type: 'RUN_BATCH',
          steps: Array.isArray(msg.steps) ? msg.steps : [],
          rows: Array.isArray(msg.rows) ? msg.rows : [],
          options: msg.options || {},
        };

        // Send to content script which will execute the replay
        try {
          // First, ensure the content script is injected (handles case where page was opened before extension installed/updated)
          await ensureContentScriptInjected(tabId);
          await chrome.tabs.sendMessage(tabId, payload);
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || String(e) });
        }
        return;
      }

      if (msg?.type === 'RUN_STOP') {
        const tabId = msg.tabId;
        try {
          // Ensure content script is injected before sending stop message
          await ensureContentScriptInjected(tabId);
          await chrome.tabs.sendMessage(tabId, { type: 'RUN_STOP' });
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: e?.message || String(e) });
        }
        return;
      }
    } catch (e) {
      const tabId = msg?.tabId;
      if (tabId != null) await setLastError(tabId, e?.message || String(e));
      sendResponse({ ok: false, error: e?.message || String(e) });
    }
  })();
  return true;
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  const tabId = source?.tabId;
  if (!tabId) return;
  const tabKey = ensureTab(tabId);
  tabKey.debuggerAttached = false;
  if (tabKey.recording) {
    tabKey.recording = false;
    await setRecordingPersist(tabId, false);
    await setLastError(tabId, `Debugger 被断开：${reason || 'unknown'}. 常见原因：该 Tab 已打开 DevTools 或被其他扩展占用 debugger。`);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  state.tabs.delete(tabId);
});

// Restore recording after service worker restart (MV3 can be suspended)
(async () => {
  try {
    const data = await chrome.storage.local.get([STORAGE_KEYS.recordingTabs]);
    const m = data[STORAGE_KEYS.recordingTabs] || {};
    const tabIds = Object.keys(m)
      .map((k) => Number(k))
      .filter((n) => Number.isFinite(n));
    for (const tabId of tabIds) {
      try {
        await attachDebugger(tabId);
        const tabKey = ensureTab(tabId);
        tabKey.recording = true;
      } catch (e) {
        await setRecordingPersist(tabId, false);
        await setLastError(tabId, e?.message || String(e));
      }
    }
  } catch {
    // ignore
  }
})();
