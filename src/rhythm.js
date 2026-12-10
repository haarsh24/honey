// Daily rhythm: at most TWO proactive pings a day (morning top 3, evening check-in), nothing else unless asked.
// Also: "never miss twice" habit shrinking, adaptive timing, weekly review, /focus timer and a sleep word.
import { getState, setState } from './db.js';
import { sendProactive } from './outbound.js';
import { todaysWeather, weatherLine } from './extras.js';
import { HABIT_TOOLS } from './habits.js';
import { TOOLS } from './tools.js';
import { formatIST, istParts, startOfISTDay } from './time.js';
import { normalizePhone } from './util.js';
import { bedTarget, caffeineCutoff, fmt, hhmm, lateNorm, makePlan, parseClock, recentBedStrings, sleepWeekLines, stepPlan, windDownMinute } from './sleep.js';

const ownerNumber = (env) => normalizePhone(env.OWNER_NUMBER, env.DEFAULT_COUNTRY_CODE ?? '91');
const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;
const todayOf = (now) => formatIST(now).slice(0, 10);
const dayMs = (d) => Date.parse(`${d}T00:00:00Z`);
const dayStr = (ms) => new Date(ms).toISOString().slice(0, 10);
const money = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
const SLEEP_WORDS = { good: 'good', great: 'good', fine: 'ok', ok: 'ok', okay: 'ok', bad: 'bad', poor: 'bad', terrible: 'bad' };

const MOOD_BUTTONS = [
  { id: 'rh_m2', title: '😞 Low' },
  { id: 'rh_m3', title: '😐 Okay' },
  { id: 'rh_m5', title: '😀 Great' },
];
const DONE_BUTTONS = [
  { id: 'rh_all', title: 'All done ✅' },
  { id: 'rh_some', title: 'Some done' },
  { id: 'rh_none', title: 'Not today' },
];

export async function rhythmEnabled(env) {
  return (await getState(env, 'rhythm')) !== 'off';
}

async function json(env, key, fallback) {
  try {
    const raw = await getState(env, key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

export const getPlan = (env) => json(env, 'sleep_plan', null);

// ---------- daily log ----------

export async function getLog(env, day) {
  const row = await env.DB.prepare('SELECT * FROM daily_log WHERE day = ?').bind(day).first();
  if (!row) return { day, top3: [], done_n: 0, total_n: 0, mood: null, focus_min: 0, sleep: null, bed: null, woke: null };
  let top3 = [];
  try {
    top3 = JSON.parse(row.top3);
  } catch {
    /* empty */
  }
  return { ...row, top3 };
}

async function saveLog(env, log) {
  const done = log.top3.filter((i) => i.done).length;
  await env.DB.prepare(
    `INSERT INTO daily_log (day, top3, done_n, total_n, mood, focus_min, sleep, bed, woke) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(day) DO UPDATE SET top3 = excluded.top3, done_n = excluded.done_n, total_n = excluded.total_n,
       mood = excluded.mood, focus_min = excluded.focus_min, sleep = excluded.sleep, bed = excluded.bed, woke = excluded.woke`,
  )
    .bind(log.day, JSON.stringify(log.top3), done, log.top3.length, log.mood ?? null, log.focus_min ?? 0, log.sleep ?? null, log.bed ?? null, log.woke ?? null)
    .run();
}

/** Today's top 3: what he set with /top, otherwise the oldest open tasks. */
async function ensureTop3(env, day) {
  const log = await getLog(env, day);
  if (log.top3.length) return log;
  const tasks = (await env.DB.prepare("SELECT text FROM tasks WHERE status = 'open' ORDER BY id LIMIT 3").all()).results;
  log.top3 = tasks.map((t) => ({ t: String(t.text).slice(0, 80), done: false }));
  if (log.top3.length) await saveLog(env, log);
  return log;
}

export function parseTop(text) {
  return text
    .replace(/^\/?top\s*:?\s*/i, '')
    .split(/[;\n]+|,(?!\d)/)
    .map((s) => s.replace(/^\s*\d+[.)]\s*/, '').trim())
    .filter(Boolean)
    .slice(0, 3)
    .map((t) => ({ t: t.slice(0, 80), done: false }));
}

const topLines = (items) => items.map((i, n) => `${n + 1}. ${i.done ? '✅ ' : ''}${i.t}`);

// ---------- adaptive timing ----------

/** Counts of the IST hour of each message he sends (24 numbers). */
export async function recordReplyHour(env, now) {
  const hist = await json(env, 'reply_hist', new Array(24).fill(0));
  const h = istParts(now).h;
  hist[h] = (hist[h] || 0) + 1;
  await setState(env, 'reply_hist', JSON.stringify(hist));
}

/** Minute of the IST day to send at: the hour he most often writes in (within lo..hi), else the default. */
export function usualMinute(hist, lo, hi, fallback) {
  let total = 0;
  let best = -1;
  for (let h = lo; h <= hi; h += 1) {
    const c = hist?.[h] || 0;
    total += c;
    if (best < 0 || c > (hist?.[best] || 0)) best = h;
  }
  return total >= 8 && best >= 0 ? best * 60 : fallback;
}

const minuteOfDay = (now) => {
  const p = istParts(now);
  return p.h * 60 + p.mi;
};

/** True when a ping of this kind is due now: after its time, within 2 hours, not sent today, at most 4 tries 15 minutes apart. */
async function due(env, kind, now, targetMin) {
  const m = minuteOfDay(now);
  if (m < targetMin || m >= targetMin + 120) return false;
  const day = todayOf(now);
  if ((await getState(env, `last_${kind}_date`)) === day) return false;
  const tries = await json(env, `${kind}_try`, null);
  if (tries?.day === day && (tries.n >= 4 || now - tries.at < 15 * MIN)) return false;
  return true;
}

async function noteTry(env, kind, now) {
  const day = todayOf(now);
  const t = await json(env, `${kind}_try`, null);
  await setState(env, `${kind}_try`, JSON.stringify({ day, n: t?.day === day ? t.n + 1 : 1, at: now }));
}

async function markSent(env, kind, now) {
  await setState(env, `last_${kind}_date`, todayOf(now));
}

/** Days since he last wrote. Pings back off when he goes quiet so Honey never nags. */
async function silentDays(env, now) {
  const last = Number((await getState(env, 'last_inbound_at')) ?? 0);
  return (now - last) / DAY;
}

/** If the ping can only go out as a template, keep the full text for when he taps "Hi Honey". */
async function sendRhythm(env, now, kind, { text, compact, buttons }) {
  const via = await sendProactive(env, ownerNumber(env), text, compact, now, buttons);
  if (via === 'template') await setState(env, 'pending_full', JSON.stringify({ kind, text, buttons: buttons ?? null, at: now }));
  return via;
}

// ---------- morning ----------

export async function buildMorning(env, now, plan = null, step = null) {
  const day = todayOf(now);
  const log = await ensureTop3(env, day);
  let weather = '';
  try {
    weather = weatherLine(await todaysWeather(env));
  } catch {
    /* weather is a bonus */
  }
  const dayStart = startOfISTDay(now);
  const reminders = (
    await env.DB.prepare("SELECT text, due_at FROM reminders WHERE status = 'pending' AND due_at >= ? AND due_at < ? ORDER BY due_at LIMIT 3")
      .bind(dayStart, dayStart + DAY)
      .all()
  ).results;
  const lines = [`Morning ☀️${weather ? ` ${weather}` : ''}`];
  if (plan) {
    lines.push(`Up now (target ${fmt(plan.wake)}). Get outside in the next 30 min for ~20 min of daylight, even if it's cloudy.`);
    if (step?.moved) lines.push(`Wake target moved 15 min earlier today. Goal: ${fmt(plan.goal)}.`);
    if (step?.held) lines.push(`Holding the wake target until your bedtime catches up (you've been in bed ~${fmt(step.avgBed)}).`);
    lines.push(`Last coffee by ${fmt(caffeineCutoff(plan))}. Reply "up" once you're out of bed, and "slept 1:30" with last night's bedtime.`);
  }
  if (log.top3.length) {
    lines.push('Your top 3 today:', ...topLines(log.top3));
  } else {
    lines.push('No top 3 yet. Reply: /top write post; gym; call mom');
  }
  if (reminders.length) lines.push(`⏰ ${reminders.map((r) => `${formatIST(r.due_at).slice(11)} ${r.text}`).join(' · ')}`);
  if (!plan) lines.push('How did you sleep? Reply good, ok or bad.');
  const top = log.top3.length ? ` Today's top 3: ${log.top3.map((i, n) => `${n + 1}) ${i.t}`).join(' ')}.` : '';
  const compact = `Morning! ${plan ? `Wake target ${fmt(plan.wake)}: get up and step into daylight for 20 min.` : ''}${top || (plan ? '' : ' Set your top 3 for today.')} Tap below to chat.`;
  return { text: lines.join('\n'), compact };
}

export async function runMorning(env, now, { force = false } = {}) {
  let plan = await getPlan(env);
  if (!force) {
    if (!(await rhythmEnabled(env))) return { skipped: 'off' };
    if ((await silentDays(env, now)) >= 10) return { skipped: 'quiet' };
    const hist = await json(env, 'reply_hist', null);
    if (!(await due(env, 'morning', now, plan ? plan.wake : usualMinute(hist, 6, 10, 8 * 60)))) return { skipped: 'not-due' };
  }
  let step = null;
  if (plan) {
    const day = todayOf(now);
    const rows = (await env.DB.prepare('SELECT day, bed FROM daily_log WHERE bed IS NOT NULL AND day < ? ORDER BY day DESC LIMIT 3').bind(day).all()).results.reverse();
    step = stepPlan(plan, day, recentBedStrings(rows));
    plan = step.plan;
  }
  await noteTry(env, 'morning', now);
  const msg = await buildMorning(env, now, plan, step);
  await sendRhythm(env, now, 'morning', msg);
  if (plan) await setState(env, 'sleep_plan', JSON.stringify(plan));
  await markSent(env, 'morning', now);
  await setState(env, 'await_sleep', plan ? '' : todayOf(now));
  return { sent: true };
}

// ---------- evening ----------

/** Habits to mention: open today (done yesterday) and ones that slipped two days, which get shrunk instead of nagged. */
export async function habitHints(env, today) {
  const open = [];
  const tiny = [];
  const habits = (await env.DB.prepare('SELECT id, name FROM habits LIMIT 10').all()).results;
  for (const h of habits) {
    const last = (await env.DB.prepare('SELECT MAX(day) AS d FROM habit_logs WHERE habit_id = ?').bind(h.id).first())?.d;
    if (!last) continue;
    const gap = Math.round((dayMs(today) - dayMs(last)) / DAY);
    if (gap === 1) open.push(h.name);
    else if (gap >= 3 && gap <= 14) tiny.push(h.name);
    // gap 0: done today. gap 2: missed once, stay quiet.
  }
  return { open, tiny };
}

export async function buildEvening(env, now) {
  const day = todayOf(now);
  const log = await ensureTop3(env, day);
  const hints = await habitHints(env, day);
  const plan = await getPlan(env);
  const lines = [plan ? `Wind-down 🌙 Bed target ${fmt(bedTarget(plan))}. Dim the lights, turn screen brightness down, nothing exciting. If you're still awake 20 min after getting in bed, get up, stay in dim light and do something dull until sleepy.` : 'Evening check-in 🌙'];
  if (log.top3.length) lines.push(...topLines(log.top3), 'Did you get them done?');
  else lines.push('How was today?');
  if (hints.open.length) lines.push(`Still open: ${hints.open.join(', ')} (reply "done ${hints.open[0]}")`);
  for (const name of hints.tiny.slice(0, 1)) lines.push(`${name} slipped. Do just the 2-minute version today, it counts (reply "done ${name}").`);
  const compact = plan
    ? `Wind-down: bed target ${fmt(bedTarget(plan))}. Dim lights and screens now. Tap below for your check-in.`
    : log.top3.length ? `Evening check-in: did you finish ${log.top3.map((i, n) => `${n + 1}) ${i.t}`).join(' ')}? Tap below.` : 'Evening check-in: how was your day? Tap below.';
  return { text: lines.join('\n'), compact, buttons: log.top3.length ? DONE_BUTTONS : MOOD_BUTTONS, log };
}

export async function runEvening(env, now, { force = false } = {}) {
  if (!force) {
    if (!(await rhythmEnabled(env))) return { skipped: 'off' };
    if ((await silentDays(env, now)) >= 3) return { skipped: 'quiet' };
    const hist = await json(env, 'reply_hist', null);
    const plan = await getPlan(env);
    if (!(await due(env, 'evening', now, plan ? windDownMinute(plan) : usualMinute(hist, 19, 22, 20 * 60 + 30)))) return { skipped: 'not-due' };
    const today = await getLog(env, todayOf(now));
    if (today.top3.length && today.top3.every((i) => i.done) && today.mood) {
      await markSent(env, 'evening', now);
      return { skipped: 'already-done' };
    }
  }
  await noteTry(env, 'evening', now);
  if (istParts(now).wd === 0 && !force) {
    const review = await buildWeekly(env, now);
    await sendRhythm(env, now, 'weekly', review);
  } else {
    const msg = await buildEvening(env, now);
    await sendRhythm(env, now, 'evening', msg);
    await setState(env, 'rh_await', 'done');
  }
  await markSent(env, 'evening', now);
  return { sent: true };
}

// ---------- weekly review (replaces the Sunday evening check-in) ----------

export async function buildWeekly(env, now) {
  const today = todayOf(now);
  const from = dayStr(dayMs(today) - 6 * DAY);
  const rows = (await env.DB.prepare('SELECT * FROM daily_log WHERE day >= ? AND day <= ? ORDER BY day').bind(from, today).all()).results;
  const done = rows.reduce((s, r) => s + r.done_n, 0);
  const total = rows.reduce((s, r) => s + r.total_n, 0);
  const moods = rows.filter((r) => r.mood).map((r) => r.mood);
  const avgMood = moods.length ? moods.reduce((a, b) => a + b, 0) / moods.length : null;
  const focus = rows.reduce((s, r) => s + (r.focus_min || 0), 0);
  const lines = ['Your week 🗓️'];
  const rate = total ? Math.round((done / total) * 100) : null;
  if (total) lines.push(`Top 3: ${done}/${total} done (${rate}%)`);
  if (avgMood !== null) lines.push(`Mood: ${avgMood.toFixed(1)}/5 over ${moods.length} days`);
  if (focus) lines.push(`Focus: ${focus} min`);

  const goodSleep = rows.filter((r) => r.sleep === 'good' && r.mood).map((r) => r.mood);
  const badSleep = rows.filter((r) => r.sleep === 'bad' && r.mood).map((r) => r.mood);
  const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  if (goodSleep.length && badSleep.length) lines.push(`Sleep: mood ${avg(goodSleep).toFixed(1)} after good nights vs ${avg(badSleep).toFixed(1)} after bad ones`);

  for (const l of sleepWeekLines(rows)) lines.push(l);
  const plan = await getPlan(env);
  if (plan) lines.push(`Wake target now ${fmt(plan.wake)} (goal ${fmt(plan.goal)}). Bed target ${fmt(bedTarget(plan))}.`);
  let habitLine = '';
  let weakHabit = null;
  try {
    const habits = (await env.DB.prepare('SELECT id, name FROM habits LIMIT 10').all()).results;
    const parts = [];
    for (const h of habits) {
      const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM habit_logs WHERE habit_id = ? AND day >= ? AND day <= ?').bind(h.id, from, today).first())?.n ?? 0;
      parts.push(`${h.name} ${n}/7`);
      if (n <= 3 && (!weakHabit || n < weakHabit.n)) weakHabit = { name: h.name, n };
    }
    habitLine = parts.join(', ');
  } catch {
    /* habits are optional */
  }
  if (habitLine) lines.push(`Habits: ${habitLine}`);

  let spendTop = null;
  try {
    const spend = await TOOLS.expense_summary(env, { period: 'week' }, { now });
    if (spend.count) {
      spendTop = spend.by_category?.[0];
      lines.push(`Spent ${money(spend.total)}${spendTop ? `, mostly ${spendTop.category} (${money(spendTop.total)})` : ''}. Statement review: /statement`);
    }
  } catch {
    /* spending is optional */
  }

  let change;
  if (rate !== null && rate < 50) change = 'Plan 2 things a day instead of 3 and finish those first.';
  else if (weakHabit) change = `Shrink "${weakHabit.name}" to a 2-minute version and tie it to the gym.`;
  else if (focus < 60) change = 'Add one 25-minute /focus block a day, right after the gym.';
  else if (avgMood !== null && avgMood < 3) change = 'Protect your sleep: lights out 30 minutes earlier on weekdays.';
  else change = 'Keep the same plan and stretch your best habit by 5 minutes.';
  lines.push(`👉 One thing to change: ${change}`);
  const text = lines.join('\n').slice(0, 1500);
  const compact = `Week: ${total ? `${done}/${total} top-3 done, ` : ''}${avgMood !== null ? `mood ${avgMood.toFixed(1)}, ` : ''}focus ${focus} min. Change: ${change} Tap below for the full review.`;
  return { text, compact };
}

// ---------- focus timer ----------

export async function runFocusCheck(env, now) {
  const f = await json(env, 'focus', null);
  if (!f || f.notified || now < f.until) return { skipped: 'none' };
  await setState(env, 'focus', JSON.stringify({ ...f, notified: true }));
  const day = todayOf(now);
  const log = await getLog(env, day);
  log.focus_min = (log.focus_min || 0) + f.min;
  await saveLog(env, log);
  const text = `Focus block done 🎯 ${f.min} min. Today: ${log.focus_min} min focused. Stretch, water, then next one?`;
  await sendProactive(env, ownerNumber(env), text, text, now);
  return { sent: true };
}

// ---------- incoming messages ----------

const reply = (text, buttons) => ({ text, buttons });
const lateNormDiff = (a, b) => lateNorm(a) - lateNorm(b);

async function markDone(env, day, nums) {
  const log = await ensureTop3(env, day);
  for (const n of nums) if (log.top3[n - 1]) log.top3[n - 1].done = true;
  await saveLog(env, log);
  return log;
}

async function setMood(env, day, mood) {
  const log = await getLog(env, day);
  log.mood = mood;
  await saveLog(env, log);
  await setState(env, 'rh_await', '');
}

/**
 * Handles button taps, /top, /focus, /rhythm, /sleep, "done ...", a sleep word and the template's "Hi Honey" button.
 * Returns {text, buttons?} to send, or null to let the normal assistant answer.
 */
export async function rhythmIncoming(env, text, now) {
  const day = todayOf(now);
  const t = text.trim();
  const lower = t.toLowerCase();

  // Tapping the template button: deliver the full message that was too long for the template.
  const pending = await json(env, 'pending_full', null);
  if (pending) {
    await setState(env, 'pending_full', '');
    if (/^hi honey\b/i.test(t) && now - pending.at < 36 * 60 * MIN) return reply(pending.text, pending.buttons ?? undefined);
  }

  // After 1 AM with a sleep plan: one short nudge per night, then the message is handled as usual.
  const planNow = await getPlan(env);
  if (planNow && !lower.startsWith('rh_')) {
    const h = istParts(now).h;
    if (h >= 1 && h < 5 && (await getState(env, 'late_nudge')) !== day) {
      await setState(env, 'late_nudge', day);
      return { text: `It's ${fmt(istParts(now).h * 60 + istParts(now).mi)}. Whatever this is can wait 🌙 If you're awake in bed, get up, keep the light dim and do something dull until you're sleepy.`, passthrough: true };
    }
  }

  if (lower === 'rh_all') {
    const log = await ensureTop3(env, day);
    await markDone(env, day, log.top3.map((_, i) => i + 1));
    await setState(env, 'rh_await', 'mood');
    return reply('All three done, nice work 🎉 How are you feeling?', MOOD_BUTTONS);
  }
  if (lower === 'rh_some') {
    await setState(env, 'rh_await', 'nums');
    return reply('Which ones did you finish? Reply with the numbers, like: 1 3');
  }
  if (lower === 'rh_none') {
    await setState(env, 'rh_await', 'mood');
    return reply('No stress, some days are like that. Tomorrow starts clean. How are you feeling?', MOOD_BUTTONS);
  }
  const mood = /^rh_m([1-5])$/.exec(lower);
  if (mood) {
    await setMood(env, day, Number(mood[1]));
    return reply('Logged. Sleep well 🌙');
  }

  const await_ = await getState(env, 'rh_await');
  if (await_ === 'nums' && /^(?:done\s*)?[1-3](?:[\s,]+[1-3])*$/.test(lower)) {
    const nums = lower.match(/[1-3]/g).map(Number);
    const log = await markDone(env, day, nums);
    await setState(env, 'rh_await', 'mood');
    return reply(`Logged ${log.top3.filter((i) => i.done).length}/${log.top3.length} ✅ How are you feeling?`, MOOD_BUTTONS);
  }
  if (await_ === 'mood' && /^[1-5]$/.test(lower)) {
    await setMood(env, day, Number(lower));
    return reply('Logged. Sleep well 🌙');
  }

  // One-word sleep log after the morning message.
  if ((await getState(env, 'await_sleep')) === day && SLEEP_WORDS[lower]) {
    const log = await getLog(env, day);
    log.sleep = SLEEP_WORDS[lower];
    await saveLog(env, log);
    await setState(env, 'await_sleep', '');
    return reply(log.sleep === 'bad' ? 'Noted. Go easy today, and try lights out earlier tonight.' : 'Noted 👍 Have a great day.');
  }

  if (/^(\/top\b|top\s*:)/.test(lower)) {
    const items = parseTop(t);
    if (items.length) {
      const log = await getLog(env, day);
      log.top3 = items;
      await saveLog(env, log);
      return reply(['Your top 3 today:', ...topLines(items)].join('\n'));
    }
    const log = await ensureTop3(env, day);
    return reply(log.top3.length ? ['Your top 3 today:', ...topLines(log.top3)].join('\n') : 'No top 3 yet. Send: /top write post; gym; call mom');
  }

  const doneMatch = /^done\s+(.+)$/.exec(lower);
  if (doneMatch) {
    const arg = doneMatch[1].trim();
    if (/^[1-3](?:[\s,]+[1-3])*$/.test(arg)) {
      const log = await markDone(env, day, arg.match(/[1-3]/g).map(Number));
      return reply(`Marked. ${log.top3.filter((i) => i.done).length}/${log.top3.length} done today ✅`);
    }
    const habit = await env.DB.prepare('SELECT name FROM habits WHERE name = ?').bind(arg).first();
    if (habit) {
      const r = await HABIT_TOOLS.log_habit(env, { name: habit.name }, { now });
      return reply(`✅ ${r.habit} logged. Streak: ${r.current_streak} day${r.current_streak === 1 ? '' : 's'}.`);
    }
  }

  const focus = /^\/focus\b\s*(.*)$/.exec(lower);
  if (focus) {
    const arg = focus[1].trim();
    if (arg === 'stop') {
      await setState(env, 'focus', '');
      return reply('Focus block cancelled.');
    }
    const n = Number(arg.replace(/\D/g, ''));
    if (!arg || !n) {
      const log = await getLog(env, day);
      return reply(`Focused today: ${log.focus_min || 0} min. Start one with /focus 45`);
    }
    const min = Math.min(Math.max(n, 5), 180);
    await setState(env, 'focus', JSON.stringify({ until: now + min * MIN, min, notified: false }));
    return reply(`Focus mode 🎯 ${min} minutes. Phone down, I'll ping you when it's done.`);
  }

  const sleepCmd = /^\/sleep\b\s*(.*)$/.exec(lower);
  if (sleepCmd) {
    const arg = sleepCmd[1].trim();
    const plan = await getPlan(env);
    const usage = 'Set it up with: /sleep plan <usual wake time> <goal wake time>, for example /sleep plan 9:30 7:00. I start at your real wake time and move it 15 min earlier every 3 days.';
    if (arg === 'off') {
      await setState(env, 'sleep_plan', '');
      return reply('Sleep plan cleared. Back to the normal morning and evening pings.');
    }
    const make = /^plan\s+(\S+)\s+(\S+)$/.exec(arg);
    if (make) {
      const usual = parseClock(make[1]);
      const goal = parseClock(make[2]);
      if (usual === null || goal === null) return reply(usage);
      const p = makePlan(usual, goal, day);
      await setState(env, 'sleep_plan', JSON.stringify(p));
      return reply(
        `Sleep plan on ✅\nWake target ${fmt(p.wake)}${p.goal < p.wake ? ` → ${fmt(p.goal)} (15 min earlier every 3 days)` : ''}.\nBed target ${fmt(bedTarget(p))}.\n` +
          `Morning ping at ${fmt(p.wake)} with a daylight cue, wind-down ping at ${fmt(windDownMinute(p))}. Keep the wake time even on weekends, that matters most. Reply "up" when you're up and "slept 1:30" for last night's bedtime.`,
      );
    }
    const need = /^need\s+(\d+(?:\.\d)?)$/.exec(arg);
    if (need && plan) {
      const h = Number(need[1]);
      if (h < 6 || h > 10) return reply('Sleep need should be between 6 and 10 hours.');
      plan.need = h;
      await setState(env, 'sleep_plan', JSON.stringify(plan));
      return reply(`Sleep need set to ${h} h. Bed target is now ${fmt(bedTarget(plan))}.`);
    }
    if (!plan) return reply(usage);
    return reply(`Sleep plan: wake ${fmt(plan.wake)} (goal ${fmt(plan.goal)}), bed ${fmt(bedTarget(plan))}, wind-down ${fmt(windDownMinute(plan))}, last coffee ${fmt(caffeineCutoff(plan))}. /sleep off clears it.`);
  }

  // Logging for the plan: "up" or "up 9:20", "slept 1:30" / "bed 1:30".
  const plan2 = await getPlan(env);
  if (plan2) {
    const up = /^up(?:\s+(.+))?$/.exec(lower);
    if (up) {
      const given = up[1] ? parseClock(up[1]) : null;
      if (!up[1] || given !== null) {
        const p = istParts(now);
        const woke = given ?? p.h * 60 + p.mi;
        const log = await getLog(env, day);
        log.woke = hhmm(woke);
        await saveLog(env, log);
        const diff = woke - plan2.wake;
        const note = Math.abs(diff) <= 10 ? 'right on target' : diff > 0 ? `${diff} min after target` : `${-diff} min before target`;
        return reply(`Up at ${fmt(woke)} (${note}). Now step outside for ~20 min of daylight ☀️`);
      }
    }
    const slept = /^(?:slept|bed|bedtime|in bed)(?:\s+at)?\s+(.+)$/.exec(lower);
    if (slept) {
      const bed = parseClock(slept[1]);
      if (bed !== null) {
        const log = await getLog(env, day);
        log.bed = hhmm(bed);
        await saveLog(env, log);
        const diff = lateNormDiff(bed, bedTarget(plan2));
        return reply(`Bedtime ${fmt(bed)} logged (${Math.abs(diff) <= 15 ? 'on target' : diff > 0 ? `${diff} min later than target` : `${-diff} min earlier than target`}).`);
      }
    }
  }

  if (/^\/rhythm\b/.test(lower)) {
    const arg = lower.replace(/^\/rhythm\s*/, '');
    if (arg === 'off' || arg === 'on') {
      await setState(env, 'rhythm', arg);
      return reply(arg === 'on' ? 'Daily rhythm is on: one morning message and one evening check-in, nothing else.' : 'Daily rhythm is off. I will only message you for reminders and price alerts.');
    }
    const hist = await json(env, 'reply_hist', null);
    const hm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    const lp = await json(env, 'last_ping', null);
    const on = await rhythmEnabled(env);
    return reply(
      `Daily rhythm is ${on ? 'on' : 'off'}.\nMorning ~${hm(usualMinute(hist, 6, 10, 480))} IST, evening ~${hm(usualMinute(hist, 19, 22, 1230))} IST (they follow when you usually write).\n` +
        `Last ping: ${lp ? `${formatIST(lp.at)} ${lp.ok ? `sent (${lp.via})` : `FAILED ${lp.code ?? ''} ${lp.error ?? ''}`}` : 'none yet'}.\n` +
        'Commands: /top a; b; c · /focus 45 · /sleep 22:45 · /rhythm off',
    );
  }
  return null;
}
