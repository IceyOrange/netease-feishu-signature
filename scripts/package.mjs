// SPDX-License-Identifier: GPL-3.0-only

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { name } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const dist = join(root, 'dist');
// GitHub's /releases/latest/download/ link requires the same asset name on every release.
const filename = name + '.zip';
const notices = ['LICENSE', 'NOTICE', 'TRADEMARKS.md', 'PRIVACY.md'];
// Explicit inputs prevent local files, editor backups or the source artwork
// from accidentally becoming part of a public release.
const files = [
  'manifest.json', 'background.mjs', 'cover.mjs', 'feishu.mjs', 'netease.mjs',
  'preferences.mjs', 'schedule.mjs', 'session.mjs', 'settings.mjs', 'signature.mjs',
  'popup.css', 'popup.html', 'popup.mjs', 'options.css', 'options.html', 'options.mjs',
  'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png',
  'assets/soft-service-icons.webp', ...notices,
].sort();

mkdirSync(dist, { recursive: true });
const stage = mkdtempSync(join(dist, 'build-'));
try {
  const timestamp = new Date('2000-01-01T00:00:00Z');
  for (const file of files) {
    const source = join(root, notices.includes(file) ? '' : 'chrome', file);
    const target = join(stage, file);
    if (!lstatSync(source).isFile()) throw new Error('打包输入必须是普通文件 ' + file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, 0o644);
    utimesSync(target, timestamp, timestamp);
  }
  // Check the files actually shipped, so an import missing from the allowlist
  // cannot be resolved accidentally from the development directory.
  execFileSync(process.execPath, [
    '--experimental-vm-modules', '--no-warnings', join(root, 'scripts', 'validate.mjs'), stage,
  ], { stdio: 'inherit' });
  const archive = execFileSync('zip', ['-Xq', '-', ...files], {
    cwd: stage, env: { ...process.env, TZ: 'UTC', ZIPOPT: '' }, maxBuffer: 16 * 1024 * 1024,
  });
  const output = join(dist, filename);
  writeFileSync(output, archive);
  execFileSync('unzip', ['-tq', output]);
  const digest = createHash('sha256').update(archive).digest('hex');
  writeFileSync(output + '.sha256', digest + '  ' + filename + '\n');
  console.log(filename + ' (' + archive.length + ' bytes)\nSHA-256 ' + digest);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
