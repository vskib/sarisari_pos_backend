// Old balances, unpaid days, limits for cashiers, offline payments, expenses by GCash, delivery costs, shopping list (migration 020).
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser, uuid } from './harness.js';
import { servicePool, mkProduct, count, asAuthenticated, expectPgCode } from '../db/helpers.js';
import { suggestOrder } from '../../src/shoppingList.js';

let infra, svc, a, owner, cashier, customer, product;
const DAY = 86_400_000;
const ymd = (days = 0) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date(Date.now() + days * DAY));
const ago = (days) => new Date(Date.now() - days * DAY).toISOString();
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const fails = (r, status, code) => assert.deepEqual([r.status, r.body.error?.code], [status, code], JSON.stringify(r.body));
const listed = async () => ok(await a.as(owner).get('/api/customers')).find((row) => row.id === customer);
const credit = async () => ok(await a.as(cashier).get(`/api/customers/${customer}/credit`));
const drawer = async (date = ymd()) => ok(await a.as(owner).get(`/api/cash-drawer?date=${date}`));
const oldBalance = (body = {}, user = owner) => a.as(user).post(`/api/customers/${customer}/old-balances`)
  .send({ id: uuid(), amount_centavos: 5000, owed_since: ymd(-45), ...body });
const pay = (amount_centavos) => a.as(cashier).post(`/api/customers/${customer}/payments`)
  .send({ amount_centavos, payment_method: 'cash', idempotency_key: uuid() });
const payOffline = (body = {}, user = cashier, app = a) => app.as(user).post(`/api/customers/${customer}/payments/offline`)
  .send({ amount_centavos: 1000, payment_method: 'cash', idempotency_key: uuid(), paid_at: ago(0), ...body });
const sell = async (body = {}) => ok(await a.as(cashier).post('/api/checkout/offline').send({
  idempotency_key: uuid(), sold_at: ago(0), cash_received_centavos: 1000, payment_method: 'utang', customer_id: customer,
  items: [{ product_id: product, name: 'Item', unit_price_centavos: 1000, qty: 1, units_per_sale: 1 }], ...body }), 201).sale_id;
const adjust = (body, user = owner) => a.as(user).post(`/api/products/${product}/stock-adjustments`).send({ delta: 10, reason: 'new_delivery', ...body });
const costNow = async () => ok(await a.as(owner).get(`/api/products/${product}`)).cost_centavos;

before(async () => { infra = await startInfra(); svc = servicePool(); a = makeApp(infra); });
after(async () => { await svc.end(); await infra.stop(); });
beforeEach(async () => {
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier');
  customer = ok(await a.as(owner).post('/api/customers').send({ name: 'Suki ' + uuid().slice(0, 6) }), 201).id;
  product = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 100 });
});

describe('old Utang balances', () => {
  it('add to what is owed, but never to sales or the cash drawer', async () => {
    const report = () => a.as(owner).get(`/api/reports/period-sales?from=${ymd()}&to=${ymd()}&period=day`).then((r) => [r.body.data, r.body.reconciliation]);
    const before = [await report(), await drawer()];
    ok(await oldBalance(), 201);
    assert.deepEqual([await report(), await drawer()], before);
    const { customer: person, sales } = await credit();
    assert.equal(person.outstanding_centavos, 5000);
    assert.deepEqual([sales[0].kind, sales[0].balance_centavos, sales[0].owed_since, sales[0].items], ['old_balance', 5000, ymd(-45), []]);
  });

  it('are paid before newer sales, and the cash reaches the drawer', async () => {
    await sell();
    ok(await oldBalance(), 201);
    const before = (await drawer()).expected_cash_centavos;
    assert.equal(ok(await pay(5500), 201).balance_centavos, 500);
    assert.deepEqual((await credit()).sales.map((row) => [row.kind ?? 'sale', row.balance_centavos]), [['sale', 500], ['old_balance', 0]]);
    assert.equal((await drawer()).expected_cash_centavos - before, 5500);
    fails(await pay(501), 422, 'PAYMENT_EXCEEDS_BALANCE');
  });

  it('are saved once, only by the owner, and not for a future date', async () => {
    const body = { id: uuid() };
    ok(await oldBalance(body), 201); ok(await oldBalance(body), 200);
    fails(await oldBalance({ ...body, amount_centavos: 1 }), 409, 'IDEMPOTENCY_KEY_REUSED');
    fails(await oldBalance({}, cashier), 403, 'FORBIDDEN');
    fails(await oldBalance({ owed_since: ymd(1) }), 400, 'INVALID_OLD_BALANCE');
    assert.equal((await listed()).outstanding_centavos, 5000);
    await asAuthenticated(infra.sup, owner, (c) => expectPgCode(c.query('select * from public.customer_old_balances'), '42501'));
  });

  it('can be cancelled, keeping what was already paid', async () => {
    const [wrong, partly] = [uuid(), uuid()];
    ok(await oldBalance({ id: partly, owed_since: ymd(-50) }), 201); ok(await oldBalance({ id: wrong }), 201);
    ok(await pay(2000), 201);
    const cancel = (id, user = owner) => a.as(user).delete(`/api/customers/${customer}/old-balances/${id}`);
    fails(await cancel(wrong, cashier), 403, 'FORBIDDEN');
    fails(await cancel(uuid()), 404, 'OLD_BALANCE_NOT_FOUND');
    assert.equal(ok(await cancel(wrong)).cancelled_centavos, 5000);
    assert.equal(ok(await cancel(wrong)).cancelled_centavos, 0);
    assert.equal(ok(await cancel(partly)).cancelled_centavos, 3000);
    const { customer: person, sales } = await credit();
    assert.equal(person.outstanding_centavos, 0);
    assert.deepEqual(sales.map((row) => [row.id, row.total_centavos, row.paid_centavos, row.balance_centavos]), [[partly, 2000, 2000, 0]]);
    ok(await a.as(owner).delete(`/api/customers/${customer}`));
  });

  it('count toward the limit of the next sale', async () => {
    ok(await a.as(owner).patch(`/api/customers/${customer}`).send({ credit_limit_centavos: 5500 }));
    ok(await oldBalance(), 201);
    fails(await a.as(cashier).post('/api/checkout').send({ idempotency_key: uuid(), items: [{ product_id: product, qty: 1 }],
      cash_received_centavos: 1000, payment_method: 'utang', customer_id: customer }), 422, 'CREDIT_LIMIT_EXCEEDED');
  });
});

it('tells since when Utang is unpaid, and moves on as it is paid', async () => {
  assert.equal((await listed()).oldest_unpaid_on, null);
  await sell({ sold_at: ago(3) });
  ok(await oldBalance(), 201);
  assert.equal((await listed()).oldest_unpaid_on, ymd(-45));
  ok(await pay(5000), 201);
  assert.equal((await listed()).oldest_unpaid_on, ymd(-3));
  ok(await pay(1000), 201);
  assert.equal((await listed()).oldest_unpaid_on, null);
});

it('gives customers added by a cashier the store’s limit, whatever was sent', async () => {
  const add = (user, credit_limit_centavos, app = a) => app.as(user).post('/api/customers').send({ name: 'New', credit_limit_centavos });
  for (const sent of [null, 100_000_000, undefined]) assert.equal(ok(await add(cashier, sent), 201).credit_limit_centavos, 50_000);
  assert.equal(ok(await add(cashier, null, makeApp(infra, { env: { CASHIER_UTANG_LIMIT: '0' } })), 201).credit_limit_centavos, 0);
  assert.equal(ok(await add(owner, null), 201).credit_limit_centavos, null);
  assert.equal(ok(await add(owner, 99_900), 201).credit_limit_centavos, 99_900);
});

describe('Utang payments made without internet', () => {
  it('count on the day the money was received, once', async () => {
    await sell({ sold_at: ago(5) }); await sell({ sold_at: ago(4) });
    const before = [await drawer(ymd(-2)), await drawer()];
    const body = { idempotency_key: uuid(), amount_centavos: 1500, paid_at: ago(2) };
    assert.equal(ok(await payOffline(body), 201).balance_centavos, 500);
    ok(await payOffline(body), 200);
    assert.equal((await drawer(ymd(-2))).hulog_cash_centavos - before[0].hulog_cash_centavos, 1500);
    assert.equal((await drawer()).hulog_cash_centavos, before[1].hulog_cash_centavos);
    assert.equal((await listed()).outstanding_centavos, 500);
  });

  it('are the same payment as an online one whose answer was lost', async () => {
    await sell({ sold_at: ago(1) });
    const idempotency_key = uuid();
    ok(await a.as(cashier).post(`/api/customers/${customer}/payments`).send({ amount_centavos: 400, payment_method: 'cash', idempotency_key }), 201);
    ok(await payOffline({ idempotency_key, amount_centavos: 400 }), 200);
    assert.equal((await listed()).outstanding_centavos, 600);
  });

  it('are accepted after closing time, but not too old or more than is owed', async () => {
    await sell({ sold_at: ago(1) });
    const night = makeApp(infra, { env: { CASHIER_HOURS: '5-24' }, clock: () => Date.parse(`${ymd()}T02:00:00+08:00`) });
    ok(await payOffline({ amount_centavos: 100 }, cashier, night), 201);
    fails(await payOffline({ paid_at: ago(61), amount_centavos: 100 }), 400, 'INVALID_OFFLINE_PAYMENT');
    fails(await payOffline({ amount_centavos: 901 }), 422, 'PAYMENT_EXCEEDS_BALANCE');
    ok(await payOffline({ amount_centavos: 900, paid_at: ago(-1) }), 201);   // a clock that is ahead
    const { rows } = await infra.sup.query('select max(created_at) <= now() as ok from public.credit_ledger where customer_id = $1', [customer]);
    assert.equal(rows[0].ok, true);
  });
});

it('takes only cash expenses out of the drawer, and both out of the profit', async () => {
  const spend = (payment_method) => a.as(owner).post('/api/expenses').send({ expense_date: ymd(), description: 'Load', amount_centavos: 700, payment_method });
  const before = await drawer();
  assert.equal(ok(await spend('ewallet'), 201).payment_method, 'ewallet');
  assert.equal((await drawer()).expected_cash_centavos, before.expected_cash_centavos);
  assert.equal(ok(await spend(undefined), 201).payment_method, 'cash');
  assert.equal((await drawer()).expected_cash_centavos, before.expected_cash_centavos - 700);
  assert.equal((await spend('utang')).status, 400);
  const report = (await a.as(owner).get(`/api/reports/period-sales?from=${ymd()}&to=${ymd()}&period=day`)).body;
  assert.equal(report.reconciliation.business_expenses_centavos, 1400);
});

describe('what a delivery cost', () => {
  it('sets the cost of one piece for the next sales only', async () => {
    const costOf = async (sale) => (await infra.sup.query(
      'select c.unit_cost_centavos::int as cost from public.sale_items i join public.sale_item_costs c on c.sale_item_id = i.id where i.sale_id = $1', [sale])).rows[0].cost;
    const first = await sell();
    const saved = ok(await adjust({ delta: 12, total_cost_centavos: 9000, note: 'Puregold' }), 201);
    assert.deepEqual([saved.stock_qty, saved.cost_centavos, await costNow()], [111, 750, 750]);
    assert.deepEqual([await costOf(first), await costOf(await sell())], [600, 750]);
    const [move] = ok(await a.as(owner).get(`/api/inventory/movements?productId=${product}&pageSize=2`)).filter((row) => row.reason === 'new_delivery');
    assert.deepEqual([move.delta, move.total_cost_centavos, move.note], [12, 9000, 'Puregold']);
  });

  it('is optional, and only for deliveries by the owner', async () => {
    ok(await adjust({}), 201);
    assert.equal(await costNow(), 600);
    assert.equal((await adjust({ delta: -1, reason: 'damaged', total_cost_centavos: 100 })).status, 400);
    assert.equal((await adjust({ total_cost_centavos: 0 })).status, 400);
    fails(await adjust({ total_cost_centavos: 100 }, cashier), 403, 'FORBIDDEN');
    ok(await adjust({ delta: 1000, total_cost_centavos: 100 }), 201);
    assert.equal(await costNow(), 1);   // never 0, which means "not known"
  });
});

describe('shopping list', () => {
  it('suggests two weeks of sales on top of the alert, in whole bundles', () => {
    const p = { stock_qty: 3, low_stock_threshold: 5, pack_size: null };
    assert.equal(suggestOrder(p, 60, 30), 30);
    assert.equal(suggestOrder({ ...p, pack_size: 12 }, 60, 30), 36);
    assert.equal(suggestOrder(p, 0, 30), 2);
    assert.equal(suggestOrder({ ...p, stock_qty: 5 }, 0, 30), 1);
    assert.equal(suggestOrder(p, 7, 0.5), 16);   // a new product is not judged by one day
  });

  it('has every low product, without counting restocked voids', async () => {
    const low = await mkProduct(svc, owner, { price: 1000, cost: 600, stock: 10, threshold: 5 });
    const buy = (qty) => sell({ cash_received_centavos: 1000 * qty, items: [{ product_id: low, name: 'Low', unit_price_centavos: 1000, qty, units_per_sale: 1 }] });
    await buy(7);
    ok(await a.as(owner).post(`/api/sales/${await buy(2)}/void`).send({ reason: 'Wrong', refund_method: 'cash', restock: true }));
    const rows = ok(await a.as(owner).get('/api/inventory/shopping-list'));
    const row = rows.find((item) => item.id === low);
    assert.deepEqual([row.stock_qty, row.sold_qty, row.suggested_qty, row.cost_centavos], [3, 7, 16, 600]);
    assert.equal(rows.some((item) => item.id === product), false);
    assert.equal(rows.length, await count(infra.sup, 'low_stock_products'));
  });
});
