// SPDX-License-Identifier: GPL-3.0-only

const byId = id => document.getElementById(id);
const permission = { permissions: ['notifications'] };
const notify = byId('notify');
const sources = { check: '后台检查', cookie: '登录变化', manual: '立即同步', daily: '每日同步', preview: '弹窗刷新' };
const reasons = {
  ok: '读取成功', login: '需重新登录', changed: '账号已切换',
  restricted: '暂时受限 (-460)', unverified: '验证未通过 (301)', unavailable: '暂时无法读取',
};

async function showPermission() {
  notify.checked = await chrome.permissions.contains(permission);
}

notify.addEventListener('change', async () => {
  notify.disabled = true;
  byId('feedback').textContent = '';
  try {
    if (notify.checked) {
      if (!await chrome.permissions.request(permission)) byId('feedback').textContent = '未授权，仍可查看工具栏角标。';
    } else {
      await chrome.permissions.remove(permission);
    }
  } catch {
    byId('feedback').textContent = '无法更改通知权限，请检查 Chrome 设置。';
  } finally {
    await showPermission();
    notify.disabled = false;
  }
});

async function showLog() {
  const { musicLog = [] } = await chrome.storage.local.get('musicLog');
  byId('rows').replaceChildren();
  byId('empty').hidden = Boolean(musicLog.length);
  document.querySelector('table').hidden = !musicLog.length;
  byId('clear').disabled = !musicLog.length;
  for (const { at, source, reason } of musicLog.reverse()) {
    const row = byId('rows').insertRow();
    row.insertCell().textContent = new Date(at).toLocaleString('zh-CN', { hour12: false });
    row.insertCell().textContent = sources[source];
    row.insertCell().textContent = reasons[reason];
  }
}

byId('clear').addEventListener('click', () => chrome.storage.local.remove('musicLog'));
chrome.storage.local.onChanged.addListener(changes => {
  if (changes.musicLog) showLog();
});
chrome.permissions.onAdded.addListener(showPermission);
chrome.permissions.onRemoved.addListener(showPermission);
showPermission();
showLog();
