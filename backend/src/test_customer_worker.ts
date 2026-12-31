process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { buildServer } from './server.js';

const DAY = (() => { const d = new Date(); d.setDate(d.getDate() + 1);
  return `${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'][d.getDay()]}, ${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][d.getMonth()]} ${d.getDate()}`; })();
/**
 * End-to-end customer <-> worker flow against the real backend:
 * role auth, authenticated sockets, scheduled negotiation, server deadline
 * misses, open urgent claim (one winner), job lifecycle, chat, earnings once,
 * idempotent booking create, and persistence across a server restart.
 */

type Ev = { type: string; actor?: string; event?: string; payload?: Record<string, unknown> };

function connectWs(url: string) {
  const events: Ev[] = [];
  const ws = new WebSocket(url);
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as Ev;
      events.push(msg);
      if (msg.type === 'connected') resolve();
    });
    ws.on('error', reject);
  });
  const waitFor = async (pred: (e: Ev) => boolean, label: string) => {
    for (let i = 0; i < 60; i++) {
      if (events.some(pred)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Missing WS event: ${label}; got ${events.map((e) => `${e.type}/${e.actor}/${e.event}`).join(', ')}`);
  };
  return { ws, events, ready, waitFor };
}

async function run() {
  // Production must refuse to start without a real JWT_SECRET.
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, JWT_SECRET: process.env.JWT_SECRET };
  process.env.NODE_ENV = 'production';
  delete (process.env as Record<string, string | undefined>).JWT_SECRET;
  assert.throws(() => buildServer(path.join(os.tmpdir(), 'am-prod-should-not-start.db')), /JWT_SECRET/);
  process.env.JWT_SECRET = 'short';
  assert.throws(() => buildServer(path.join(os.tmpdir(), 'am-prod-should-not-start.db')), /JWT_SECRET/);
  if (savedEnv.NODE_ENV === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
  else process.env.NODE_ENV = savedEnv.NODE_ENV;
  if (savedEnv.JWT_SECRET === undefined) delete (process.env as Record<string, string | undefined>).JWT_SECRET;
  else process.env.JWT_SECRET = savedEnv.JWT_SECRET;

  const tmpDb = path.join(os.tmpdir(), `test-am-customer-worker-${Date.now()}.db`);
  let { server, db } = buildServer(tmpDb);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  let port = (server.address() as { port: number }).port;
  let base = `http://127.0.0.1:${port}`;

  const call = async (
    method: string,
    url: string,
    token?: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...extraHeaders,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
  const roleOf = (token: string) =>
    (JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()) as { role?: string }).role;

  try {
    // --- Logins: customer, demo worker, and a newly registered (pending) worker ---
    const cust = await call('POST', '/api/auth/login', undefined, {
      identifier: 'customer@demo.test',
      password: 'demo1234',
    });
    const custToken = (cust.json.session as { accessToken: string }).accessToken;
    assert.strictEqual(roleOf(custToken), 'customer');

    const worker = await call('POST', '/api/worker/auth/login', undefined, {
      identifier: 'worker@demo.test',
      password: 'demo1234',
    });
    assert.strictEqual(worker.status, 200);
    const workerToken = (worker.json.session as { accessToken: string }).accessToken;
    assert.strictEqual(roleOf(workerToken), 'worker');
    assert.strictEqual((worker.json.worker as { id: string }).id, 'usman-ahmed');
    assert.strictEqual(worker.json.token, workerToken);

    const reg = await call('POST', '/api/worker/auth/register', undefined, {
      name: 'Test Plumber Two',
      email: 'worker2@demo.test',
      phone: '03219999999',
      password: 'demo1234',
      category: 'Plumber',
      area: 'Gulberg, Lahore',
      latitude: 31.5125,
      longitude: 74.3515,
      yearsExperience: 4,
      offerPkr: 2100,
    });
    assert.strictEqual(reg.status, 201);
    assert.strictEqual(reg.json.status, 'pending');
    const worker2Id = (reg.json.worker as { id: string }).id;
    let worker2Token = (reg.json.session as { accessToken: string }).accessToken;
    // Pending worker: profile works, booking work is 403 until Admin approves.
    assert.strictEqual((await call('GET', '/api/worker/profile', worker2Token)).status, 200);
    assert.strictEqual((await call('GET', '/api/worker/requests', worker2Token)).status, 403);
    // Simulate the (later) admin approval directly in the DB.
    db.prepare("UPDATE workers SET status = 'approved', verified = 1 WHERE id = ?").run(worker2Id);
    const worker2Login = await call('POST', '/api/worker/auth/login', undefined, {
      email: 'worker2@demo.test',
      password: 'demo1234',
    });
    worker2Token = (worker2Login.json.session as { accessToken: string }).accessToken;
    assert.strictEqual((await call('GET', '/api/worker/requests', worker2Token)).status, 200);

    // Worker renew + logout revokes the refresh token.
    const renew = await call('POST', '/api/worker/auth/renew', undefined, {
      refreshToken: (worker.json.session as { refreshToken: string }).refreshToken,
    });
    assert.strictEqual(renew.json.kind, 'signedIn');
    const renewedRefresh = (renew.json.session as { refreshToken: string }).refreshToken;
    await call('POST', '/api/worker/auth/logout', undefined, { refreshToken: renewedRefresh });
    const afterLogout = await call('POST', '/api/worker/auth/renew', undefined, { refreshToken: renewedRefresh });
    assert.strictEqual(afterLogout.json.kind, 'expired');

    // --- Role walls ---
    assert.strictEqual((await call('GET', '/api/worker/requests', custToken)).status, 403);
    assert.strictEqual((await call('GET', '/api/bookings', workerToken)).status, 403);
    assert.strictEqual(
      (await call('POST', '/api/bookings', workerToken, { category: 'Plumber' })).status,
      403,
    );

    // --- Authenticated sockets; no token = rejected; /me/live alias works ---
    await assert.rejects(connectWs(`ws://127.0.0.1:${port}/ws`).ready);
    await assert.rejects(connectWs(`ws://127.0.0.1:${port}/ws?userId=cust-demo-1`).ready);
    const custWs = connectWs(`ws://127.0.0.1:${port}/ws?token=${custToken}`);
    const workerWs = connectWs(`ws://127.0.0.1:${port}/ws?token=${workerToken}`);
    const worker2Ws = connectWs(`ws://127.0.0.1:${port}/me/live?token=${worker2Token}`);
    await Promise.all([custWs.ready, workerWs.ready, worker2Ws.ready]);

    // --- Scheduled booking (idempotent create; ML estimate is not a worker offer) ---
    const bookingBody = {
      workerId: 'usman-ahmed',
      category: 'Plumber',
      mode: 'scheduled',
      location: 'Gulberg III, Lahore',
      latitude: 31.512,
      longitude: 74.352,
      slotDay: DAY,
      slotFrom: '4:00 PM',
      slotTo: '5:00 PM',
      description: 'Sink pipe leaking',
    };
    const created = await call('POST', '/api/bookings', custToken, bookingBody, {
      'Idempotency-Key': 'e2e-scheduled-1',
    });
    assert.strictEqual(created.status, 201);
    const bk = created.json as { id: string; status: string; worker_offer_pkr: unknown; fair_estimate_pkr: number };
    assert.strictEqual(bk.status, 'waiting');
    assert.strictEqual(bk.worker_offer_pkr, null);
    assert.ok(bk.fair_estimate_pkr > 0);
    const duplicate = await call('POST', '/api/bookings', custToken, bookingBody, {
      'Idempotency-Key': 'e2e-scheduled-1',
    });
    assert.strictEqual(duplicate.status, 200);
    assert.strictEqual((duplicate.json as { id: string }).id, bk.id);

    const requests = await call('GET', '/api/worker/requests', workerToken);
    assert.ok((requests.json as unknown as Array<{ id: string }>).some((r) => r.id === bk.id));
    await workerWs.waitFor((e) => e.type === 'booking:created' && e.actor === 'customer', 'worker sees scheduled booking');

    // Customer cannot perform worker actions, worker cannot perform customer actions.
    assert.strictEqual(
      (await call('POST', `/api/worker/bookings/${bk.id}/event`, custToken, { event: 'interested' })).status,
      403,
    );
    assert.strictEqual(
      (await call('POST', `/api/bookings/${bk.id}/worker-event`, custToken, { event: 'interested' })).status,
      403,
    );
    assert.strictEqual(
      (await call('POST', `/api/bookings/${bk.id}/counter`, workerToken, { pricePkr: 1000 })).status,
      403,
    );
    // Another worker cannot act on Usman's booking.
    assert.strictEqual(
      (await call('POST', `/api/worker/bookings/${bk.id}/event`, worker2Token, { event: 'interested' })).status,
      409,
    );

    // --- Two-way price negotiation over WS ---
    const counter = await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, {
      event: 'counter_offer',
      pricePkr: 2000,
    });
    assert.strictEqual(counter.status, 200);
    await custWs.waitFor(
      (e) => e.type === 'booking:update' && e.actor === 'worker' && e.event === 'counter_offer',
      'customer receives worker counter',
    );
    await call('POST', `/api/bookings/${bk.id}/counter`, custToken, { pricePkr: 1900 });
    await workerWs.waitFor(
      (e) => e.type === 'booking:update' && e.actor === 'customer' && e.event === 'counter_offer',
      'worker receives customer counter',
    );
    const agreed = await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, {
      event: 'price_agreed',
      pricePkr: 1900,
      day: DAY,
      from: '5:00 PM',
      to: '6:00 PM',
    });
    assert.strictEqual((agreed.json as { status: string }).status, 'timePending');
    await custWs.waitFor((e) => e.actor === 'worker' && e.event === 'price_agreed', 'customer receives price agreed');

    // --- Two-way time: refuse -> propose -> worker refuses -> propose -> worker accepts ---
    await call('POST', `/api/bookings/${bk.id}/refuse-time`, custToken);
    await call('POST', `/api/bookings/${bk.id}/propose-time`, custToken, {
      day: DAY,
      from: '6:00 PM',
      to: '7:00 PM',
    });
    await workerWs.waitFor((e) => e.actor === 'customer' && e.event === 'propose_time', 'worker receives proposed time');
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, { event: 'refuse_time' });
    await custWs.waitFor((e) => e.actor === 'worker' && e.event === 'refuse_time', 'customer receives worker time refusal');
    await call('POST', `/api/bookings/${bk.id}/propose-time`, custToken, {
      day: DAY,
      from: '7:00 PM',
      to: '8:00 PM',
    });
    const confirmed = await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, {
      event: 'accept_time',
    });
    assert.strictEqual((confirmed.json as { status: string; slot_from: string }).status, 'confirmed');
    assert.strictEqual((confirmed.json as { slot_from: string }).slot_from, '7:00 PM');

    // --- Chat both ways (sender cannot be faked) ---
    assert.strictEqual(
      (await call('POST', `/api/bookings/${bk.id}/messages`, custToken, { sender: 'worker', text: 'fake' })).status,
      403,
    );
    await call('POST', `/api/bookings/${bk.id}/messages`, custToken, { text: 'Gate par aa jayein' });
    await workerWs.waitFor((e) => e.type === 'chat:message' && e.actor === 'customer', 'worker receives chat');
    await call('POST', `/api/worker/bookings/${bk.id}/messages`, workerToken, { text: 'Theek hai, aa raha hoon' });
    await custWs.waitFor((e) => e.type === 'chat:message' && e.actor === 'worker', 'customer receives chat');
    const workerMsgs = await call('GET', `/api/worker/bookings/${bk.id}/messages`, workerToken);
    assert.strictEqual((workerMsgs.json as unknown as unknown[]).length, 2);

    // --- Job lifecycle + GPS + earnings exactly once ---
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, { event: 'departed' });
    await custWs.waitFor((e) => e.type === 'job:event' && e.event === 'departed', 'customer sees departed');
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, {
      event: 'location',
      latitude: 31.515,
      longitude: 74.35,
    });
    await custWs.waitFor((e) => e.type === 'worker:location' && e.actor === 'worker', 'customer sees GPS');
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, { event: 'arrived' });
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, { event: 'request_start' });
    await custWs.waitFor((e) => e.type === 'job:event' && e.event === 'request_start', 'customer sees start request');
    await call('POST', `/api/bookings/${bk.id}/confirm-start`, custToken);
    await workerWs.waitFor((e) => e.actor === 'customer' && e.event === 'confirm_start', 'worker sees start confirmed');
    await call('POST', `/api/worker/bookings/${bk.id}/event`, workerToken, { event: 'request_completion' });
    await call('POST', `/api/bookings/${bk.id}/confirm-complete`, custToken);
    const dupComplete = await call('POST', `/api/bookings/${bk.id}/confirm-complete`, custToken);
    assert.strictEqual(dupComplete.status, 200);
    const earnings = await call('GET', '/api/worker/earnings', workerToken);
    assert.strictEqual(earnings.json.totalPkr, 1900);
    assert.strictEqual(earnings.json.completedJobs, 1);
    assert.strictEqual(earnings.json.todayPkr, 1900);
    const goal = await call('PATCH', '/api/worker/earnings/goal', workerToken, { goalPkr: 50000 });
    assert.strictEqual(goal.json.monthlyGoalPkr, 50000);

    // --- 2-minute / 3-miss server deadline (expiry simulated by moving the deadline) ---
    const missBk = (
      await call('POST', '/api/bookings', custToken, { ...bookingBody, description: 'Tap leaking' })
    ).json as { id: string };
    await call('POST', `/api/bookings/${missBk.id}/counter`, custToken, { pricePkr: 2000 });
    await call('POST', `/api/worker/bookings/${missBk.id}/event`, workerToken, {
      event: 'price_agreed',
      pricePkr: 2000,
      day: DAY,
      from: '5:00 PM',
      to: '6:00 PM',
    });
    await call('POST', `/api/bookings/${missBk.id}/refuse-time`, custToken);
    assert.strictEqual((await call('POST', `/api/bookings/${missBk.id}/missed-time`, custToken)).status, 409);
    for (let miss = 1; miss <= 3; miss++) {
      db.prepare('UPDATE bookings SET deadline_at = ? WHERE id = ?').run(Date.now() - 1000, missBk.id);
      const res = await call('POST', `/api/bookings/${missBk.id}/missed-time`, custToken);
      assert.strictEqual(res.status, 200);
      assert.strictEqual((res.json as { missed_replies: number }).missed_replies, miss);
      assert.strictEqual((res.json as { status: string }).status, miss >= 3 ? 'ended' : 'timePending');
    }

    // --- Open urgent: broadcast to eligible category workers, one winner only ---
    const urgent = await call('POST', '/api/bookings', custToken, {
      category: 'Plumber',
      mode: 'urgent',
      location: 'Gulberg III, Lahore',
      latitude: 31.512,
      longitude: 74.352,
      slotDay: DAY,
      slotFrom: '4:00 PM',
      slotTo: '5:00 PM',
      description: 'Burst pipe, urgent',
    });
    assert.strictEqual(urgent.status, 201);
    const urgentBk = urgent.json as { id: string; worker_id: string | null };
    assert.strictEqual(urgentBk.worker_id, null);
    await workerWs.waitFor(
      (e) => e.type === 'urgent:request' && (e.payload as { id?: string })?.id === urgentBk.id,
      'worker 1 notified of urgent',
    );
    await worker2Ws.waitFor(
      (e) => e.type === 'urgent:request' && (e.payload as { id?: string })?.id === urgentBk.id,
      'worker 2 notified of urgent',
    );
    const claim = await call('POST', `/api/worker/bookings/${urgentBk.id}/event`, worker2Token, {
      event: 'interested',
      pricePkr: 2200,
    });
    assert.strictEqual(claim.status, 200);
    assert.strictEqual((claim.json as { worker_id: string }).worker_id, worker2Id);
    const second = await call('POST', `/api/worker/bookings/${urgentBk.id}/event`, workerToken, {
      event: 'counter_offer',
      pricePkr: 2000,
    });
    assert.strictEqual(second.status, 409);

    // --- Profile, availability (online + weekly), slots, support ---
    const patched = await call('PATCH', '/api/worker/profile', workerToken, {
      workingHours: '8:00 AM - 9:00 PM',
      earningsGoalPkr: 60000,
    });
    assert.strictEqual((patched.json as { workingHours: string }).workingHours, '8:00 AM - 9:00 PM');
    const offline = await call('PATCH', '/api/worker/availability', workerToken, { online: false });
    assert.strictEqual((offline.json as { online: boolean }).online, false);
    await call('PATCH', '/api/worker/availability', workerToken, { online: true });
    const weekly = await call('PATCH', '/api/worker/availability', workerToken, {
      availability: { Monday: { working: false, from: '9:00 AM', to: '8:00 PM' } },
    });
    assert.strictEqual(
      ((weekly.json as { availability: Record<string, { working: boolean }> }).availability.Monday.working),
      false,
    );
    const mondaySlots = await call('GET', '/api/workers/usman-ahmed/slots?day=Monday,%20Jan%205');
    assert.deepStrictEqual(mondaySlots.json, []);

    const support = await call('POST', '/api/worker/support', workerToken, {
      category: 'Payment & earnings',
      details: 'Earnings question',
    });
    assert.strictEqual(support.status, 201);
    assert.strictEqual(
      (await call('POST', '/api/worker/support', workerToken, { category: 'Payment & earnings', details: 'again' })).status,
      409,
    );
    const supportId = (support.json as { id: string }).id;
    assert.strictEqual(
      (await call('POST', `/api/worker/support/${supportId}/messages`, workerToken, { text: 'hello' })).status,
      400,
    );

    custWs.ws.close();
    workerWs.ws.close();
    worker2Ws.ws.close();

    // --- Restart persistence: reopen the same DB, everything is still there ---
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    ({ server, db } = buildServer(tmpDb));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    base = `http://127.0.0.1:${port}`;
    const cust2 = await call('POST', '/api/auth/login', undefined, {
      identifier: 'customer@demo.test',
      password: 'demo1234',
    });
    const cust2Token = (cust2.json.session as { accessToken: string }).accessToken;
    const bookings = await call('GET', '/api/bookings', cust2Token);
    const rows = bookings.json as unknown as Array<{ id: string; job_stage: string; agreed_price_pkr: number }>;
    const persisted = rows.find((r) => r.id === bk.id);
    assert.ok(persisted, 'completed booking persists after restart');
    assert.strictEqual(persisted.job_stage, 'completed');
    assert.strictEqual(persisted.agreed_price_pkr, 1900);
    const workerAgain = await call('POST', '/api/worker/auth/login', undefined, {
      identifier: 'worker@demo.test',
      password: 'demo1234',
    });
    const earningsAgain = await call(
      'GET',
      '/api/worker/earnings',
      (workerAgain.json.session as { accessToken: string }).accessToken,
    );
    assert.strictEqual(earningsAgain.json.totalPkr, 1900);
    assert.strictEqual(earningsAgain.json.monthlyGoalPkr, 60000);

    console.log(
      'ALL CUSTOMER-WORKER E2E TESTS PASSED! (role auth, WS auth, negotiation, deadline misses, urgent claim, lifecycle, chat, earnings once, idempotency, restart persistence)',
    );
  } finally {
    server.close();
    db.close();
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  }
}

run();
