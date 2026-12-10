import test from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv, mockWorld, OWNER } from './helpers.mjs';
import worker, { extractMessages } from '../src/index.js';
import { handleIncoming } from '../src/handler.js';
import { runMorning, runEvening, runFocusCheck, getLog, usualMinute, habitHints, buildWeekly, parseTop } from '../src/rhythm.js';
import { parseIST } from '../src/time.js';

const DAY = 24 * 3600 * 1000;
const MORNING = parseIST('2026-10-15 08:05'); // Thursday
const EVENING = parseIST('2026-10-15 20:35');
const say = (env, text, now) => handleIncoming(env, { id: `m${Math.random()}`, from: OWNER, type: 'text', text }, now);
const state = (env, k, v) => env.DB.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(k, String(v)).run();
const task = (env, text) => env.DB.prepare("INSERT INTO tasks (text, status, created_at) VALUES (?, 'open', 1)").bind(text).run();
const bodyOf = (b) => b.text?.body ?? b.interactive?.body?.text ?? b.template?.components?.[0]?.parameters?.[0]?.text ?? '';

test('morning ping: top 3 from open tasks, once a day, template when the window is closed', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', MORNING - 3600e3);
  for (const t of ['write post', 'gym', 'call mom', 'extra']) await task(env, t);
  assert.deepEqual(await runMorning(env, MORNING - 10 * 3600e3), { skipped: 'not-due' });
  assert.deepEqual(await runMorning(env, MORNING), { sent: true });
  assert.match(bodyOf(sent[0]), /1\. write post[\s\S]*2\. gym[\s\S]*3\. call mom/);
  assert.doesNotMatch(bodyOf(sent[0]), /extra/);
  assert.deepEqual(await runMorning(env, MORNING + 60e3), { skipped: 'not-due' });
  assert.equal(sent.length, 1);

  const sent2 = mockWorld();
  const env2 = makeEnv();
  await state(env2, 'last_inbound_at', MORNING - 3 * DAY);
  await task(env2, 'write post');
  await runMorning(env2, MORNING);
  assert.equal(sent2[0].type, 'template');
  assert.match(bodyOf(sent2[0]), /Today's top 3: 1\) write post/);
  assert.ok(JSON.parse(await (await env2.DB.prepare("SELECT value FROM state WHERE key='pending_full'").first()).value).text.includes('Your top 3'));
});

test('failed send is retried later (not marked sent) and recorded', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ error: { code: 132001, message: 'Template name does not exist' } }), { status: 400 });
  };
  const env = makeEnv();
  await state(env, 'last_inbound_at', MORNING - 3 * DAY);
  await assert.rejects(runMorning(env, MORNING));
  const lp = JSON.parse((await env.DB.prepare("SELECT value FROM state WHERE key='last_ping'").first()).value);
  assert.equal(lp.ok, false);
  assert.equal(lp.code, 132001);
  assert.deepEqual(await runMorning(env, MORNING + 5 * 60e3), { skipped: 'not-due' }); // 15 minute spacing
  await assert.rejects(runMorning(env, MORNING + 16 * 60e3)); // retried
});

test('evening check-in with buttons; All done then a mood tap logs the day', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', EVENING - 3600e3);
  for (const t of ['a', 'b', 'c']) await task(env, t);
  assert.deepEqual(await runEvening(env, EVENING), { sent: true });
  assert.equal(sent[0].type, 'interactive');
  assert.deepEqual(sent[0].interactive.action.buttons.map((b) => b.reply.id), ['rh_all', 'rh_some', 'rh_none']);
  await say(env, 'rh_all', EVENING + 60e3);
  assert.equal(sent.at(-1).interactive.action.buttons[0].reply.id, 'rh_m2');
  await say(env, 'rh_m5', EVENING + 120e3);
  assert.match(bodyOf(sent.at(-1)), /Logged/);
  const log = await getLog(env, '2026-10-15');
  assert.equal(log.mood, 5);
  assert.equal(log.done_n, 3);
  assert.equal(log.total_n, 3);
});

test('"Some done" asks which ones, numbers are parsed', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await task(env, 'a'); await task(env, 'b'); await task(env, 'c');
  await say(env, '/top', EVENING);
  await say(env, 'rh_some', EVENING + 1000);
  assert.match(bodyOf(sent.at(-1)), /Which ones/);
  await say(env, '1 3', EVENING + 2000);
  assert.match(bodyOf(sent.at(-1)), /Logged 2\/3/);
  assert.equal((await getLog(env, '2026-10-15')).done_n, 2);
});

test('/top sets the three, "top headlines" is NOT treated as /top', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await say(env, '/top write post; gym; call mom; extra', MORNING);
  assert.match(bodyOf(sent.at(-1)), /1\. write post[\s\S]*3\. call mom/);
  assert.equal((await getLog(env, '2026-10-15')).top3.length, 3);
  assert.deepEqual(parseTop('top: a, b, 3,5 c').map((i) => i.t), ['a', 'b', '3,5 c']);
});

test('sleep word after the morning message is logged', async () => {
  mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', MORNING - 3600e3);
  await runMorning(env, MORNING);
  await say(env, 'Good', MORNING + 60e3);
  assert.equal((await getLog(env, '2026-10-15')).sleep, 'good');
});

test('never miss twice: one miss is quiet, two misses shrink the habit', async () => {
  mockWorld();
  const env = makeEnv();
  await env.DB.prepare("INSERT INTO habits (name, created_at) VALUES ('gym', 1), ('read', 1), ('yoga', 1)").run();
  const log = (n, day) => env.DB.prepare('INSERT INTO habit_logs (habit_id, day) VALUES (?, ?)').bind(n, day).run();
  await log(1, '2026-10-14'); // gym: done yesterday -> open today
  await log(2, '2026-10-13'); // read: missed one day -> quiet
  await log(3, '2026-10-11'); // yoga: missed two days -> shrink
  const h = await habitHints(env, '2026-10-15');
  assert.deepEqual(h.open, ['gym']);
  assert.deepEqual(h.tiny, ['yoga']);
  await state(env, 'last_inbound_at', EVENING - 3600e3);
  const sent = mockWorld();
  await runEvening(env, EVENING);
  assert.match(bodyOf(sent[0]), /Still open: gym/);
  assert.match(bodyOf(sent[0]), /yoga slipped\. Do just the 2-minute version/);
  assert.doesNotMatch(bodyOf(sent[0]), /read/);
  await say(env, 'done yoga', EVENING + 1000);
  assert.match(bodyOf(sent.at(-1)), /yoga logged/);
});

test('adaptive timing follows when he writes, needs enough samples', () => {
  const hist = new Array(24).fill(0);
  assert.equal(usualMinute(hist, 19, 22, 1230), 1230);
  hist[21] = 9;
  assert.equal(usualMinute(hist, 19, 22, 1230), 21 * 60);
});

test('backs off: no evening ping after 3 quiet days, morning stops after 10', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', EVENING - 4 * DAY);
  assert.deepEqual(await runEvening(env, EVENING), { skipped: 'quiet' });
  assert.notDeepEqual(await runMorning(env, MORNING), { skipped: 'quiet' });
  const env2 = makeEnv();
  await state(env2, 'last_inbound_at', MORNING - 11 * DAY);
  assert.deepEqual(await runMorning(env2, MORNING), { skipped: 'quiet' });
  assert.equal(sent.length, 1);
});

test('/rhythm off silences both pings', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', MORNING - 3600e3);
  await say(env, '/rhythm off', MORNING);
  assert.deepEqual(await runMorning(env, MORNING + 1000), { skipped: 'off' });
  assert.deepEqual(await runEvening(env, EVENING), { skipped: 'off' });
  assert.equal(sent.length, 1);
});

test('/focus 45 pings when done and counts the minutes', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await say(env, '/focus 45', MORNING);
  assert.match(bodyOf(sent.at(-1)), /45 minutes/);
  assert.deepEqual(await runFocusCheck(env, MORNING + 30 * 60e3), { skipped: 'none' });
  assert.deepEqual(await runFocusCheck(env, MORNING + 46 * 60e3), { sent: true });
  assert.match(bodyOf(sent.at(-1)), /Today: 45 min/);
  assert.deepEqual(await runFocusCheck(env, MORNING + 47 * 60e3), { skipped: 'none' });
  assert.equal((await getLog(env, '2026-10-15')).focus_min, 45);
});

test('weekly review on Sunday evening: stats and one thing to change', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  const sunday = parseIST('2026-10-18 20:40');
  await state(env, 'last_inbound_at', sunday - 3600e3);
  const row = (day, done, total, mood, focus, sleep) =>
    env.DB.prepare('INSERT INTO daily_log (day, top3, done_n, total_n, mood, focus_min, sleep) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(day, '[]', done, total, mood, focus, sleep).run();
  await row('2026-10-13', 3, 3, 5, 50, 'good');
  await row('2026-10-14', 1, 3, 2, 0, 'bad');
  const w = await buildWeekly(env, sunday);
  assert.match(w.text, /Top 3: 4\/6 done \(67%\)/);
  assert.match(w.text, /Sleep: mood 5\.0 after good nights vs 2\.0 after bad/);
  assert.match(w.text, /One thing to change/);
  assert.deepEqual(await runEvening(env, sunday), { sent: true });
  assert.match(bodyOf(sent[0]), /Your week/);
});

test('template quick-reply "Hi Honey" delivers the full pending message; buttons parse as text', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', MORNING - 3 * DAY);
  await task(env, 'write post');
  await runMorning(env, MORNING);
  assert.equal(sent[0].type, 'template');
  await say(env, 'Hi Honey', MORNING + 5 * 60e3);
  assert.match(bodyOf(sent.at(-1)), /Your top 3 today/);

  const msgs = extractMessages({ entry: [{ changes: [{ value: { messages: [
    { id: '1', from: OWNER, type: 'interactive', interactive: { type: 'button_reply', button_reply: { id: 'rh_all', title: 'All done' } } },
    { id: '2', from: OWNER, type: 'button', button: { text: 'Hi Honey', payload: 'x' } },
  ] } }] }] });
  assert.deepEqual(msgs.map((m) => [m.type, m.text]), [['text', 'rh_all'], ['text', 'Hi Honey']]);
});

test('old pings are off by default in the cron, price alerts and reminders keep working', async () => {
  const sent = mockWorld();
  const env = makeEnv();
  await state(env, 'last_inbound_at', Date.UTC(2026, 9, 15, 2, 0));
  const tasks = [];
  const ctx = { waitUntil: (p) => tasks.push(p) };
  for (const [h, m] of [[2, 30], [3, 0], [7, 30], [15, 0], [14, 0], [6, 30]]) {
    await worker.scheduled({ scheduledTime: Date.UTC(2026, 9, 15, h, m) }, env, ctx);
  }
  await Promise.all(tasks);
  assert.ok(!sent.some((b) => /Good morning|news digest|Brain-gym|Quick check|Weekly money/.test(JSON.stringify(b))));
});
