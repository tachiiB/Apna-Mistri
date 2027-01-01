process.env.SEED_DEMO = '1';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './server.js';
import { cleanupStaleTokens, tokensFor } from './pushTokens.js';

/** Push phase: token registry (audience isolation, stale cleanup) and,
 *  in later parts, sender + call signaling. Mock transport only. */
async function run() {
  const tmpDb = path.join(os.tmpdir(), `test-am-push-${Date.now()}.db`);
  const { server, db } = buildServer(tmpDb);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, url: string, token?: string, body?: unknown) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = {}; try { json = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
    return { status: res.status, json, text };
  };
  const login = async (url: string, identifier: string) => {
    const r = await call('POST', url, undefined, { identifier, email: identifier, password: 'demo1234' });
    assert.equal(r.status, 200, `${url} ${r.text}`);
    return r.json.token || r.json.accessToken || r.json.session?.accessToken;
  };
  const cust = await login('/api/auth/login', 'customer@demo.test');
  const work = await login('/api/worker/auth/login', 'worker@demo.test');
  const custId = (db.prepare("SELECT id FROM customers WHERE email='customer@demo.test'").get() as any).id;
  const workId = (db.prepare("SELECT id FROM workers WHERE email='worker@demo.test'").get() as any).id;

  const T1 = 'ExponentPushToken[cust-device-1]';
  const T2 = 'ExponentPushToken[work-device-1]';
  // Unauthenticated + invalid token rejected
  assert.equal((await call('POST', '/api/push/token', undefined, { token: T1 })).status, 401);
  assert.equal((await call('POST', '/api/push/token', cust, { token: 'not-a-token' })).status, 400);
  // Register both audiences
  assert.equal((await call('POST', '/api/push/token', cust, { token: T1, platform: 'android' })).status, 201);
  assert.equal((await call('POST', '/api/push/token', work, { token: T2, platform: 'ios' })).status, 201);
  assert.deepEqual(tokensFor(db, 'customer', custId), [T1]);
  assert.deepEqual(tokensFor(db, 'worker', workId), [T2]);
  assert.equal((await call('DELETE', '/api/push/token', undefined, { token: T1 })).status, 401);
  assert.equal((await call('DELETE', '/api/push/token', cust, { token: [] })).status, 400);
  // A repeated registration ignores forged identity and refreshes the existing row.
  db.prepare("UPDATE push_tokens SET last_seen_at = '2000-01-01' WHERE token = ?").run(T1);
  const repeat = await call('POST', '/api/push/token', cust,
    { token: T1, role: 'worker', userId: workId, platform: 'android' });
  assert.equal(repeat.status, 201);
  assert.deepEqual(repeat.json, { ok: true });
  assert.deepEqual(tokensFor(db, 'customer', custId), [T1]);
  assert.deepEqual(tokensFor(db, 'worker', workId), [T2]);

  db.prepare("UPDATE customers SET status='suspended' WHERE id=?").run(custId);
  assert.deepEqual(tokensFor(db, 'customer', custId), []);
  assert.equal((await call('POST', '/api/push/token', cust, { token: T2 })).status, 403);
  db.prepare("UPDATE customers SET status='active' WHERE id=?").run(custId);
  db.prepare("UPDATE workers SET account_status='suspended' WHERE id=?").run(workId);
  assert.deepEqual(tokensFor(db, 'worker', workId), []);
  assert.equal((await call('POST', '/api/push/token', work, { token: T1 })).status, 403);
  db.prepare("UPDATE workers SET account_status='active' WHERE id=?").run(workId);
  assert.deepEqual(tokensFor(db, 'worker', workId), [T2]);

  // Audience isolation: worker cannot delete customer's token, and vice versa
  const cross = await call('DELETE', '/api/push/token', work, { token: T1 });
  assert.equal(cross.json.removed, false);
  assert.deepEqual(tokensFor(db, 'customer', custId), [T1]);
  // Same device switching account moves ownership (no leak to old owner)
  assert.equal((await call('POST', '/api/push/token', work, { token: T1, platform: 'android' })).status, 201);
  assert.deepEqual(tokensFor(db, 'customer', custId), []);
  assert.ok(tokensFor(db, 'worker', workId).includes(T1));
  assert.equal((await call('DELETE', '/api/push/token', cust, { token: T1 })).json.removed, false);
  // Own removal works
  const own = await call('DELETE', '/api/push/token', work, { token: T1 });
  assert.equal(own.json.removed, true);
  // Stale cleanup drops old tokens only
  db.prepare("UPDATE push_tokens SET last_seen_at = ? WHERE token = ?")
    .run(new Date(Date.now() - 100 * 864e5).toISOString(), T2);
  assert.deepEqual(tokensFor(db, 'worker', workId), [], 'exclude stale tokens before cleanup');
  assert.equal(cleanupStaleTokens(db), 1);
  assert.equal(cleanupStaleTokens(db), 0);
  assert.deepEqual(tokensFor(db, 'worker', workId), []);

  // A cold start also removes stale tokens without waiting for a new registration.
  assert.equal((await call('POST', '/api/push/token', cust, { token: T1 })).status, 201);
  assert.equal((await call('POST', '/api/push/token', work, { token: T2 })).status, 201);
  db.prepare("UPDATE push_tokens SET last_seen_at='2000-01-01' WHERE token=?").run(T2);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  const { createDb } = await import('./db.js');
  const reopened = createDb(tmpDb);
  assert.deepEqual(tokensFor(reopened, 'customer', custId), [T1]);
  assert.equal(reopened.prepare('SELECT 1 FROM push_tokens WHERE token=?').get(T2), undefined);
  reopened.close();
  fs.rmSync(tmpDb, { force: true });
  console.log('test_push: registry OK');
}
run().catch((e) => { console.error(e); process.exit(1); });
