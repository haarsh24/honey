// Sleep Reset for a delayed sleep phase (falling asleep late): fixed wake time, morning daylight, dim evenings,
// and shifting the whole schedule earlier in small steps. Pure helpers here; rhythm.js sends the messages.
const DAY = 1440;
const norm = (m) => ((Math.round(m) % DAY) + DAY) % DAY;

/** "9", "9:30", "9.30pm", "07:00" -> minutes after midnight, or null. */
export function parseClock(input) {
  const m = /^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/i.exec(String(input ?? '').trim());
  if (!m) return null;
  let h = Number(m[1]);
  const mi = m[2] ? Number(m[2]) : 0;
  const ap = m[3]?.toLowerCase();
  if (mi > 59) return null;
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === 'pm' && h < 12) h += 12;
    if (ap === 'am' && h === 12) h = 0;
  } else if (h > 23) return null;
  return h * 60 + mi;
}

export function fmt(minutes) {
  const m = norm(minutes);
  const h = Math.floor(m / 60);
  return `${h % 12 || 12}:${String(m % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

export const hhmm = (minutes) => `${String(Math.floor(norm(minutes) / 60)).padStart(2, '0')}:${String(norm(minutes) % 60).padStart(2, '0')}`;

/** Bedtimes after midnight count as "late evening" so averages work: 01:30 -> 25:30. */
export const lateNorm = (m) => (norm(m) < 12 * 60 ? norm(m) + DAY : norm(m));

export function makePlan(usualWake, goalWake, today, need = 7.5) {
  return { wake: usualWake, goal: Math.min(goalWake, usualWake), need, stepped: today };
}

export const bedTarget = (plan) => norm(plan.wake - plan.need * 60);

/** When the wind-down message goes out: 90 minutes before bed, kept between 8:30 PM and 11:30 PM. */
export function windDownMinute(plan) {
  const t = norm(bedTarget(plan) - 90);
  if (t < 12 * 60) return 23 * 60 + 30;
  return Math.min(Math.max(t, 20 * 60 + 30), 23 * 60 + 30);
}

/** Latest caffeine time: 8 hours before the bed target. */
export const caffeineCutoff = (plan) => norm(bedTarget(plan) - 8 * 60);

/**
 * Every 3 days the wake target moves 15 minutes earlier until the goal, unless the last logged bedtimes are more than
 * 45 minutes later than the bed target (then it holds, so the plan follows what he can actually do).
 */
export function stepPlan(plan, today, recentBeds) {
  const days = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${plan.stepped}T00:00:00Z`)) / 86400000);
  if (plan.wake <= plan.goal || days < 3) return { plan, moved: false, held: false };
  const beds = recentBeds.filter(Boolean).map((b) => lateNorm(parseClock(b) ?? 0));
  if (beds.length >= 2) {
    const avg = beds.reduce((a, b) => a + b, 0) / beds.length;
    if (avg > lateNorm(bedTarget(plan)) + 45) return { plan, moved: false, held: true, avgBed: norm(avg) };
  }
  return { plan: { ...plan, wake: Math.max(plan.goal, plan.wake - 15), stepped: today }, moved: true, held: false };
}

const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => (a.length < 2 ? 0 : Math.sqrt(avg(a.map((x) => (x - avg(a)) ** 2))));

/** Lines for the weekly review from daily_log rows {day, bed, woke}. Needs at least 3 logged nights. */
export function sleepWeekLines(rows) {
  const logged = rows.filter((r) => r.bed && r.woke && parseClock(r.bed) !== null && parseClock(r.woke) !== null);
  if (logged.length < 3) return [];
  const beds = logged.map((r) => lateNorm(parseClock(r.bed)));
  const wakes = logged.map((r) => parseClock(r.woke));
  const lines = [`Sleep: bed ~${fmt(avg(beds))}, up ~${fmt(avg(wakes))} (${logged.length} nights logged)`];
  lines.push(`Bedtime varied by about ±${Math.round(sd(beds))} min`);
  const wd = (r) => new Date(`${r.day}T00:00:00Z`).getUTCDay();
  const weekend = logged.filter((r) => [0, 6].includes(wd(r))).map((r) => parseClock(r.woke));
  const week = logged.filter((r) => ![0, 6].includes(wd(r))).map((r) => parseClock(r.woke));
  if (weekend.length && week.length) {
    const drift = Math.round(avg(weekend) - avg(week));
    if (Math.abs(drift) >= 45) lines.push(`Weekend wake-ups ran ${Math.abs(drift)} min ${drift > 0 ? 'later' : 'earlier'} than weekdays, which pulls your clock back`);
  }
  return lines;
}

/** Average of the last logged bedtimes for the hold rule. */
export const recentBedStrings = (rows) => rows.slice(-3).map((r) => r.bed);
