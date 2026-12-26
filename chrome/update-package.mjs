// SPDX-License-Identifier: GPL-3.0-only

import { newer } from './updates.mjs';

const MiB = 1024 * 1024;
const required = [
  'manifest.json', 'background.mjs', 'cover.mjs', 'feishu.mjs', 'netease.mjs',
  'preferences.mjs', 'schedule.mjs', 'session.mjs', 'settings.mjs', 'signature.mjs',
  'popup.css', 'popup.html', 'popup.mjs', 'options.css', 'options.html', 'options.mjs',
  'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png',
  'assets/soft-service-icons.webp', 'LICENSE', 'NOTICE', 'PRIVACY.md', 'TRADEMARKS.md',
];

function check(condition, message = '安装包格式不受支持或文件已损坏。') {
  if (!condition) throw new Error(message);
}

export function allowed(name) {
  return name === 'package-files.json' || required.includes(name) || (
    /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*\.mjs$/.test(name) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])\./.test(name)
  );
}

// Accept only the small, flat set of regular files produced by scripts/package.mjs.
// Cross-check the central directory against consecutive local records before inflating.
function directory(bytes) {
  const view = new DataView(bytes.buffer);
  const u16 = offset => view.getUint16(offset, true);
  const u32 = offset => view.getUint32(offset, true);
  const end = bytes.length - 22;
  check(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0);
  const count = u16(end + 10);
  const start = u32(end + 16);
  check(count >= required.length && count <= 64 && u16(end + 8) === count);
  check(start + u32(end + 12) === end);

  let central = start;
  let local = 0;
  let total = 0;
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    check(central + 46 <= end && u32(central) === 0x02014b50);
    const flags = u16(central + 8);
    const method = u16(central + 10);
    const crc = u32(central + 16);
    const packed = u32(central + 20);
    const size = u32(central + 24);
    const length = u16(central + 28);
    // No encryption, other disks, extras, comments, symlinks or directories.
    check((flags === 0 || flags === 8) && (method === 8 || (method === 0 && packed === size)));
    check(u16(central + 6) === 20 || (method === 0 && u16(central + 6) === 10));
    check(u32(central + 30) === 0 && u16(central + 34) === 0);
    check(bytes[central + 5] === 3 && u32(central + 38) === 0x81a40000);
    check(length <= 64 && central + 46 + length <= end);
    const name = String.fromCharCode(...bytes.subarray(central + 46, central + 46 + length));
    check(allowed(name) && !entries.has(name), '安装包中有不允许或重复的文件。');
    total += size;
    check(packed > 0 && size > 0 && size <= 2 * MiB && total <= 8 * MiB);
    if (name === 'manifest.json') check(size <= 65536);

    const data = local + 30 + length;
    const next = data + packed;
    check(u32(central + 42) === local && next + (flags ? 16 : 0) <= start);
    check(u32(local) === 0x04034b50 && u16(local + 4) === u16(central + 6));
    check(u16(local + 6) === flags && u16(local + 8) === method && u32(local + 10) === u32(central + 12));
    check(u16(local + 26) === length && u16(local + 28) === 0);
    check(String.fromCharCode(...bytes.subarray(local + 30, data)) === name);
    // When zip writes to stdout, the CRC and lengths follow the compressed bytes.
    if (flags) check(u32(next) === 0x08074b50);
    for (const [index, value] of [crc, packed, size].entries()) {
      const field = u32(local + 14 + 4 * index);
      check(field === value || (flags && field === 0));
      if (flags) check(u32(next + 4 + 4 * index) === value);
    }
    entries.set(name, { data: bytes.subarray(data, next), method, crc, size });
    local = next + (flags ? 16 : 0);
    central += 46 + length;
  }
  check(central === end && local === start);
  check(required.every(name => entries.has(name)), '安装包缺少必要文件。');
  return entries;
}

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

async function inflate(data, size) {
  // Feed bounded chunks and stop at the declared size even if the ZIP lies.
  let offset = 0;
  const reader = new ReadableStream({
    pull(controller) {
      if (offset === data.length) return controller.close();
      const chunk = data.subarray(offset, offset + 1024);
      offset += chunk.length;
      controller.enqueue(chunk);
    },
  }).pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const result = new Uint8Array(size);
  let written = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(written + value.length <= size);
      result.set(value, written);
      written += value.length;
    }
  } catch {
    await reader.cancel().catch(() => {});
    throw new Error('安装包解压失败，文件可能已损坏。');
  }
  check(written === size);
  return result;
}

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function checkManifest(bytes, version, installed) {
  let manifest;
  try {
    manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('无法读取安装包内的插件信息，已停止更新。');
  }
  check(manifest?.manifest_version === 3 && manifest.version === version &&
    typeof manifest.key === 'string' && manifest.key && typeof manifest.name === 'string' && manifest.name,
    '安装包的扩展身份或版本不匹配。');
  const { version: current, description: oldDescription, ...before } = installed;
  const { version: next, description, ...after } = manifest;
  check((description === undefined || typeof description === 'string') && equal(before, after),
    '新版的插件配置或权限有变化，请查看更新内容并手动更新。');
}

export async function verifyPackage(bytes, release, installedManifest) {
  const { version, digest, size } = release ?? {};
  check(newer(version, installedManifest?.version), '安装包版本必须高于当前版本。');
  check((bytes instanceof ArrayBuffer || bytes instanceof Uint8Array) &&
    size === bytes.byteLength && size >= 22 && size <= 4 * MiB &&
    typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest), '安装包大小或校验信息异常。');
  // Parse the same private copy we hash, including when passed a subarray.
  const archive = new Uint8Array(bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', archive));
  check(Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('') === digest,
    '安装包校验失败，下载的文件与 GitHub 发布的版本不一致。已停止更新，请稍后重试。');
  const files = new Map();
  for (const [name, { data, method, crc, size }] of directory(archive)) {
    const contents = method === 0 ? data.slice() : await inflate(data, size);
    check(crc32(contents) === crc);
    if (name === 'manifest.json') checkManifest(contents, version, installedManifest);
    files.set(name, contents);
  }
  return files;
}
