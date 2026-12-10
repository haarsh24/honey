import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, mockWorld, OWNER } from './helpers.mjs';
import { handleIncoming } from '../src/handler.js';
import { runMorning, runEvening, getLog, getPlan, buildWeekly } from '../src/rhythm.js';
import { parseClock, fmt, makePlan, stepPlan, bedTarget, windDownMinute, caffeineCutoff, sleepWeekLines } from '../src/sleep.js';
import { parseIST } from '../src/time.js';

const say = (env, text, now) => handleIncoming(env, { id: `m${Math.random()}`, from: OWNER, type: 'text', text }, now);
const state = (env, k, v) => env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v)).run();
const bodyOf = (b) => b.text?.body ?? b.interactive?.body?.text ?? b.template?.components?.[0]?.parameters?.[0]?.text ?? '';
const D = (s) => parseIST(s);

test('parseClock and fmt', () => {
  assert.equal(parseClock('9:30'), 570);
  assert.equal(parseClock('9'), 540);
  assert.equal(parseClock('7am'), 420);
  assert.equal(parseClock('11.30pm'), 23 * 60 + 30);
  assert.equal(parseClock('12am'), 0);
  assert.equal(parseClock('25:00'), null);
  assert.equal(parseClock('hello'), null);
  assert.equal(fmt(570), '9:30 AM');
  assert.equal(fmt(105), '1:45 AM');
  assert.equal(fmt(0), '12:00 AM');
});

test('plan math: bed target, wind-down time, caffeine cutoff', () => {
  const p = makePlan(9 * 60 + 30, 7 * 60, '2026-10-15'); // wake 9:30, need 7.5h
  assert.equal(fmt(bedTarget(p)), '2:00 AM');
  assert.equal(fmt(windDownMinute(p)), '11:30 PM'); // after-midnight bed is capped
  assert.equal(fmt(caffeineCutoff(p)), '6:00 PM');
  const early = makePlan(6 * 60, 6 * 60, '2026-10-15');
  assert.equal(fmt(bedTarget(early)), '10:30 PM');
  assert.equal(fmt(windDownMinute(early)), '9:00 PM');
});

test('plan shifts 15 min every 3 days, stops at the goal, holds when bedtimes are late', () => {
  const p = makePlan(9 * 60, 8 * 60 + 30, '2026-10-10');
  assert.equal(stepPlan(p, '2026-10-12', []).moved, false);
  const a = stepPlan(p, '2026-10-13', []);
  assert.equal(a.plan.wake, 8 * 60 + 45);
  const b = stepPlan(a.plan, '2026-10-16', []);
  assert.equal(b.plan.wake, 8 * 60 + 30);
  assert.equal(stepPlan(b.plan, '2026-10-19', []).moved, false); // goal reached
  // bed target for wake 9:00 is 1:30 AM; logging 3:00 AM twice is more than 45 min late -> hold
  const held = stepPlan(p, '2026-10-13', ['03:00', '03:15']);
  assert.equal(held.held, true);
  assert.equal(held.plan.wake, 9 * 60);
  assert.equal(stepPlan(p, '2026-10-13', ['01:45', '02:00']).moved, true);
});

test('/sleep plan sets the plan, bad input shows usage, /sleep off clears it', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await say(env, '/sleep plan nonsense', D('2026-10-15 13:00'));
  assert.match(bodyOf(sent.at(-1)), /Set it up with/);
  await say(env, '/sleep plan 9:30 7:00', D('2026-10-15 13:00'));
  assert.match(bodyOf(sent.at(-1)), /Wake target 9:30 AM → 7:00 AM[\s\S]*Bed target 2:00 AM/);
  const p = await getPlan(env);
  assert.equal(p.wake, 570);
  assert.equal(p.goal, 420);
  await say(env, '/sleep', D('2026-10-15 13:01'));
  assert.match(bodyOf(sent.at(-1)), /Sleep plan: wake 9:30 AM/);
  await say(env, '/sleep off', D('2026-10-15 13:02'));
  assert.equal(await getPlan(env), null);
});

test('morning ping goes out at the wake target with the daylight cue and coffee cutoff', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'sleep_plan', JSON.stringify(makePlan(9 * 60 + 30, 7 * 60, '2026-10-15')));
  await state(env, 'last_inbound_at', D('2026-10-15 07:00'));
  assert.deepEqual(await runMorning(env, D('2026-10-15 08:30')), { skipped: 'not-due' }); // before the target
  assert.deepEqual(await runMorning(env, D('2026-10-15 09:31')), { sent: true });
  const t = bodyOf(sent[0]);
  assert.match(t, /target 9:30 AM[\s\S]*daylight/);
  assert.match(t, /Last coffee by 6:00 PM/);
});

test('"up" and "slept" are logged against the plan; late-night guard nudges once per night then answers', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'sleep_plan', JSON.stringify(makePlan(9 * 60 + 30, 7 * 60, '2026-10-15')));
  await say(env, 'up', D('2026-10-15 09:40'));
  assert.match(bodyOf(sent.at(-1)), /Up at 9:40 AM \(10 min after target\)|Up at 9:40 AM \(right on target\)/);
  await say(env, 'slept 2:30', D('2026-10-15 09:41'));
  assert.match(bodyOf(sent.at(-1)), /Bedtime 2:30 AM logged \(30 min later than target\)/);
  const log = await getLog(env, '2026-10-15');
  assert.equal(log.woke, '09:40');
  assert.equal(log.bed, '02:30');

  const before = sent.length;
  await say(env, 'tasks', D('2026-10-16 01:40'));
  assert.match(bodyOf(sent[before]), /It's 1:40 AM/);
  assert.ok(sent.length > before + 1); // the actual answer follows the nudge
  const n = sent.length;
  await say(env, 'reminders', D('2026-10-16 01:45'));
  assert.doesNotMatch(bodyOf(sent[n]), /Whatever this is can wait/);
});

test('wind-down evening ping at the capped time includes the bed target and check-in buttons', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'sleep_plan', JSON.stringify(makePlan(9 * 60 + 30, 7 * 60, '2026-10-15')));
  await state(env, 'last_inbound_at', D('2026-10-15 22:00'));
  await env.DB.prepare("INSERT INTO tasks (text, status, created_at) VALUES ('a', 'open', 1)").run();
  assert.deepEqual(await runEvening(env, D('2026-10-15 21:00')), { skipped: 'not-due' });
  assert.deepEqual(await runEvening(env, D('2026-10-15 23:31')), { sent: true });
  assert.match(bodyOf(sent[0]), /Wind-down[\s\S]*Bed target 2:00 AM/);
  assert.equal(sent[0].type, 'interactive');
});

test('weekly sleep stats: averages, variation, weekend drift', async () => {
  const rows = [
    { day: '2026-10-12', bed: '01:30', woke: '07:30' }, // Monday
    { day: '2026-10-13', bed: '01:00', woke: '07:30' },
    { day: '2026-10-14', bed: '02:00', woke: '07:30' },
    { day: '2026-10-17', bed: '03:00', woke: '10:30' }, // Saturday
  ];
  const lines = sleepWeekLines(rows);
  assert.match(lines[0], /Sleep: bed ~1:53 AM, up ~8:15 AM \(4 nights logged\)/);
  assert.match(lines.join('\n'), /Weekend wake-ups ran 180 min later/);
  assert.deepEqual(sleepWeekLines(rows.slice(0, 2)), []);
  const env = makeEnv();
  for (const r of rows) await env.DB.prepare('INSERT INTO daily_log (day, bed, woke) VALUES (?, ?, ?)').bind(r.day, r.bed, r.woke).run();
  const w = await buildWeekly(env, D('2026-10-18 20:40'));
  assert.match(w.text, /Sleep: bed ~/);
});
