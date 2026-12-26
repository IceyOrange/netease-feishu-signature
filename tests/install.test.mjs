// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { installFiles, verifyFolder } from '../chrome/install.mjs';

const bytes = text => new TextEncoder().encode(text);
const index = 'package-files.json';
const manifest = 'manifest.json';
const icon = 'icons/icon-16.png';
const installed = { version: '3.3.0', key: 'test-key' };

function bundle(version) {
  const files = new Map([
    [manifest, bytes(JSON.stringify({ ...installed, version }))],
    [icon, bytes(version)], ['popup.html', bytes('unchanged')],
  ]);
  if (version !== installed.version) files.set('extra.mjs', bytes('extra'));
  const hashes = Object.fromEntries([...files].map(([path, data]) =>
    [path, createHash('sha256').update(data).digest('hex')]));
  return files.set(index, bytes(JSON.stringify(hashes)));
}

// A new file exists immediately, but writes only commit on stream.close().
function directory(files, commit = () => {}, prefix = '') {
  return {
    getDirectoryHandle: name => directory(files, commit, prefix + name + '/'),
    removeEntry: name => files.delete(prefix + name),
    getFileHandle(name, { create } = {}) {
      const path = prefix + name;
      if (!files.has(path)) {
        if (!create) throw new DOMException(path, 'NotFoundError');
        files.set(path, bytes(''));
      }
      return {
        getFile: () => new Blob([files.get(path)]),
        createWritable() {
          let data;
          return {
            write(value) { data = value.slice(); },
            close() { commit(path, data); files.set(path, data); },
            async abort() {},
          };
        },
      };
    },
  };
}

function fixture(t, commit) {
  const original = bundle(installed.version);
  const files = new Map(original);
  const next = bundle('3.4.0');
  const folder = directory(files, commit);
  const previous = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  globalThis.chrome = { runtime: {
    getManifest: () => installed, getURL: path => 'chrome-extension://test/' + path,
  } };
  globalThis.fetch = async url => {
    const data = files.get(new URL(url).pathname.slice(1));
    return data ? new Response(data) : new Response(null, { status: 404 });
  };
  t.after(() => Object.assign(globalThis, previous));
  const inventory = original.get(index);
  return { original, files, folder, inventory, next, install: () => installFiles(folder, inventory, next) };
}

test('核对原目录清单，拒绝另一份内容相同的副本，两边都不残留验证文件', async t => {
  const { original, files, folder, inventory } = fixture(t);
  assert.deepEqual(await verifyFolder(folder, inventory), original);
  const copy = new Map(original);
  await assert.rejects(verifyFolder(directory(copy), inventory), /原文件夹/);
  assert.deepEqual(copy, original);
  assert.deepEqual(files, original);
});

test('清单异常、原文件被修改、新模块重名或新版删除旧文件时停止覆盖', async t => {
  const { original, files, folder, next, install } = fixture(t);
  await assert.rejects(verifyFolder(folder, bytes('{}')), /文件清单/);
  files.set(icon, bytes('local'));
  await assert.rejects(install(), /修改/);
  assert.deepEqual(files.get(icon), bytes('local'));
  files.set(icon, original.get(icon));
  files.set('extra.mjs', bytes('private'));
  await assert.rejects(install(), /重名/);
  assert.deepEqual(files.get('extra.mjs'), bytes('private'));
  files.delete('extra.mjs');
  next.delete(icon);
  await assert.rejects(install(), /结构/);
  assert.deepEqual(files, original);
});

test('跳过未改动文件，保留无关文件，最后依次写入文件清单和 manifest', async t => {
  const writes = [];
  const { files, next, install } = fixture(t, path => writes.push(path));
  files.set('notes.txt', bytes('keep'));
  await install();
  assert.deepEqual(writes.filter(path => next.has(path)), [icon, 'extra.mjs', index, manifest]);
  assert.deepEqual(files, new Map(next).set('notes.txt', bytes('keep')));
});

for (const denied of [false, true]) {
  test('写入失败时撤回新增文件并' + (denied ? '提示恢复权限被拒后手动修复' : '恢复原版本'), async t => {
    let failed = false;
    const { original, files, install } = fixture(t, path => {
      if (path === manifest) failed = true;
      if (path === manifest || (failed && denied && path === icon)) throw new DOMException('', 'NotAllowedError');
    });
    await assert.rejects(install(), denied ? /部分文件未能恢复/ : /已保留原版本/);
    assert.equal(failed, true);
    if (denied) original.set(icon, bytes('3.4.0'));
    assert.deepEqual(files, original);
  });
}

test('恢复时保留其他程序在安装期间写入的内容', async t => {
  const { files, install } = fixture(t, path => {
    if (path !== manifest) return;
    files.set(icon, bytes('external'));
    files.set('extra.mjs', bytes('external'));
    throw new DOMException('', 'NotAllowedError');
  });
  await assert.rejects(install(), /部分文件未能恢复/);
  assert.deepEqual(files.get(icon), bytes('external'));
  assert.deepEqual(files.get('extra.mjs'), bytes('external'));
});
