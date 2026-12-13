// Cashier accounts work from 5:00 AM to midnight. After that the owner's PIN opens one for an hour.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { isStoreOpen } from '../../src/storeHours.js';
import { loadConfig } from '../../src/config.js';

let infra, a, owner, cashier, now;
const at = (time) => Date.parse(`2026-12-14T${time}+08:00`);
const list = (user = cashier, token) => { const r = a.as(user).get('/api/products'); return token ? r.set('X-Owner-Unlock', token) : r; };
const unlock = (pin = '2468', user = cashier) => a.as(user).post('/api/staff/unlock').send({ pin });

before(async () => { infra = await startInfra(); a = makeApp(infra, { clock: () => now, env: { CASHIER_HOURS: '5-24' } }); });
after(() => infra.stop());
beforeEach(async () => {
  now = at('02:00:00');
  await infra.sup.query(`update public.profiles set is_active = false where role = 'owner'`);
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier');
  assert.equal((await a.as(owner).put('/api/me/pin').send({ pin: '2468' })).status, 204);
});

it('knows when the store is open', () => {
  const open = (time, hours = { open: 5, close: 24 }) => isStoreOpen(hours, at(time));
  assert.deepEqual(['04:59:59', '05:00:00', '23:59:59', '00:19:59', '00:20:00'].map((t) => open(t)), [false, true, true, true, false]);
  assert.deepEqual(['21:59:00', '22:19:00', '22:20:00', '00:05:00'].map((t) => open(t, { open: 6, close: 22 })), [true, true, false, false]);
  assert.ok(['00:00:00', '03:00:00', '23:59:00'].every((t) => open(t, { open: 0, close: 24 })));
  const env = { SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40) };
  assert.deepEqual(loadConfig(env).cashierHours, { open: 5, close: 24 });
  for (const CASHIER_HOURS of ['22-5', '5-25', 'late']) assert.throws(() => loadConfig({ ...env, CASHIER_HOURS }));
});

describe('when the store is closed', () => {
  it('locks cashiers but not the owner, and keeps the cashier signed in', async () => {
    const closed = await list();
    assert.deepEqual([closed.status, closed.body.error.code, closed.body.error.now], [423, 'STORE_CLOSED', new Date(now).toISOString()]);
    assert.equal((await list(owner)).status, 200);
    const me = await a.as(cashier).get('/api/me');
    assert.deepEqual([me.status, me.body.data.cashier_hours], [200, { open: 5, close: 24 }]);
    now = at('05:00:00');
    assert.equal((await list()).status, 200);
  });

  it('opens one account for an hour with the owner’s PIN', async () => {
    const other = await seedUser(infra.sup, 'cashier');
    const { token, until } = (await unlock()).body.data;
    assert.equal(Date.parse(until) - now, 3_600_000);
    assert.equal((await list(cashier, token)).status, 200);
    assert.equal((await list()).status, 423, 'another device stays locked');
    assert.equal((await list(other, token)).status, 423, 'another cashier stays locked');
    const later = `${Number(token.split('.')[0]) + 3_600_000}.${token.split('.')[1]}`;
    assert.equal((await list(cashier, later)).status, 423, 'the time cannot be changed');
    now += 3_600_000;
    assert.equal((await list(cashier, token)).status, 423);
  });

  it('refuses a wrong PIN, the cashier’s own PIN, and too many tries', async () => {
    now = at('12:00:00');
    assert.equal((await a.as(cashier).put('/api/me/pin').send({ pin: '1597' })).status, 204);
    now = at('02:00:00');
    for (let i = 0; i < 5; i += 1) assert.equal((await unlock('1597')).body.error.code, 'WRONG_PIN');
    assert.equal((await unlock()).body.error.code, 'PIN_LOCKED');
  });

  it('still accepts sales that were made without internet', async () => {
    const r = await a.as(cashier).post('/api/checkout/offline').send({ idempotency_key: uuid(), sold_at: new Date().toISOString(),
      items: [{ product_id: null, name: 'Yelo', unit_price_centavos: 500, qty: 1, units_per_sale: 1 }], cash_received_centavos: 500, payment_method: 'cash', customer_id: null });
    assert.ok(r.status < 300, JSON.stringify(r.body));
  });
});
