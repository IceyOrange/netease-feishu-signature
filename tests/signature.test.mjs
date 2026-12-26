// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { ageStatus, defaultTemplate, formatSignature, normalizeTemplate } from '../chrome/signature.mjs';

test('生成标准听歌签名', () => {
  assert.equal(
    formatSignature({ title: 'Summer Of Love', artist: '王菲' }),
    '🎵 Summer Of Love · 王菲',
  );
});

test('清理换行、制表符和多余空格', () => {
  assert.equal(
    formatSignature({ title: '  一首\n歌 ', artist: '甲\t/\u00a0乙' }),
    '🎵 一首 歌 · 甲 / 乙',
  );
});

test('拒绝缺少歌名或歌手的记录', () => {
  assert.throws(() => formatSignature({ title: '', artist: '歌手' }), /缺少可用/);
  assert.throws(() => formatSignature({ title: '歌名' }), /缺少可用/);
});

test('模板支持改序、单个占位符、重复引用、表情和外侧空格清理', () => {
  const song = { title: '深海', artist: '橘子树' };
  assert.equal(defaultTemplate, '🎵 {title} · {artist}');
  assert.equal(formatSignature(song, '  🎧 {artist}《{title}》 '), '🎧 橘子树《深海》');
  assert.equal(formatSignature(song, '{title}'), '深海');
  assert.equal(formatSignature(song, '{artist} / {artist}'), '橘子树 / 橘子树');
  const limit = '🍊'.repeat(73) + '{title}';
  assert.equal(normalizeTemplate(limit), limit);
  assert.throws(() => normalizeTemplate(limit + '🍊'), /80/);
});

test('只替换模板中的占位符，歌曲文本中的花括号和美元符号保持原样', () => {
  const song = { title: '$& {artist} $1', artist: '$$ {title}' };
  assert.equal(formatSignature(song, '{artist} 🎵 {title}'), '$$ {title} 🎵 $& {artist} $1');
});

test('拒绝空白、未知或嵌套占位符、换行、控制字符和无效 Unicode', () => {
  for (const template of [null, undefined, {}, '', '   ', '🎵', '{song}', '{artist}{year}', '{{title}}',
    '}{title}', '{artist}\n', '\t{title}', '{title}\u0000', '{title}\u2028', '{artist}\u202E', '\uD800{artist}']) {
    assert.throws(() => normalizeTemplate(template), /签名|插入歌名/);
  }
  assert.throws(() => formatSignature({ title: '歌曲', artist: '歌手' }, '{title} {album}'), /大括号/);
});

test('过期只按经过的小时数判断，刚好到达上限时仍可同步', () => {
  const now = Date.parse('2025-03-10T00:30:00-04:00');
  for (const hours of [24, 72, 168]) {
    const boundary = now - hours * 3_600_000;
    assert.equal(ageStatus(boundary, hours, now), null);
    assert.equal(ageStatus(boundary - 1, hours, now), 'expired');
  }
  assert.equal(ageStatus(now, 24, now), null);
});

test('时间缺失、无效或来自未来时，只有开启过期过滤才跳过', () => {
  const now = Date.parse('2025-01-01T00:00:00Z');
  for (const value of [null, undefined, NaN, Infinity, -1, 0, 300, now / 1000, 'bad', now + 1, now - 0.5]) {
    assert.equal(ageStatus(value, 24, now), 'unknown-time');
    assert.equal(ageStatus(value, 0, now), null);
  }
});
