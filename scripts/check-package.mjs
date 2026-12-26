// SPDX-License-Identifier: GPL-3.0-only

import assert from 'node:assert/strict';
import { downloadUpdate } from '../chrome/install.mjs';

// Run the extension's real ZIP, manifest and inventory checks against this
// build. Only the installed version and GitHub responses are simulated.
export async function checkPackage({ archive, filename, digest, files, readSource }) {
  const manifest = JSON.parse(readSource('manifest.json'));
  const api = 'https://api.github.com/repos/IceyOrange/netease-feishu-signature/releases/';
  const saved = { chrome: globalThis.chrome, fetch: globalThis.fetch };
  globalThis.chrome = { runtime: { getManifest: () => ({ ...manifest, version: '0.0.1' }) } };
  globalThis.fetch = async url => {
    if (url === api + 'latest') return Response.json({
      tag_name: 'v' + manifest.version, draft: false, prerelease: false,
      assets: [{ id: 1, name: filename, state: 'uploaded', size: archive.length, digest: 'sha256:' + digest }],
    });
    assert.equal(url, api + 'assets/1');
    return { status: 200, url, body: new Response(archive).body };
  };
  try {
    const unpacked = await downloadUpdate(manifest.version);
    assert.equal(unpacked.size, files.length, '安装包文件数量与构建输入不一致');
    for (const file of files) {
      assert.ok(unpacked.has(file) && readSource(file).equals(unpacked.get(file)), '安装包内容与构建输入不一致 ' + file);
    }
  } finally {
    Object.assign(globalThis, saved);
  }
}
