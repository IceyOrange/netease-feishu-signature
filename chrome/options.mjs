// SPDX-License-Identifier: GPL-3.0-only

import { defaultTemplate, formatSignature } from './signature.mjs';

const byId = id => document.getElementById(id);
const form = byId('preferences');
const times = byId('times');
const template = byId('template');
const permission = { permissions: ['notifications'] };
const notify = byId('notify');
const sources = { check: '后台检查', cookie: '登录变化', manual: '立即同步', daily: '每日同步', preview: '弹窗刷新' };
const reasons = {
  ok: '读取成功', login: '需重新登录', changed: '账号已切换',
  restricted: '暂时受限 (-460)', unverified: '验证未通过 (301)', unavailable: '暂时无法读取',
};
let state;
let dirty = false;
let busy = false;
let stale = false;
let readVersion = 0;
let readPending = false;
let resumeTimer;

async function send(action, fields = {}) {
  const response = await chrome.runtime.sendMessage({ action, ...fields });
  if (!response?.ok) throw new Error(response?.message || '无法连接扩展后台，请重新加载。');
  return response.result;
}

function feedback(message, error = false) {
  byId('saveFeedback').textContent = message;
  byId('saveFeedback').classList.toggle('error', error);
}

function controls() {
  byId('preferences').dataset.editing = String(dirty || busy);
  byId('fields').disabled = busy || !state;
  byId('save').disabled = busy || !state || stale || !dirty;
  byId('reload').hidden = !stale && Boolean(state);
  byId('reload').disabled = busy;
  byId('reload').textContent = dirty ? '放弃修改并重新读取' : '重新读取';
  byId('addTime').disabled = times.children.length >= 6;
  byId('pause').disabled = byId('pauseDays').disabled = busy || stale || !state?.autoSync;
}

function edited() {
  dirty = true;
  controls();
  if (!stale) feedback('有未保存的修改');
}

function scheduleSummary() {
  const paused = state.autoSync && state.pausedUntil > Date.now();
  const displayTime = at => new Date(at).toLocaleString('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  byId('state').textContent = !state.autoSync ? '未开启' : paused ? '已暂停' : '已开启';
  byId('state').dataset.state = !state.autoSync ? 'off' : paused ? 'paused' : 'on';
  byId('pauseDays').hidden = paused;
  byId('pause').textContent = paused ? '立即恢复' : '暂停同步';
  byId('pauseHint').hidden = !state.autoSync;
  const next = state.nextAt ? '下次同步预计在 ' + displayTime(state.nextAt) : '暂无待执行的同步';
  byId('nextAt').textContent = !state.autoSync
    ? '请在弹窗中绑定飞书账号并开启每日同步。'
    : paused ? '将于 ' + displayTime(state.pausedUntil) + ' 恢复。' + next : next;
  clearTimeout(resumeTimer);
  if (paused) resumeTimer = setTimeout(() => refresh(), Math.max(0, state.pausedUntil - Date.now()) + 500);
}

function timeValues() {
  return Array.from(times.querySelectorAll('input'), input => input.value);
}

function renderTimes(values, focusIndex) {
  times.replaceChildren();
  values.forEach((value, index) => {
    const group = document.createElement('div');
    group.className = 'time';
    const input = document.createElement('input');
    input.type = 'time';
    input.required = true;
    input.value = value;
    input.setAttribute('aria-label', index ? '同步时间 ' + (index + 1) : '主同步时间');
    group.append(input);
    if (index) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', '移除同步时间 ' + (index + 1));
      remove.addEventListener('click', () => {
        const next = timeValues();
        next.splice(index, 1);
        renderTimes(next, Math.min(index, next.length - 1));
        edited();
      });
      group.append(remove);
    }
    times.append(group);
    if (index === focusIndex) input.focus();
  });
}

byId('addTime').addEventListener('click', () => {
  const values = timeValues();
  if (values.length >= 6) return;
  renderTimes([...values, ''], values.length);
  edited();
});

function preview() {
  const sample = { title: '海风来信', artist: '橘子树' };
  const output = byId('preview');
  try {
    output.textContent = formatSignature(sample, template.value);
    template.setCustomValidity('');
    output.classList.toggle('error', false);
  } catch (error) {
    output.textContent = error.message;
    template.setCustomValidity(error.message);
    output.classList.toggle('error', true);
  }
}

for (const [id, value] of Object.entries({
  resetTemplate: defaultTemplate, songFirst: '{title} · {artist}', artistFirst: '{artist} — {title}', titleOnly: '{title}',
})) {
  byId(id).addEventListener('click', () => {
    template.value = value;
    preview();
    edited();
  });
}
template.addEventListener('input', preview);
form.addEventListener('input', edited);

function readForm() {
  const dates = id => byId(id).value.split(/[\s,，、]+/).filter(Boolean);
  return {
    times: timeValues(), weekdaysOnly: byId('weekdaysOnly').checked,
    skipDates: dates('skipDates'), workDates: dates('workDates'),
    maxAgeHours: Number(byId('maxAgeHours').value), template: template.value,
  };
}

function fillForm(preferences) {
  renderTimes(preferences.times);
  byId('weekdaysOnly').checked = preferences.weekdaysOnly;
  for (const id of ['skipDates', 'workDates']) byId(id).value = preferences[id].join('，');
  byId('maxAgeHours').value = String(preferences.maxAgeHours);
  template.value = preferences.template;
  preview();
  stale = dirty = false;
}

// Keep a draft intact when a popup, another tab or an alarm changes storage.
async function refresh(discard = false) {
  if (busy) {
    readPending = true;
    return;
  }
  const version = ++readVersion;
  const previous = state;
  try {
    const incoming = await send('preferences');
    if (version !== readVersion) return;
    if (discard || !dirty) {
      if (discard || previous?.revision !== incoming.revision) {
        fillForm(incoming.preferences);
        feedback('');
      }
    } else if (incoming.revision !== previous.revision) {
      stale = true;
      feedback('设置已在其他页面更改。请先复制要保留的修改，再重新读取。', true);
    }
    state = incoming;
    scheduleSummary();
    controls();
  } catch (error) {
    if (version !== readVersion) return;
    feedback(error.message, true);
    stale = true;
    if (!state) byId('nextAt').textContent = '暂时无法读取同步计划';
    controls();
  }
}

byId('reload').addEventListener('click', () => refresh(true));

async function change(action, fields) {
  if (!state || busy || stale) return;
  const saving = action === 'savePreferences';
  const focused = document.activeElement;
  busy = true;
  readVersion++;
  controls();
  byId('pauseFeedback').textContent = '';
  if (saving) feedback('正在保存…');
  try {
    state = await send(action, { ...fields, revision: state.revision });
    if (saving) {
      fillForm(state.preferences);
      feedback('设置已保存');
    }
    scheduleSummary();
  } catch (error) {
    if (saving) {
      feedback(error.message, true);
      if (error.message.includes('日期')) byId('exceptions').open = true;
    } else {
      byId('pauseFeedback').textContent = error.message;
    }
    readPending = true;
  } finally {
    busy = false;
    controls();
    if (focused && !focused.disabled && document.activeElement === document.body) focused.focus({ preventScroll: true });
    if (readPending) {
      readPending = false;
      refresh();
    }
  }
}

byId('pause').addEventListener('click', () => {
  const days = byId('pauseDays').hidden ? 0 : Number(byId('pauseDays').value);
  change('pause', { days });
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!dirty) return;
  const preferences = readForm();
  const duplicate = preferences.times.findIndex((time, index, list) => list.indexOf(time) !== index);
  if (duplicate >= 0) {
    feedback('同步时间不能重复，请修改或移除重复的时间。', true);
    times.querySelectorAll('input')[duplicate].focus();
    return;
  }
  change('savePreferences', { preferences });
});

async function showPermission() {
  try {
    notify.checked = await chrome.permissions.contains(permission);
    notify.disabled = false;
  } catch {
    byId('feedback').textContent = '无法读取通知权限，请检查 Chrome 设置。';
  }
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
  }
});

async function showLog() {
  const { musicLog = [], lastSync } = await chrome.storage.local.get(['musicLog', 'lastSync']);
  const outcomes = {
    pending: '正在提交到飞书…', cancelled: '本次同步已取消',
    updated: '飞书已接受请求', unchanged: '签名未变化，跳过写入', 'no-song': '暂无歌曲，跳过写入',
    expired: '歌曲已过期，跳过写入', 'unknown-time': '播放时间未知，跳过写入',
    feishu: '飞书账号核对或写入失败', unconfirmed: '飞书未确认写入，请先核对签名', preview: '请刷新网易云账号',
  };
  const reason = lastSync?.status === 'pending' ? 'pending' : lastSync?.reason ?? lastSync?.status;
  byId('lastSync').textContent = lastSync
    ? [new Date(lastSync.at).toLocaleString('zh-CN', { hour12: false }),
      lastSync.automatic ? '每日同步' : '立即同步', outcomes[reason] ?? reasons[reason] ?? outcomes.unconfirmed].join(' · ')
    : '暂无同步记录';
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
  if (changes.musicLog || changes.lastSync) showLog();
  if (changes.settingsRevision || changes.autoSync || changes.lastRun || changes.binding) refresh();
});
refresh();
chrome.permissions.onAdded.addListener(showPermission);
chrome.permissions.onRemoved.addListener(showPermission);
showPermission();
showLog();
