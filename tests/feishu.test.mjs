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
    await assert.rejects(writeFeishu('test'), /更新签名失败/);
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
