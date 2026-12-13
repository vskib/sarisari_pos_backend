// Access rules that can be checked without a database: every table answers from a small list kept here.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import supertest from 'supertest';
import { createApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { manilaToday } from '../../src/cashDays.js';
import { isPhoto } from '../../src/photos.js';

const [owner, coOwner, cashier, product] = [uuid(), uuid(), uuid(), uuid()];
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
let writes, calls, file;

function fakeDb() {
  const tables = () => ({
    profiles: [[owner, 'owner'], [coOwner, 'owner'], [cashier, 'cashier']].map(([id, role]) => ({ id, role, full_name: role, is_active: true })),
    products: [{ id: product, name: 'Soap', sale_mode: 'individual', pack_size: null, image_path: 'products/old.webp', is_active: true }],
  });
  const answer = (value) => ({ data: value, error: null, count: Array.isArray(value) ? value.length : 1 });
  return {
    async rpc(name, args) { calls.push([name, args]); return answer({ id: product }); },
    from(table) {
      let rows = tables()[table] ?? [];
      const query = new Proxy({}, { get: (_, key) => {
        if (key === 'then') return (done, failed) => Promise.resolve(answer(rows)).then(done, failed);
        if (key === 'maybeSingle' || key === 'single') return async () => answer(rows[0] ?? null);
        return (...args) => {
          calls.push([table, key, ...args]);
          if (['insert', 'update', 'upsert', 'delete'].includes(key)) writes.push([table, key, args[0]]);
          if (key === 'eq') rows = rows.filter((row) => !(args[0] in row) || row[args[0]] === args[1]);
          return query;
        };
      } });
      return query;
    },
  };
}
const config = loadConfig({ NODE_ENV: 'test', SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40), CASHIER_HOURS: '0-24' });
const auth = { verifyToken: async (token) => ({ id: token }), setBanned: async () => {}, setPassword: async () => {} };
const app = supertest(createApp({ config, db: fakeDb(), auth, photos: { read: async () => file }, logger: { error() {} } }));
const send = (user, method, path, body) => { const r = app[method](path).set('Authorization', `Bearer ${user}`); return body ? r.send(body) : r; };

beforeEach(() => { writes = []; calls = []; file = JPG; });

describe('cash drawer', () => {
  const days = () => calls.filter(([table, key]) => table === 'cash_drawers' && key === 'gte').map((call) => call[3]);
  it('gives a cashier only today, whatever date is in the address', async () => {
    const r = await send(cashier, 'get', '/api/cash-drawer?date=2026-01-01');
    assert.deepEqual([r.status, r.body.data.date, days()], [200, manilaToday(), [manilaToday()]]);
  });
  it('gives the owner any day', async () => {
    assert.equal((await send(owner, 'get', '/api/cash-drawer?date=2026-01-01')).body.data.date, '2026-01-01');
  });
});

describe('accounts', () => {
  it('an owner cannot rename or turn off another owner', async () => {
    for (const body of [{ is_active: false }, { full_name: 'x' }, { password: 'a-new-password' }]) {
      assert.equal((await send(owner, 'patch', `/api/users/${coOwner}`, body)).status, 403);
    }
    assert.deepEqual(writes, []);
  });
  it('an owner can still change a cashier, and their own name', async () => {
    assert.equal((await send(owner, 'patch', `/api/users/${cashier}`, { is_active: false })).status, 200);
    assert.equal((await send(owner, 'patch', `/api/users/${owner}`, { full_name: 'Nena' })).status, 200);
    assert.equal((await send(owner, 'patch', `/api/users/${uuid()}`, { full_name: 'x' })).status, 404);
  });
});

describe('new PINs', () => {
  it('refuses the ones anyone would try first', async () => {
    for (const pin of ['0000', '111111', '1234', '4321', '123456', '7890']) {
      const r = await send(cashier, 'put', '/api/me/pin', { pin });
      assert.deepEqual([r.status, r.body.error?.fields?.[0].path], [400, 'pin'], pin);
    }
    assert.deepEqual(writes, []);
    for (const pin of ['2468', '1357', '190283']) assert.equal((await send(cashier, 'put', '/api/me/pin', { pin })).status, 204, pin);
  });
});

describe('product photos', () => {
  const base = { name: 'Soap', barcode: null, price_centavos: 100, low_stock_threshold: 1 };
  const created = () => calls.some(([name]) => name === 'create_product' || name === 'update_product');
  it('refuses a file that only says it is a photo', async () => {
    for (const bad of [Buffer.from('<html><script>alert(1)</script>'), Buffer.from(''), null]) {
      file = bad;
      const fresh = { name: 'Other', price_centavos: 100, cost_centavos: 0, image_path: 'products/new.png' };
      assert.equal((await send(owner, 'post', '/api/products', fresh)).body.error.code, 'INVALID_PHOTO');
      assert.equal((await send(owner, 'put', `/api/products/${product}`, { ...base, image_path: 'products/new.png' })).body.error.code, 'INVALID_PHOTO');
    }
    assert.equal(created(), false);
  });
  it('accepts a real one, and does not check again when it did not change', async () => {
    assert.equal((await send(owner, 'put', `/api/products/${product}`, { ...base, image_path: 'products/new.png' })).status, 200);
    file = null;
    assert.equal((await send(owner, 'put', `/api/products/${product}`, { ...base, image_path: 'products/old.webp' })).status, 200);
    assert.equal((await send(owner, 'put', `/api/products/${product}`, { ...base, image_path: null })).status, 200);
  });
  it('knows JPG, PNG and WebP', () => {
    assert.ok(isPhoto(JPG));
    assert.ok(isPhoto(Buffer.from('\x89PNG\r\n\x1a\n....', 'latin1')));
    assert.ok(isPhoto(Buffer.from('RIFF....WEBPVP8 ')));
    for (const bad of ['<svg/>', 'RIFF....WAVE', 'GIF89a']) assert.equal(isPhoto(Buffer.from(bad)), false);
  });
});
