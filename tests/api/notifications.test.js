// The owner's bell: cashiers starting, voids, cash that does not match, and products that ran out.
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct } from '../db/helpers.js';

let infra, svc, a, owner, cashier;
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const bell = async (type) => ok(await a.as(owner).get('/api/notifications')).filter((row) => row.type === type);
const sell = async (product_id, qty = 1) => ok(await a.as(cashier).post('/api/checkout')
  .send({ idempotency_key: uuid(), items: [{ product_id, qty }], cash_received_centavos: 100_000 }), 201);
const drawer = async () => ok(await a.as(owner).get(`/api/cash-drawer?date=${today}`));
const count = async (counted_cash_centavos, user = cashier) => ok(await a.as(user).put(`/api/cash-drawer?date=${today}`).send({ counted_cash_centavos }));

before(async () => { infra = await startInfra(); svc = servicePool(); a = makeApp(infra); });
after(async () => { await svc.end(); await infra.stop(); });
beforeEach(async () => {
  await infra.sup.query(`update public.profiles set is_active = false where role = 'owner'`);
  await infra.sup.query('delete from public.cash_drawers');
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier', { name: 'Ana Reyes' });
});

describe('notifications for the owner', () => {
  it('tells when a cashier started', async () => {
    ok(await a.as(cashier).post('/api/shift').send({}));
    assert.equal((await bell('shift_started')).filter((row) => row.name === 'Ana Reyes').length >= 1, true);
  });

  it('tells about a void by a cashier, but not by the owner themselves', async () => {
    ok(await a.as(owner).put('/api/me/pin').send({ pin: '2468' }), 204);
    const p = await mkProduct(svc, owner, { price: 1000, stock: 10 });
    const [theirs, mine] = [await sell(p, 2), await sell(p)];
    const body = { reason: 'Wrong item', refund_method: 'cash', restock: true };
    ok(await a.as(cashier).post(`/api/sales/${theirs.sale_id}/void`).send({ ...body, owner_pin: '2468' }));
    ok(await a.as(owner).post(`/api/sales/${mine.sale_id}/void`).send(body));
    const rows = await bell('sale_voided');
    const row = rows.find((item) => item.sale_id === theirs.sale_id);
    assert.deepEqual([row.name, row.reason, row.total_centavos], ['Ana Reyes', 'Wrong item', 2000]);
    assert.equal(rows.some((item) => item.sale_id === mine.sale_id), false);
  });

  it('tells when a product ran out, until it is restocked', async () => {
    const name = `Sardinas ${uuid().slice(0, 6)}`;
    const p = await mkProduct(svc, owner, { name, stock: 2 });
    const shown = async () => (await bell('out_of_stock')).filter((row) => row.product_name === name).length;
    await sell(p);
    assert.equal(await shown(), 0);
    await sell(p);
    assert.equal(await shown(), 1);
    ok(await a.as(owner).post(`/api/products/${p}/stock-adjustments`).send({ delta: 5, reason: 'new_delivery' }), 201);
    assert.equal(await shown(), 0);
  });

  it('tells when the cash does not match, but not for an old count while the store is still selling', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 10 });
    await sell(p);
    const { expected_cash_centavos: expected } = await drawer();
    await count(expected);
    assert.equal((await bell('cash_difference')).length, 0);
    await count(Math.max(0, expected - 500));
    const [row] = await bell('cash_difference');
    assert.deepEqual([row.date, row.counted_centavos, row.expected_centavos], [today, Math.max(0, expected - 500), expected]);
    await sell(p);
    assert.equal((await bell('cash_difference')).length, 0);
    await count(0, owner);
    assert.equal((await bell('cash_difference')).length, 0, 'the owner counted it, so they already know');
  });

  it('tells about repeated wrong PINs and accounts opened after hours, but not one typing mistake', async () => {
    const night = makeApp(infra, { clock: () => Date.parse('2026-12-14T02:00:00+08:00'), env: { CASHIER_HOURS: '5-24' } });
    const unlock = (pin) => night.as(cashier).post('/api/staff/unlock').send({ pin });
    const mine = async (type) => (await bell(type)).filter((row) => row.id.includes(cashier) || row.name === 'Bea Night');
    await infra.sup.query(`update public.profiles set full_name = 'Bea Night' where id = $1`, [cashier]);
    ok(await a.as(owner).put('/api/me/pin').send({ pin: '2468' }), 204);
    for (let i = 0; i < 2; i += 1) assert.equal((await unlock('1111')).body.error.code, 'WRONG_PIN');
    assert.equal((await mine('wrong_pins')).length, 0);
    await unlock('1111');
    const [tries] = await mine('wrong_pins');
    assert.deepEqual([tries.name, tries.count, tries.purpose], ['Bea Night', 3, 'after_hours']);
    assert.equal((await mine('after_hours_opened')).length, 0);
    ok(await unlock('2468'));
    assert.equal((await mine('after_hours_opened')).length, 1);
    const { rows } = await infra.sup.query('select * from public.security_events where profile_id = $1', [cashier]);
    assert.equal(JSON.stringify(rows).includes('1111'), false, 'the PIN is never saved');
  });

  it('tells about an offline sale below the list price, and one over the Utang limit', async () => {
    const p = await mkProduct(svc, owner, { price: 1000, stock: 50 });
    const customer = ok(await a.as(owner).post('/api/customers').send({ name: 'Suki ' + uuid().slice(0, 6), credit_limit_centavos: 1500 }), 201).id;
    const offline = async (unit_price_centavos, qty, extra = {}, user = cashier) => ok(await a.as(user).post('/api/checkout/offline').send({
      idempotency_key: uuid(), sold_at: new Date().toISOString(), items: [{ product_id: p, name: 'x', unit_price_centavos, qty, units_per_sale: 1 }],
      cash_received_centavos: unit_price_centavos * qty, payment_method: 'cash', customer_id: null, ...extra }), 201).sale_id;
    const utang = { payment_method: 'utang', customer_id: customer };
    const right = await offline(1000, 1);
    const cheap = await offline(1, 5);
    const within = await offline(1000, 1, utang);
    const over = await offline(1000, 1, utang);
    const mine = await offline(1, 1, {}, owner);
    const ids = async (type) => (await bell(type)).map((row) => row.sale_id).filter((id) => [right, cheap, within, over, mine].includes(id));
    assert.deepEqual([await ids('offline_price'), await ids('offline_limit')], [[cheap], [over]]);
  });

  it('deletes PIN events after 30 days', async () => {
    const add = (days) => infra.sup.query(`insert into public.security_events (type, purpose, profile_id, created_at) values ('wrong_pin', 'void', $1, now() - make_interval(days => $2))`, [cashier, days]);
    await add(31); await add(29);
    ok(await a.as(owner).get('/api/notifications'));
    const { rows } = await infra.sup.query('select 1 from public.security_events where profile_id = $1', [cashier]);
    assert.equal(rows.length, 1);
  });

  it('keeps working when an event cannot be saved or read', async () => {
    const broken = makeApp(infra, { clock: () => Date.parse('2026-12-14T02:00:00+08:00'), env: { CASHIER_HOURS: '5-24' },
      wrapDb: (db) => new Proxy(db, { get: (target, key) => (key === 'from'
        ? (table) => target.from(table === 'security_events' ? 'not_there' : table)
        : typeof target[key] === 'function' ? target[key].bind(target) : target[key]) }) });
    ok(await a.as(owner).put('/api/me/pin').send({ pin: '2468' }), 204);
    ok(await broken.as(cashier).post('/api/staff/unlock').send({ pin: '2468' }));
    ok(await broken.as(owner).get('/api/notifications'));
  });

  it('is only for the owner', async () => {
    assert.equal((await a.as(cashier).get('/api/notifications')).status, 403);
  });
});
