import { getState, setState } from './db.js';
import { sendButtons, sendTemplate, sendText } from './whatsapp.js';

const WINDOW_MS = 23.5 * 60 * 60 * 1000;
const REENGAGEMENT_ERROR = 131047;

export async function inReplyWindow(env, nowMs) {
  const lastInbound = Number((await getState(env, 'last_inbound_at')) ?? 0);
  return nowMs - lastInbound < WINDOW_MS;
}

/**
 * Message the owner outside a conversation. Inside the 24-hour window we send normal text;
 * otherwise (or if WhatsApp says the window is closed) we use the approved template with `compact` text.
 */
async function deliver(env, to, text, compact, nowMs, buttons) {
  if (await inReplyWindow(env, nowMs)) {
    try {
      if (buttons?.length) {
        try {
          await sendButtons(env, to, text, buttons);
          return 'buttons';
        } catch (error) {
          if (error.code === REENGAGEMENT_ERROR) throw error;
        }
      }
      await sendText(env, to, text);
      return 'text';
    } catch (error) {
      if (error.code !== REENGAGEMENT_ERROR) throw error;
    }
  }
  await sendTemplate(env, to, env.TEMPLATE_NAME || 'reminder', env.TEMPLATE_LANG || 'en', compact);
  return 'template';
}

/** Remembers the outcome of the last proactive message so a silent failure is visible (see /selftest and /rhythm). */
async function record(env, nowMs, result) {
  try {
    await setState(env, 'last_ping', JSON.stringify({ at: nowMs, ...result }));
  } catch {
    /* bookkeeping only */
  }
}

export async function sendProactive(env, to, text, compact, nowMs, buttons) {
  try {
    const via = await deliver(env, to, text, compact, nowMs, buttons);
    await record(env, nowMs, { ok: true, via });
    return via;
  } catch (error) {
    await record(env, nowMs, { ok: false, code: error.code ?? null, error: String(error.message).slice(0, 140) });
    throw error;
  }
}
