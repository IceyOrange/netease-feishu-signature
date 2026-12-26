// SPDX-License-Identifier: GPL-3.0-only

import { defaultTemplate, formatSignature } from './signature.mjs';
import { readFormat, setupEditor } from './format-editor.mjs';
import { normalizeDates } from './preferences.mjs';

const byId = id => document.getElementById(id);
const form = byId('preferences');
const times = byId('times');
const template = byId('template');
const setFormat = setupEditor(template, { title: byId('insertSong'), artist: byId('insertArtist') });
const permission = { permissions: ['notifications'] };
const notify = byId('notify');
const sources = { check: '后台检查', cookie: '登录状态变化', manual: '立即同步', daily: '每日同步', preview: '打开插件或刷新' };
const reasons = {
  ok: '读取成功', login: '请重新登录网易云', changed: '已切换账号，请核对',
  restricted: '网易云暂时限制访问，请稍后再试', unverified: '请刷新账号后重试', unavailable: '暂时无法读取',
};
let state;
let dirty = false;
let busy = false;
let stale = false;
let readVersion = 0;
let readPending = false;
let resumeTimer;

const panels = ['schedule', 'signature', 'updates', 'records'];
function selectPanel(name, { focus = false, remember = true } = {}) {
  if (!panels.includes(name)) name = 'schedule';
  if (remember) history.replaceState(null, '', '#' + name);
  if (!dirty && !busy && !stale && state) feedback('');
  for (const id of panels) {
    const tab = byId('tab-' + id);
    const selected = id === name;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    byId(id).hidden = !selected;
  }
  if (focus) byId('tab-' + name).focus();
}

panels.forEach((name, index) => {
  const tab = byId('tab-' + name);
  function activate(id) { selectPanel(id, { focus: true }); }
  tab.addEventListener('click', () => activate(name));
  tab.addEventListener('keydown', event => {
    const target = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: panels.length - 1 }[event.key];
    if (!Number.isInteger(target)) return;
    event.preventDefault();
    activate(panels[(target + panels.length) % panels.length]);
  });
});
function showFromHash() { selectPanel(location.hash.slice(1), { remember: false }); }
window.addEventListener('hashchange', showFromHash);
showFromHash();
window.addEventListener('beforeunload', event => {
  if (dirty) event.preventDefault();
});

async function send(action, fields = {}) {
  const response = await chrome.runtime.sendMessage({ action, ...fields });
  if (!response?.ok) throw new Error(response?.message || '暂时无法读取设置，请关闭设置页后重新打开。');
  return response.result;
}

function feedback(message, error = false) {
  byId('actions').hidden = !message && !dirty && !stale;
  byId('saveFeedback').textContent = message;
  byId('saveFeedback').classList.toggle('error', error);
}

function controls() {
  byId('preferences').dataset.editing = String(dirty || busy);
  byId('fields').disabled = busy || !state;
  template.inert = byId('fields').disabled;
  byId('save').disabled = busy || !state || stale || !dirty;
  byId('save').hidden = !dirty || stale;
  byId('reload').hidden = !dirty && !stale && Boolean(state);
  byId('reload').disabled = busy;
  byId('reload').textContent = stale ? (dirty ? '放弃修改并重新读取' : '重新读取') : '撤销修改';
  for (const id of ['weekdaysOnly', 'maxAgeHours', ...Object.keys(presets), 'resetTemplate']) {
    byId(id).disabled = stale;
  }
  byId('addTime').disabled = times.children.length >= 6;
  byId('pause').disabled = byId('pauseDays').disabled = busy || stale || !state?.autoSync;
}

// A half-entered time, date or signature must never be sent with a checkbox.
function draftStatus() {
  const saved = state.preferences;
  const parts = [];
  const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
  const values = timeValues();
  if (differs(values, saved.times)) parts.push('时间');
  if (['skipDates', 'workDates'].some(key => differs(dateValues(key), saved[key]))) parts.push('日期');
  if (readFormat(template) !== saved.template) parts.push('自定义签名');
  dirty = parts.length > 0;
  const skip = dateValues('skipDates').length;
  const work = dateValues('workDates').length;
  byId('dateCount').textContent = [skip && '休假 ' + skip + ' 天', work && '补班 ' + work + ' 天'].filter(Boolean).join(' · ');
  byId('timeHint').textContent = values.length > 1 ? '弹窗仅显示第一个时间，其余时段也生效。' : '按电脑本地时间，最多 6 个时段。';
  return dirty ? parts.join('、') + '尚未保存' : '';
}

function edited(message = '') {
  if (!state) return;
  const draft = draftStatus();
  controls();
  if (!stale) feedback([message, draft].filter(Boolean).join('。'));
}

function scheduleSummary() {
  const paused = state.autoSync && state.pausedUntil > Date.now();
  const displayTime = at => new Date(at).toLocaleString('zh-CN', {
    year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : 'numeric', month: 'long', day: 'numeric', weekday: 'short',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
  byId('state').textContent = !state.autoSync ? '未开启' : paused ? '已暂停' : '已开启';
  byId('state').dataset.state = !state.autoSync ? 'off' : paused ? 'paused' : 'on';
  byId('pauseControls').hidden = !state.autoSync;
  byId('pauseDays').hidden = paused;
  byId('pause').textContent = paused ? '立即恢复' : '暂停同步';
  const next = state.nextAt ? '下次同步 ' + displayTime(state.nextAt) : '暂无待执行的同步';
  byId('nextAt').textContent = !state.autoSync
    ? '点 Chrome 工具栏里的插件图标，核对网易云和飞书账号后开启「每日同步」。'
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

const presets = {
  withNote: defaultTemplate, songFirst: '{title} · {artist}', artistFirst: '{artist} — {title}', titleOnly: '{title}',
};

function preview() {
  const value = readFormat(template);
  for (const id of Object.keys(presets)) {
    byId(id).setAttribute('aria-pressed', String(value.trim() === presets[id]));
  }
  const sample = { title: '海风来信', artist: '橘子树' };
  const output = byId('preview');
  try {
    output.textContent = formatSignature(sample, value);
    template.setAttribute('aria-invalid', 'false');
    output.classList.toggle('error', false);
    return true;
  } catch (error) {
    output.textContent = error.message;
    template.setAttribute('aria-invalid', 'true');
    output.classList.toggle('error', true);
    return false;
  }
}

// Discrete choices commit immediately. Keep a separate draft for free-form edits.
function choose(patch, confirmation) {
  if (busy || stale || !state) return;
  const saved = state.preferences;
  if (patch.template) {
    const draft = readFormat(template);
    if (draft !== saved.template && draft !== patch.template &&
        !window.confirm('切换样式会替换还没保存的自定义签名。确定替换吗？')) return;
  }
  if (Object.keys(patch).every(key => patch[key] === saved[key])) {
    if (patch.template && readFormat(template) !== patch.template) {
      setFormat(saved.template);
      preview();
      edited();
    }
    return;
  }
  const preferences = { ...saved, ...patch };
  change('savePreferences', { preferences }, { patch, confirmation });
}
for (const [id, value] of Object.entries({ ...presets, resetTemplate: defaultTemplate })) {
  byId(id).addEventListener('click', () => choose({ template: value }, '签名样式已保存'));
}
byId('weekdaysOnly').addEventListener('change', event =>
  choose({ weekdaysOnly: event.target.checked }, event.target.checked ? '已保存，仅工作日同步' : '已保存，取消工作日限制'));
byId('maxAgeHours').addEventListener('change', event =>
  choose({ maxAgeHours: Number(event.target.value) }, '歌曲时效已保存'));
template.addEventListener('input', preview);
form.addEventListener('input', event => {
  const target = event.target;
  if (target.type === 'date' || target.type === 'checkbox' ||
      target === byId('maxAgeHours') || target === byId('pauseDays')) return;
  edited();
});
const dateValues = id => byId(id).value.split(/[\s,，、]+/).filter(Boolean);
for (const name of ['skipDates', 'workDates']) {
  const field = byId(name);
  const picker = byId(name + 'Picker');
  byId(name + 'Add').addEventListener('click', () => picker.showPicker());
  picker.addEventListener('change', () => {
    const date = picker.value;
    picker.value = '';
    if (!date || dateValues(name).includes(date)) return;
    field.value = [...dateValues(name), date].join('，');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  field.addEventListener('input', () => {
    for (const id of ['skipDates', 'workDates']) byId(id).setCustomValidity('');
  });
  field.addEventListener('invalid', () => { byId('exceptions').open = true; });
}

function readForm() {
  return {
    times: timeValues(), weekdaysOnly: byId('weekdaysOnly').checked,
    skipDates: dateValues('skipDates'), workDates: dateValues('workDates'),
    maxAgeHours: Number(byId('maxAgeHours').value), template: readFormat(template),
  };
}

function showChoices(preferences) {
  byId('weekdaysOnly').checked = preferences.weekdaysOnly;
  byId('maxAgeHours').value = String(preferences.maxAgeHours);
  byId('ageHint').hidden = !preferences.maxAgeHours;
}

function fillForm(preferences) {
  renderTimes(preferences.times);
  showChoices(preferences);
  for (const id of ['skipDates', 'workDates']) {
    byId(id).value = preferences[id].join('，');
    byId(id).setCustomValidity('');
  }
  setFormat(preferences.template);
  byId('customFormat').open = !Object.values(presets).includes(preferences.template);
  preview();
  stale = dirty = false;
  draftStatus();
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
    state = incoming;
    if (discard || !dirty) {
      if (discard || stale || previous?.revision !== incoming.revision) {
        fillForm(incoming.preferences);
        feedback('');
      }
    } else if (incoming.revision !== previous.revision) {
      stale = true;
      showChoices(incoming.preferences);
      feedback('设置已在其他页面更改。请先复制要保留的修改，再重新读取。', true);
    }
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

byId('reload').addEventListener('click', () => {
  if (stale || !state) return refresh(true);
  fillForm(state.preferences);
  feedback('');
  controls();
});

async function change(action, fields, immediate) {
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
    if (immediate) {
      showChoices(state.preferences);
      if (immediate.patch.template) {
        setFormat(state.preferences.template);
        preview();
      }
      edited(immediate.confirmation);
    } else if (saving) {
      fillForm(state.preferences);
      feedback('设置已保存');
    }
    scheduleSummary();
  } catch (error) {
    if (saving) {
      if (immediate) showChoices(state.preferences);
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
  if (!dirty || stale || busy) return;
  const preferences = readForm();
  const empty = preferences.times.indexOf('');
  if (empty >= 0) {
    selectPanel('schedule');
    feedback('请填写或移除空白时间。', true);
    times.querySelectorAll('input')[empty].focus();
    return;
  }
  if (!preview()) {
    selectPanel('signature');
    byId('customFormat').open = true;
    feedback(byId('preview').textContent, true);
    template.focus();
    return;
  }
  for (const name of ['skipDates', 'workDates']) {
    try {
      normalizeDates(preferences[name]);
      if (name === 'workDates' && preferences.workDates.some(day => preferences.skipDates.includes(day))) {
        throw new Error('同一天不能既是休假日又是补班日。');
      }
    } catch (error) {
      selectPanel('schedule');
      byId('exceptions').open = true;
      const field = byId(name);
      field.setCustomValidity(error.message);
      feedback(error.message, true);
      field.focus();
      field.reportValidity();
      return;
    }
  }
  const duplicate = preferences.times.findIndex((time, index, list) => list.indexOf(time) !== index);
  if (duplicate >= 0) {
    selectPanel('schedule');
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
    updated: '已提交给飞书', unchanged: '和上次相同，未重复同步', 'no-song': '暂无歌曲，保留原签名',
    expired: '上次听歌距今太久，保留原签名', 'unknown-time': '播放时间未知，保留原签名',
    feishu: '同步失败，请核对飞书账号', unconfirmed: '暂时无法确认结果，请先到飞书核对签名', preview: '请刷新网易云账号',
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
