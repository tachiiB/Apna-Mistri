process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './server.js';

/** Audit regression tests: rules the server must enforce, not just the UI. */
const DAY = (() => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()]}, ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]} ${d.getDate()}`;
})();

async function run() {
  const tmpDb = path.join(os.tmpdir(), `test-am-audit-${Date.now()}.db`);
  const { server } = buildServer(tmpDb);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, url: string, token?: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  try {
    const cust = (await call('POST', '/api/auth/login', undefined, { identifier: 'customer@demo.test', password: 'demo1234' })).json;
    const work = (await call('POST', '/api/worker/auth/login', undefined, { identifier: 'worker@demo.test', password: 'demo1234' })).json;
    const ct = String((cust.session as Record<string, unknown>)?.accessToken || cust.token || cust.accessToken);
    const wt = String((work.session as Record<string, unknown>)?.accessToken || work.token || work.accessToken);
    assert.ok(ct && wt && ct !== 'undefined' && wt !== 'undefined', 'demo logins');

    // Booking window / category / worker-category validation
    const mk = (over: Record<string, unknown>) => call('POST', '/api/bookings', ct, {
      workerId: 'usman-ahmed', category: 'Plumber', mode: 'scheduled', location: 'Gulberg, Lahore',
      slotDay: DAY, slotFrom: '4:00 PM', slotTo: '5:00 PM', description: 'Leak', ...over,
    });
    assert.strictEqual((await mk({ slotDay: 'Saturday, Dec 19' })).status, 400, 'past/fixed day rejected');
    assert.strictEqual((await mk({ slotFrom: '3:00 AM', slotTo: '4:00 AM' })).status, 400, 'night slot rejected');
    assert.strictEqual((await mk({ slotFrom: '5:00 PM', slotTo: '4:00 PM' })).status, 400, 'from>to rejected');
    assert.strictEqual((await mk({ category: 'Wizard' })).status, 400, 'unknown category rejected');
    assert.strictEqual((await mk({ category: 'Electrician' })).status, 404, 'worker/category mismatch rejected');

    const bk = (await mk({})).json as { id: string };
    // Out-of-order actions are refused
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/accept-time`, ct)).status, 409, 'confirm before price');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/propose-time`, ct, { day: DAY, from: '6:00 PM', to: '7:00 PM' })).status, 409, 'time before price');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/confirm-complete`, ct)).status, 409, 'complete before job');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/counter`, ct, { pricePkr: 100 })).status, 400, 'counter under 300');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/counter`, ct, { pricePkr: 350.5 })).status, 400, 'fractional counter');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/accept-offer`, ct)).status, 409, 'accept with no offer');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/missed-time`, ct)).status, 409, 'miss with no deadline');
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/propose-time`, ct, { missed: true })).status, 400, 'legacy missed bypass closed');
    const we = (body: unknown) => call('POST', `/api/worker/bookings/${bk.id}/event`, wt, body);
    assert.strictEqual((await we({ event: 'departed' })).status, 409, 'depart before confirm');
    assert.strictEqual((await we({ event: 'price_agreed', pricePkr: 2000 })).status, 409, 'agree with no customer offer');
    // Interested does not auto-send the listed offer
    const interested = await we({ event: 'interested' });
    assert.strictEqual(interested.status, 200);
    assert.strictEqual(interested.json.worker_offer_pkr, null, 'no auto offer');
    await call('POST', `/api/bookings/${bk.id}/counter`, ct, { pricePkr: 2000 });
    assert.strictEqual((await we({ event: 'price_agreed', pricePkr: 2200 })).status, 400, 'agree must match offer');
    assert.strictEqual((await we({ event: 'price_agreed', pricePkr: 2000, day: DAY, from: '5:00 PM', to: '6:00 PM' })).status, 200);

    // Urgent agree confirms immediately; ineligible claim refused
    const urgent = (await call('POST', '/api/bookings', ct, {
      category: 'Plumber', mode: 'urgent', location: 'Gulberg, Lahore', latitude: 31.512, longitude: 74.352,
      slotDay: 'Today', slotFrom: '4:00 PM', slotTo: '6:00 PM', description: 'Burst pipe',
    })).json as { id: string };
    await call('POST', `/api/bookings/${urgent.id}/counter`, ct, { pricePkr: 2500 });
    const uAgreed = await call('POST', `/api/worker/bookings/${urgent.id}/event`, wt, { event: 'price_agreed', pricePkr: 2500 });
    assert.strictEqual(uAgreed.json.status, 'confirmed', 'urgent agree confirms');

    // Support whitelist + details limit; maps honest empty; retrain needs auth; nearby hides phone
    assert.strictEqual((await call('POST', '/api/support', ct, { category: 'Pricing', details: 'x' })).status, 400);
    assert.strictEqual((await call('POST', '/api/support', ct, { category: 'Other', details: 'x'.repeat(501) })).status, 400);
    const maps = await call('GET', '/api/maps/search?q=');
    assert.deepStrictEqual(maps.json, [], 'empty maps query returns empty, not invented places');
    assert.strictEqual((await call('POST', '/api/price/retrain')).status, 401, 'retrain not public');
    const nearby = (await call('GET', '/api/workers/nearby?category=Plumber&location=Gulberg')).json as unknown as Array<{ worker: Record<string, unknown> }>;
    assert.ok(nearby.length > 0 && !('phone' in nearby[0].worker), 'nearby does not leak phone');
    assert.strictEqual((await call('GET', '/api/workers/nope/slots')).status, 404, 'unknown worker slots 404');
    // Fractional rating refused (booking not completed also refuses; integer check first)
    assert.strictEqual((await call('POST', `/api/bookings/${bk.id}/rate`, ct, { stars: 3.5 })).status, 400);

    console.log('ALL AUDIT-FIX BACKEND TESTS PASSED! (guards, validation, urgent confirm, support/maps/retrain/nearby)');
  } finally {
    server.close();
    fs.rmSync(tmpDb, { force: true });
  }
}
run().catch((e) => { console.error(e); process.exit(1); });
