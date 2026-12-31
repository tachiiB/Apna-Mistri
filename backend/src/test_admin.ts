process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { buildServer } from './server.js';

/** Admin phase E2E: admin auth/roles/CSRF, worker approve/suspend, support
 *  inbox both audiences with live delivery, stats vs DB, audit log. */

type Ev = { type: string; actor?: string; payload?: Record<string, unknown> };
function connectWs(url: string) {
  const events: Ev[] = [];
  const ws = new WebSocket(url);
  const ready = new Promise<void>((resolve, reject) => {
    ws.on('message', (raw) => { const m = JSON.parse(raw.toString()) as Ev; events.push(m); if (m.type === 'connected') resolve(); });
    ws.on('error', reject);
  });
  const waitFor = async (pred: (e: Ev) => boolean, label: string) => {
    for (let i = 0; i < 60; i++) { if (events.some(pred)) return; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error(`Missing WS event: ${label}; got ${events.map((e) => `${e.type}/${e.actor}`).join(', ')}`);
  };
  return { ws, events, ready, waitFor };
}

async function run() {
  const tmpDb = path.join(os.tmpdir(), `test-am-admin-${Date.now()}.db`);
  const { server, db } = buildServer(tmpDb);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const call = async (method: string, url: string, opts: { token?: string; cookie?: string; csrf?: string; body?: unknown } = {}) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
        ...(opts.cookie ? { Cookie: opts.cookie } : {}),
        ...(opts.csrf ? { 'X-CSRF-Token': opts.csrf } : {}) },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const text = await res.text();
    let json: any = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* csv etc */ }
    return { status: res.status, json, headers: res.headers, text };
  };

  // Admin login (seeded demo admin) + cookie + CSRF enforcement
  const login = await call('POST', '/api/admin-auth/login', { body: { email: 'admin@demo.test', password: 'demo1234' } });
  assert.equal(login.status, 200, `admin login ${login.status} ${login.text}`);
  assert.equal(login.json.data.admin.role, 'admin');
  const setCookie = login.headers.get('set-cookie') || '';
  assert.match(setCookie, /apna_admin_session=[^;]+; HttpOnly/);
  const cookie = setCookie.split(',').map((c) => c.split(';')[0].trim()).join('; ');
  const csrf = /apna_admin_csrf=([^;]+)/.exec(setCookie)?.[1] || '';
  assert.ok(csrf, 'csrf cookie issued');
  const me = await call('GET', '/api/admin-auth/me', { cookie });
  assert.equal(me.status, 200);
  const noCsrf = await call('PATCH', '/api/admin/workers/pending-worker/decision', { cookie, body: { status: 'approved', identityChecked: true, tradeChecked: true } });
  assert.equal(noCsrf.status, 403, 'cookie mutation without CSRF rejected');
  const admin = { cookie, csrf };
  const badLogin = await call('POST', '/api/admin-auth/login', { body: { email: 'admin@demo.test', password: 'wrong' } });
  assert.equal(badLogin.status, 401);

  // Customer + worker logins; cross-role rejection
  const cust = await call('POST', '/api/auth/login', { body: { identifier: 'customer@demo.test', password: 'demo1234' } });
  assert.equal(cust.status, 200, `customer login still works ${cust.text}`);
  const custToken = cust.json.token || cust.json.accessToken || cust.json.session?.accessToken;
  assert.ok(custToken, 'customer token');
  const custOnAdmin = await call('GET', '/api/admin/dashboard', { token: custToken });
  assert.equal(custOnAdmin.status, 401, 'customer token cannot use admin API');
  const noAuth = await call('GET', '/api/admin/workers');
  assert.equal(noAuth.status, 401);

  // Dashboard stats match DB
  const dash = await call('GET', '/api/admin/dashboard', admin);
  assert.equal(dash.status, 200);
  const dbWorkers = (db.prepare('SELECT COUNT(*) c FROM workers').get() as any).c;
  assert.equal(dash.json.data.workers, dbWorkers);
  assert.ok(dash.json.data.pendingWorkers >= 1);
  assert.equal(dash.json.data.grossServiceValue, dash.json.data.revenue);

  // Worker approval: pending -> approved, then discovery; suspend blocks, restore works
  const pending = await call('GET', '/api/admin/workers?status=pending', admin);
  assert.ok(pending.json.data.some((w: any) => w.id === 'pending-worker'));
  const approveNoChecks = await call('PATCH', '/api/admin/workers/pending-worker/decision', { ...admin, body: { status: 'approved' } });
  assert.equal(approveNoChecks.status, 400);
  const approve = await call('PATCH', '/api/admin/workers/pending-worker/decision', { ...admin, body: { status: 'approved', identityChecked: true, tradeChecked: true } });
  assert.equal(approve.status, 200, approve.text);
  assert.equal(approve.json.data.verificationStatus, 'approved');
  const nearby = await call('GET', '/api/workers/nearby?category=Plumber&latitude=31.512&longitude=74.352', { token: custToken });
  assert.ok(JSON.stringify(nearby.json).includes('pending-worker'), 'approved worker now discovered');
  const suspend = await call('PATCH', '/api/admin/workers/pending-worker/account-status', { ...admin, body: { status: 'suspended' } });
  assert.equal(suspend.json.data.accountStatus, 'suspended');
  const nearby2 = await call('GET', '/api/workers/nearby?category=Plumber&latitude=31.512&longitude=74.352', { token: custToken });
  assert.ok(!JSON.stringify(nearby2.json).includes('pending-worker'), 'suspended worker hidden from discovery');
  const restore = await call('PATCH', '/api/admin/workers/pending-worker/account-status', { ...admin, body: { status: 'active' } });
  assert.equal(restore.json.data.verificationStatus, 'approved', 'verification preserved across suspension');

  // Customer support: create (pending/open, locked) -> admin inbox -> reply (waiting, live) -> participant reply (open) -> resolve (read-only)
  const custWs = connectWs(`ws://127.0.0.1:${port}/ws?token=${custToken}`);
  await custWs.ready;
  const sup = await call('POST', '/api/support', { token: custToken, body: { category: 'Other', details: 'Need help with my booking' } });
  assert.equal(sup.status, 201, sup.text);
  const supId = sup.json.id;
  const locked = await call('POST', `/api/support/${supId}/messages`, { token: custToken, body: { text: 'hello?' } });
  assert.equal(locked.status, 400, 'chat locked before admin accept');
  const inbox = await call('GET', '/api/admin/support/conversations?audience=customer&status=open', admin);
  assert.ok(inbox.json.data.some((c: any) => c.id === supId), 'customer ticket in customer inbox');
  const workerInbox0 = await call('GET', '/api/admin/support/conversations?audience=worker&status=all', admin);
  assert.ok(!workerInbox0.json.data.some((c: any) => c.id === supId), 'audience isolation');
  const reply = await call('POST', `/api/admin/support/conversations/${supId}/messages`, { ...admin, body: { body: 'Assalam o Alaikum, how can we help?' } });
  assert.equal(reply.status, 201, reply.text);
  await custWs.waitFor((e) => e.type === 'support:accepted', 'support accepted event');
  await custWs.waitFor((e) => e.type === 'support:message' && e.actor === 'admin', 'admin reply event');
  const thread = await call('GET', `/api/admin/support/conversations/${supId}`, admin);
  assert.equal(thread.json.data.status, 'waiting');
  assert.ok(thread.json.data.messages.length >= 2, 'participant details + admin reply in thread');
  const custReply = await call('POST', `/api/support/${supId}/messages`, { token: custToken, body: { text: 'Thanks, resolved soon?' } });
  assert.equal(custReply.status, 201);
  const thread2 = await call('GET', `/api/admin/support/conversations/${supId}`, admin);
  assert.equal(thread2.json.data.status, 'open', 'participant reply reopens to open');
  const resolve = await call('PATCH', `/api/admin/support/conversations/${supId}`, { ...admin, body: { status: 'resolved' } });
  assert.equal(resolve.status, 200);
  const readOnly = await call('POST', `/api/support/${supId}/messages`, { token: custToken, body: { text: 'still there?' } });
  assert.equal(readOnly.status, 409, 'resolved conversation is read-only for participant');
  const reopen = await call('PATCH', `/api/admin/support/conversations/${supId}`, { ...admin, body: { status: 'open' } });
  assert.equal(reopen.status, 200);

  // Worker support separate audience + live delivery
  const workerLogin = await call('POST', '/api/worker/auth/login', { body: { identifier: 'worker@demo.test', password: 'demo1234' } });
  assert.equal(workerLogin.status, 200, workerLogin.text);
  const workerToken = workerLogin.json.token || workerLogin.json.accessToken;
  const workerWs = connectWs(`ws://127.0.0.1:${port}/me/live?token=${workerToken}`);
  await workerWs.ready;
  const wsup = await call('POST', '/api/worker/support', { token: workerToken, body: { category: 'Other', details: 'Earnings question' } });
  assert.equal(wsup.status, 201, wsup.text);
  const wInbox = await call('GET', '/api/admin/support/conversations?audience=worker&status=open', admin);
  assert.ok(wInbox.json.data.some((c: any) => c.id === wsup.json.id), 'worker ticket in worker inbox');
  const wReply = await call('POST', `/api/admin/support/conversations/${wsup.json.id}/messages`, { ...admin, body: { body: 'Earnings are credited on completion.' } });
  assert.equal(wReply.status, 201);
  await workerWs.waitFor((e) => e.type === 'support:message' && e.actor === 'admin', 'worker admin reply event');

  // Suspend demo worker: refresh revoked + login blocked; then restore
  const susp2 = await call('PATCH', '/api/admin/workers/usman-ahmed/account-status', { ...admin, body: { status: 'suspended' } });
  assert.equal(susp2.status, 200);
  const blockedLogin = await call('POST', '/api/worker/auth/login', { body: { identifier: 'worker@demo.test', password: 'demo1234' } });
  assert.equal(blockedLogin.status, 403, 'suspended worker login blocked');
  await call('PATCH', '/api/admin/workers/usman-ahmed/account-status', { ...admin, body: { status: 'active' } });
  const relogin = await call('POST', '/api/worker/auth/login', { body: { identifier: 'worker@demo.test', password: 'demo1234' } });
  assert.equal(relogin.status, 200, 'restored worker can login');

  // Records, reports, audit
  const customers = await call('GET', '/api/admin/customers', admin);
  assert.ok(customers.json.data.length >= 1 && customers.json.meta.total >= 1);
  const bookings = await call('GET', '/api/admin/bookings', admin);
  assert.equal(bookings.status, 200);
  const reports = await call('GET', '/api/admin/reports', admin);
  assert.ok(Array.isArray(reports.json.data.services));
  const csv = await call('GET', '/api/admin/reports.csv', admin);
  assert.match(csv.text, /grossServiceValuePaisa/);
  const activity = await call('GET', '/api/admin/activity', admin);
  assert.ok(activity.json.data.some((a: any) => a.action === 'worker.approved'), 'audit log records approval');
  assert.ok(activity.json.data.some((a: any) => a.action === 'support.reply'), 'audit log records support reply');
  const services = await call('GET', '/api/admin/services', admin);
  assert.ok(services.json.data.length >= 1, 'real service catalog');

  // Support role is read-only
  const bcrypt = (await import('bcryptjs')).default;
  db.prepare(`INSERT INTO admin_users (id,email,name,password_hash,role,created_at,updated_at) VALUES ('support-1','support@demo.test','Support User',?,'support',?,?)`)
    .run(bcrypt.hashSync('demo1234', 10), new Date().toISOString(), new Date().toISOString());
  const sLogin = await call('POST', '/api/admin-auth/login', { body: { email: 'support@demo.test', password: 'demo1234' } });
  const sCookie = (sLogin.headers.get('set-cookie') || '').split(',').map((c) => c.split(';')[0].trim()).join('; ');
  const sCsrf = /apna_admin_csrf=([^;]+)/.exec(sLogin.headers.get('set-cookie') || '')?.[1] || '';
  const sRead = await call('GET', '/api/admin/dashboard', { cookie: sCookie });
  assert.equal(sRead.status, 200);
  const sWrite = await call('PATCH', '/api/admin/workers/pending-worker/account-status', { cookie: sCookie, csrf: sCsrf, body: { status: 'suspended' } });
  assert.equal(sWrite.status, 403, 'support role cannot write');

  custWs.ws.close(); workerWs.ws.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmpDb, { force: true });
  console.log('ALL ADMIN E2E TESTS PASSED! (auth/CSRF/roles, approve/suspend/restore, support both audiences live, stats, audit)');
}

run().catch((e) => { console.error(e); process.exit(1); });
