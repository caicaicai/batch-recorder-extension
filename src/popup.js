async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('No active tab');
  return tab;
}

function setError(msg) {
  const el = document.getElementById('err');
  if (!el) return;
  if (msg) {
    el.style.display = 'block';
    el.textContent = msg;
  } else {
    el.style.display = 'none';
    el.textContent = '';
  }
}

async function refreshStatus() {
  const tab = await getActiveTab();
  const res = await chrome.runtime.sendMessage({ type: 'REC_STATUS', tabId: tab.id });
  const statusEl = document.getElementById('status');
  const startBtn = document.getElementById('start');
  const stopBtn = document.getElementById('stop');

  if (res?.error) setError(res.error);
  else setError('');

  if (res?.recording) {
    statusEl.textContent = '录制中';
    startBtn.disabled = true;
    stopBtn.disabled = false;
  } else {
    statusEl.textContent = '未录制';
    startBtn.disabled = false;
    stopBtn.disabled = true;
  }
}

document.getElementById('start').addEventListener('click', async () => {
  try {
    setError('');
    const tab = await getActiveTab();
    const res = await chrome.runtime.sendMessage({ type: 'REC_START', tabId: tab.id });
    if (!res?.ok) setError(res?.error || '开始录制失败（未知原因）');
  } catch (e) {
    setError(e?.message || String(e));
  } finally {
    await refreshStatus().catch(() => {});
  }
});

document.getElementById('stop').addEventListener('click', async () => {
  try {
    setError('');
    const tab = await getActiveTab();
    const res = await chrome.runtime.sendMessage({ type: 'REC_STOP', tabId: tab.id });
    if (!res?.ok) setError(res?.error || '结束录制失败（未知原因）');
  } catch (e) {
    setError(e?.message || String(e));
  } finally {
    await refreshStatus().catch(() => {});
  }
});

document.getElementById('open').addEventListener('click', async () => {
  await chrome.runtime.openOptionsPage();
});

refreshStatus().catch(() => {});
