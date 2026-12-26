// SPDX-License-Identifier: GPL-3.0-only

export const defaultTemplate = '🎵 {title} · {artist}';
const placeholder = /\{(title|artist)\}/g;

export function normalizeTemplate(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请选择一种签名样式，或点「插入歌名」「插入歌手」。');
  if (/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) {
    throw new Error('签名只能写一行，请删除换行或不可见的特殊字符。');
  }
  const template = value.trim();
  if (Array.from(template).length > 80) throw new Error('签名太长，请删减文字或标签（最多 80 个字符）。');
  const literal = template.replace(placeholder, '');
  if (/[{}]/.test(literal)) throw new Error('签名里不能用大括号。请点「插入歌名」或「插入歌手」。');
  if (literal === template) throw new Error('请点「插入歌名」或「插入歌手」，让签名随歌曲更新。');
  return template;
}

function cleanPart(value) {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}\p{Cs}\p{Bidi_Control}]+/gu, ' ').trim() : '';
}

export function formatSignature(song, template = defaultTemplate) {
  const title = cleanPart(song?.title);
  const artist = cleanPart(song?.artist);
  if (!title || !artist) throw new Error('最近播放记录缺少可用的歌名或歌手。');
  // A single replacement pass keeps braces and dollar signs in song metadata literal.
  return normalizeTemplate(template).replace(placeholder, (_, key) => key === 'title' ? title : artist);
}

export function ageStatus(playedAt, maxAgeHours, now = Date.now()) {
  if (!maxAgeHours) return null;
  if (!Number.isSafeInteger(playedAt) || playedAt < 1e12 || playedAt > now) return 'unknown-time';
  return now - playedAt > maxAgeHours * 3_600_000 ? 'expired' : null;
}
