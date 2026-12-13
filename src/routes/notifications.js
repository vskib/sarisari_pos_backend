import { Router } from 'express';
import { unwrap } from '../errors.js';
import { deleteOldEvents } from '../securityEvents.js';
import { addDays, loadCashDays, manilaDate, manilaToday } from '../cashDays.js';

const DAYS = 7;
const MOST = 30;
const WRONG_PINS = 3;   // in one day on one account; fewer is usually just a typing mistake

/** What the owner would want to know about, worked out from the store's records. Nothing extra is saved for it. */
export function notificationRoutes({ db, mw, clock, logger }) {
  const r = Router();
  const { requireAuth, requireOwner } = mw;

  async function cashDifferences(me) {
    const today = manilaToday();
    const from = addDays(today, 1 - DAYS);
    const counts = unwrap(await db.from('cash_drawers').select('business_date, updated_at, updated_by')
      .gte('business_date', from).lte('business_date', today).not('counted_cash_centavos', 'is', null).order('business_date'));
    const theirs = counts.filter((count) => count.updated_by !== me);
    if (!theirs.length) return [];
    const days = new Map((await loadCashDays(db, theirs[0].business_date, theirs.at(-1).business_date)).map((day) => [day.date, day]));
    const found = theirs.map((count) => {
      const day = days.get(count.business_date);
      return {
        id: `cash:${day.date}:${count.updated_at}`, type: 'cash_difference', at: count.updated_at, date: day.date,
        counted_centavos: day.counted_cash_centavos, expected_centavos: day.expected_cash_centavos,
      };
    }).filter((row) => row.counted_centavos !== row.expected_centavos);
    // While the store is still selling, an earlier count is simply out of date. It is not a shortage.
    const current = found.find((row) => row.date === today);
    return current && await cashMovedSince(current.at) ? found.filter((row) => row !== current) : found;
  }

  async function pinEvents(since) {
    const { data, error } = await db.from('security_events').select('id, type, purpose, created_at, profile_id, sale_id, by:profiles(full_name), sale:sales(total_centavos)')
      .gte('created_at', since).order('created_at', { ascending: false }).limit(1000);
    // The rest of the bell still works when migration 017 or 021 was not run yet.
    if (error) { logger.error('[notifications] security events', error.message); return []; }
    const cleaned = await deleteOldEvents(db);
    if (cleaned.error) logger.error('[notifications] cleanup', cleaned.error.message);
    const opened = data.filter((row) => row.type === 'after_hours_opened')
      .map((row) => ({ id: `opened:${row.id}`, type: 'after_hours_opened', at: row.created_at, name: row.by.full_name }));
    const offline = data.filter((row) => row.type === 'offline_sale_check')
      .map((row) => ({
        id: `offline:${row.id}`, type: row.purpose, at: row.created_at, name: row.by.full_name,
        sale_id: row.sale_id, total_centavos: Number(row.sale.total_centavos),
      }));
    const tries = new Map();   // one line for each account, day and purpose; the newest try gives the time
    for (const row of data.filter((item) => item.type === 'wrong_pin')) {
      const key = `${row.profile_id}:${manilaDate(row.created_at)}:${row.purpose}`;
      const group = tries.get(key) ?? { id: `pins:${key}`, type: 'wrong_pins', at: row.created_at, name: row.by.full_name, purpose: row.purpose, count: 0 };
      group.count += 1;
      tries.set(key, group);
    }
    return [...opened, ...offline, ...[...tries.values()].filter((group) => group.count >= WRONG_PINS)];
  }

  async function cashMovedSince(at) {
    const some = (table) => db.from(table).select('*', { count: 'exact', head: true });
    const answers = await Promise.all([
      some('sales').eq('payment_method', 'cash').gt('created_at', at),
      some('credit_ledger').eq('entry_type', 'payment').eq('payment_method', 'cash').gt('created_at', at),
      some('sale_voids').eq('refund_method', 'cash').gt('voided_at', at),
      some('cash_movements').gt('created_at', at),
      some('business_expenses').eq('payment_method', 'cash').gt('created_at', at),
    ]);
    return answers.some((answer) => { unwrap(answer); return answer.count > 0; });
  }

  r.get('/notifications', requireAuth, requireOwner, async (req, res) => {
    const now = new Date(clock()).toISOString();   // before reading, so nothing that happens meanwhile is missed next time
    const since = new Date(Date.parse(now) - DAYS * 86_400_000).toISOString();
    const [shifts, voids, empty, cash, pins] = await Promise.all([
      db.from('cashier_shifts').select('profile_id, started_at, notified_at, by:profiles(full_name)').gte('started_at', since),
      db.from('sale_voids').select('sale_id, reason, voided_at, by:profiles!sale_voids_voided_by_fkey(full_name), sale:sales(total_centavos)')
        .neq('voided_by', req.user.id).gte('voided_at', since).order('voided_at', { ascending: false }).limit(MOST),
      db.from('inventory_movements').select('product_id, created_at, product:products!inner(name, stock_qty, is_active)')
        .eq('qty_after', 0).eq('product.stock_qty', 0).eq('product.is_active', true)
        .gte('created_at', since).order('created_at', { ascending: false }).limit(200),
      cashDifferences(req.user.id),
      pinEvents(since),
    ]);
    const products = new Map();   // only the last time each one ran out
    for (const row of unwrap(empty)) if (!products.has(row.product_id)) products.set(row.product_id, row);
    const data = [
      ...unwrap(shifts).map((row) => ({
        id: `shift:${row.profile_id}:${row.started_at}`, type: 'shift_started',
        at: row.notified_at ?? row.started_at,   // a start without internet is only known later
        started_at: row.started_at, name: row.by.full_name,
      })),
      ...unwrap(voids).map((row) => ({
        id: `void:${row.sale_id}`, type: 'sale_voided', at: row.voided_at, sale_id: row.sale_id,
        name: row.by.full_name, reason: row.reason, total_centavos: Number(row.sale.total_centavos),
      })),
      ...[...products.values()].map((row) => ({
        id: `out:${row.product_id}:${row.created_at}`, type: 'out_of_stock', at: row.created_at, product_name: row.product.name,
      })),
      ...cash,
      ...pins,
    ].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, MOST);
    res.json({ data, now });
  });

  return r;
}
