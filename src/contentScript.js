// Content Script for Batch Recorder
// Handles: 1) forwarding MAIN world logs, 2) executing replay in content script context

let currentAbortController = null;

// Forward RUN_LOG from MAIN world (if we ever need it)
window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.__batchRecorder !== true) return;

  if (data.type === 'RUN_LOG') {
    chrome.runtime.sendMessage({ type: 'RUN_LOG', line: data.line }).catch(() => {});
  }
});

// Helper functions
function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function deepGet(obj, path) {
  if (!path) return undefined;
  const parts = String(path).split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur == null) return undefined;
    cur = cur[p];
  }
  return cur;
}

function templateString(input, ctx) {
  if (typeof input !== 'string') return input;
  return input.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    const key = String(expr).trim();
    const v = Object.prototype.hasOwnProperty.call(ctx.row || {}, key) ? ctx.row[key] : deepGet(ctx, key);
    return v == null ? '' : String(v);
  });
}

function templateHeaders(headers, ctx) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k] = templateString(String(v ?? ''), ctx);
  }
  return out;
}

function buildRequest(step, ctx) {
  const url = templateString(step?.request?.url, ctx);
  const method = String(step?.request?.method || 'GET').toUpperCase();
  const headers = templateHeaders(step?.request?.headers || {}, ctx);

  let body = null;
  if (step?.request?.bodyJson != null) {
    body = JSON.stringify(step.request.bodyJson);
    body = templateString(body, ctx);
  } else if (typeof step?.request?.body === 'string') {
    body = templateString(step.request.body, ctx);
  } else if (step?.request?.body != null) {
    try {
      body = templateString(JSON.stringify(step.request.body), ctx);
    } catch {
      body = null;
    }
  }

  return { url, method, headers, body };
}

function emitLog(line) {
  chrome.runtime.sendMessage({ type: 'RUN_LOG', line }).catch(() => {});
}

async function doFetch(req, signal) {
  const init = {
    method: req.method,
    headers: { ...req.headers },
    credentials: 'include',
    signal,
  };

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    init.body = req.body;
  }

  // Remove forbidden headers
  for (const k of Object.keys(init.headers || {})) {
    const lk = k.toLowerCase();
    if (['content-length', 'host', 'origin', 'referer', 'cookie'].includes(lk)) {
      delete init.headers[k];
    }
  }

  const res = await fetch(req.url, init);
  const ct = res.headers.get('content-type') || '';
  const text = await res.text().catch(() => '');
  let json = null;
  if (text && ct.includes('application/json')) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { ok: res.ok, status: res.status, text, json };
}

async function runOneRow(steps, row, options, signal) {
  const ctx = { row, steps: [] };
  for (let i = 0; i < steps.length; i++) {
    const req = buildRequest(steps[i], ctx);
    emitLog(`  [step ${i + 1}/${steps.length}] ${req.method} ${req.url}`);
    const resp = await doFetch(req, signal);
    ctx.steps[i] = { request: req, response: { status: resp.status, bodyText: resp.text, bodyJson: resp.json } };
    if (!resp.ok) {
      throw new Error(`step ${i + 1} failed: HTTP ${resp.status} body=${String(resp.text || '').slice(0, 300)}`);
    }
    if (options?.stepDelayMs) await sleep(Number(options.stepDelayMs) || 0);
  }
  return ctx;
}

async function runBatch({ steps, rows, options }) {
  const controller = new AbortController();
  currentAbortController = controller;

  const delayMs = Number(options?.delayMs || 0);
  const concurrency = Math.max(1, Number(options?.concurrency || 1));
  let idx = 0;
  let stopped = false;

  function nextIndex() {
    if (stopped) return null;
    if (idx >= rows.length) return null;
    return idx++;
  }

  async function worker() {
    while (true) {
      const i = nextIndex();
      if (i == null) return;
      emitLog(`[row ${i + 1}/${rows.length}] start`);
      try {
        await runOneRow(steps, rows[i], options || {}, controller.signal);
        emitLog(`[row ${i + 1}/${rows.length}] success`);
      } catch (e) {
        emitLog(`[row ${i + 1}/${rows.length}] ERROR: ${e?.message || String(e)}`);
        stopped = true;
        controller.abort();
        return;
      }
      if (delayMs) await sleep(delayMs);
    }
  }

  emitLog('RUN: started');
  const workers = Array.from({ length: concurrency }, worker);
  await Promise.allSettled(workers);
  emitLog('RUN: finished');
  currentAbortController = null;
}

// Listen for messages from background
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Respond to PING to confirm content script is active
  if (msg?.type === 'PING') {
    sendResponse({ ok: true });
    return;
  }

  if (msg?.type === 'RUN_BATCH') {
    runBatch({
      steps: msg.steps || [],
      rows: msg.rows || [],
      options: msg.options || {},
    })
      .then(() => sendResponse({ ok: true }))
      .catch((e) => {
        emitLog(`RUN ERROR: ${e?.message || String(e)}`);
        sendResponse({ ok: false, error: e?.message || String(e) });
      });
    return true; // async response
  }

  if (msg?.type === 'RUN_STOP') {
    if (currentAbortController) {
      currentAbortController.abort();
      currentAbortController = null;
      emitLog('RUN: stopped by user');
    }
    sendResponse({ ok: true });
    return;
  }
});
