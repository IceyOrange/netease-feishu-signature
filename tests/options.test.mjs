// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { readFormat, showFormat } from '../chrome/format-editor.mjs';
import { defaultTemplate } from '../chrome/signature.mjs';

const html = readFileSync(new URL('../chrome/options.html', import.meta.url), 'utf8');
let instance = 0;

// Lightweight DOM for the options controller. Native controls and layout are
// checked separately with the installed extension in an isolated browser.
class Element extends EventTarget {
  children = [];
  dataset = {};
  classList = { toggle() {} };
  disabled = false;
  hidden = false;
  value = '';
  constructor(tag) { super(); this.tag = tag; }
  get childNodes() { return this.children; }
  setAttribute(name, value) { this[name] = value; }
  reportValidity() { this.reported = true; }
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  querySelectorAll(tag) { return this.children.flatMap(group => group.children.filter(child => child.tag === tag)); }
  setCustomValidity(message) { this.invalid = message; }
  focus() { document.activeElement = this; }
}

async function load(t, active = true, hash = '') {
  const previous = { document: globalThis.document, chrome: globalThis.chrome,
    window: globalThis.window, location: globalThis.location, history: globalThis.history };
  globalThis.window = new EventTarget();
  globalThis.location = { hash };
  globalThis.history = { replaceState(data, title, hash) { location.hash = hash; } };
  t.after(() => Object.assign(globalThis, previous));
  const nodes = new Map(Array.from(html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"/g), ([, tag, id]) => [id, new Element(tag)]));
  const get = id => nodes.get(id);
  const table = new Element('table');
  const state = {
    autoSync: active, pausedUntil: 0, revision: 1, nextAt: 0,
    preferences: { times: ['09:30'], weekdaysOnly: false, skipDates: [], workDates: [],
      maxAgeHours: 0, template: defaultTemplate },
  };
  const calls = [];
  const local = {};
  let failure;
  let onChange;
  globalThis.document = { getSelection: () => ({ rangeCount: 0 }), getElementById: get, createElement: tag => new Element(tag), createTextNode: textContent => ({ textContent }), querySelector: () => table };
  globalThis.chrome = {
    permissions: { async contains() { return false; }, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    storage: { local: { async get() { return local; }, onChanged: { addListener(fn) { onChange = fn; } } } },
    runtime: { async sendMessage(message) {
      calls.push(message);
      if (failure && message.action === 'savePreferences') return { ok: false, message: failure };
      if (message.action !== 'preferences') {
        assert.equal(message.revision, state.revision);
        if (message.action === 'pause') {
          state.pausedUntil = message.days ? Date.now() + message.days * 86400_000 : 0;
        } else {
          state.preferences = message.preferences;
        }
        state.revision++;
        onChange({ settingsRevision: {} });
      }
      return { ok: true, result: structuredClone(state) };
    } },
  };
  await import(`../chrome/options.mjs?test=${++instance}`);
  await setImmediate();
  return {
    get, calls, state, fail(message) { failure = message; },
    async fire(id, event = 'click') {
      (typeof id === 'string' ? get(id) : id).dispatchEvent(new Event(event));
      await setImmediate();
    },
    async refresh() { onChange({ settingsRevision: {} }); await setImmediate(); },
    async log(result) {
      local.lastSync = { at: Date.now(), automatic: true, ...result };
      onChange({ lastSync: {} });
      await setImmediate();
      return get('lastSync').textContent;
    },
  };
}

test('选项页保留首个时段，限制数量和重复，并按顺序保存自定义规则', async t => {
  const { get, calls, state, fire } = await load(t, false);
  assert.equal(get('pause').disabled, true);
  for (let count = 0; count < 5; count++) await fire('addTime');
  assert.equal(get('addTime').disabled, true);
  for (let count = 0; count < 4; count++) await fire(get('times').querySelectorAll('button').at(-1));
  const times = get('times').querySelectorAll('input');
  assert.equal(times[0].value, '09:30');
  times[1].value = '09:30';
  await fire('preferences', 'submit');
  assert.match(get('saveFeedback').textContent, /不能重复/);
  assert.equal(calls.some(call => call.action === 'savePreferences'), false);
  times[1].value = '08:00';
  get('weekdaysOnly').checked = true;
  await fire('weekdaysOnly', 'change');
  get('skipDates').value = '2027-01-01，2027-01-02\n2027-01-03';
  get('workDates').value = '2027-01-09';
  get('maxAgeHours').value = '24';
  await fire('maxAgeHours', 'change');
  await fire('artistFirst');
  assert.equal(get('preview').textContent, '橘子树 — 海风来信');
  await fire('preferences', 'submit');
  assert.deepEqual(state.preferences, {
    times: ['09:30', '08:00'], weekdaysOnly: true, skipDates: ['2027-01-01', '2027-01-02', '2027-01-03'],
    workDates: ['2027-01-09'], maxAgeHours: 24, template: '{artist} — {title}',
  });
  assert.equal(get('save').disabled, true);
});

test('立即暂停或恢复不提交或重置未保存的签名，后续保存使用最新版本', async t => {
  const { get, calls, state, fire } = await load(t);
  showFormat(get('template'), '只有文字');
  await fire('template', 'input');
  assert.match(get('preview').textContent, /插入歌名/);
  assert.equal(get('template')['aria-invalid'], 'true');
  showFormat(get('template'), '{title}');
  await fire('template', 'input');
  await fire('preferences', 'input');
  assert.equal(get('template')['aria-invalid'], 'false');
  get('pauseDays').value = '3';
  await fire('pause');
  assert.equal(get('pause').textContent, '立即恢复');
  assert.equal(state.preferences.template, defaultTemplate);
  await fire('pause');
  assert.deepEqual(calls.filter(call => call.action === 'pause').map(call => call.days), [3, 0]);
  assert.equal(readFormat(get('template')), '{title}');
  await fire('preferences', 'submit');
  assert.equal(state.preferences.template, '{title}');
  await fire('resetTemplate');
  assert.equal(readFormat(get('template')), defaultTemplate);
});

test('外部更新不会覆盖草稿，重新读取后显示其他页面的新配置', async t => {
  const { get, state, fire, refresh } = await load(t);
  showFormat(get('template'), '{title}');
  await fire('preferences', 'input');
  state.preferences.template = '{artist}';
  state.revision++;
  await refresh();
  assert.equal(readFormat(get('template')), '{title}');
  assert.equal(get('save').disabled, true);
  assert.equal(get('reload').hidden, false);
  assert.equal(get('weekdaysOnly').disabled, true);
  await fire('reload');
  assert.equal(readFormat(get('template')), '{artist}');
  assert.equal(get('reload').hidden, true);
  assert.equal(get('weekdaysOnly').disabled, false);
});

test('最近同步区分正在提交、取消、时效过滤与未确认的回执', async t => {
  const { log } = await load(t);
  assert.match(await log({ status: 'pending', reason: 'unconfirmed' }), /正在提交/);
  assert.match(await log({ status: 'cancelled' }), /已取消/);
  assert.match(await log({ status: 'expired' }), /距今太久/);
  assert.match(await log({ status: 'unknown-time' }), /播放时间未知/);
  assert.match(await log({ status: 'error', reason: 'unconfirmed' }), /核对签名/);
  assert.match(await log({ status: 'unknown' }), /核对签名/);
});

test('自定义签名只展示中文标签，保存时保留顺序、重复引用和用户原文', async t => {
  const { get, state, fire, refresh } = await load(t);
  const original = '听着《{title}》 🎧 {artist} 和 {artist}';
  state.preferences.template = original;
  state.revision++;
  await refresh();
  assert.equal(get('customFormat').open, true);
  const editor = get('template');
  assert.equal(editor.childNodes.map(node => node.textContent).join(''), '听着《歌名》 🎧 歌手 和 歌手');
  assert.equal(get('preview').textContent, '听着《海风来信》 🎧 橘子树 和 橘子树');
  assert.equal(readFormat(editor), original);
  await fire('preferences', 'input');
  await fire('preferences', 'submit');
  assert.equal(state.preferences.template, original);
  await fire('withNote');
  assert.equal(get('withNote')['aria-pressed'], 'true');
  assert.equal(get('preview').textContent, '🎵 海风来信 · 橘子树');
});

test('缺少歌名歌手时阻止保存，日期错误会展开并定位到需要修改的输入框', async t => {
  const { get, calls, fire } = await load(t);
  showFormat(get('template'), '固定文本');
  await fire('preferences', 'input');
  await fire('preferences', 'submit');
  assert.equal(document.activeElement, get('template'));
  assert.match(get('saveFeedback').textContent, /插入歌名/);
  showFormat(get('template'), '{title}');
  await fire('preferences', 'input');
  get('skipDates').value = '2027-02-31';
  await fire('preferences', 'submit');
  assert.equal(get('exceptions').open, true);
  assert.equal(document.activeElement, get('skipDates'));
  assert.match(get('skipDates').invalid, /2027-01-01/);
  get('skipDates').value = get('workDates').value = '2027-01-01';
  await fire('skipDates', 'input');
  await fire('preferences', 'submit');
  assert.equal(document.activeElement, get('workDates'));
  assert.match(get('workDates').invalid, /同一天/);
  assert.equal(calls.some(call => call.action === 'savePreferences'), false);
});

test('未开启每日同步时隐藏暂停选项，日历添加日期保留已有输入并防止重复', async t => {
  const { get, fire, state } = await load(t, false);
  assert.equal(get('pauseControls').hidden, true);
  assert.match(get('nextAt').textContent, /工具栏/);
  const picker = get('skipDatesPicker');
  get('skipDates').value = '2027-02-08\n2027-02-09';
  for (const date of ['2027-02-10', '2027-02-10', '']) {
    picker.value = date;
    await fire(picker, 'change');
    assert.equal(picker.value, '');
  }
  assert.equal(get('skipDates').value, '2027-02-08，2027-02-09，2027-02-10');
  await fire('preferences', 'input');
  await fire('preferences', 'submit');
  assert.deepEqual(state.preferences.skipDates, ['2027-02-08', '2027-02-09', '2027-02-10']);
});

test('工作日勾选和取消直接发送保存请求，重新读取、未开启定时也能保留', async t => {
  const { get, calls, state, refresh } = await load(t, false);
  for (const checked of [true, false]) {
    get('weekdaysOnly').checked = checked;
    get('weekdaysOnly').dispatchEvent(new Event('change'));
    assert.equal(calls.at(-1).action, 'savePreferences', '用户立即关页前已发出请求');
    assert.equal(calls.at(-1).preferences.weekdaysOnly, checked);
    await setImmediate();
    assert.equal(state.preferences.weekdaysOnly, checked);
    assert.equal(get('preferences').dataset.editing, 'false');
    assert.equal(get('save').hidden, true);
    assert.match(get('saveFeedback').textContent, /已保存/);
    get('weekdaysOnly').checked = !checked;
    state.revision++;
    await refresh();
    assert.equal(get('weekdaysOnly').checked, checked);
  }
});

test('单项保存不会提交空时段、冲突日期或未完成的自定义签名，撤销只影响草稿', async t => {
  const { get, state, fire } = await load(t);
  await fire('addTime');
  const extra = get('times').querySelectorAll('input')[1];
  get('skipDates').value = get('workDates').value = '2028-02-13';
  showFormat(get('template'), '正在编辑');
  get('maxAgeHours').value = '72';
  await fire('maxAgeHours', 'change');
  get('weekdaysOnly').checked = true;
  await fire('weekdaysOnly', 'change');
  assert.deepEqual(state.preferences, {
    times: ['09:30'], weekdaysOnly: true, skipDates: [], workDates: [],
    maxAgeHours: 72, template: defaultTemplate,
  });
  assert.equal(get('workDates').value, '2028-02-13');
  assert.equal(readFormat(get('template')), '正在编辑');
  assert.match(get('saveFeedback').textContent, /尚未保存/);
  assert.equal(get('actions').hidden, false);
  assert.equal(get('save').hidden, false);
  await fire('tab-records');
  await fire('preferences', 'submit');
  assert.equal(document.activeElement, extra);
  assert.equal(get('schedule').hidden, false);
  assert.equal(location.hash, '#schedule');
  assert.equal(get('preferences').dataset.editing, 'true');
  assert.equal(window.dispatchEvent(new Event('beforeunload', {cancelable: true})), false);
  await fire('reload');
  assert.equal(get('weekdaysOnly').checked, true);
  assert.equal(get('maxAgeHours').value, '72');
  assert.equal(get('times').children.length, 1);
  assert.equal(get('workDates').value, '');
  assert.equal(readFormat(get('template')), defaultTemplate);
  assert.equal(get('preferences').dataset.editing, 'false');
  assert.equal(window.dispatchEvent(new Event('beforeunload', {cancelable: true})), true);
});

test('单项保存失败回退控件并保留正在编辑的时间', async t => {
  const { get, state, fire, fail } = await load(t);
  await fire('addTime');
  get('times').querySelectorAll('input')[1].value = '20:20';
  fail('测试保存失败');
  get('weekdaysOnly').checked = true;
  await fire('weekdaysOnly', 'change');
  assert.equal(get('weekdaysOnly').checked, false);
  assert.equal(state.preferences.weekdaysOnly, false);
  assert.match(get('saveFeedback').textContent, /保存失败/);
  get('maxAgeHours').value = '24';
  await fire('maxAgeHours', 'change');
  assert.equal(get('maxAgeHours').value, '0');
  await fire('artistFirst');
  assert.equal(readFormat(get('template')), defaultTemplate);
  fail('');
  await fire('preferences', 'submit');
  assert.deepEqual(state.preferences.times, ['09:30', '20:20']);
});

test('从弹窗更新入口直达插件更新，签名预设和恢复默认立即持久化', async t => {
  const { get, state, fire } = await load(t, true, '#updates');
  assert.equal(get('updates').hidden, false);
  assert.equal(get('schedule').hidden, true);
  assert.equal(get('tab-updates').tabIndex, 0);
  await fire('tab-signature');
  assert.equal(get('updates').hidden, true);
  assert.equal(get('tab-signature')['aria-selected'], 'true');
  await fire('artistFirst');
  assert.equal(state.preferences.template, '{artist} — {title}');
  await fire('resetTemplate');
  assert.equal(state.preferences.template, defaultTemplate);
  assert.equal(get('preferences').dataset.editing, 'false');
  location.hash = '#unknown';
  window.dispatchEvent(new Event('hashchange'));
  assert.equal(get('schedule').hidden, false);
});

test('重复选择当前签名不更改版本，切换预设覆盖自定义草稿前需要确认', async t => {
  const { get, state, fire } = await load(t);
  const revision = state.revision;
  await fire('withNote');
  await fire('resetTemplate');
  assert.equal(state.revision, revision);
  showFormat(get('template'), '我喜欢 {title}');
  await fire('preferences', 'input');
  window.confirm = () => false;
  await fire('titleOnly');
  assert.equal(readFormat(get('template')), '我喜欢 {title}');
  assert.equal(state.preferences.template, defaultTemplate);
  assert.equal(get('save').hidden, false);
  window.confirm = () => true;
  await fire('resetTemplate');
  assert.equal(readFormat(get('template')), defaultTemplate);
  assert.equal(get('save').hidden, true);
  assert.equal(state.revision, revision);
});
