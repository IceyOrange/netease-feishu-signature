// SPDX-License-Identifier: GPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeCoverUrl, normalizeSongId } from '../chrome/cover.mjs';

test('封面只加载可信网易云图片，拒绝伪装域名、非网络地址与带凭据地址', () => {
  assert.equal(normalizeCoverUrl('http://p1.music.126.net/cover.jpg#unused'), 'https://p1.music.126.net/cover.jpg');
  assert.equal(normalizeCoverUrl('//p2.music.126.net/cover.jpg'), 'https://p2.music.126.net/cover.jpg');
  for (const value of [null, '', 'broken', 'data:image/png;base64,AAAA',
    'https://music.126.net.evil.test/cover.jpg', 'https://evil.test/cover.jpg',
    'https://user:pass@p1.music.126.net/cover.jpg', 'https://p1.music.126.net:8080/cover.jpg']) {
    assert.equal(normalizeCoverUrl(value), null);
  }
});

test('歌曲 ID 只接受正整数且不损失大数字字符串的精度', () => {
  assert.equal(normalizeSongId(123), '123');
  assert.equal(normalizeSongId('12345678901234567890'), '12345678901234567890');
  for (const value of [undefined, null, 0, -1, 1.5, 1e20, '123&x=y', 'not-an-id']) {
    assert.equal(normalizeSongId(value), null);
  }
});
