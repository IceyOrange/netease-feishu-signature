// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSyncTime, scheduledTimeToday, nextSyncTime } from '../chrome/schedule.mjs';

function inTimeZone(zone, task) {
  const original = process.env.TZ;
  process.env.TZ = zone;
  try { task(); } finally {
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
  }
}

test('规范化有效时间，拒绝无效输入', () => {
  assert.equal(normalizeSyncTime('09:30'), '09:30');
  assert.equal(normalizeSyncTime('23:59'), '23:59');
  for (const value of ['', '9:30', '24:00', '10:60', null]) {
    assert.throws(() => normalizeSyncTime(value), /有效的每日同步时间/);
  }
});

test('直接跟随电脑本地时区，包含半小时时区', () => {
  const now = Date.parse('2026-12-01T00:00:00Z');
  for (const [zone, expected] of [
    ['Asia/Hong_Kong', '2026-12-01T01:30:00Z'],
    ['Asia/Kolkata', '2026-12-01T04:00:00Z'],
    ['America/New_York', '2026-12-01T14:30:00Z'],
    ['UTC', '2026-12-01T09:30:00Z'],
  ]) inTimeZone(zone, () => assert.equal(nextSyncTime('09:30', now), Date.parse(expected)));
});

test('次日使用本地日历，夏令时切换不固定增加24小时', () => {
  inTimeZone('America/New_York', () => {
    assert.equal(nextSyncTime('09:30', Date.parse('2026-03-07T15:00:00Z')), Date.parse('2026-03-08T13:30:00Z'));
    assert.equal(nextSyncTime('09:30', Date.parse('2026-10-31T14:00:00Z')), Date.parse('2026-11-01T14:30:00Z'));
  });
});

test('本地夏令时缺失时间顺延，重复时间采用首次且不重复执行', () => {
  inTimeZone('America/New_York', () => {
    assert.equal(scheduledTimeToday('02:30', Date.parse('2026-03-08T06:00:00Z')), Date.parse('2026-03-08T07:30:00Z'));
    assert.equal(scheduledTimeToday('01:30', Date.parse('2026-11-01T04:00:00Z')), Date.parse('2026-11-01T05:30:00Z'));
    assert.equal(nextSyncTime('01:30', Date.parse('2026-11-01T05:45:00Z')), Date.parse('2026-11-02T06:30:00Z'));
  });
});

test('刚好到达设定时间后，下一次安排在本地次日', () => {
  inTimeZone('UTC', () => {
    const now = Date.parse('2026-12-01T09:30:00Z');
    assert.equal(nextSyncTime('09:30', now), Date.parse('2026-12-02T09:30:00Z'));
  });
});
