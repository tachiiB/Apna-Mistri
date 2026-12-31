process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { buildServer } from './server.js';

const DAY = (() => { const d = new Date(); d.setDate(d.getDate() + 1);
  return `${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()]}, ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]} ${d.getDate()}`; })();
async function runStep2Tests() {
  const tmpDb = path.join(os.tmpdir(), `test-am-step2-${Date.now()}.db`);
  const { server, db } = buildServer(tmpDb);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  // 1. Login first: the WebSocket requires the JWT (no userId param any more)
  const loginRes = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'customer@demo.test', password: 'demo1234' }),
  });
  const { session } = (await loginRes.json()) as { session: { accessToken: string } };
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessToken}` };
  // Demo worker (Usman Ahmed) signs in with his own account for worker actions.
  const workerLogin = await fetch(`${base}/api/worker/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'worker@demo.test', password: 'demo1234' }),
  });
  const workerData = (await workerLogin.json()) as { session: { accessToken: string }; worker: { id: string } };
  assert.strictEqual(workerData.worker.id, 'usman-ahmed');
  const workerHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${workerData.session.accessToken}` };
  const workerEvent = (bookingId: string, body: unknown) =>
    fetch(`${base}/api/worker/bookings/${bookingId}/event`, { method: 'POST', headers: workerHeaders, body: JSON.stringify(body) });

  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws?token=${session.accessToken}`);
  const wsEvents: Array<{ type: string }> = [];
  await new Promise<void>((resolve) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as { type: string };
      wsEvents.push(msg);
      if (msg.type === 'connected') resolve();
    });
  });

  try {

    // 2. Create Scheduled Booking -> waiting
    const bkRes = await fetch(`${base}/api/bookings`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workerId: 'usman-ahmed',
        category: 'Plumber',
        mode: 'scheduled',
        location: 'Gulberg III, Lahore',
        slotDay: DAY,
        slotFrom: '4:00 PM',
        slotTo: '5:00 PM',
        description: 'Sink pipe leaking',
      }),
    });
    assert.strictEqual(bkRes.status, 201);
    const bk = (await bkRes.json()) as { id: string; status: string };
    assert.strictEqual(bk.status, 'waiting');

    // 3. Negotiation: interested -> counter -> price_agreed -> accept-time -> confirmed
    await workerEvent(bk.id, { event: 'interested', pricePkr: 2400 });
    await fetch(`${base}/api/bookings/${bk.id}/counter`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ pricePkr: 2000 }),
    });
    await workerEvent(bk.id, { event: 'price_agreed', pricePkr: 2000 });
    const confRes = await fetch(`${base}/api/bookings/${bk.id}/accept-time`, { method: 'POST', headers });
    const conf = (await confRes.json()) as { status: string; agreed_price_pkr: number };
    assert.strictEqual(conf.status, 'confirmed');
    assert.strictEqual(conf.agreed_price_pkr, 2000);

    // 4. Job Lifecycle -> confirm-start -> confirm-complete -> rate 5 stars
    await workerEvent(bk.id, { event: 'departed' });
    await workerEvent(bk.id, { event: 'arrived' });
    await workerEvent(bk.id, { event: 'request_start' });
    await fetch(`${base}/api/bookings/${bk.id}/confirm-start`, { method: 'POST', headers });
    await fetch(`${base}/api/bookings/${bk.id}/messages`, { method: 'POST', headers, body: JSON.stringify({ sender: 'customer', text: 'Bhai gate par aa jayein' }) });
    await workerEvent(bk.id, { event: 'request_completion' });
    await fetch(`${base}/api/bookings/${bk.id}/confirm-complete`, { method: 'POST', headers });

    const rateRes = await fetch(`${base}/api/bookings/${bk.id}/rate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stars: 5, comment: 'Clean work' }),
    });
    assert.strictEqual(rateRes.status, 201);

    // Duplicate rating refused
    const rateDup = await fetch(`${base}/api/bookings/${bk.id}/rate`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ stars: 4 }),
    });
    assert.strictEqual(rateDup.status, 409);

    // 5. Chat message
    const msgRes = await fetch(`${base}/api/bookings/${bk.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sender: 'customer', text: 'Bhai gate par aa jayein' }),
    });
    assert.strictEqual(msgRes.status, 409); // chat closes on completion

    // 6. Support query + duplicate category refused; Admin accept is not a customer action
    const sup1 = await fetch(`${base}/api/support`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'Price & payment', details: 'Overcharged' }),
    });
    assert.strictEqual(sup1.status, 201);
    const supData = (await sup1.json()) as { id: string };

    const supDup = await fetch(`${base}/api/support`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ category: 'Price & payment', details: 'Second try' }),
    });
    assert.strictEqual(supDup.status, 409);

    const acceptTry = await fetch(`${base}/api/support/${supData.id}/accept`, { method: 'POST', headers });
    assert.strictEqual(acceptTry.status, 403);
    const supMsg = await fetch(`${base}/api/support/${supData.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ sender: 'customer', text: 'Please check booking' }),
    });
    assert.strictEqual(supMsg.status, 400); // chat opens only after Admin accepts (admin phase)

    assert.ok(wsEvents.some((e) => e.type === 'booking:update'), 'WebSocket booking:update event missing');
    assert.ok(wsEvents.some((e) => e.type === 'chat:message'), 'WebSocket chat:message event missing');
    console.log(`ALL STEP 2 BACKEND TESTS PASSED! (Received ${wsEvents.length} real-time WebSocket events)`);
  } finally {
    ws.close();
    server.close();
    db.close();
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  }
}

runStep2Tests();
