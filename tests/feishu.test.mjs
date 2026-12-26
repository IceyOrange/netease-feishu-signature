// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFeishu } from '../chrome/feishu.mjs';

let responseBody = { code: 0 };
let responseStatus = 200;
let networkFailure = false;
const rules = [];
let request;
globalThis.chrome = {
  runtime: { id: 'test-extension' },
  cookies: { async get() { return { value: 'test-session' }; } },
  declarativeNetRequest: { async updateSessionRules(rule) { rules.push(rule); } },
};
globalThis.fetch = async (url, options) => {
  request = { url, ...options };
  if (networkFailure) throw new Error('test-network');
  return Response.json(responseBody, { status: responseStatus });
};

test('签名写入保留原来的PUT请求、请求体与临时规则清理', async () => {
  assert.deepEqual(await writeFeishu('🎵 歌名 · 歌手'), { status: 'submitted' });
  assert.equal(request.method, 'PUT');
  assert.deepEqual(JSON.parse(request.body), { description: '🎵 歌名 · 歌手', descriptionType: 0 });
  assert.deepEqual(rules.at(-2).addRules[0].condition.requestMethods, ['put']);
  assert.deepEqual(rules.at(-1), { removeRuleIds: [1] });
});

test('HTTP、飞书与网络失败都保留错误并清理规则', async () => {
  try {
    responseStatus = 403;
    responseBody = { code: 403 };
    await assert.rejects(writeFeishu('test'), { message: '飞书更新签名失败。请刷新飞书账号，核对签名后再试。' });
    responseStatus = 200;
    responseBody = { code: 99 };
    await assert.rejects(writeFeishu('test'), /更新签名失败/);
    networkFailure = true;
    await assert.rejects(writeFeishu('test'), /无法连接/);
    assert.deepEqual(rules.at(-1), { removeRuleIds: [1] });
  } finally {
    responseStatus = 200;
    networkFailure = false;
  }
});

test('写入要求明确且一致的成功码，无效、否定和冲突响应均不能确认成功', async () => {
  for (responseBody of [{ code: 0 }, { code: '0' }, { BaseResp: { StatusCode: 0 } }]) {
    assert.equal((await writeFeishu('test')).status, 'submitted');
  }
  for (responseBody of [null, {}, [], true, 0, 'ok', { success: true }, { code: false },
    { code: null }, { BaseResp: {} }, { code: 0, BaseResp: {} }]) {
    await assert.rejects(writeFeishu('test'), { code: 'FEISHU_UNCONFIRMED' });
  }
  for (responseBody of [{ success: false }, { ok: false }, { error: 'no' }, { code: 0, success: false },
    { code: 0, data: { success: false } }, { code: 0, BaseResp: { StatusCode: 12 } }]) {
    await assert.rejects(writeFeishu('test'), /更新签名失败/);
  }
  assert.deepEqual(rules.at(-1), { removeRuleIds: [1] });
});

test('非 JSON 响应保留未知状态，不泄漏响应内容', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => new Response('<html>private</html>');
  await assert.rejects(writeFeishu('test'), { code: 'FEISHU_UNCONFIRMED' });
  assert.deepEqual(rules.at(-1), { removeRuleIds: [1] });
});

test('核对账号时飞书会话切换不会发出写入请求', async t => {
  const { prepareFeishuWrite } = await import('../chrome/feishu.mjs');
  const get = chrome.cookies.get;
  t.after(() => { chrome.cookies.get = get; });
  responseBody = { code: 0, data: { user: { user_id: '1', name: '示例' } } };
  const { submit } = await prepareFeishuWrite();
  chrome.cookies.get = async () => ({ value: 'other-test-session' });
  await assert.rejects(submit('test'), /飞书登录状态发生变化/);
  assert.equal(request.url, 'https://login.feishu.cn/accounts/web/user');
});
