// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';

const html = readFileSync(new URL('../chrome/popup.html', import.meta.url), 'utf8');
const account = { id: 'test-account', name: '测试用户' };
let instance = 0;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

// A small DOM adapter for controller tests; actual layout and native input behavior
// still need to be checked in Chrome.
class Element extends EventTarget {
  constructor() {
    super();
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); },
    };
    this.attributes = new Map();
    this.style = { setProperty() {} };
    this.checked = false;
    this.disabled = false;
    this.textContent = '';
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); if (name === 'src') this.src = ''; }
  focus() {}
}

async function loadPopup({ state = {}, responses = {} } = {}) {
  const elements = new Map();
  const controls = [];
  for (const [, tag, attributes, id] of html.matchAll(/<(\w+)\b([^>]*\bid="([^"]+)"[^>]*)>/g)) {
    const element = new Element();
    element.hidden = /\bhidden\b/.test(attributes);
    element.disabled = /\bdisabled\b/.test(attributes);
    element.value = attributes.match(/\bvalue="([^"]*)"/)?.[1] ?? '';
    elements.set(id, element);
    if (['button', 'input'].includes(tag)) controls.push(element);
  }
  elements.get('auto').parentElement = new Element();
  const main = new Element();
  const calls = [];
  globalThis.document = {
    getElementById: id => elements.get(id),
    querySelectorAll: () => controls,
    querySelector: () => main,
  };
  const defaults = {
    status: { binding: { accountId: account.id, accountName: account.name }, autoSync: false, syncTime: '09:30', checkedAccount: account, ...state },
    preview: { account: { id: '163', name: '测试网易云用户' }, signature: '🎵 测试歌曲 · 测试歌手' },
    check: account,
    schedule: {},
    bind: { accountId: account.id, name: account.name, autoSync: false, status: 'bound' },
    unbind: {},
  };
  globalThis.chrome = { runtime: { async sendMessage(message) {
    calls.push(message);
    return responses[message.action] ?? { ok: true, result: defaults[message.action] };
  } } };
  await import(`../chrome/popup.mjs?test=${++instance}`);
  await setImmediate();
  return {
    get: id => elements.get(id), calls, main,
    async fire(id, type = 'click') {
      const event = new Event(type, { cancelable: true });
      elements.get(id).dispatchEvent(event);
      await setImmediate();
      return event;
    },
  };
}

test('弹窗控制器：定时开关、保存回滚与账号核对', async t => {
  const originalDocument = globalThis.document;
  const originalChrome = globalThis.chrome;
  t.after(() => {
    globalThis.document = originalDocument;
    globalThis.chrome = originalChrome;
  });

  await t.test('有新版时才显示直达更新区的链接', async () => {
    assert.equal((await loadPopup()).get('updateLink').hidden, true);
    const ui = await loadPopup({ state: { updateVersion: '3.4.1' } });
    assert.equal(ui.get('updateLink').hidden, false);
    assert.match(ui.get('updateLink').textContent, /v3\.4\.1/);
    assert.match(html, /id="updateLink" href="options.html#updates"/);
  });

  await t.test('恢复已保存的开关和时间，显示账号与顶部歌曲', async () => {
    const ui = await loadPopup({ state: { autoSync: true, syncTime: '18:20' } });
    assert.equal(ui.get('auto').checked, true);
    assert.equal(ui.get('auto').disabled, false);
    assert.equal(ui.get('syncTime').value, '18:20');
    assert.equal(ui.get('scheduleState').textContent, '已开启');
    assert.equal(ui.get('account').textContent, account.name);
    assert.equal(ui.get('song').textContent, '测试歌曲 · 测试歌手');
    assert.equal(ui.get('song').title, '🎵 测试歌曲 · 测试歌手');
    assert.equal(ui.get('status').textContent, '', '已展示的账号信息不在页脚重复播报');
    assert.equal(ui.main.attributes.get('aria-busy'), 'false');
  });

  await t.test('慢网络下先展示缓存，两个服务并行刷新，飞书核对不等待音乐', async () => {
    const preview = deferred();
    const check = deferred();
    const ui = await loadPopup({
      state: {
        neteaseAccount: { name: '缓存网易云账号' },
        songSnapshot: { signature: '🎵 上次歌曲 · 歌手', at: 1 },
      },
      responses: { preview: preview.promise, check: check.promise },
    });
    try {
      assert.equal(ui.get('song').textContent, '上次歌曲 · 歌手');
      assert.equal(ui.get('neteaseAccount').textContent, '缓存网易云账号');
      assert.equal(ui.get('sync').disabled, true, '缓存不能代替实时飞书账号核对');
      assert.equal(ui.get('neteaseLogin').disabled, false, '音乐刷新不锁住整个界面');
      assert.equal(ui.main.attributes.get('aria-busy'), 'false');
      assert.ok(ui.calls.some(call => call.action === 'preview'));
      assert.ok(ui.calls.some(call => call.action === 'check'));
      check.resolve({ ok: true, result: account });
      await setImmediate();
      assert.equal(ui.get('sync').disabled, true, '实时网易云核对完成前不能用缓存发起同步');
      assert.equal(ui.get('auto').disabled, true);
      assert.equal(ui.get('song').attributes.get('aria-busy'), 'true');
      preview.resolve({ ok: true, result: { account: { id: '163', name: '最新账号' }, signature: '🎵 最新歌曲 · 歌手' } });
      await setImmediate();
      assert.equal(ui.get('song').textContent, '最新歌曲 · 歌手');
      assert.equal(ui.get('sync').disabled, false);
      assert.equal(ui.get('auto').disabled, false);
      assert.equal(ui.get('song').attributes.get('aria-busy'), 'false');
      assert.equal(ui.get('neteaseAccount').textContent, '最新账号');
    } finally {
      preview.resolve({ ok: false, message: '测试结束' });
      check.resolve({ ok: false, message: '测试结束' });
      await setImmediate();
    }
  });

  await t.test('刷新失败保留缓存歌曲并说明失败，成功的空记录则清空旧歌曲', async () => {
    const state = { songSnapshot: { signature: '🎵 缓存歌曲 · 歌手', at: 1 } };
    const failed = await loadPopup({ state, responses: { preview: { ok: false, message: '音乐请求超时' } } });
    assert.equal(failed.get('song').textContent, '缓存歌曲 · 歌手');
    assert.match(failed.get('song').title, /上次读取.*更新失败/);
    assert.equal(failed.get('status').textContent, '音乐请求超时');
    const empty = await loadPopup({ state, responses: { preview: { ok: true, result: { account: { id: '163', name: '网易云用户' }, signature: null } } } });
    assert.equal(empty.get('song').textContent, '暂无最近播放');
    assert.equal(empty.get('song').classList.contains('has-song'), false);
  });

  await t.test('网易云未登录在账号位置引导登录，清除旧展示，点击可打开登录页', async () => {
    const responses = { preview: { ok: false, code: 'NETEASE_LOGIN_REQUIRED', message: '未登录详细提示' } };
    const ui = await loadPopup({
      state: { neteaseAccount: { name: '旧账号' }, songSnapshot: { signature: '🎵 旧歌曲 · 歌手' } },
      responses,
    });
    assert.equal(ui.get('neteaseAccount').textContent, '点击登录');
    assert.equal(ui.get('neteaseAccount').classList.contains('connected'), false);
    assert.equal(ui.get('song').textContent, '登录后读取');
    assert.equal(ui.get('coverFrame').hidden, true);
    assert.equal(ui.get('status').classList.contains('error'), false);
    await ui.fire('neteaseLogin');
    assert.ok(ui.calls.some(call => call.action === 'neteaseLogin'));
    await ui.fire('neteaseRefresh');
    assert.equal(ui.get('neteaseAccount').textContent, '点击登录');
    assert.equal(ui.get('status').classList.contains('error'), false);
    responses.preview = { ok: true, result: { account: { id: '163', name: '重新登录的账号' }, signature: null } };
    await ui.fire('neteaseRefresh');
    assert.equal(ui.get('neteaseAccount').textContent, '重新登录的账号');
    assert.equal(ui.get('neteaseAccount').classList.contains('connected'), true);
  });

  await t.test('受限时不显示登录引导，切换账号时移除旧歌曲', async () => {
    const restricted = await loadPopup({ responses: {
      preview: { ok: false, code: 'NETEASE_RESTRICTED', message: '暂时受限' },
    } });
    assert.equal(restricted.get('neteaseAccount').textContent, '暂无法确认');
    assert.equal(restricted.get('song').textContent, '暂无法读取');
    const changed = await loadPopup({
      state: { songSnapshot: { signature: '🎵 旧歌曲 · 歌手' } },
      responses: { preview: {
        ok: false, code: 'NETEASE_ACCOUNT_CHANGED', changedAccount: { name: '新账号' }, message: '账号已切换',
      } },
    });
    assert.equal(changed.get('neteaseAccount').textContent, '新账号');
    assert.equal(changed.get('song').textContent, '请核对账号');
  });

  await t.test('后台音乐刷新完成不能清除用户操作的具体错误', async () => {
    const preview = deferred();
    const ui = await loadPopup({ responses: {
      preview: preview.promise,
      neteaseLogin: { ok: false, message: '登录页面打开失败' },
    } });
    await ui.fire('neteaseLogin');
    assert.equal(ui.get('status').textContent, '登录页面打开失败');
    preview.resolve({ ok: true, result: { account: { id: '163', name: '网易云用户' }, signature: '🎵 新歌曲 · 歌手' } });
    await setImmediate();
    assert.equal(ui.get('status').textContent, '登录页面打开失败');
  });

  await t.test('封面独立加载，失败保留歌曲，切换歌曲不会沿用旧封面', async () => {
    const url = 'https://p1.music.126.net/album/cover.jpg';
    const ui = await loadPopup({ responses: {
      preview: { ok: true, result: { account: { id: '163', name: '网易云用户' }, signature: '🎵 带封面的歌 · 歌手', coverUrl: url } },
      sync: { ok: true, result: { status: 'updated', signature: '🎵 没有封面的歌 · 歌手' } },
    } });
    assert.equal(ui.get('cover').src, url);
    assert.equal(ui.get('cover').hidden, true, '图片未完成时用固定尺寸占位，不显示破图');
    assert.equal(ui.get('song').textContent, '带封面的歌 · 歌手');
    assert.equal(ui.get('coverFrame').hidden, false);
    ui.get('cover').currentSrc = url;
    ui.get('cover').complete = true;
    ui.get('cover').naturalWidth = 300;
    await ui.fire('cover', 'load');
    assert.equal(ui.get('cover').hidden, false);
    await ui.fire('cover', 'error');
    assert.equal(ui.get('cover').hidden, true);
    assert.equal(ui.get('status').textContent, '', '封面失败不影响同步与文字状态');
    await ui.fire('sync');
    assert.equal(ui.get('song').textContent, '没有封面的歌 · 歌手');
    assert.equal(ui.get('cover').src, '', '换歌必须清除旧图片');
  });

  await t.test('先显示缓存封面，成功返回无歌曲后移除封面', async () => {
    const preview = deferred();
    const url = 'https://p2.music.126.net/album/cached.jpg';
    const ui = await loadPopup({ state: {
      songSnapshot: { signature: '🎵 缓存歌曲 · 歌手', coverUrl: url },
    }, responses: { preview: preview.promise } });
    assert.equal(ui.get('cover').src, url);
    assert.equal(ui.get('song').textContent, '缓存歌曲 · 歌手');
    preview.resolve({ ok: true, result: { account: { id: '163', name: '网易云用户' }, signature: null } });
    await setImmediate();
    assert.equal(ui.get('coverFrame').hidden, true);
    assert.equal(ui.get('cover').src, '');
  });

  await t.test('按 ID 异步补取封面，不阻塞文字；晚到的旧封面不能覆盖新歌', async () => {
    const cover = deferred();
    const currentUrl = 'https://p1.music.126.net/current.jpg';
    const ui = await loadPopup({ responses: {
      preview: { ok: true, result: { account: { id: '163', name: '网易云用户' }, signature: '🎵 旧歌 · 歌手', songId: '123' } },
      cover: cover.promise,
      sync: { ok: true, result: { status: 'updated', signature: '🎵 新歌 · 歌手', songId: '456', coverUrl: currentUrl } },
    } });
    assert.equal(ui.get('song').textContent, '旧歌 · 歌手');
    assert.equal(ui.get('sync').disabled, false);
    assert.ok(ui.calls.some(call => call.action === 'cover' && call.songId === '123'));
    await ui.fire('sync');
    cover.resolve({ ok: true, result: { songId: '123', coverUrl: 'https://p1.music.126.net/old.jpg' } });
    await setImmediate();
    assert.equal(ui.get('song').textContent, '新歌 · 歌手');
    assert.equal(ui.get('cover').src, currentUrl);
  });

  await t.test('登录与刷新是独立操作，刷新不会打开登录页', async () => {
    const ui = await loadPopup();
    const click = await ui.fire('neteaseLogin');
    assert.equal(click.defaultPrevented, true, '拦截链接默认打开，避免同时打开两个标签页');
    assert.equal(ui.calls.at(-1).action, 'neteaseLogin');
    await ui.fire('feishuLogin');
    assert.equal(ui.calls.at(-1).action, 'feishuLogin');
    await ui.fire('neteaseRefresh');
    assert.equal(ui.calls.at(-1).action, 'preview');
    await ui.fire('check');
    assert.equal(ui.calls.at(-1).action, 'check');
  });

  await t.test('用户名登录链接在请求中禁用，避免重复打开登录页', async () => {
    const login = deferred();
    const ui = await loadPopup({ responses: { neteaseLogin: login.promise } });
    try {
      await ui.fire('neteaseLogin');
      assert.equal(ui.get('neteaseLogin').attributes.get('aria-disabled'), 'true');
      const repeated = await ui.fire('neteaseLogin');
      assert.equal(repeated.defaultPrevented, true);
      assert.equal(ui.calls.filter(call => call.action === 'neteaseLogin').length, 1);
    } finally {
      login.resolve({ ok: true, result: { opened: true } });
      await setImmediate();
    }
    assert.equal(ui.get('neteaseLogin').attributes.get('aria-disabled'), 'false');
  });

  await t.test('本地状态读取失败时不永久锁住界面', async () => {
    const ui = await loadPopup({ responses: { status: { ok: false, message: '本地状态读取失败' } } });
    assert.equal(ui.get('status').textContent, '本地状态读取失败');
    assert.equal(ui.get('check').disabled, false);
    assert.equal(ui.get('neteaseLogin').disabled, false);
    assert.equal(ui.get('sync').disabled, true);
    assert.equal(ui.main.attributes.get('aria-busy'), 'false');
  });

  await t.test('开启每日同步时传递已核对的网易云账号', async () => {
    const ui = await loadPopup();
    ui.get('auto').checked = true;
    await ui.fire('auto', 'change');
    assert.deepEqual(ui.calls.at(-1), { action: 'schedule', bindingId: account.id, revision: 0, enabled: true, time: '09:30', musicId: '163' });
    assert.equal(ui.get('scheduleState').textContent, '已开启');
  });

  await t.test('开关保存失败恢复原状态并保留具体错误', async () => {
    const ui = await loadPopup({ responses: { schedule: { ok: false, message: '定时保存失败' } } });
    ui.get('auto').checked = true;
    await ui.fire('auto', 'change');
    assert.equal(ui.get('auto').checked, false);
    assert.equal(ui.get('scheduleState').textContent, '已关闭');
    assert.equal(ui.get('status').textContent, '定时保存失败');
    assert.equal(ui.get('status').classList.contains('error'), true);
    assert.equal(ui.get('auto').disabled, false);
  });

  await t.test('时间保存失败恢复原值', async () => {
    const ui = await loadPopup({ responses: { schedule: { ok: false, message: '网络错误' } } });
    ui.get('syncTime').value = '20:00';
    await ui.fire('syncTime', 'change');
    assert.equal(ui.get('syncTime').value, '09:30');
    assert.equal(ui.get('status').textContent, '网络错误');
  });

  await t.test('重新核对失败后暂停同步操作，允许再次检查和解除绑定', async () => {
    const ui = await loadPopup({ responses: { check: { ok: false, message: '飞书会话失效' } } });
    await ui.fire('check');
    assert.equal(ui.get('auto').disabled, true);
    assert.equal(ui.get('sync').disabled, true);
    assert.equal(ui.get('check').disabled, false);
    assert.equal(ui.get('unbind').disabled, false);
    assert.equal(ui.get('pairing').hidden, true);
    assert.equal(ui.get('scheduleState').textContent, '请检查飞书账号');
  });

  await t.test('实时账号读取失败后不沿用旧账号的核对状态', async () => {
    const ui = await loadPopup({ state: { checkError: '请重新登录飞书' }, responses: { check: { ok: false, message: '请重新登录飞书' } } });
    assert.equal(ui.get('auto').disabled, true);
    assert.equal(ui.get('sync').disabled, true);
    assert.equal(ui.get('status').textContent, '请重新登录飞书');
  });

  await t.test('检查成功保持安静，不请求飞书签名', async () => {
    const ui = await loadPopup();
    await ui.fire('check');
    assert.equal(ui.get('status').textContent, '');
    assert.equal(ui.calls.some(call => call.action === 'feishuPreview'), false);
  });

  await t.test('未绑定时先确认账号，绑定后才能开启定时，解除后关闭', async () => {
    const ui = await loadPopup({ state: { binding: null } });
    assert.equal(ui.get('pairing').hidden, false);
    assert.equal(ui.get('auto').disabled, true);
    await ui.fire('bind');
    assert.equal(ui.get('pairing').hidden, true);
    assert.equal(ui.get('auto').disabled, false);
    ui.get('auto').checked = true;
    await ui.fire('auto', 'change');
    await ui.fire('unbind');
    assert.equal(ui.get('unbindConfirm').hidden, false);
    assert.equal(ui.get('auto').checked, true, '确认解除前保持现有设置');
    await ui.fire('confirmUnbind');
    assert.equal(ui.get('auto').checked, false);
    assert.equal(ui.get('auto').disabled, true);
    assert.equal(ui.get('scheduleState').textContent, '绑定飞书后开启');
  });

  await t.test('任一服务离线时仍可关闭已开启的每日同步，不能重开或写入', async () => {
    for (const action of ['check', 'preview']) {
      const ui = await loadPopup({ state: { autoSync: true },
        responses: { [action]: { ok: false, message: '离线' } } });
      assert.equal(ui.get('auto').disabled, false);
      assert.equal(ui.get('sync').disabled, true);
      assert.equal(ui.get('syncTime').disabled, true);
      ui.get('auto').checked = false;
      await ui.fire('auto', 'change');
      assert.deepEqual(ui.calls.at(-1), { action: 'schedule', bindingId: account.id, revision: 0, enabled: false, time: '09:30' });
      assert.equal(ui.get('auto').disabled, true);
    }
  });

  await t.test('手动操作携带预览身份，换号时清空歌曲并禁用写入直到刷新', async () => {
    const ui = await loadPopup({ responses: { sync: { ok: false, code: 'NETEASE_ACCOUNT_CHANGED',
      message: '请刷新', changedAccount: { id: '456', name: '另一个账号' } } } });
    await ui.fire('sync');
    assert.deepEqual(ui.calls.at(-1), { action: 'sync', musicId: '163', bindingId: account.id, revision: 0 });
    assert.equal(ui.get('sync').disabled, true);
    assert.equal(ui.get('auto').disabled, true);
    assert.equal(ui.get('song').textContent, '请核对账号');
    await ui.fire('neteaseRefresh');
    assert.equal(ui.get('sync').disabled, false);
  });

  await t.test('无播放记录时允许开启定时，不能点击立即同步', async () => {
    const ui = await loadPopup({ responses: { preview: {
      ok: true, result: { account: { id: '163', name: '示例' }, signature: null },
    } } });
    assert.equal(ui.get('auto').disabled, false);
    assert.equal(ui.get('sync').disabled, true);
  });

  await t.test('弹窗重新打开后会提示此前后台写入失败或未确认', async () => {
    for (const unconfirmed of [true, false]) {
      const ui = await loadPopup({ state: { autoSync: true,
        lastRun: { status: 'error', unconfirmed, message: '飞书更新签名失败' } } });
      assert.match(ui.get('status').textContent, unconfirmed ? /核对签名/ : /飞书更新签名失败/);
    }
  });

  await t.test('工作日与多时段显示在原开关下方，暂停只影响自动同步', async () => {
    const state = { autoSync: true, revision: 3, preferences: { times: ['09:30', '18:00'], weekdaysOnly: true } };
    const working = await loadPopup({ state });
    assert.equal(working.get('scheduleState').textContent, '工作日 2 次');
    assert.match(working.get('syncTime').title, /第一个.*设置/);
    assert.equal(working.get('syncTime').attributes.get('aria-label'), working.get('syncTime').title);
    assert.match((await loadPopup()).get('syncTime').title, /电脑本地时间/);
    const paused = await loadPopup({ state: { ...state, pausedUntil: Date.now() + 60000 },
      responses: { preview: { ok: true, result: {
        age: 'expired', signature: '🎧 歌手 · 歌曲', account: { id: '163', name: '示例' },
      } } } });
    assert.equal(paused.get('scheduleState').textContent, '已暂停');
    assert.equal(paused.get('sync').disabled, false);
    assert.match(paused.get('status').textContent, /仍可手动/);
    assert.equal(paused.get('song').title, '🎧 歌手 · 歌曲');
  });

  await t.test('手动写入中断的提示在关闭定时后依然可见', async () => {
    const ui = await loadPopup({ state: { autoSync: false, lastSync: { reason: 'unconfirmed' } } });
    assert.match(ui.get('status').textContent, /核对签名/);
  });

  await t.test('手动核对账号时显示核对中状态', async () => {
    const responses = {};
    const ui = await loadPopup({ responses });
    const pending = deferred();
    responses.check = pending.promise;
    await ui.fire('check');
    assert.equal(ui.get('scheduleState').textContent, '核对账号中…');
    pending.resolve({ ok: true, result: account });
    await setImmediate();
    assert.equal(ui.get('scheduleState').textContent, '已关闭');
  });
});
