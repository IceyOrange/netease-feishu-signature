// SPDX-License-Identifier: GPL-3.0-only

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { nextSyncTime } from '../chrome/schedule.mjs';
import { updateAlarm } from '../chrome/updates.mjs';

function storageArea(initial = {}) {
  const data = { ...initial };
  return {
    data,
    async get(keys) {
      if (keys == null) return { ...data };
      if (typeof keys === 'string') return { [keys]: data[keys] };
      if (Array.isArray(keys)) return Object.fromEntries(keys.map(key => [key, data[key]]));
      return Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [key, data[key] ?? fallback]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    },
  };
}

const local = storageArea();
const session = storageArea();
const alarms = new Map();
let onMessage;
let onAlarm;
let onStartup;
let onInstalled;
let onCookie;
let onNotification;
let badge;
let badgeColor;
let notifyAllowed = false;
let notices = 0;
let opened;

let currentFeishu = { user_id: 'feishu-1', name: '示例一' };
let failNextAlarm = false;

globalThis.chrome = {
  storage: { local, session },
  action: {
    async setBadgeText({ text }) { badge = text; },
    async setBadgeBackgroundColor({ color }) { badgeColor = color; },
    async setTitle() {},
  },
  permissions: { async contains() { return notifyAllowed; }, onAdded: { addListener() {} } },
  notifications: {
    async create() { notices++; }, async clear() {},
    onClicked: { hasListener() { return false; }, addListener(fn) { onNotification = fn; } },
  },
  alarms: {
    async clear(name) { return alarms.delete(name); },
    async get(name) { return alarms.get(name); },
    async create(name, info) {
      if (failNextAlarm) { failNextAlarm = false; throw new Error('闹钟创建失败'); }
      alarms.set(name, { name, ...info });
    },
    onAlarm: { addListener(listener) { onAlarm = listener; } },
  },
  cookies: {
    onChanged: { addListener(fn) { onCookie = fn; } },
    async get() { return { value: 'test-session' }; },
    async getAll() {
      return [
        { name: 'MUSIC_U', value: 'test-music' },
        { name: '__csrf', value: 'test-csrf' },
      ];
    },
  },
  declarativeNetRequest: {
    async updateSessionRules() {},
  },
  tabs: { async create({ url }) { opened = url; return { id: 1 }; } },
  runtime: {
    id: 'test-extension',
    getManifest() { return { version: '3.2.0' }; },
    getURL(path) { return `chrome-extension://test-extension/${path}`; },
    onMessage: { addListener(listener) { onMessage = listener; } },
    onStartup: { addListener(listener) { onStartup = listener; } },
    onInstalled: { addListener(listener) { onInstalled = listener; } },
  },
};

const releaseUrl = 'https://api.github.com/repos/IceyOrange/netease-feishu-signature/releases/latest';
function githubRelease(version) {
  return Response.json({ tag_name: 'v' + version, prerelease: false, draft: false,
    assets: [{ name: 'netease-feishu-signature.zip', state: 'uploaded' }] });
}

globalThis.fetch = async (url, options = {}) => {
  if (url === releaseUrl) return githubRelease('3.2.0');
  if (url === 'https://login.feishu.cn/accounts/web/user') {
    return Response.json({ code: 0, data: { user: currentFeishu } });
  }
  if (url === 'https://internal-api-lark-api.feishu.cn/passport/users/details/' && options.method === 'PUT') {
    return Response.json({ code: 0 });
  }
  if (String(url).includes('/weapi/w/nuser/account/get')) {
    return Response.json({ code: 200, account: { id: 163 }, profile: { nickname: '网易云示例' } });
  }
  if (String(url).includes('/weapi/play-record/song/list')) {
    return Response.json({
      code: 200,
      data: { list: [{ playTime: 200, data: { name: '测试歌曲', ar: [{ name: '测试歌手' }] } }] },
    });
  }
  throw new Error(`未模拟的请求：${url}`);
};

const originalZone = process.env.TZ;
process.env.TZ = 'America/New_York';
after(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});
await import('../chrome/background.mjs');
await setImmediate();

function send(action, fields = {}) {
  return new Promise((resolve, reject) => {
    const accepted = onMessage(
      { action, bindingId: local.data.binding?.accountId, revision: local.data.settingsRevision ?? 0, ...fields },
      { id: chrome.runtime.id, url: chrome.runtime.getURL(
        ['preferences', 'pause', 'savePreferences', 'updateState', 'checkUpdates', 'autoCheck'].includes(action)
          ? 'options.html' : 'popup.html') },
      response => response.ok ? resolve(response.result) : reject(new Error(response.message)),
    );
    if (!accepted) reject(new Error('后台没有接受测试消息'));
  });
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test('后台首次加载即建立独立的 GitHub 检查，无需绑定账号或开启每日同步', async () => {
  const state = await send('updateState');
  assert.equal(state.auto, true);
  assert.equal(state.latest, '3.2.0');
  assert.equal(state.available, false);
  assert.equal(alarms.get(updateAlarm).when, state.checkedAt + 24 * 3600_000);
  assert.equal((await send('status')).updateVersion, '');
});

test('网易云未登录跨消息传递状态码并清除身份与歌曲缓存', async () => {
  const originalFetch = globalThis.fetch;
  await local.set({ neteaseAccount: { name: '旧账号' }, songSnapshot: { signature: '旧歌曲' }, artwork: { songId: '1' } });
  globalThis.fetch = async () => Response.json({ code: 301 });
  try {
    const response = await new Promise(resolve => onMessage(
      { action: 'preview' },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('popup.html') }, resolve,
    ));
    assert.equal(response.ok, false);
    assert.equal(response.code, 'NETEASE_LOGIN_REQUIRED');
    assert.equal(local.data.neteaseAccount, undefined);
    assert.equal(local.data.songSnapshot, undefined);
    assert.equal(local.data.artwork, undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('绑定、定时、同步、改绑与解除绑定主链路', async () => {
  const checked = await send('check');
  assert.deepEqual(checked, { id: 'user_id:feishu-1', name: '示例一' });

  const bound = await send('bind', { account: checked });
  await send('preview');
  assert.equal(bound.status, 'bound');
  assert.equal(local.data.binding.accountId, checked.id);
  const originalNow = Date.now;
  Date.now = () => Date.parse('2026-12-01T00:00:00Z');
  try {
    local.data.timeZone = 'Asia/Hong_Kong';
    const schedule = await send('schedule', { enabled: true, musicId: '163', time: '09:30' });
    assert.equal(schedule.timeZone, undefined);
    assert.equal(local.data.timeZone, undefined, '移除旧版手选时区');
    assert.equal(alarms.get('daily-signature-sync').when, nextSyncTime('09:30'));
    await send('status');
    await assert.rejects(send('feishuPreview'), /无法识别/);
    const oldAlarm = alarms.get('daily-signature-sync').when;
    await assert.rejects(send('schedule', { enabled: true, musicId: '163', time: '25:00' }), /有效的每日同步时间/);
    assert.equal(alarms.get('daily-signature-sync').when, oldAlarm);
    await send('schedule', { enabled: false, time: '20:00' });
    failNextAlarm = true;
    await assert.rejects(send('schedule', { enabled: true, musicId: '163', time: '10:00' }), /闹钟创建失败/);
    assert.equal(local.data.autoSync, false);
    assert.equal(local.data.syncTime, '20:00');
    assert.equal(alarms.has('daily-signature-sync'), false);
    await send('schedule', { enabled: true, musicId: '163', time: '09:30' });
    failNextAlarm = true;
    await assert.rejects(send('schedule', { enabled: true, musicId: '163', time: '10:00' }), /闹钟创建失败/);
    assert.equal(local.data.autoSync, true);
    assert.equal(alarms.get('daily-signature-sync').when, oldAlarm);
  } finally {
    Date.now = originalNow;
  }

  const synced = await send('sync', { musicId: '163' });
  assert.deepEqual(synced, { status: 'updated', signature: '🎵 测试歌曲 · 测试歌手' });
  assert.equal(local.data.binding.lastSyncedSignature, synced.signature);

  Date.now = () => Date.parse('2026-12-01T08:00:00Z');
  try {
    local.data.lastRun = { at: 0 };
    await onStartup();
    assert.equal(local.data.lastRun.at, 0, '电脑本地时间未到，不能按旧配置的香港时间补跑');
    Date.now = () => Date.parse('2026-12-01T15:00:00Z');
    await onStartup();
    assert.equal(local.data.lastRun.at, Date.now());
    await onAlarm({ name: 'daily-signature-sync' });
    assert.equal(alarms.get('daily-signature-sync').when, Date.parse('2026-12-02T14:30:00Z'));
  } finally {
    Date.now = originalNow;
  }

  currentFeishu = { user_id: 'feishu-2', name: '示例二' };
  const nextAccount = await send('check');
  const rebound = await send('bind', { account: nextAccount, replace: true });
  assert.equal(rebound.status, 'rebound');
  assert.equal(rebound.autoSync, false);
  assert.equal(local.data.binding.accountId, 'user_id:feishu-2');
  assert.equal(local.data.autoSync, false);
  assert.equal(alarms.has('daily-signature-sync'), false);

  const unbound = await send('unbind');
  assert.equal(unbound.status, 'unbound');
  assert.equal(local.data.binding, undefined);
  assert.equal(local.data.lastRun, undefined);
});

test('刷新并行且合并重复请求，本地缓存读取不等待远程音乐', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  let musicRequests = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      musicRequests += 1;
      started.resolve();
      await release.promise;
    }
    return originalFetch(url, options);
  };
  const cached = { account: { id: '163', name: '缓存账号' }, signature: '🎵 缓存歌曲 · 歌手', at: 1 };
  local.data.songSnapshot = cached;
  const first = send('preview');
  const second = send('preview');
  try {
    await started.promise;
    const checked = await send('check');
    assert.equal(checked.id, 'user_id:feishu-2', '飞书应在音乐请求结束之前完成');
    const state = await send('status');
    assert.deepEqual(state.songSnapshot, cached);
    assert.equal(musicRequests, 1, '重复打开弹窗复用正在进行的音乐请求');
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, b);
    assert.equal(a.signature, '🎵 测试歌曲 · 测试歌手');
    assert.ok(a.at > 1);
    assert.deepEqual(local.data.songSnapshot, a);
    assert.deepEqual(local.data.neteaseAccount, a.account);
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    globalThis.fetch = originalFetch;
  }
});

test('刷新失败保留缓存并释放请求，下次可以重新读取', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const cached = local.data.songSnapshot;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) throw new Error('模拟离线');
    return originalFetch(url, options);
  };
  try {
    await assert.rejects(send('preview'), /检查网络.*刷新网易云/);
    assert.deepEqual(local.data.songSnapshot, cached);
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal((await send('preview')).signature, '🎵 测试歌曲 · 测试歌手');
});

test('写操作等待在途读取，新的读取不能穿过写操作', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  let feishuRequests = 0;
  local.data.binding = { accountId: 'user_id:feishu-2', accountName: '示例二' };
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      started.resolve();
      await release.promise;
    }
    if (url === 'https://login.feishu.cn/accounts/web/user') feishuRequests += 1;
    return originalFetch(url, options);
  };
  const preview = send('preview');
  const pending = [preview];
  try {
    await started.promise;
    const unbind = send('unbind');
    const check = send('check');
    pending.push(unbind, check);
    await setImmediate();
    assert.ok(local.data.binding, '读取完成前不能开始写入');
    assert.equal(feishuRequests, 0, '等待写入时不能启动新的服务读取');
    release.resolve();
    await Promise.all(pending);
    assert.equal(local.data.binding, undefined);
    assert.equal(feishuRequests, 1);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    globalThis.fetch = originalFetch;
  }
});

test('修改本地定时设置不等待远程音乐刷新', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  local.data.binding = { accountId: 'user_id:feishu-2', accountName: '示例二' };
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      started.resolve();
      await release.promise;
    }
    return originalFetch(url, options);
  };
  const preview = send('preview');
  const pending = [preview];
  try {
    await started.promise;
    let saved = false;
    const schedule = send('schedule', { enabled: false, time: '18:20' })
      .then(result => { saved = true; return result; });
    pending.push(schedule);
    await setImmediate();
    assert.equal(saved, true, '选时与开关只保存本地设置，不应受音乐网络请求影响');
    assert.equal(local.data.syncTime, '18:20');
    assert.equal(local.data.autoSync, false);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    globalThis.fetch = originalFetch;
  }
});

test('已有同步任务时正常排队保存，单个失败不会阻断后续操作', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  const observe = promise => promise.then(
    result => ({ ok: true, result }),
    error => ({ ok: false, message: error.message }),
  );
  local.data.binding = { accountId: 'user_id:feishu-2', accountName: '示例二' };
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      started.resolve();
      await release.promise;
    }
    return originalFetch(url, options);
  };
  const pending = [observe(send('sync', { musicId: '163' }))];
  try {
    await started.promise;
    pending.push(
      observe(send('schedule', { enabled: false, time: '18:20' })),
      // Both messages follow the successful disable. The invalid edit must
      // leave its revision available to the following valid edit.
      observe(send('schedule', { enabled: true, musicId: '163', time: '25:00', revision: local.data.settingsRevision + 1 })),
      observe(send('schedule', { enabled: true, musicId: '163', time: '19:40', revision: local.data.settingsRevision + 1 })),
    );
    release.resolve();
    const results = await Promise.all(pending);
    assert.equal(results[0].ok, true);
    assert.equal(results[1].ok, true, results[1].message);
    assert.equal(results[2].ok, false);
    assert.match(results[2].message, /有效的每日同步时间/);
    assert.equal(results[3].ok, true, results[3].message);
    assert.equal(local.data.syncTime, '19:40', '按顺序应用每次保存，不能被旧请求覆盖');
    assert.equal(local.data.autoSync, true);
  } finally {
    release.resolve();
    await Promise.all(pending);
    globalThis.fetch = originalFetch;
  }
});

test('同步进行时重复打开仍立即读取缓存，刷新等待后正常完成', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  const cached = local.data.songSnapshot;
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      started.resolve();
      await release.promise;
    }
    return originalFetch(url, options);
  };
  const pending = [send('sync', { musicId: '163' })];
  try {
    await started.promise;
    let received = 0;
    const statuses = [send('status'), send('status')].map(async result => {
      const state = await result;
      received += 1;
      assert.deepEqual(state.songSnapshot, cached);
      return state;
    });
    pending.push(...statuses, send('preview'), send('check'));
    await setImmediate();
    assert.equal(received, 2, '本地展示状态不能等待远程同步完成');
    release.resolve();
    await Promise.all(pending);
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    globalThis.fetch = originalFetch;
  }
});

test('启动与闹钟重叠时只执行一次当天任务', { timeout: 2000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const started = deferred();
  const release = deferred();
  let musicRequests = 0;
  let signatureWrites = 0;
  Date.now = () => Date.parse('2026-12-02T15:00:00Z');
  Object.assign(local.data, {
    binding: { accountId: 'user_id:feishu-2', accountName: '示例二' },
    autoSync: true, syncTime: '09:30', lastRun: { at: 0 },
  });
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/weapi/w/nuser/account/get')) {
      musicRequests += 1;
      started.resolve();
      await release.promise;
    }
    if (options?.method === 'PUT') signatureWrites += 1;
    return originalFetch(url, options);
  };
  const pending = [onStartup()];
  try {
    await started.promise;
    pending.push(onStartup(), onAlarm({ name: 'daily-signature-sync' }));
    release.resolve();
    await Promise.all(pending);
    assert.equal(musicRequests, 1);
    assert.equal(signatureWrites, 1);
    assert.equal(local.data.lastRun.at, Date.now());
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('歌曲封面随预览、缓存与手动同步传递，空播放记录清除旧封面', async () => {
  const originalFetch = globalThis.fetch;
  const coverUrl = 'https://p1.music.126.net/album/cover.jpg';
  let empty = false;
  const urls = [];
  globalThis.fetch = async (url, options) => {
    urls.push(String(url));
    if (String(url).includes('/weapi/play-record/song/list')) {
      return Response.json({ code: 200, data: { list: empty ? [] : [{
        data: { name: '封面测试歌曲', ar: [{ name: '歌手' }], al: { picUrl: coverUrl } },
      }] } });
    }
    return originalFetch(url, options);
  };
  try {
    const preview = await send('preview');
    assert.equal(urls.length, 2, '复用现有两次音乐请求，不额外查询封面');
    assert.equal(preview.coverUrl, coverUrl);
    assert.equal(local.data.songSnapshot.coverUrl, coverUrl);
    const result = await send('sync', { musicId: '163' });
    assert.equal(result.signature, '🎵 封面测试歌曲 · 歌手');
    assert.equal(result.coverUrl, coverUrl);
    empty = true;
    await send('preview');
    assert.equal(local.data.songSnapshot.coverUrl, null);
    assert.equal(local.data.songSnapshot.signature, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('弹窗状态刷新不会取消已到期但延迟触发的闹钟', { timeout: 4000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const due = Date.parse('2026-12-02T14:30:00Z');
  Date.now = () => Date.parse('2026-12-02T14:31:00Z');
  Object.assign(local.data, {
    binding: { accountId: 'user_id:feishu-2', accountName: '示例二' },
    autoSync: true, syncTime: '09:30',
    lastRun: { status: 'updated', signature: '🎵 昨日 · 歌手', at: Date.parse('2026-12-01T14:30:00Z') },
  });
  alarms.set('daily-signature-sync', { name: 'daily-signature-sync', when: due });
  let writes = 0;
  globalThis.fetch = async (url, options) => {
    if (url === 'https://internal-api-lark-api.feishu.cn/passport/users/details/' && options?.method === 'PUT') {
      writes += 1;
    }
    return originalFetch(url, options);
  };
  try {
    await send('status');
    for (let i = 0; i < 4; i += 1) await setImmediate();
    assert.equal(alarms.get('daily-signature-sync').when, due, '到期的闹钟应等待触发，不能被重排到次日');
    await onAlarm({ name: 'daily-signature-sync' });
    assert.equal(writes, 1, '延迟的闹钟触发后仍应完成当天同步');
    assert.equal(alarms.get('daily-signature-sync').when, Date.parse('2026-12-03T14:30:00Z'));
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('当天同步失败后按间隔重试，成功后恢复次日定时', { timeout: 4000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const firstDue = Date.parse('2026-12-02T14:30:00Z');
  let failWrites = true;
  let writes = 0;
  Date.now = () => firstDue;
  Object.assign(local.data, {
    binding: { accountId: 'user_id:feishu-2', accountName: '示例二' },
    autoSync: true, syncTime: '09:30',
    lastRun: { status: 'updated', signature: '🎵 昨日 · 歌手', at: Date.parse('2026-12-01T14:30:00Z') },
  });
  alarms.set('daily-signature-sync', { name: 'daily-signature-sync', when: firstDue });
  globalThis.fetch = async (url, options) => {
    if (url === 'https://internal-api-lark-api.feishu.cn/passport/users/details/' && options?.method === 'PUT') {
      writes += 1;
      if (failWrites) return Response.json({ code: 99 });
    }
    return originalFetch(url, options);
  };
  try {
    await onAlarm({ name: 'daily-signature-sync' });
    assert.equal(local.data.lastRun.status, 'error');
    assert.equal(local.data.lastRun.retries, 1);
    assert.equal(alarms.get('daily-signature-sync').when, firstDue + 30 * 60_000, '失败后安排 30 分钟后重试');

    Date.now = () => Date.parse('2026-12-02T14:40:00Z');
    await onStartup();
    assert.equal(writes, 1, '未到重试时间不应重复写入');

    failWrites = false;
    Date.now = () => Date.parse('2026-12-02T15:00:00Z');
    await onAlarm({ name: 'daily-signature-sync' });
    assert.equal(local.data.lastRun.status, 'updated');
    assert.equal(writes, 2);
    assert.equal(alarms.get('daily-signature-sync').when, Date.parse('2026-12-03T14:30:00Z'));
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('连续失败达到重试上限后回到次日定时', { timeout: 4000 }, async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const firstDue = Date.parse('2026-12-02T14:30:00Z');
  const expected = [
    Date.parse('2026-12-02T15:00:00Z'),
    Date.parse('2026-12-02T15:30:00Z'),
    Date.parse('2026-12-02T16:00:00Z'),
    Date.parse('2026-12-03T14:30:00Z'),
  ];
  Date.now = () => firstDue;
  Object.assign(local.data, {
    binding: { accountId: 'user_id:feishu-2', accountName: '示例二' },
    autoSync: true, syncTime: '09:30',
    lastRun: { status: 'updated', signature: '🎵 昨日 · 歌手', at: Date.parse('2026-12-01T14:30:00Z') },
  });
  alarms.set('daily-signature-sync', { name: 'daily-signature-sync', when: firstDue });
  globalThis.fetch = async (url, options) => {
    if (url === 'https://internal-api-lark-api.feishu.cn/passport/users/details/' && options?.method === 'PUT') {
      return Response.json({ code: 99 });
    }
    return originalFetch(url, options);
  };
  try {
    for (const [index, at] of [
      Date.parse('2026-12-02T14:30:00Z'),
      Date.parse('2026-12-02T15:00:00Z'),
      Date.parse('2026-12-02T15:30:00Z'),
      Date.parse('2026-12-02T16:00:00Z'),
    ].entries()) {
      Date.now = () => at;
      await onAlarm({ name: 'daily-signature-sync' });
      assert.equal(local.data.lastRun.retries, index + 1);
      assert.equal(alarms.get('daily-signature-sync').when, expected[index]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('缺失封面按 ID 补取并复用请求，晚到封面不会覆盖新歌缓存', async () => {
  const originalFetch = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  const coverUrl = 'https://p2.music.126.net/recovered.jpg';
  let requests = 0;
  local.data.artwork = undefined;
  local.data.songSnapshot = { songId: '123', signature: '🎵 旧歌 · 歌手', coverUrl: null };
  globalThis.fetch = async (url, options) => {
    if (String(url).includes('/api/song/detail/')) {
      requests += 1;
      started.resolve();
      await release.promise;
      return Response.json({ code: 200, songs: [{ id: 123, al: { picUrl: coverUrl } }] });
    }
    return originalFetch(url, options);
  };
  const pending = [send('cover', { songId: '123' }), send('cover', { songId: '123' })];
  try {
    await started.promise;
    local.data.songSnapshot = { songId: '456', signature: '🎵 新歌 · 歌手', coverUrl: null };
    release.resolve();
    for (const result of await Promise.all(pending)) assert.equal(result.coverUrl, coverUrl);
    assert.equal(requests, 1);
    assert.equal(local.data.songSnapshot.songId, '456');
    assert.equal((await send('status')).songSnapshot.coverUrl, null);
    local.data.songSnapshot = { songId: '123', signature: '🎵 旧歌 · 歌手', coverUrl: null };
    assert.equal((await send('status')).songSnapshot.coverUrl, coverUrl);
    await send('cover', { songId: '123' });
    assert.equal(requests, 1, '成功封面持久缓存，再次打开不重复查详情');
  } finally {
    release.resolve();
    await Promise.allSettled(pending);
    globalThis.fetch = originalFetch;
  }
});

function monitorFixture(t, time = '09:30') {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const state = {
    now: Date.parse('2026-12-02T14:30:00Z'), account: 163, restricted: false,
    accounts: 0, history: 0, writes: 0,
  };
  Date.now = () => state.now;
  alarms.clear();
  delete session.data.loginChecks;
  notices = 0;
  opened = undefined;
  notifyAllowed = false;
  currentFeishu = { user_id: 'feishu-2', name: '示例二' };
  for (const key of Object.keys(local.data)) delete local.data[key];
  Object.assign(local.data, {
    autoSync: true, syncTime: time, neteaseAccount: { id: '163', name: '原账号' },
    binding: { accountId: 'user_id:feishu-2', accountName: '示例二' },
    extensionUpdates: { auto: false },
  });
  globalThis.fetch = async (url, options) => {
    if (url.includes('/nuser/account/get')) {
      state.accounts++;
      if (!state.account) return Response.json({ code: 301 });
      return Response.json({ code: 200, account: { id: state.account }, profile: { nickname: '示例账号' } });
    }
    if (url.includes('play-record')) {
      state.history++;
      if (state.track) return Response.json({ code: 200, data: { list: [{
        playTime: state.playedAt, data: { name: state.track, ar: [{ name: '示例歌手' }] },
      }] } });
      if (state.restricted) return Response.json({ code: -460, message: '私密数据' });
    }
    if (options?.method === 'PUT') {
      state.writes++;
      state.signature = JSON.parse(options.body).description;
      state.beforeWrite = structuredClone(local.data);
      if (state.response) return Response.json(state.response);
    }
    return originalFetch(url, options);
  };
  t.after(() => {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    notifyAllowed = false;
  });
  return state;
}

const cookieEvent = { cookie: { name: 'MUSIC_U', domain: '.music.163.com' }, cause: 'explicit', removed: false };
async function fireAlarm(name) {
  alarms.delete(name);
  await onAlarm({ name });
}

test('只有设置页能控制检查，关闭提醒时手动查到更新也不会显示角标', async t => {
  monitorFixture(t);
  const base = globalThis.fetch;
  globalThis.fetch = (url, options) => url === releaseUrl ? githubRelease('3.10.0') : base(url, options);
  for (const action of ['updateState', 'checkUpdates', 'autoCheck']) {
    for (const page of ['popup.html', 'other.html']) {
      const sender = { id: chrome.runtime.id, url: chrome.runtime.getURL(page) };
      assert.equal(onMessage({ action, enabled: true }, sender, () => {}), undefined);
    }
  }
  await assert.rejects(send('autoCheck', { enabled: 'false' }), /自动检查/);
  const manual = await send('checkUpdates');
  assert.equal(manual.available, true);
  assert.equal(manual.auto, false);
  assert.equal((await send('status')).updateVersion, '');
  assert.equal(badge, '');
  assert.equal(alarms.has(updateAlarm), false);
  assert.equal((await send('autoCheck', { enabled: true })).latest, '3.10.0');
  assert.equal((await send('status')).updateVersion, '3.10.0');
  assert.equal(badge, '↑');
  assert.equal(badgeColor, '#2563EB');
  assert.equal(alarms.has(updateAlarm), true);
  await send('unbind');
  assert.equal(alarms.has(updateAlarm), true);
  assert.equal(badge, '↑');
  await send('autoCheck', { enabled: false });
  await onInstalled();
  await fireAlarm(updateAlarm);
  assert.equal(badge, '');
  assert.equal(alarms.has(updateAlarm), false);
  assert.equal(notices, 0);
});

test('GitHub 迟迟无响应时启动仍能检查登录，安装与闹钟复用请求并按时重建', { timeout: 2000 }, async t => {
  const state = monitorFixture(t, '19:30');
  delete local.data.extensionUpdates;
  const previous = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  let checks = 0;
  globalThis.fetch = async (url, options) => {
    if (url !== releaseUrl) return previous(url, options);
    checks++;
    started.resolve();
    await release.promise;
    return githubRelease(checks === 1 ? '3.10.0' : '3.10.1');
  };
  try {
    const job = onStartup();
    await started.promise;
    await job;
    assert.equal(state.accounts, 1);
    assert.equal(state.writes, 0);
    assert.equal((await send('status')).updateVersion, '');
    await onInstalled();
    const event = fireAlarm(updateAlarm);
    release.resolve();
    await event;
    assert.equal(checks, 1);
    assert.equal(badge, '↑');
    const due = alarms.get(updateAlarm).when;
    alarms.delete(updateAlarm);
    await onInstalled();
    assert.equal(alarms.get(updateAlarm).when, due);
    assert.equal(checks, 1);
    state.now = due;
    await fireAlarm(updateAlarm);
    assert.equal(checks, 2);
    assert.equal((await send('updateState')).latest, '3.10.1');
    assert.equal(state.accounts, 1);
  } finally {
    release.resolve();
  }
});

test('更新提醒让位于登录、读取和写入异常，恢复后重新显示且不会发系统通知', async t => {
  const state = monitorFixture(t);
  notifyAllowed = true;
  const base = globalThis.fetch;
  globalThis.fetch = (url, options) => url === releaseUrl ? githubRelease('3.10.0') : base(url, options);
  await send('autoCheck', { enabled: true });
  assert.equal(notices, 0);
  assert.equal(badge, '↑');
  state.account = null;
  await fireAlarm('netease-cookie-check');
  await send('checkUpdates');
  assert.equal(badge, '!');
  assert.equal(notices, 1);
  state.account = 163;
  state.restricted = true;
  await assert.rejects(send('preview'), /暂时受限/);
  await send('checkUpdates');
  assert.equal(badge, '…');
  state.restricted = false;
  state.response = {};
  await fireAlarm('daily-signature-sync');
  await send('checkUpdates');
  assert.equal(local.data.lastRun.unconfirmed, true);
  assert.equal(badge, '!');
  state.response = { code: 0 };
  await send('sync', { musicId: '163' });
  assert.equal(badge, '↑');
  assert.equal(notices, 1);
});

test('自动与手动同步等待安装锁，包括飞书写入成功或失败的最终状态保存', { timeout: 2000 }, async t => {
  const state = monitorFixture(t);
  const navigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const started = deferred();
  const release = deferred();
  const calls = [];
  let held = false;
  const locks = {
    async request(name, options, callback) {
      calls.push([name, options.mode]);
      started.resolve();
      await release.promise;
      held = true;
      try { return await callback(); } finally { held = false; }
    },
  };
  const save = local.set;
  const saved = [];
  local.set = async update => {
    if (update.lastSync) saved.push([update.lastSync.status, held]);
    return save(update);
  };
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks } });
  t.after(() => {
    release.resolve();
    local.set = save;
    if (navigator) Object.defineProperty(globalThis, 'navigator', navigator);
    else delete globalThis.navigator;
  });
  const job = onStartup();
  await started.promise;
  assert.equal(state.accounts, 0);
  release.resolve();
  await job;
  await send('sync', { musicId: '163' });
  state.response = { code: 99 };
  await assert.rejects(send('sync', { musicId: '163' }), /更新签名失败/);
  assert.deepEqual(calls, Array(3).fill(['signature-extension-install', 'shared']));
  assert.deepEqual(saved, ['pending', 'updated', 'pending', 'updated', 'pending', 'error'].map(value => [value, true]));
  assert.equal(held, false);
});

test('启动只做过期检查，按六小时和提前十五分钟安排，只查账号不写签名', async t => {
  const state = monitorFixture(t);
  state.now -= 8 * 3600_000;
  await onStartup();
  assert.equal(alarms.get('netease-health').when, state.now + 6 * 3600_000);
  await onStartup();
  assert.equal(state.accounts, 1);
  state.now += 6 * 3600_000;
  await fireAlarm('netease-health');
  assert.equal(alarms.get('netease-health').when, Date.parse('2026-12-02T14:15:00Z'));
  state.now = alarms.get('netease-health').when;
  await fireAlarm('netease-health');
  assert.equal(state.accounts, 3);
  assert.equal(state.history, 0);
  assert.equal(state.writes, 0);
  assert.equal(local.data.lastRun, undefined);
});

test('最近播放受限保留缓存，橙色角标与延迟重试，恢复后清除角标', async t => {
  const state = monitorFixture(t);
  const cached = { signature: '旧歌曲' };
  local.data.songSnapshot = cached;
  state.restricted = true;
  await onStartup();
  assert.equal(local.data.songSnapshot, cached);
  assert.equal(badge, '…');
  assert.equal(local.data.musicLog.at(-1).reason, 'restricted');
  assert.equal(state.writes, 0);
  assert.equal(notices, 0);
  assert.equal(alarms.get('daily-signature-sync').when, state.now + 30 * 60_000);
  state.now += 30 * 60_000;
  state.restricted = false;
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 1);
  assert.equal(badge, '');
});

test('确认掉线只发一次通知，登录后同一账号自动补跑，重叠事件不会重复写入', async t => {
  const state = monitorFixture(t);
  notifyAllowed = true;
  state.account = null;
  await onStartup();
  assert.equal(local.data.musicSourceId, '163');
  assert.equal(local.data.lastRun.waitingForLogin, true);
  assert.equal(badge, '!');
  await assert.rejects(send('preview'), /登录网易云网页版/);
  assert.equal(notices, 1);
  await onCookie({ ...cookieEvent, cause: 'overwrite', removed: true });
  await onCookie({ ...cookieEvent, cookie: { name: 'MUSIC_U', domain: 'other.example' } });
  assert.equal(alarms.has('netease-cookie-check'), false);
  state.account = 163;
  await onCookie(cookieEvent);
  assert.equal(alarms.get('netease-cookie-check').delayInMinutes, 0.5);
  await onNotification('netease-login');
  assert.equal(opened, 'https://music.163.com/#/');
  state.now += 30_000;
  await Promise.all([fireAlarm('netease-cookie-check'), onStartup(), fireAlarm('daily-signature-sync')]);
  assert.equal(state.writes, 1);
  assert.equal(local.data.lastRun.status, 'updated');
  assert.equal(badge, '');
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 1);
});

test('切换网易云账号后不会补跑，切回原账号还需核对飞书身份', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  assert.equal(notices, 0);
  state.account = 456;
  await fireAlarm('netease-cookie-check');
  assert.equal(local.data.musicHealth.state, 'changed');
  assert.equal(state.history, 0);
  assert.equal(local.data.musicSourceId, '163');
  assert.equal(state.writes, 0);
  assert.equal(local.data.songSnapshot, undefined);
  state.account = 163;
  currentFeishu = { user_id: 'feishu-3', name: '另一账号' };
  await fireAlarm('netease-cookie-check');
  assert.match(local.data.lastRun.message, /飞书账号.*不同/);
  assert.equal(state.writes, 0);
});

test('关闭每日同步清理监测，过期事件、Cookie 和次日登录都不能补写昨日任务', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  state.now += 16 * 3600_000;
  state.account = 163;
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 0);
  await send('schedule', { enabled: false, time: '09:30' });
  await onCookie(cookieEvent);
  assert.equal(alarms.size, 0);
  const accounts = state.accounts;
  await fireAlarm('netease-health');
  await fireAlarm('netease-cookie-check');
  assert.equal(state.accounts, accounts);
  assert.equal(local.data.musicSourceId, undefined);
  assert.equal(badge, '');
});

test('本地诊断只留最近二十条固定字段，不含接口消息、身份、歌曲或 Cookie', async t => {
  const state = monitorFixture(t);
  state.restricted = true;
  for (let i = 0; i < 21; i++) {
    state.now++;
    await assert.rejects(send('preview'), /暂时受限/);
  }
  assert.equal(local.data.musicLog.length, 20);
  assert.deepEqual(local.data.musicLog, Array.from({ length: 20 }, (_, i) =>
    ({ at: state.now - 19 + i, source: 'preview', reason: 'restricted' })));
  await send('unbind');
  assert.equal(local.data.musicLog, undefined);
});

test('登录有效时忽略凭据轮换，过期事件合并，未到时间不会提前写入', async t => {
  const state = monitorFixture(t, '19:30');
  await onStartup();
  await onCookie(cookieEvent);
  assert.equal(alarms.has('netease-cookie-check'), false);
  await onCookie({ ...cookieEvent, removed: true, cause: 'expired' });
  const alarm = alarms.get('netease-cookie-check');
  assert.ok(alarm);
  await onCookie({ ...cookieEvent, removed: true, cause: 'expired' });
  assert.equal(alarms.get('netease-cookie-check'), alarm);
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 0);
});

test('手动尝试失败不覆盖待恢复的自动任务，关掉同步后不会恢复旧任务', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  const pending = local.data.lastRun;
  await assert.rejects(send('sync', { musicId: '163' }), /先刷新网易云/);
  assert.equal(local.data.lastRun, pending);
  await send('schedule', { enabled: false, time: '09:30' });
  state.account = 456;
  await send('preview');
  await send('schedule', { enabled: true, musicId: '456', time: '09:30' });
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 0);
  assert.equal(local.data.musicSourceId, '456');
});

test('打开登录页后没有收到 Cookie 事件也能恢复，持续未登录时复查次数有限', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  await send('neteaseLogin');
  for (const delay of [0.5, 1.5, 3]) {
    assert.equal(alarms.get('netease-cookie-check').delayInMinutes, delay);
    state.now += delay * 60_000;
    await fireAlarm('netease-cookie-check');
  }
  assert.equal(alarms.has('netease-cookie-check'), false);
  assert.equal(state.writes, 0);
  await send('neteaseLogin');
  state.account = 163;
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 1);
  assert.equal(alarms.has('netease-cookie-check'), false);
});

test('关闭定时后手动同步仍核对预览账号，换号时不会读取新账号的历史或写入', async t => {
  const state = monitorFixture(t);
  await send('schedule', { enabled: false, time: '09:30' });
  const { account } = await send('preview');
  state.account = 456;
  await assert.rejects(send('sync', { musicId: account.id, automatic: true }), /账号已切换.*未写入/);
  assert.equal(state.history, 1);
  assert.equal(state.writes, 0);
  assert.equal(local.data.songSnapshot, undefined);
  const next = await send('preview');
  await assert.rejects(send('sync', { musicId: account.id }), /刷新网易云/);
  await send('sync', { musicId: next.account.id });
  assert.equal(state.writes, 1);
});

test('未核对来源或收到过期弹窗消息时拒绝写入和启用定时', async t => {
  const state = monitorFixture(t);
  await send('schedule', { enabled: false, time: '09:30' });
  await assert.rejects(send('sync'), /刷新网易云/);
  await assert.rejects(send('schedule', { enabled: true, time: '09:30', musicId: '163' }), /刷新网易云/);
  await send('preview');
  await assert.rejects(send('schedule', { enabled: true, time: '09:30', musicId: '456' }), /刷新网易云/);
  await assert.rejects(send('sync', { automatic: true }), /刷新网易云/);
  assert.equal(local.data.autoSync, false);
  assert.equal(alarms.has('daily-signature-sync'), false);
  assert.equal(state.writes, 0);
});

test('旧版每日任务没有可迁移的网易云账号时不会认领后来登录的账号', async t => {
  const state = monitorFixture(t);
  delete local.data.neteaseAccount;
  await onStartup();
  state.account = 456;
  await fireAlarm('netease-cookie-check');
  assert.equal(local.data.musicSourceId, undefined);
  assert.equal(state.writes, 0);
  assert.equal(state.history, 0);
});

test('飞书明确拒绝不会缓存成功，后台失败角标在音乐预览后保留，成功后清除', async t => {
  const state = monitorFixture(t);
  state.response = { success: false, error: 'private error' };
  await onStartup();
  assert.equal(local.data.binding.lastSyncedSignature, undefined);
  assert.equal(local.data.lastRun.status, 'error');
  assert.equal(JSON.stringify(local.data).includes('private error'), false);
  assert.deepEqual(local.data.lastSync, { status: 'error', at: state.now, automatic: true, reason: 'feishu' });
  assert.equal(badge, '!');
  await send('preview');
  assert.equal(badge, '!');
  assert.equal(notices, 0);
  state.response = { BaseResp: { StatusCode: '0' } };
  state.now += 30 * 60_000;
  await fireAlarm('daily-signature-sync');
  assert.equal(local.data.lastSync.status, 'updated');
  assert.equal(badge, '');
  assert.equal(state.writes, 2);
});

test('飞书未明确确认时保留未知结果，当天不盲目重试', async t => {
  const state = monitorFixture(t);
  state.response = {};
  await onStartup();
  assert.equal(local.data.binding.lastSyncedSignature, undefined);
  assert.equal(local.data.lastRun.unconfirmed, true);
  assert.equal(local.data.lastSync.reason, 'unconfirmed');
  assert.equal(alarms.get('daily-signature-sync').when, nextSyncTime('09:30'));
  assert.equal(badge, '!');
  state.now += 31 * 60_000;
  await onStartup();
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 1);
  state.response = { code: 0 };
  await send('sync', { musicId: '163' });
  assert.equal(state.writes, 2);
  assert.equal(badge, '');
});

test('登录复查先遇到其他账号仍继续有限复查，只有原账号可以恢复', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  await send('neteaseLogin');
  state.account = 456;
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 0);
  assert.equal(alarms.get('netease-cookie-check').delayInMinutes, 1.5);
  state.account = 163;
  await fireAlarm('netease-cookie-check');
  assert.equal(state.writes, 1);
  assert.equal(alarms.has('netease-cookie-check'), false);
});

test('同一签名手动可以重写，次日自动任务仍会跳过', async t => {
  const state = monitorFixture(t);
  await send('preview');
  for (let index = 0; index < 2; index++) {
    assert.equal((await send('sync', { musicId: '163' })).status, 'updated');
  }
  state.now += 24 * 60 * 60_000;
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 2);
  assert.equal(local.data.lastSync.status, 'unchanged');
});

test('解绑清除本机账号、歌曲、结果和检查记录，晚到的封面也不能写回', async t => {
  const state = monitorFixture(t);
  await send('check');
  await onStartup();
  const started = deferred();
  const release = deferred();
  const previous = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (!url.includes('/api/song/detail/')) return previous(url, options);
    started.resolve();
    await release.promise;
    return Response.json({ code: 200, songs: [{ id: 123, al: { picUrl: 'https://p2.music.126.net/x.jpg' } }] });
  };
  const request = send('cover', { songId: '123' });
  await started.promise;
  await send('unbind');
  release.resolve();
  await request;
  assert.equal(state.writes, 1);
  assert.deepEqual(local.data, { syncTime: '09:30', extensionUpdates: { auto: false } });
  assert.deepEqual(session.data, {});
  assert.equal(alarms.size, 0);
});

test('延迟的预检与每日闹钟同时到达时只查一次网易云', async t => {
  const state = monitorFixture(t);
  alarms.set('daily-signature-sync', { when: state.now });
  await fireAlarm('netease-health');
  assert.equal(state.writes, 0);
  await fireAlarm('daily-signature-sync');
  assert.equal(state.accounts, 1);
  assert.equal(state.writes, 1);
});

test('手动失败后当日再启用定时，不会在半小时后意外重试或启动补跑', async t => {
  const state = monitorFixture(t);
  await send('schedule', { enabled: false, time: '09:30' });
  await send('preview');
  state.response = { code: 99 };
  await assert.rejects(send('sync', { musicId: '163' }), /更新签名失败/);
  assert.equal(local.data.lastRun, undefined);
  assert.equal(local.data.lastSync.automatic, false);
  await send('schedule', { enabled: true, musicId: '163', time: '09:30' });
  assert.equal(alarms.get('daily-signature-sync').when, nextSyncTime('09:30'));
  state.response = { code: 0 };
  state.now += 31 * 60_000;
  await onStartup();
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 1);
});

test('手动写入结果不明时也会取消旧的定时重试', async t => {
  const state = monitorFixture(t);
  state.response = { code: 99 };
  await onStartup();
  assert.equal(local.data.lastRun.retries, 1);
  state.response = {};
  await assert.rejects(send('sync', { musicId: '163' }), /核对签名/);
  assert.equal(alarms.get('daily-signature-sync').when, nextSyncTime('09:30'));
  state.now += 31 * 60_000;
  await onStartup();
  assert.equal(state.writes, 2);
});

test('明天的闹钟不会一直推迟今天已到期的账号检查', async t => {
  const state = monitorFixture(t);
  alarms.set('daily-signature-sync', { scheduledTime: nextSyncTime('09:30') });
  await fireAlarm('netease-health');
  assert.equal(state.accounts, 1);
  assert.equal(state.writes, 0);
  assert.ok(alarms.get('netease-health').when > state.now + 30_000);
});

async function configure(fields) {
  const { preferences, revision } = await send('preferences');
  return send('savePreferences', { preferences: { ...preferences, ...fields }, revision });
}

test('网易云预览和飞书核对同时未返回时，设置仍能保存，旧设置不能覆盖新值', { timeout: 2000 }, async t => {
  const state = monitorFixture(t);
  const before = await send('preferences');
  const music = delayOneFetch('/nuser/account/get');
  const feishu = delayOneFetch('/accounts/web/user');
  const preview = send('preview');
  const check = send('check');
  try {
    await Promise.all([music.started, feishu.started]);
    const save = configure({ weekdaysOnly: true, template: '{title}' });
    await setImmediate();
    assert.equal(local.data.preferences?.weekdaysOnly, true);
    const saved = await save;
    await assert.rejects(send('savePreferences', before), /已变更/);
    assert.deepEqual(await send('preferences'), saved);
  } finally {
    music.resume();
    feishu.resume();
    await Promise.allSettled([preview, check]);
  }
  assert.equal((await preview).signature, '测试歌曲');
  assert.equal((await check).id, local.data.binding.accountId);
  assert.equal(local.data.preferences.weekdaysOnly, true);
  assert.equal(state.writes, 0);
});

test('暂停无需等待预览，迟到的掉线结果不会重启监控或发出通知', { timeout: 2000 }, async t => {
  const state = monitorFixture(t, '10:00');
  state.account = null;
  notifyAllowed = true;
  const request = delayOneFetch('/nuser/account/get');
  const preview = send('preview');
  try {
    await request.started;
    const pause = send('pause', { days: 1 });
    await setImmediate();
    assert.ok(local.data.pausedUntil > state.now);
    assert.equal((await pause).pausedUntil, local.data.pausedUntil);
  } finally {
    request.resume();
    await assert.rejects(preview, /登录网易云网页版/);
  }
  await setImmediate();
  assert.equal(local.data.musicSourceId, '163');
  assert.equal(local.data.musicHealth, undefined);
  assert.equal(alarms.has('netease-cookie-check'), false);
  assert.ok(alarms.get('netease-health').when >= local.data.pausedUntil);
  assert.equal(notices, 0);
  assert.equal(state.writes, 0);
});

test('设置保存仍会排在正在执行的签名写入之后', { timeout: 2000 }, async t => {
  const state = monitorFixture(t);
  const request = delayOneFetch('/accounts/web/user');
  const job = onStartup();
  await request.started;
  const save = configure({ template: '{title}' });
  try {
    await setImmediate();
    assert.equal(local.data.preferences, undefined);
  } finally {
    request.resume();
    await Promise.all([job, save]);
  }
  assert.equal(state.signature, '🎵 测试歌曲 · 测试歌手');
  assert.equal((await send('preferences')).preferences.template, '{title}');
});

test('工作日与调休保存后可再次读取，弹窗改时间、关停重启和切回每天均保留其他设置', async t => {
  const state = monitorFixture(t);
  state.now = Date.parse('2026-12-04T23:00Z'); // Friday evening in New York.
  await send('preview');
  const before = await send('preferences');
  const working = await configure({
    weekdaysOnly: true, times: ['09:30', '17:30'], skipDates: ['2026-12-07'], workDates: ['2026-12-06'],
    maxAgeHours: 72, template: '{title}',
  });
  assert.equal(working.nextAt, Date.parse('2026-12-06T14:30Z'));
  assert.equal((await send('preferences')).preferences.weekdaysOnly, true);
  await send('schedule', { enabled: true, time: '10:15', musicId: '163' });
  const expected = { ...working.preferences, times: ['10:15', '17:30'] };
  const disabled = await send('schedule', { enabled: false, time: '09:30', revision: before.revision });
  assert.equal(disabled.autoSync, false);
  await onStartup();
  assert.deepEqual((await send('preferences')).preferences, expected);
  const enabled = await send('schedule', { enabled: true, time: '10:15', musicId: '163' });
  assert.deepEqual(enabled.preferences, expected);
  assert.equal(enabled.nextAt, Date.parse('2026-12-06T15:15Z'));
  await configure({ weekdaysOnly: false });
  await onStartup();
  const daily = await send('preferences');
  assert.deepEqual(daily.preferences, { ...expected, weekdaysOnly: false });
  assert.equal(daily.nextAt, Date.parse('2026-12-05T15:15Z'));
  assert.equal(alarms.get('daily-signature-sync').when, daily.nextAt);
  assert.equal(state.writes, 0);
});

test('选项页和弹窗仅能发起各自的操作，旧标签页无法改写新设置或新绑定', async t => {
  const state = monitorFixture(t);
  for (const [page, action] of [['options.html', 'sync'], ['popup.html', 'pause'], ['other.html', 'savePreferences']]) {
    assert.equal(onMessage({ action }, { id: chrome.runtime.id, url: chrome.runtime.getURL(page) }, () => {}), undefined);
  }
  await send('preview');
  const before = await send('preferences');
  const saved = await configure({ times: ['09:30', '18:10'] });
  await assert.rejects(send('savePreferences', before), /已变更/);
  await assert.rejects(send('sync', { revision: before.revision, musicId: '163' }), /已变更/);
  await assert.rejects(send('pause', { days: 1, revision: before.revision }), /已变更/);
  await assert.rejects(send('schedule', { enabled: true, musicId: '163', time: '18:10' }), /已在同步设置/);
  assert.deepEqual(await send('preferences'), saved);
  const previous = local.data.binding.accountId;
  local.data.binding = { accountId: 'user_id:another' };
  for (const action of ['sync', 'unbind', 'schedule']) {
    await assert.rejects(send(action, { bindingId: previous, musicId: '163', enabled: false, time: '09:30' }), /绑定已变化/);
  }
  assert.equal(state.writes, 0);
});

test('主时刻与附加时刻共存，改到过去的时段不补写，失败时恢复完整计划', async t => {
  const state = monitorFixture(t, '17:00');
  await send('preview');
  await configure({ times: ['17:00', '15:00'], weekdaysOnly: true });
  await send('schedule', { enabled: true, time: '08:00', musicId: '163' });
  const plan = await send('preferences');
  assert.deepEqual(plan.preferences.times, ['08:00', '15:00']);
  assert.equal(plan.nextAt, Date.parse('2026-12-02T20:00Z'));
  await onStartup();
  assert.equal(state.writes, 0);
  failNextAlarm = true;
  await assert.rejects(configure({ times: ['14:00'], maxAgeHours: 72, template: '{artist}' }), /闹钟/);
  assert.deepEqual(await send('preferences'), plan);
  assert.equal(alarms.get('daily-signature-sync').when, plan.nextAt);
});

test('跳过非工作日、节假日及其意外唤醒，调休周末恢复且保持来源账号', async t => {
  const state = monitorFixture(t);
  state.now = Date.parse('2026-12-04T22:00Z');
  const plan = await configure({ weekdaysOnly: true, workDates: ['2026-12-06'], skipDates: ['2026-12-07'] });
  assert.equal(plan.nextAt, Date.parse('2026-12-06T14:30Z'));
  state.now = Date.parse('2026-12-05T15:00Z');
  await onStartup();
  for (const name of ['daily-signature-sync', 'netease-health', 'netease-cookie-check']) await fireAlarm(name);
  await onCookie(cookieEvent);
  assert.equal(state.accounts, 0);
  assert.equal(alarms.has('netease-cookie-check'), false);
  assert.equal(local.data.musicSourceId, '163');
  state.now = plan.nextAt;
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 1);
  assert.equal(alarms.get('daily-signature-sync').when, Date.parse('2026-12-08T14:30Z'));
});

test('一天暂停结束不补过期时段，保留账号、附加时间并自动执行下一次', async t => {
  const state = monitorFixture(t);
  state.now += 600_000;
  await configure({ times: ['09:30', '12:00'] });
  const pause = await send('pause', { days: 1 });
  assert.equal(pause.pausedUntil, Date.parse('2026-12-03T14:40Z'));
  assert.equal(pause.nextAt, Date.parse('2026-12-03T17:00Z'));
  state.now += 3 * 3600_000;
  await onStartup();
  await fireAlarm('daily-signature-sync');
  await onCookie(cookieEvent);
  assert.equal(state.accounts, 0);
  assert.equal(state.writes, 0);
  assert.equal(local.data.musicSourceId, '163');
  state.now = pause.pausedUntil + 1;
  await onStartup();
  assert.equal(state.writes, 0);
  state.now = pause.nextAt;
  await onStartup();
  assert.equal(state.writes, 1);
  const paused = await send('pause', { days: 7 });
  const resumed = await send('pause', { days: 0 });
  assert.ok(resumed.nextAt < paused.nextAt);
  assert.equal(resumed.pausedUntil, 0);
  await onStartup();
  assert.equal(state.writes, 1);
});

test('多个时段独立重试，跨时段只处理最新歌曲且自动去重', async t => {
  const state = monitorFixture(t);
  state.now -= 60_000;
  const plan = await configure({ times: ['09:30', '09:40', '09:50', '10:00', '11:00'] });
  state.now = plan.nextAt;
  state.response = { code: 99 };
  await fireAlarm('daily-signature-sync');
  assert.equal(alarms.get('daily-signature-sync').when, state.now + 600_000);
  state.now += 600_000;
  await fireAlarm('daily-signature-sync');
  assert.equal(local.data.lastRun.retries, 1);
  state.response = { code: 0 };
  state.now += 25 * 60_000;
  await Promise.all([onStartup(), fireAlarm('daily-signature-sync')]);
  assert.equal(state.writes, 3);
  assert.equal(local.data.lastRun.slotAt, Date.parse('2026-12-02T15:00Z'));
  state.now = Date.parse('2026-12-02T16:00Z');
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 3);
  assert.equal(local.data.lastSync.status, 'unchanged');
});

test('播放过期或时间未知时只跳过自动任务，手动可按新模板提交，预览和最终签名一致', async t => {
  const state = monitorFixture(t);
  state.now -= 60_000;
  state.track = '新歌';
  state.playedAt = state.now - 24 * 3600_000;
  const plan = await configure({ times: ['09:30', '10:30', '11:30'], maxAgeHours: 24, template: '🎧 {artist} / {title}' });
  state.now = plan.nextAt;
  await onStartup();
  assert.equal(local.data.lastSync.status, 'expired');
  assert.equal(state.writes, 0);
  const preview = await send('preview');
  assert.equal(preview.age, 'expired');
  await send('sync', { musicId: preview.account.id });
  assert.equal(state.signature, '🎧 示例歌手 / 新歌');
  assert.equal(state.signature, preview.signature);
  state.now += 3600_000;
  state.playedAt = undefined;
  await fireAlarm('daily-signature-sync');
  assert.equal(local.data.lastSync.status, 'unknown-time');
  assert.equal(state.writes, 1);
  state.now += 3600_000;
  state.playedAt = Math.floor(state.now / 1000);
  state.track = '另一首歌';
  await fireAlarm('daily-signature-sync');
  assert.equal(state.signature, '🎧 示例歌手 / 另一首歌');
  assert.equal(state.writes, 2);
});

test('暂停取消待恢复任务，重新登录或立即恢复不会触发旧任务', async t => {
  const state = monitorFixture(t);
  state.account = null;
  await onStartup();
  assert.equal(local.data.lastRun.waitingForLogin, true);
  await send('pause', { days: 3 });
  state.account = 163;
  await fireAlarm('netease-cookie-check');
  await send('pause', { days: 0 });
  await onStartup();
  assert.equal(state.writes, 0);
  assert.equal(local.data.musicSourceId, '163');
});

test('模拟在 PUT 已发出、响应入库前崩溃，重启不会重复提交本时段', async t => {
  const state = monitorFixture(t);
  await onStartup();
  assert.equal(state.beforeWrite.lastRun.unconfirmed, true);
  Object.assign(local.data, state.beforeWrite);
  state.now += 31 * 60_000;
  await onStartup();
  await fireAlarm('daily-signature-sync');
  assert.equal(state.writes, 1);
});

function delayOneFetch(target) {
  const base = globalThis.fetch;
  const started = deferred();
  const release = deferred();
  globalThis.fetch = async (url, options) => {
    if (url.includes(target)) {
      started.resolve();
      await release.promise;
    }
    return base(url, options);
  };
  return { started: started.promise, resume: release.resolve };
}

for (const action of ['pause', 'schedule', 'unbind']) {
  test('在途自动任务收到 ' + action + ' 后，尚未发出的 PUT 会被取消', { timeout: 2000 }, async t => {
    const state = monitorFixture(t);
    const request = delayOneFetch('/accounts/web/user');
    const job = onStartup();
    await request.started;
    const view = await send('preferences');
    assert.equal(view.autoSync, true);
    const stop = send(action, { enabled: false, time: '09:30', days: 1 });
    request.resume();
    await Promise.all([job, stop]);
    assert.equal(state.writes, 0);
    await onStartup();
    assert.equal(state.writes, 0);
  });
}

test('旧任务读取时越过下个时段，丢弃旧结果并且只补一次最新时段', { timeout: 2000 }, async t => {
  const state = monitorFixture(t);
  state.now -= 60_000;
  await configure({ times: ['09:30', '09:31'] });
  state.now += 119_000;
  const request = delayOneFetch('play-record');
  const job = fireAlarm('daily-signature-sync');
  await request.started;
  state.now += 3_000;
  request.resume();
  await job;
  assert.equal(state.writes, 0);
  assert.equal(alarms.get('daily-signature-sync').when, state.now + 30_000);
  state.now += 10_000;
  await send('status');
  await setImmediate();
  assert.equal(alarms.get('daily-signature-sync').when, state.now + 20_000);
  state.now += 20_000;
  await fireAlarm('daily-signature-sync');
  await onStartup();
  assert.equal(state.writes, 1);
});

test('延迟的封面返回后不能恢复已登出账号的歌曲记录', async t => {
  const state = monitorFixture(t);
  const base = globalThis.fetch;
  globalThis.fetch = async (url, options) => url.includes('/api/song/detail/')
    ? Response.json({ code: 200, songs: [{ id: 123, al: { picUrl: 'https://p2.music.126.net/x.jpg' } }] })
    : base(url, options);
  const request = delayOneFetch('/api/song/detail/');
  const cover = send('cover', { songId: '123' });
  await request.started;
  state.account = null;
  await assert.rejects(send('preview'), /登录网易云网页版/);
  request.resume();
  await cover;
  assert.equal(local.data.artwork, undefined);
});

test('临时规则清理异常不会吞掉成功回执或让同一时段重复写入', async t => {
  const state = monitorFixture(t);
  const rules = chrome.declarativeNetRequest;
  const original = rules.updateSessionRules;
  let failed = false;
  rules.updateSessionRules = async args => {
    if (args.removeRuleIds?.includes(1) && state.writes > 0 && !failed) {
      failed = true;
      throw new Error('模拟清理失败');
    }
  };
  t.after(() => { rules.updateSessionRules = original; });
  await onStartup();
  assert.ok(failed);
  assert.equal(local.data.lastSync.status, 'updated');
  state.now += 31 * 60_000;
  await onStartup();
  assert.equal(state.writes, 1);
});

test('成功响应后存储出错会保留未确认状态，避免再次提交', async t => {
  const state = monitorFixture(t);
  const original = local.set;
  local.set = async values => {
    if (values.lastSync?.status === 'updated') throw new Error('存储临时不可用');
    return original(values);
  };
  t.after(() => { local.set = original; });
  await onStartup();
  assert.equal(local.data.lastRun.unconfirmed, true);
  state.now += 31 * 60_000;
  await onStartup();
  assert.equal(state.writes, 1);
});
