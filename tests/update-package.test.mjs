// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { verifyPackage } from '../chrome/update-package.mjs';

const installed = {
  ...JSON.parse(readFileSync(new URL('../chrome/manifest.json', import.meta.url))),
  optional_host_permissions: ['https://api.github.com/*'],
  version: '3.9.0',
};
const version = '3.10.0';
const next = { ...installed, version, description: '新版' };
const required = [
  'manifest.json', 'background.mjs', 'cover.mjs', 'feishu.mjs', 'netease.mjs',
  'preferences.mjs', 'schedule.mjs', 'session.mjs', 'settings.mjs', 'signature.mjs',
  'popup.css', 'popup.html', 'popup.mjs', 'options.css', 'options.html', 'options.mjs',
  'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png',
  'assets/soft-service-icons.webp', 'LICENSE', 'NOTICE', 'PRIVACY.md', 'TRADEMARKS.md',
];

// Build the same streaming ZIP records as zip -Xq -, with independently
// configurable malformed fields. No build artifacts or external tools needed.
function fixture({ manifest = next, names = required, change = () => {} } = {}) {
  const locals = [];
  const entries = [];
  let offset = 0;
  for (const name of names) {
    const data = Buffer.from(name === 'manifest.json' ? JSON.stringify(manifest) : 'contents of ' + name);
    const stored = name === 'icons/icon-16.png';
    const packed = stored ? data : deflateRawSync(data);
    const gzip = gzipSync(data);
    const crc = gzip.readUInt32LE(gzip.length - 8);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 6);
    local.writeUInt16LE(stored ? 0 : 8, 8);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.write(name, 30);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50);
    descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(packed.length, 8);
    descriptor.writeUInt32LE(data.length, 12);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50);
    central.writeUInt16LE(0x031e, 4);
    local.copy(central, 6, 4, 14);
    descriptor.copy(central, 16, 4);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(0x81a40000, 38);
    central.writeUInt32LE(offset, 42);
    central.write(name, 46);
    change({ name, local, central, descriptor, packed });
    entries.push(central);
    locals.push(local, packed, descriptor);
    offset += local.length + packed.length + descriptor.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function release(bytes) {
  const digest = createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  return { version, size: bytes.byteLength, digest };
}

function verify(bytes) {
  return verifyPackage(bytes, release(bytes), installed);
}

test('解包正式版，允许新增模块、清单字段换序和描述更新', async () => {
  const names = [...required, 'update-package.mjs', 'update-ui.mjs', 'package-files.json'];
  const manifest = Object.fromEntries(Object.entries(next).reverse());
  const bytes = fixture({ names, manifest });
  const padded = Buffer.concat([Buffer.of(99), bytes, Buffer.of(99)]);
  for (const input of [padded.subarray(1, -1), Uint8Array.from(bytes).buffer]) {
    const files = await verify(input);
    assert.deepEqual([...files.keys()], names);
    for (const [name, data] of files) {
      assert.ok(data instanceof Uint8Array);
      assert.equal(new TextDecoder().decode(data),
        name === 'manifest.json' ? JSON.stringify(manifest) : 'contents of ' + name);
    }
  }
});

test('拒绝缺失、错误的完整性信息及超出限制的 ZIP', async () => {
  const bytes = fixture();
  const meta = release(bytes);
  for (const mismatch of [{ digest: '' }, { digest: '0'.repeat(64) }, { size: 0 }, { size: meta.size + 1 }]) {
    await assert.rejects(verifyPackage(bytes, { ...meta, ...mismatch }, installed), /校验|SHA-256/);
  }
  await assert.rejects(verify(Buffer.alloc(4 * 1024 * 1024 + 1)), /大小/);
  const extras = Array.from({ length: 40 }, (_, i) => 'x' + i + '.mjs');
  await assert.rejects(verify(fixture({ names: [...required, ...extras] })), /格式/);
});

test('拒绝版本回退、身份变化、额外权限和新增清单字段', async () => {
  const bytes = fixture();
  for (const value of ['3.9.0', '3.8.0', '03.10.0', '3.10.0-beta']) {
    await assert.rejects(verifyPackage(bytes, { ...release(bytes), version: value }, installed), /版本/);
  }
  for (const change of [
    { version: '3.10.1' }, { manifest_version: 2 }, { name: 'other' }, { key: 'other' },
    { permissions: [...next.permissions, 'tabs'] }, { host_permissions: ['<all_urls>'] },
    { optional_host_permissions: [] }, { optional_permissions: ['tabs'] },
    { action: { ...next.action, default_popup: 'options.html' } }, { content_scripts: [] },
    { description: {} },
  ]) {
    await assert.rejects(verify(fixture({ manifest: { ...next, ...change } })), /配置|版本/);
  }
});

test('拒绝越界路径、别名、重复项和缺失文件', async () => {
  for (const name of [
    '../bad.mjs', '/bad.mjs', 'bad\\file.mjs', '.git/config', 'icons/', 'icons/bad.mjs',
    'evil.html', 'index.js', 'CON.mjs', 'nul.mjs', 'a\0.mjs', 'manifest.json',
  ]) {
    await assert.rejects(verify(fixture({ names: [...required, name] })), /不允许或重复/);
  }
  await assert.rejects(verify(fixture({ names: [...required.slice(1), 'misc.mjs'] })), /缺少/);
});

test('拒绝符号链接、篡改的本地记录、数据描述符及损坏的压缩数据', async () => {
  for (const change of [
    ({ central }) => central.writeUInt32LE(0xa1ff0000, 38),
    ({ central }) => central.writeUInt32LE(1, 42),
    ({ central }) => central.writeUInt16LE(9, 8),
    ({ local }) => local.write('x', 30),
    ({ local }) => local.writeUInt16LE(1, 28),
    ({ descriptor }) => descriptor.fill(0),
    ({ packed }) => packed.fill(255),
    ({ central, descriptor }) => { central.writeUInt32LE(0, 16); descriptor.writeUInt32LE(0, 4); },
  ]) {
    await assert.rejects(verify(fixture({ change })), /格式|解压/);
  }
  await assert.rejects(verify(fixture().subarray(0, -1)), /格式/);
});

test('解压前限制声明的大小，解压时拦截实际展开长度不符的文件', async () => {
  for (const size of [1, 1000, 512 * 1024, 2 * 1024 * 1024 + 1]) {
    const bytes = fixture({ change({ name, local, central, descriptor }) {
      if (name === 'manifest.json' || name === 'icons/icon-16.png') return;
      local.writeUInt32LE(size, 22);
      central.writeUInt32LE(size, 24);
      descriptor.writeUInt32LE(size, 12);
    } });
    await assert.rejects(verify(bytes), /格式|解压/);
  }
});
