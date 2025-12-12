function now() {
  return new Date().toISOString().replace('T', ' ').replace('Z', '');
}

function log(line) {
  const el = document.getElementById('log');
  el.value += `[${now()}] ${line}\n`;
  el.scrollTop = el.scrollHeight;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab');
  return tab;
}

async function getTargetTabId() {
  // Prefer the last recorded target tab id (because options page itself is also a tab)
  try {
    const res = await chrome.runtime.sendMessage({ type: 'TARGET_TAB_GET' });
    if (res?.tabId != null) return res.tabId;
  } catch {
    // ignore
  }

  // Fallback: use last focused window's active tab
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id) return tab.id;
  throw new Error('找不到目标页面 Tab（请先在业务页面点“开始录制”）');
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toPretty(obj) {
  return JSON.stringify(obj, null, 2);
}

// 获取所有字段名（从 rows 数组中提取）
function getAllFieldNames(rows) {
  const arr = Array.isArray(rows) ? rows : [];
  return Array.from(new Set(arr.flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : []))));
}

let currentTabId = null;
let steps = [];
let selectedStepId = null;
let rows = [];

let recordings = [];
let selectedRecordingId = null;

// Template form state
let selectedTemplateIndex = -1; // -1 means "new item"
let templateFields = []; // current field names for form

const STORAGE = {
  templateRows: 'templateRows',
};

function formatTs(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function renderRecordings() {
  const list = document.getElementById('recordingList');
  list.innerHTML = '';

  for (const r of recordings) {
    const div = document.createElement('div');
    div.className = 'item';
    if (r.id === selectedRecordingId) div.classList.add('selected');

    const name = document.createElement('div');
    name.textContent = r.name || r.title || r.id;

    const t = document.createElement('div');
    t.className = 't';
    t.textContent = `${formatTs(r.createdAt || 0)} | steps=${r.stepsCount ?? (r.steps?.length || 0)}`;

    div.appendChild(name);
    div.appendChild(t);

    div.addEventListener('click', async () => {
      await selectRecording(r.id);
    });

    list.appendChild(div);
  }
}

function fillFriendlyEditor(step) {
  if (!step) {
    document.getElementById('editMethod').value = 'GET';
    document.getElementById('editUrl').value = '';
    document.getElementById('editBody').value = '';
    document.getElementById('editHeaders').value = '';
    document.getElementById('saveStepFriendly').disabled = true;
    return;
  }

  const req = step.request || {};
  document.getElementById('editMethod').value = (req.method || 'GET').toUpperCase();
  document.getElementById('editUrl').value = req.url || '';

  // Body: prefer bodyJson if exists
  if (req.bodyJson != null) {
    document.getElementById('editBody').value = toPretty(req.bodyJson);
  } else if (req.body) {
    document.getElementById('editBody').value = req.body;
  } else {
    document.getElementById('editBody').value = '';
  }

  // Headers
  if (req.headers && Object.keys(req.headers).length > 0) {
    document.getElementById('editHeaders').value = toPretty(req.headers);
  } else {
    document.getElementById('editHeaders').value = '';
  }

  document.getElementById('saveStepFriendly').disabled = false;
}

function getSelectedStep() {
  if (!selectedStepId) return null;
  return steps.find((s) => s.id === selectedStepId) || null;
}

function renderSteps() {
  const list = document.getElementById('stepList');
  list.innerHTML = '';

  for (const s of steps) {
    const div = document.createElement('div');
    div.className = 'item';
    if (s.id === selectedStepId) div.classList.add('selected');

    const name = document.createElement('div');
    name.textContent = s.name || `${s.request?.method || ''} ${s.request?.url || ''}`;

    div.appendChild(name);

    div.addEventListener('click', () => {
      selectedStepId = s.id;
      // Fill raw editor
      document.getElementById('stepEditor').value = toPretty(s);
      document.getElementById('saveStep').disabled = false;
      document.getElementById('deleteStep').disabled = false;
      // Fill friendly editor
      fillFriendlyEditor(s);
      renderSteps();
    });

    list.appendChild(div);
  }

  document.getElementById('stepCount').textContent = String(steps.length);
}

function updateRowCount() {
  document.getElementById('rowCount').textContent = String(rows.length);
}

// 更新模板下拉选择器
function renderTemplateSelect() {
  const select = document.getElementById('templateSelect');
  const currentVal = select.value;
  select.innerHTML = '<option value="-1">-- 新建数据 --</option>';
  
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const opt = document.createElement('option');
    opt.value = String(i);
    // 尝试显示有意义的标识
    const keys = Object.keys(row);
    const preview = keys.length ? `${keys[0]}: ${String(row[keys[0]] || '').slice(0, 20)}` : `(空对象)`;
    opt.textContent = `[${i}] ${preview}`;
    select.appendChild(opt);
  }
  
  // 恢复选择
  if (currentVal && select.querySelector(`option[value="${currentVal}"]`)) {
    select.value = currentVal;
  }
}

// 渲染表单字段
function renderTemplateFormFields() {
  const container = document.getElementById('templateFormFields');
  container.innerHTML = '';
  
  // 获取当前数据项
  const currentItem = selectedTemplateIndex >= 0 && rows[selectedTemplateIndex] 
    ? rows[selectedTemplateIndex] 
    : {};
  
  // 合并所有已知字段和当前项字段
  const allFields = getAllFieldNames(rows);
  const currentFields = Object.keys(currentItem);
  const fieldsToShow = Array.from(new Set([...templateFields, ...allFields, ...currentFields]));
  
  if (fieldsToShow.length === 0) {
    container.innerHTML = '<div class="muted" style="padding:10px;">暂无字段，请先添加字段或切换到 JSON 编辑模式</div>';
    return;
  }
  
  for (const fieldName of fieldsToShow) {
    const div = document.createElement('div');
    div.className = 'field-item';
    
    const label = document.createElement('label');
    label.textContent = fieldName;
    label.title = fieldName;
    
    const input = document.createElement('input');
    input.type = 'text';
    input.dataset.field = fieldName;
    input.value = currentItem[fieldName] ?? '';
    input.placeholder = `输入 ${fieldName}`;
    
    const delBtn = document.createElement('button');
    delBtn.className = 'btn danger del-field';
    delBtn.textContent = '×';
    delBtn.title = '删除此字段';
    delBtn.addEventListener('click', () => {
      // 从所有 rows 中删除该字段
      for (const row of rows) {
        delete row[fieldName];
      }
      // 从 templateFields 中移除
      templateFields = templateFields.filter(f => f !== fieldName);
      renderTemplateFormFields();
      updateRowCount();
      saveTemplateRows();
    });
    
    div.appendChild(label);
    div.appendChild(input);
    div.appendChild(delBtn);
    container.appendChild(div);
  }
}

// 从表单收集数据
function collectFormData() {
  const container = document.getElementById('templateFormFields');
  const inputs = container.querySelectorAll('input[data-field]');
  const obj = {};
  for (const input of inputs) {
    const fieldName = input.dataset.field;
    obj[fieldName] = input.value;
  }
  return obj;
}

// 保存模板数据到 storage
async function saveTemplateRows() {
  await chrome.storage.local.set({ [STORAGE.templateRows]: rows });
}

// 同步 JSON 编辑器
function syncJsonEditor() {
  document.getElementById('dataEditor').value = toPretty(rows);
}

async function loadTargetTabInfo() {
  currentTabId = await getTargetTabId();
  const tab = await chrome.tabs.get(currentTabId).catch(() => null);
  document.getElementById('tabInfo').textContent = tab ? `${tab.title || ''}` : `tabId=${currentTabId}`;
}

async function loadRecordings() {
  const res = await chrome.runtime.sendMessage({ type: 'RECORDINGS_LIST' });
  recordings = Array.isArray(res?.recordings) ? res.recordings : [];
  renderRecordings();
}

async function selectRecording(recordingId) {
  selectedRecordingId = recordingId;
  await chrome.runtime.sendMessage({ type: 'LAST_SELECTED_RECORDING_SET', recordingId }).catch(() => {});
  renderRecordings();

  const res = await chrome.runtime.sendMessage({ type: 'RECORDING_GET', recordingId });
  const rec = res?.recording;
  if (!rec) {
    document.getElementById('recordingInfo').textContent = '-';
    steps = [];
    selectedStepId = null;
    document.getElementById('stepEditor').value = '';
    document.getElementById('saveStep').disabled = true;
    document.getElementById('deleteStep').disabled = true;
    fillFriendlyEditor(null);
    renderSteps();
    return;
  }

  document.getElementById('recordingInfo').textContent = rec.name || rec.id;
  steps = Array.isArray(rec.steps) ? rec.steps : [];
  
  // 默认选中最后一条 step
  if (steps.length > 0) {
    const lastStep = steps[steps.length - 1];
    selectedStepId = lastStep.id;
    document.getElementById('stepEditor').value = toPretty(lastStep);
    document.getElementById('saveStep').disabled = false;
    document.getElementById('deleteStep').disabled = false;
    fillFriendlyEditor(lastStep);
  } else {
  selectedStepId = null;
  document.getElementById('stepEditor').value = '';
  document.getElementById('saveStep').disabled = true;
  document.getElementById('deleteStep').disabled = true;
  fillFriendlyEditor(null);
  }
  
  renderSteps();
  log(`Loaded recording ${rec.id}, steps=${steps.length}`);
}

async function ensureSelectedRecording() {
  if (selectedRecordingId && recordings.some((r) => r.id === selectedRecordingId)) return selectedRecordingId;

  const lastSel = await chrome.runtime.sendMessage({ type: 'LAST_SELECTED_RECORDING_GET' }).catch(() => null);
  if (lastSel?.recordingId && recordings.some((r) => r.id === lastSel.recordingId)) {
    selectedRecordingId = lastSel.recordingId;
    return selectedRecordingId;
  }

  if (recordings.length) {
    selectedRecordingId = recordings[0].id; // newest first
    return selectedRecordingId;
  }

  selectedRecordingId = null;
  return null;
}

async function loadStepsFromSelected() {
  const rid = await ensureSelectedRecording();
  if (!rid) {
    document.getElementById('recordingInfo').textContent = '（暂无录制）';
    steps = [];
    renderSteps();
    return;
  }
  await selectRecording(rid);
}

async function saveStepsToRecording() {
  if (!selectedRecordingId) throw new Error('未选择录制会话');
  const update = {
    id: selectedRecordingId,
    steps,
    stepsCount: steps.length,
  };
  await chrome.runtime.sendMessage({ type: 'RECORDING_UPDATE', recording: update });
}

async function init() {
  await loadTargetTabInfo();

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'RUN_LOG') {
      log(msg.line);
    }
  });

  await loadRecordings();
  await loadStepsFromSelected();

  // STEPS Tab switching (独立的 tab 系统)
  document.querySelectorAll('#stepTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const tabId = tab.dataset.stepTab;
      document.querySelectorAll('#stepTabs .tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-content').forEach((c) => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(`tab-${tabId}`).classList.add('active');
    });
  });

  // Friendly editor save
  document.getElementById('saveStepFriendly').addEventListener('click', async () => {
    const step = getSelectedStep();
    if (!step) {
      log('ERROR: 未选择步骤');
      return;
    }

    const method = document.getElementById('editMethod').value;
    const url = document.getElementById('editUrl').value;
    const bodyText = document.getElementById('editBody').value.trim();
    const headersText = document.getElementById('editHeaders').value.trim();

    // Update step
    step.request = step.request || {};
    step.request.method = method;
    step.request.url = url;

    // Parse body
    if (bodyText) {
      const bodyJson = safeJsonParse(bodyText);
      if (bodyJson !== null) {
        step.request.bodyJson = bodyJson;
        step.request.body = bodyText;
      } else {
        // Not valid JSON, store as raw body string
        step.request.body = bodyText;
        delete step.request.bodyJson;
      }
    } else {
      step.request.body = null;
      delete step.request.bodyJson;
    }

    // Parse headers
    if (headersText) {
      const headers = safeJsonParse(headersText);
      if (headers !== null && typeof headers === 'object') {
        step.request.headers = headers;
      } else {
        log('WARN: Headers 不是有效 JSON，保持原值');
      }
    }

    // Update name
    step.name = `${method} ${url}`;

    // Sync to raw editor
    document.getElementById('stepEditor').value = toPretty(step);

    renderSteps();
    await saveStepsToRecording();
    log(`Saved step (friendly): ${step.id}`);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.recordings || changes.lastSelectedRecordingId) {
      loadRecordings().then(loadStepsFromSelected).catch(() => {});
    }
  });

  document.getElementById('reload').addEventListener('click', async () => {
    await loadTargetTabInfo();
    await loadRecordings();
    await loadStepsFromSelected();
  });

  document.getElementById('clear').addEventListener('click', async () => {
    if (!selectedRecordingId) {
      log('ERROR: 未选择录制会话');
      return;
    }
    await chrome.runtime.sendMessage({ type: 'RECORDING_DELETE', recordingId: selectedRecordingId });
    log(`Deleted recording ${selectedRecordingId}`);
    selectedRecordingId = null;
    await loadRecordings();
    await loadStepsFromSelected();
  });

  document.getElementById('saveStep').addEventListener('click', async () => {
    const txt = document.getElementById('stepEditor').value;
    const obj = safeJsonParse(txt);
    if (!obj) {
      log('ERROR: 步骤 JSON 解析失败');
      return;
    }
    if (!obj.id) {
      log('ERROR: 步骤缺少 id');
      return;
    }
    const i = steps.findIndex((s) => s.id === obj.id);
    if (i < 0) {
      log('ERROR: 未找到对应步骤');
      return;
    }
    steps[i] = obj;
    renderSteps();
    await saveStepsToRecording();
    log(`Saved step ${obj.id}`);
  });

  document.getElementById('deleteStep').addEventListener('click', async () => {
    if (!selectedStepId) {
      log('ERROR: 未选择步骤');
      return;
    }
    const idx = steps.findIndex((s) => s.id === selectedStepId);
    if (idx < 0) {
      log('ERROR: 未找到步骤');
      return;
    }
    const removed = steps[idx];
    steps = steps.slice(0, idx).concat(steps.slice(idx + 1));
    
    // 删除后选中最后一条 step
    if (steps.length > 0) {
      const lastStep = steps[steps.length - 1];
      selectedStepId = lastStep.id;
      document.getElementById('stepEditor').value = toPretty(lastStep);
      document.getElementById('saveStep').disabled = false;
      document.getElementById('deleteStep').disabled = false;
      fillFriendlyEditor(lastStep);
    } else {
    selectedStepId = null;
    document.getElementById('stepEditor').value = '';
    document.getElementById('saveStep').disabled = true;
    document.getElementById('deleteStep').disabled = true;
      fillFriendlyEditor(null);
    }
    
    renderSteps();
    await saveStepsToRecording();
    log(`Deleted step: ${removed?.name || removed?.id || ''}`);
  });

  document.getElementById('copyAll').addEventListener('click', async () => {
    await navigator.clipboard.writeText(toPretty(steps));
    log('Copied all steps JSON to clipboard');
  });

  document.getElementById('importJson').addEventListener('click', () => {
    document.getElementById('jsonFile').click();
  });

  document.getElementById('jsonFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const txt = await f.text();
    const arr = safeJsonParse(txt);
    if (!Array.isArray(arr)) {
      log('ERROR: 导入 JSON 必须是数组');
      return;
    }
    steps = arr;
    
    // 导入后选中最后一条 step
    if (steps.length > 0) {
      const lastStep = steps[steps.length - 1];
      selectedStepId = lastStep.id;
      document.getElementById('stepEditor').value = toPretty(lastStep);
      document.getElementById('saveStep').disabled = false;
      document.getElementById('deleteStep').disabled = false;
      fillFriendlyEditor(lastStep);
    } else {
    selectedStepId = null;
    document.getElementById('stepEditor').value = '';
    document.getElementById('saveStep').disabled = true;
      document.getElementById('deleteStep').disabled = true;
      fillFriendlyEditor(null);
    }
    
    renderSteps();
    await saveStepsToRecording();
    log(`Imported steps: ${steps.length}`);
  });

  document.getElementById('exportRecording').addEventListener('click', async () => {
    if (!selectedRecordingId) {
      log('ERROR: 未选择录制会话');
      return;
    }
    const res = await chrome.runtime.sendMessage({ type: 'RECORDING_GET', recordingId: selectedRecordingId });
    const rec = res?.recording;
    if (!rec) {
      log('ERROR: 未找到录制会话');
      return;
    }
    await navigator.clipboard.writeText(toPretty(rec));
    log('Copied selected recording JSON to clipboard');
  });

  document.getElementById('importRecordings').addEventListener('click', () => {
    document.getElementById('recordingsFile').click();
  });
  document.getElementById('recordingsFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const txt = await f.text();
    const arr = safeJsonParse(txt);
    if (!Array.isArray(arr)) {
      log('ERROR: 导入会话 JSON 必须是数组（recordings）');
      return;
    }
    await chrome.runtime.sendMessage({ type: 'RECORDINGS_IMPORT', recordings: arr });
    log(`Imported recordings: ${arr.length}`);
    await loadRecordings();
    await loadStepsFromSelected();
  });

  // Template tabs switching
  document.querySelectorAll('#templateTabs .tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const tabId = tab.dataset.templateTab;
      document.querySelectorAll('#templateTabs .tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.template-tab-content').forEach((c) => c.classList.remove('active'));
      tab.classList.add('active');
      document.getElementById(`template-tab-${tabId}`).classList.add('active');
      
      // 切换到 JSON 模式时同步数据
      if (tabId === 'json') {
        syncJsonEditor();
      }
      // 切换到表单模式时刷新表单
      if (tabId === 'form') {
        renderTemplateSelect();
        renderTemplateFormFields();
      }
    });
  });

  // Template select change
  document.getElementById('templateSelect').addEventListener('change', (e) => {
    selectedTemplateIndex = Number(e.target.value);
    renderTemplateFormFields();
  });

  // Add field button
  document.getElementById('addFieldBtn').addEventListener('click', () => {
    const input = document.getElementById('newFieldName');
    const fieldName = input.value.trim();
    if (!fieldName) {
      log('ERROR: 字段名不能为空');
      return;
    }
    if (templateFields.includes(fieldName) || getAllFieldNames(rows).includes(fieldName)) {
      log(`WARN: 字段 "${fieldName}" 已存在`);
    } else {
      templateFields.push(fieldName);
    }
    input.value = '';
    renderTemplateFormFields();
  });

  // Save template form button
  document.getElementById('saveTemplateForm').addEventListener('click', async () => {
    const data = collectFormData();
    
    if (selectedTemplateIndex >= 0 && selectedTemplateIndex < rows.length) {
      // 更新现有项
      rows[selectedTemplateIndex] = data;
      log(`Updated template item [${selectedTemplateIndex}]`);
    } else {
      // 新建项
      rows.push(data);
      selectedTemplateIndex = rows.length - 1;
      log(`Created new template item [${selectedTemplateIndex}]`);
    }
    
    await saveTemplateRows();
    renderTemplateSelect();
    document.getElementById('templateSelect').value = String(selectedTemplateIndex);
    updateRowCount();
    syncJsonEditor();
  });

  // Delete template item button
  document.getElementById('templateDeleteItem').addEventListener('click', async () => {
    if (selectedTemplateIndex < 0 || selectedTemplateIndex >= rows.length) {
      log('ERROR: 请先选择要删除的数据项');
      return;
    }
    
    rows.splice(selectedTemplateIndex, 1);
    log(`Deleted template item [${selectedTemplateIndex}]`);
    
    selectedTemplateIndex = -1;
    await saveTemplateRows();
    renderTemplateSelect();
    document.getElementById('templateSelect').value = '-1';
    renderTemplateFormFields();
    updateRowCount();
    syncJsonEditor();
  });

  // Import JSON file
  document.getElementById('importDataJson').addEventListener('click', () => {
    document.getElementById('dataFile').click();
  });

  document.getElementById('dataFile').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;

    try {
      const txt = await f.text();
      const parsed = safeJsonParse(txt);
      if (!Array.isArray(parsed)) {
        throw new Error('JSON 必须是数组格式');
      }
      rows = parsed;
      await saveTemplateRows();
      syncJsonEditor();
      renderTemplateSelect();
      renderTemplateFormFields();
      updateRowCount();
      log(`Imported JSON data rows: ${rows.length}`);
    } catch (err) {
      log(`ERROR: 导入失败：${err?.message || String(err)}`);
    }
    
    // 清空 file input 以便再次选择同一文件
    e.target.value = '';
  });

  // Clear data button
  document.getElementById('clearData').addEventListener('click', async () => {
    rows = [];
    selectedTemplateIndex = -1;
    templateFields = [];
    document.getElementById('dataEditor').value = '';
    await saveTemplateRows();
    renderTemplateSelect();
    renderTemplateFormFields();
    updateRowCount();
    log('Cleared data template');
  });

  // Apply JSON editor
  document.getElementById('applyDataEditor').addEventListener('click', async () => {
    const txt = document.getElementById('dataEditor').value.trim();
    if (!txt) {
      rows = [];
      await saveTemplateRows();
      renderTemplateSelect();
      renderTemplateFormFields();
      updateRowCount();
      log('Cleared data template (empty input)');
      return;
    }
    
    try {
      const parsed = safeJsonParse(txt);
      if (!Array.isArray(parsed)) {
        throw new Error('JSON 必须是数组格式，如 [{"name":"A"},{"name":"B"}]');
      }
      rows = parsed;
      await saveTemplateRows();
      renderTemplateSelect();
      renderTemplateFormFields();
      updateRowCount();
      log(`Saved data template rows: ${rows.length}`);
    } catch (e) {
      log(`ERROR: JSON 解析失败：${e?.message || String(e)}`);
    }
  });

  // Export JSON
  document.getElementById('exportDataJson').addEventListener('click', async () => {
    await navigator.clipboard.writeText(toPretty(rows));
    log('Copied data JSON to clipboard');
  });

  document.getElementById('run').addEventListener('click', async () => {
    if (!steps.length) {
      log('ERROR: 没有步骤');
      return;
    }

    const concurrency = Number(document.getElementById('concurrency').value || '1');
    const delayMs = Number(document.getElementById('delayMs').value || '0');
    document.getElementById('runStatus').textContent = 'running';

    const runRows = rows.length ? rows : [{}]; // allow running once when template is empty

    try {
      const res = await chrome.runtime.sendMessage({
        type: 'RUN_BATCH',
        tabId: currentTabId,
        steps,
        rows: runRows,
        options: { concurrency, delayMs },
      });
      if (res?.ok) {
        log(`RUN: dispatched to target tab (rows=${runRows.length})`);
      } else {
        log(`ERROR: RUN dispatch failed: ${res?.error || 'unknown'}`);
        document.getElementById('runStatus').textContent = 'error';
      }
    } catch (e) {
      log(`ERROR: RUN dispatch failed: ${e?.message || String(e)}`);
      document.getElementById('runStatus').textContent = 'error';
    }
  });

  document.getElementById('stopRun').addEventListener('click', async () => {
    try {
      await chrome.runtime.sendMessage({ type: 'RUN_STOP', tabId: currentTabId });
      log('RUN: stop requested');
      document.getElementById('runStatus').textContent = 'stopped';
    } catch {
      // ignore
    }
  });

  const stored = await chrome.storage.local.get([STORAGE.templateRows]).catch(() => ({}));
  rows = Array.isArray(stored?.[STORAGE.templateRows]) ? stored[STORAGE.templateRows] : [];
  document.getElementById('dataEditor').value = rows.length ? toPretty(rows) : '';
  renderTemplateSelect();
  renderTemplateFormFields();
  updateRowCount();
}

init().catch((e) => {
  log(`ERROR: ${e?.message || String(e)}`);
});
