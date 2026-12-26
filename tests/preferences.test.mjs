// SPDX-License-Identifier: GPL-3.0-only

import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePreferences, preferencesOf, resumeTime } from '../chrome/preferences.mjs';
import { syncPlan } from '../chrome/schedule.mjs';

const base = preferencesOf({ syncTime: '09:30' });
const local = value => new Date(value).getTime();

test('旧设置沿用原时间和签名，不自动启用过滤或工作日限制', () => {
  assert.deepEqual(preferencesOf({ syncTime: '18:10' }), {
    times: ['18:10'], weekdaysOnly: false, skipDates: [], workDates: [],
    maxAgeHours: 0, template: '🎵 {title} · {artist}',
  });
  assert.deepEqual(preferencesOf({}), base);
});

test('时间数量、重复时间、格式、无效日期、调休冲突、过滤范围和模板由后台校验', () => {
  for (const fields of [
    { times: [] }, { times: [['09:30']] }, { times: ['23:90'] }, { times: ['09:30', '09:30'] },
    { times: ['01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00'] },
    { weekdaysOnly: 1 }, { skipDates: ['2026-02-29'] }, { workDates: ['2026-12-1'] },
    { skipDates: ['2026-12-25'], workDates: ['2026-12-25'] }, { maxAgeHours: -1 },
    { skipDates: Array(101).fill('2026-12-25') }, { template: '{secret}' },
  ]) assert.throws(() => normalizePreferences({ ...base, ...fields }));
  assert.deepEqual(normalizePreferences({ ...base, skipDates: ['2028-02-29', '2028-02-29'] }).skipDates, ['2028-02-29']);
  assert.throws(() => resumeTime(2));
});

test('工作日跳过周末和休假，调休周末可同步，手填跳过日期也适用于每日模式', () => {
  const fri = local('2026-12-04T17:00');
  const work = { ...base, weekdaysOnly: true, skipDates: ['2026-12-07'] };
  assert.equal(syncPlan(work, 0, null, fri).next, local('2026-12-08T09:30'));
  assert.equal(syncPlan({ ...work, workDates: ['2026-12-06'] }, 0, null, fri).next, local('2026-12-06T09:30'));
  assert.equal(syncPlan({ ...base, skipDates: ['2026-12-05'] }, 0, null, fri).next, local('2026-12-06T09:30'));
  assert.equal(syncPlan(work, 0, null, local('2026-12-05T12:00')).active, false);
});

test('保留主时间，按当地实际时间排序，跨过多个时段只补最近一次', () => {
  const prefs = { ...base, times: ['19:10', '08:20', '12:00'] };
  const plan = syncPlan(prefs, 0, undefined, local('2026-12-06T12:15'));
  assert.equal(plan.next, local('2026-12-06T19:10'));
  assert.equal(plan.slot, local('2026-12-06T12:00'));
  assert.equal(plan.due, true);
  assert.equal(prefs.times[0], '19:10');
  assert.equal(syncPlan(prefs, 0, { at: plan.slot }, plan.slot).due, false);
});

test('重试遇到午夜或新时段自动终止，登录恢复和未确认结果只属于当前时段', () => {
  const prefs = { ...base, times: ['09:00', '09:20', '23:58'] };
  const at = local('2026-12-06T09:00');
  for (const state of [{}, { unconfirmed: true }, { waitingForLogin: true }]) {
    const failure = { status: 'error', at, retries: 1, ...state };
    const plan = syncPlan(prefs, 0, failure, at);
    assert.equal(plan.alarmAt, local('2026-12-06T09:20'));
    assert.equal(syncPlan(prefs, 0, failure, plan.alarmAt).due, true);
  }
  const late = local('2026-12-06T23:58');
  assert.equal(syncPlan(prefs, 0, { status: 'error', at: late, retries: 1 }, late).alarmAt,
    local('2026-12-07T09:00'));
});

test('暂停期间不补写，跨时区夏令时按日历恢复，消失或重叠的时刻只触发一次', () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    const from = local('2026-03-07T12:00');
    const until = resumeTime(1, from);
    assert.equal(until - from, 23 * 3600_000);
    assert.equal(syncPlan(base, until, null, until + 1).due, false);
    assert.equal(syncPlan(base, until, null, from).next, local('2026-03-09T09:30'));
    const prefs = { ...base, times: ['02:30', '03:00', '03:30'] };
    const jump = local('2026-03-08T03:30');
    assert.equal(syncPlan(prefs, 0, { at: jump }, jump).next, local('2026-03-09T02:30'));
    const first = Date.parse('2026-11-01T05:30Z');
    const second = Date.parse('2026-11-01T06:30Z');
    assert.equal(syncPlan({ ...base, times: ['01:30'] }, 0, { slotAt: first }, second).due, false);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
