import { unwrap } from './errors.js';

const KEEP_DAYS = 30;

/** Remembers something for the owner's bell. The PIN itself is never saved. A failure here must not stop anyone's work. */
export async function recordEvent({ db, logger }, user, type, purpose) {
  try {
    unwrap(await db.from('security_events').insert({ type, purpose, profile_id: user.id }));
  } catch (e) { logger.error('[security] event not saved', e?.cause?.message ?? e?.message); }
}

/** Removes what is older than the user agreement promises. Runs whenever the owner's bell looks for news. */
export const deleteOldEvents = (db) => db.from('security_events').delete().lt('created_at', new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString());

/** Runs a PIN check, and remembers when the PIN typed on a cashier's account was wrong. */
export async function watchPin(ctx, user, purpose, check) {
  try { return await check(); }
  catch (e) {
    if (user.role === 'cashier' && ['WRONG_PIN', 'PIN_LOCKED'].includes(e.code)) await recordEvent(ctx, user, 'wrong_pin', purpose);
    throw e;
  }
}
