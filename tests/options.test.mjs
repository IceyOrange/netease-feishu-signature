// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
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
  setAttribute() {}
  append(child) { this.children.push(child); }
  replaceChildren() { this.children = []; }
  querySelectorAll(tag) { return this.children.flatMap(group => group.children.filter(child => child.tag === tag)); }
  setCustomValidity(message) { this.invalid = message; }
  focus() { document.activeElement = this; }
}

async function load(t, active = true) {
  const previous = { document: globalThis.document, chrome: globalThis.chrome };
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
  let onChange;
  globalThis.document = { getElementById: get, createElement: tag => new Element(tag), querySelector: () => table };
  globalThis.chrome = {
    permissions: { async contains() { return false; }, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    storage: { local: { async get() { return local; }, onChanged: { addListener(fn) { onChange = fn; } } } },
    runtime: { async sendMessage(message) {
      calls.push(message);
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
    get, calls, state,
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
  get('skipDates').value = '2027-01-01，2027-01-02\n2027-01-03';
  get('workDates').value = '2027-01-09';
  get('maxAgeHours').value = '24';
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
  get('template').value = '{other}';
  await fire('template', 'input');
  assert.match(get('template').invalid, /占位符/);
  await fire('titleOnly');
  assert.equal(get('template').invalid, '');
  get('pauseDays').value = '3';
  await fire('pause');
  assert.equal(get('pause').textContent, '立即恢复');
  assert.equal(state.preferences.template, defaultTemplate);
  await fire('pause');
  assert.deepEqual(calls.filter(call => call.action === 'pause').map(call => call.days), [3, 0]);
  assert.equal(get('template').value, '{title}');
  await fire('preferences', 'submit');
  assert.equal(state.preferences.template, '{title}');
  await fire('resetTemplate');
  assert.equal(get('template').value, defaultTemplate);
});

test('外部更新不会覆盖草稿，重新读取后显示其他页面的新配置', async t => {
  const { get, state, fire, refresh } = await load(t);
  await fire('titleOnly');
  state.preferences.template = '{artist}';
  state.revision++;
  await refresh();
  assert.equal(get('template').value, '{title}');
  assert.equal(get('save').disabled, true);
  assert.equal(get('reload').hidden, false);
  await fire('reload');
  assert.equal(get('template').value, '{artist}');
  assert.equal(get('reload').hidden, true);
});

test('最近同步区分正在提交、取消、时效过滤与未确认的回执', async t => {
  const { log } = await load(t);
  assert.match(await log({ status: 'pending', reason: 'unconfirmed' }), /正在提交/);
  assert.match(await log({ status: 'cancelled' }), /已取消/);
  assert.match(await log({ status: 'expired' }), /已过期/);
  assert.match(await log({ status: 'unknown-time' }), /播放时间未知/);
  assert.match(await log({ status: 'error', reason: 'unconfirmed' }), /核对签名/);
  assert.match(await log({ status: 'unknown' }), /核对签名/);
});
