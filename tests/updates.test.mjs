// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import {
  checkUpdates, fetchRelease, getUpdateState, newer, scheduleUpdates, setAutoCheck, updateAlarm,
} from '../chrome/updates.mjs';

const day = 24 * 3600_000;
const asset = {
  name: 'netease-feishu-signature.zip', state: 'uploaded', id: 123, size: 123456,
  digest: 'sha256:' + 'AB'.repeat(32), browser_download_url: 'https://untrusted.invalid/path',
};
const release = { tag_name: 'v3.10.0', draft: false, prerelease: false, assets: [asset] };

function fixture(t) {
  const original = { chrome: globalThis.chrome, fetch: globalThis.fetch, now: Date.now };
  const data = { binding: { accountId: 'offline-user' }, lastRun: { at: 1 }, settingsRevision: 2 };
  const alarms = new Map([['daily-signature-sync', { scheduledTime: 123 }]]);
  const state = {
    data, alarms, version: '3.9.8', now: Date.parse('2026-12-26T09:00Z'),
    calls: [], respond: () => Response.json(release),
  };
  Date.now = () => state.now;
  globalThis.chrome = {
    runtime: { getManifest: () => ({ version: state.version }) },
    storage: { local: {
      async get(key) { assert.equal(key, 'extensionUpdates'); return { [key]: structuredClone(data[key]) }; },
      async set(update) {
        assert.deepEqual(Object.keys(update), ['extensionUpdates']);
        Object.assign(data, structuredClone(update));
      },
    } },
    alarms: {
      async get(name) { return alarms.get(name); },
      async create(name, { when }) { assert.equal(name, updateAlarm); alarms.set(name, { scheduledTime: when }); },
      async clear(name) { assert.equal(name, updateAlarm); alarms.delete(name); },
    },
  };
  globalThis.fetch = async (url, options) => {
    state.calls.push({ url, options });
    return state.respond();
  };
  t.after(() => {
    Date.now = original.now;
    globalThis.fetch = original.fetch;
    globalThis.chrome = original.chrome;
  });
  return state;
}

test('只匿名请求固定仓库，下载地址由有效数字标签生成，不使用服务器提供的任意链接', async t => {
  const state = fixture(t);
  assert.deepEqual(await fetchRelease(), {
    version: '3.10.0', assetId: 123, digest: 'ab'.repeat(32), size: 123456,
    url: 'https://github.com/IceyOrange/netease-feishu-signature/releases/download/v3.10.0/netease-feishu-signature.zip',
  });
  const [{ url, options }] = state.calls;
  assert.equal(url, 'https://api.github.com/repos/IceyOrange/netease-feishu-signature/releases/latest');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(state.data.extensionUpdates, undefined);
  state.respond = () => Response.json({ ...release, tag_name: '4.0.0', assets: [
    { ...asset, id: '123', size: -1, digest: 'sha256:123' },
  ] });
  const item = await fetchRelease();
  assert.equal(item.assetId, 0);
  assert.equal(item.size, 0);
  assert.equal(item.digest, '');
  assert.match(item.url, /download\/4\.0\.0\//);
});

test('拒绝草稿、预发布、非法标签、未上传或缺少固定名称安装包的版本', async t => {
  const state = fixture(t);
  for (const fields of [
    { draft: true }, { prerelease: true }, { draft: undefined }, { prerelease: undefined },
    { tag_name: 'v4.1.0-beta.2' }, { tag_name: 'v1.0.0/other' }, { tag_name: '3.09.8' },
    { tag_name: '65536.1.0' }, { tag_name: 'v3.0' }, { tag_name: null },
    { assets: [] }, { assets: [{ name: 'other.zip' }] }, { assets: [{ ...asset, state: 'open' }] },
  ]) {
    state.respond = () => Response.json({ ...release, ...fields });
    await assert.rejects(fetchRelease(), /正式版安装包/);
  }
});

test('版本按数字比较，升级后自动清除可用提示，读状态不会请求网络', async t => {
  const state = fixture(t);
  assert.equal(newer('3.10.0', '3.9.8'), true);
  assert.equal(newer('3.10.0-beta', '3.9.8'), false);
  assert.equal(newer('3.10.0', 'invalid'), false);
  assert.deepEqual(await getUpdateState(), {
    current: '3.9.8', latest: '', available: false, auto: true, checkedAt: 0, error: '',
  });
  assert.equal(state.calls.length, 0);
  const result = await checkUpdates();
  assert.equal(result.available, true);
  assert.equal(result.latest, '3.10.0');
  for (const version of ['3.10.0', '3.10.1', '4.0.0']) {
    state.version = version;
    assert.equal((await getUpdateState()).available, false);
  }
  assert.equal(state.calls.length, 1);
  assert.equal(JSON.stringify(state.data.extensionUpdates).includes('untrusted'), false);
});

test('自动检查默认每天一次，唤醒或闹钟丢失时不推迟检查，也不影响签名定时', async t => {
  const state = fixture(t);
  const first = await scheduleUpdates();
  const due = state.now + day;
  assert.equal(first.checkedAt, state.now);
  assert.equal(state.alarms.get(updateAlarm).scheduledTime, due);
  state.alarms.delete(updateAlarm);
  state.now += 60_000;
  await scheduleUpdates();
  assert.equal(state.alarms.get(updateAlarm).scheduledTime, due);
  assert.equal(state.calls.length, 1);
  state.now = due;
  await scheduleUpdates();
  assert.equal(state.calls.length, 2);
  assert.equal(state.alarms.get(updateAlarm).scheduledTime, due + day);
  assert.deepEqual(state.alarms.get('daily-signature-sync'), { scheduledTime: 123 });
});

test('网络失败、限流和异常响应保留上次有效结果，不记录响应正文，按较短间隔重试', async t => {
  const state = fixture(t);
  const first = await scheduleUpdates();
  for (const fail of [
    () => { throw new Error('private'); },
    () => new Response('private', { status: 429 }),
    () => new Response('private', { status: 503 }),
    () => new Response('private'),
    () => Response.json({ tag_name: 'private' }),
  ]) {
    state.now = state.alarms.get(updateAlarm).scheduledTime;
    state.respond = fail;
    const result = await scheduleUpdates();
    assert.equal(result.latest, first.latest);
    assert.equal(result.checkedAt, first.checkedAt);
    assert.equal(result.available, true);
    assert.ok(result.error);
    assert.doesNotMatch(JSON.stringify(state.data), /private/);
    assert.equal(state.alarms.get(updateAlarm).scheduledTime, state.now + 3 * 3600_000);
    const calls = state.calls.length;
    await scheduleUpdates();
    assert.equal(state.calls.length, calls);
  }
  state.respond = () => Response.json(release);
  assert.equal((await checkUpdates()).error, '');
  assert.equal(state.alarms.get(updateAlarm).scheduledTime, state.now + day);
});

test('手动、自动、重复事件合并在途请求，禁用自动检查后仅接受手动触发', async t => {
  const state = fixture(t);
  let resolve;
  state.respond = () => new Promise(done => { resolve = done; });
  const checks = [scheduleUpdates(), checkUpdates(), scheduleUpdates()];
  await setImmediate();
  assert.equal(state.calls.length, 1);
  assert.equal((await setAutoCheck(false)).auto, false);
  resolve(Response.json(release));
  for (const result of await Promise.all(checks)) assert.equal(result.auto, false);
  assert.equal((await getUpdateState()).latest, '');
  await scheduleUpdates();
  assert.equal(state.calls.length, 1);
  state.respond = () => Response.json(release);
  const manual = await checkUpdates();
  assert.equal(manual.auto, false);
  assert.equal(manual.available, true);
  assert.equal(state.alarms.has(updateAlarm), false);
  await setAutoCheck(true);
  assert.equal(state.alarms.get(updateAlarm).scheduledTime, state.now + day);
  await assert.rejects(setAutoCheck('false'), /自动检查/);
});
