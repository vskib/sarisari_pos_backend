// A cashier starts selling: the owner is emailed once and can see who is active (migration 016).
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { startInfra, makeApp, seedUser } from './harness.js';
import { asAuthenticated, expectPgCode } from '../db/helpers.js';
import { shiftEmail } from '../../src/mailer.js';

let infra, a, owner, cashier, sent, broken;
const mailer = { async send(message) { if (broken) throw new Error('smtp down'); sent.push(message); } };
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)); return r.body.data; };
const start = (body = {}, user = cashier) => a.as(user).post('/api/shift').send(body);
const mine = async () => ok(await a.as(owner).get('/api/shifts')).find((row) => row.profile_id === cashier);

before(async () => { infra = await startInfra(); a = makeApp(infra, { mailer }); });
after(() => infra.stop());
beforeEach(async () => {
  sent = []; broken = false;
  await infra.sup.query(`update public.profiles set is_active = false where role = 'owner'`);
  owner = await seedUser(infra.sup, 'owner'); cashier = await seedUser(infra.sup, 'cashier', { name: 'Ana <b>Reyes</b>' });
});

describe('starting to sell', () => {
  it('emails the active owner once a day, even when sent twice at the same time', async () => {
    const answers = await Promise.all([start(), start()]);
    answers.forEach((r) => ok(r));
    assert.equal(ok(await start()).owner_notified, true);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].to, [`${owner}@test.local`]);
    assert.match(sent[0].subject, /Ana .* started selling at Test Tindahan/);
    assert.ok(sent[0].html.includes('Ana &lt;b&gt;Reyes&lt;/b&gt;'));
    assert.equal((await mine()).active, true);
  });

  it('emails again on the next day', async () => {
    ok(await start());
    await infra.sup.query(`update public.cashier_shifts set shift_date = shift_date - 1, started_at = started_at - interval '1 day' where profile_id = $1`, [cashier]);
    const again = ok(await start());
    assert.equal(sent.length, 2);
    assert.ok(Date.now() - Date.parse(again.started_at) < 60_000);
  });

  it('never stops the cashier when the email fails, and tries again on the next request', async () => {
    broken = true;
    assert.equal(ok(await start()).owner_notified, false);
    assert.ok(a.logs.some((line) => line.includes('smtp down')));
    broken = false;
    assert.equal(ok(await start()).owner_notified, true);
    assert.equal(sent.length, 1);
  });

  it('works without an email service', async () => {
    const plain = makeApp(infra);
    assert.equal(ok(await plain.as(cashier).post('/api/shift').send({})).owner_notified, false);
    assert.equal((await mine()).active, true);
  });

  it('does not trust a wrong phone clock', async () => {
    const data = ok(await start({ started_at: '2001-01-01T00:00:00.000Z' }));
    assert.ok(Date.now() - Date.parse(data.started_at) <= 86_400_000);
    assert.equal((await start({ started_at: 'soon' })).status, 400);
  });

  it('shows a cashier as not active after a few quiet minutes, until they are seen again', async () => {
    ok(await start());
    await infra.sup.query(`update public.cashier_shifts set last_seen_at = now() - interval '10 minutes' where profile_id = $1`, [cashier]);
    assert.equal((await mine()).active, false);
    assert.equal((await a.as(cashier).post('/api/shift/seen')).status, 204);
    assert.equal((await mine()).active, true);
  });

  it('is only for cashiers, and only the owner sees who is active', async () => {
    assert.equal((await start({}, owner)).status, 403);
    assert.equal((await a.as(cashier).get('/api/shifts')).status, 403);
    assert.equal((await a.request.post('/api/shift').send({})).status, 401);
    await asAuthenticated(infra.sup, owner, (c) => expectPgCode(c.query('select * from public.cashier_shifts'), '42501'));
  });
});

it('writes the time of the start in Philippine time', () => {
  const { text } = shiftEmail({ cashier: 'Ana', store: 'Tindahan', startedAt: '2026-12-12T00:05:00Z' });
  assert.match(text, /Saturday, December 12, 2026 at 8:05\sAM/);
});
