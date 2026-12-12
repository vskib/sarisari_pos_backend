import { Router } from 'express';
import { AppError, unwrap } from '../errors.js';
import { dayStart, manilaToday } from '../cashDays.js';
import { shiftEmail } from '../mailer.js';
import { validate, shiftStart } from '../validation.js';

/** A cashier says they are about to sell: the owner is emailed once a day and can see who is active. */
export function shiftRoutes({ db, auth, mw, config, mailer, logger }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;
  const requireCashier = (req, res, next) => {
    if (req.user.role !== 'cashier') throw new AppError(403, 'FORBIDDEN', 'Only cashiers start a shift.');
    next();
  };

  async function emailOwners(cashier, startedAt) {
    const owners = unwrap(await db.from('profiles').select('id').eq('role', 'owner').eq('is_active', true));
    const emails = (await Promise.all(owners.map((owner) => auth.getEmail(owner.id)))).filter(Boolean);
    if (!emails.length) throw new Error('No owner has an email address.');
    await mailer.send({ to: emails, ...shiftEmail({ cashier, store: config.storeName, startedAt }) });
  }

  // Safe to repeat: the first start of the day is kept, and only one email is sent.
  r.post('/shift', requireAuth, requireCashier, mw.limiters.admin, validate({ body: shiftStart }), async (req, res) => {
    const id = req.user.id;
    const today = manilaToday();
    const now = Date.now();
    // Without internet the phone reports the start later. Its clock may be wrong, so keep the time within today.
    const asked = Date.parse(req.valid.body.started_at ?? '') || now;
    const started_at = new Date(Math.min(now, Math.max(asked, Date.parse(dayStart(today))))).toISOString();
    const row = { profile_id: id, shift_date: today, started_at, last_seen_at: new Date(now).toISOString(), notified_at: null };
    unwrap(await db.from('cashier_shifts').upsert(row, { onConflict: 'profile_id', ignoreDuplicates: true }));
    unwrap(await db.from('cashier_shifts').update(row).eq('profile_id', id).lt('shift_date', today));

    if (mailer) {
      // Claimed before sending, so two requests at the same time cannot both send it.
      const claimed = unwrap(await db.from('cashier_shifts').update({ notified_at: new Date().toISOString() })
        .eq('profile_id', id).eq('shift_date', today).is('notified_at', null).select('started_at'));
      if (claimed.length) {
        try { await emailOwners(req.user.full_name, claimed[0].started_at); }
        catch (e) {
          logger.error('[shift] email failed', e?.message);
          unwrap(await db.from('cashier_shifts').update({ notified_at: null }).eq('profile_id', id));
        }
      }
    }
    const shift = unwrap(await db.from('cashier_shifts').select('started_at, notified_at').eq('profile_id', id).single());
    res.json({ data: { started_at: shift.started_at, owner_notified: Boolean(shift.notified_at) } });
  });

  // Sent every minute while a cashier has the app open.
  r.post('/shift/seen', requireAuth, requireCashier, async (req, res) => {
    unwrap(await db.from('cashier_shifts').update({ last_seen_at: new Date().toISOString() }).eq('profile_id', req.user.id));
    res.status(204).send();
  });

  // The age is worked out here, so a wrong clock on the owner's phone does not matter.
  r.get('/shifts', requireAuth, requireOwner, async (req, res) => {
    const rows = unwrap(await db.from('cashier_shifts').select('profile_id, shift_date, started_at, last_seen_at, notified_at'));
    res.json({ data: rows.map((row) => ({ ...row, active: Date.now() - Date.parse(row.last_seen_at) < 3 * 60_000 })) });
  });

  return r;
}
