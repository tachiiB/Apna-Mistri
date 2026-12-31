process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { buildServer } from './server.js';

const DAY = (() => { const d = new Date(); d.setDate(d.getDate() + 1);
  return `${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()]}, ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]} ${d.getDate()}`; })();
/** Scripted worker + admin actions must reach the customer as real WebSocket events. */
async function run() {
  const tmpDb = path.join(os.tmpdir(), `test-am-integration-${Date.now()}.db`);
  const { server, db } = buildServer(tmpDb);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;
  const events: Array<{ type: string; actor?: string; event?: string; payload?: Record<string, unknown> }> = [];
  // Login first: the WebSocket requires the JWT (no userId param any more)
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'customer@demo.test', password: 'demo1234' }),
  });
  const { session } = (await login.json()) as { session: { accessToken: string } };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${session.accessToken}`);
  await new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      events.push(msg);
      if (msg.type === 'connected') resolve();
    });
  });
  const waitFor = async (pred: (e: (typeof events)[number]) => boolean, label: string) => {
    for (let i = 0; i < 50; i++) {
      if (events.some(pred)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Missing WS event: ${label}; got ${events.map((e) => `${e.type}/${e.actor}/${e.event}`).join(', ')}`);
  };

  try {
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessToken}` };
    const post = (url: string, body?: unknown) =>
      fetch(`${base}${url}`, { method: 'POST', headers, body: body ? JSON.stringify(body) : undefined });
    // Worker actions come from the worker's own account now.
    const workerLogin = await fetch(`${base}/api/worker/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'worker@demo.test', password: 'demo1234' }),
    });
    const { session: workerSession } = (await workerLogin.json()) as { session: { accessToken: string } };
    const workerHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${workerSession.accessToken}` };
    const workerPost = (url: string, body?: unknown) =>
      fetch(`${base}${url}`, { method: 'POST', headers: workerHeaders, body: body ? JSON.stringify(body) : undefined });
    const workerEvent = (bookingId: string, body: unknown) => workerPost(`/api/worker/bookings/${bookingId}/event`, body);

    const bk = (await (await post('/api/bookings', {
      workerId: 'usman-ahmed', category: 'Plumber', mode: 'scheduled',
      location: 'Gulberg III, Lahore', slotDay: DAY, slotFrom: '4:00 PM', slotTo: '5:00 PM',
      description: 'Sink pipe leaking',
    })).json()) as { id: string; status: string };
    assert.strictEqual(bk.status, 'waiting');

    // Worker: interested -> customer counter -> worker counter-offer -> customer counter -> worker agrees + sends time
    await workerEvent(bk.id, { event: 'interested', pricePkr: 2200 });
    await post(`/api/bookings/${bk.id}/counter`, { pricePkr: 1800 });
    const counter = (await (await workerEvent(bk.id, { event: 'counter_offer', pricePkr: 2000 })).json()) as { worker_offer_pkr: number; status: string };
    assert.strictEqual(counter.worker_offer_pkr, 2000);
    assert.strictEqual(counter.status, 'negotiating');
    await post(`/api/bookings/${bk.id}/counter`, { pricePkr: 1900 });
    const agreed = (await (await workerEvent(bk.id, {
      event: 'price_agreed', pricePkr: 1900, day: DAY, from: '5:00 PM', to: '6:00 PM',
    })).json()) as { status: string; agreed_price_pkr: number; proposed_from: string };
    assert.strictEqual(agreed.status, 'timePending');
    assert.strictEqual(agreed.agreed_price_pkr, 1900);
    assert.strictEqual(agreed.proposed_from, '5:00 PM');

    // Customer "Not yet" -> propose -> worker refuses -> propose again -> worker accepts
    const refused = (await (await post(`/api/bookings/${bk.id}/refuse-time`)).json()) as { not_yet_count: number; deadline_at: number };
    assert.strictEqual(refused.not_yet_count, 1);
    assert.ok(refused.deadline_at > Date.now());
    await post(`/api/bookings/${bk.id}/propose-time`, { day: DAY, from: '6:00 PM', to: '7:00 PM' });
    await workerEvent(bk.id, { event: 'refuse_time' });
    await post(`/api/bookings/${bk.id}/propose-time`, { day: DAY, from: '7:00 PM', to: '8:00 PM' });
    const confirmed = (await (await workerEvent(bk.id, { event: 'accept_time' })).json()) as { status: string; slot_from: string };
    assert.strictEqual(confirmed.status, 'confirmed');
    assert.strictEqual(confirmed.slot_from, '7:00 PM');

    // Job: departed + live location + arrived + request_start + customer confirm + completion
    await workerEvent(bk.id, { event: 'departed' });
    await workerEvent(bk.id, { event: 'location', latitude: 31.52, longitude: 74.35 });
    await workerEvent(bk.id, { event: 'arrived' });
    const startReq = (await (await workerEvent(bk.id, { event: 'request_start' })).json()) as { start_requested: number };
    assert.strictEqual(startReq.start_requested, 1);
    await post(`/api/bookings/${bk.id}/confirm-start`);
    await workerEvent(bk.id, { event: 'request_completion' });
    await post(`/api/bookings/${bk.id}/confirm-complete`);

    // Worker chat reply from the worker account; Admin accept/reply cannot be faked by a customer
    await workerPost(`/api/worker/bookings/${bk.id}/messages`, { sender: 'worker', text: 'Shukriya, kaam ho gaya.' });
    const sup = (await (await post('/api/support', { category: 'Other', details: 'Test' })).json()) as { id: string };
    const acceptTry = await post(`/api/support/${sup.id}/accept`);
    assert.strictEqual(acceptTry.status, 403);
    const adminTry = await post(`/api/support/${sup.id}/messages`, { sender: 'admin', text: 'Hello from Admin.' });
    assert.strictEqual(adminTry.status, 403);

    await waitFor((e) => e.type === 'booking:update' && e.actor === 'worker' && e.event === 'counter_offer', 'worker counter_offer');
    await waitFor((e) => e.type === 'booking:update' && e.actor === 'worker' && e.event === 'accept_time', 'worker accept_time');
    await waitFor((e) => e.type === 'job:event' && e.actor === 'worker' && e.event === 'departed', 'job departed');
    await waitFor((e) => e.type === 'worker:location' && e.actor === 'worker', 'worker location');
    await waitFor((e) => e.type === 'chat:message' && e.actor === 'worker', 'worker chat');
    console.log(`ALL INTEGRATION BACKEND TESTS PASSED! (${events.length} WS events, worker actions reached customer)`);
  } finally {
    ws.close();
    server.close();
    db.close();
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  }
}

run();
