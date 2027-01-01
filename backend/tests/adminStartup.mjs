import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { parseEnv } from 'node:util';
import { getJwtSecret } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

const template = parseEnv(readFileSync(new URL('../.env.example', import.meta.url), 'utf8'));
const fresh = () => randomBytes(32).toString('hex');

beforeEach(t => {
  const saved = process.env;
  process.env = { ...saved, NODE_ENV: 'production', SEED_DEMO: '0',
    JWT_SECRET: fresh(), ADMIN_JWT_SECRET: fresh(), ADMIN_EMAIL: 'owner@example.invalid',
    ADMIN_PASSWORD: fresh(), ADMIN_ROLE: 'admin' };
  t.after(() => { process.env = saved; });
});

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'admin-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'admin.db');
}

test('production rejects the template password before creating the database', t => {
  const file = database(t);
  assert.ok(template.ADMIN_PASSWORD);
  for (const email of [template.ADMIN_EMAIL, 'owner@example.invalid']) {
    process.env.ADMIN_EMAIL = email;
    process.env.ADMIN_PASSWORD = email === template.ADMIN_EMAIL
      ? template.ADMIN_PASSWORD : ' ' + template.ADMIN_PASSWORD + ' ';
    assert.throws(() => buildServer(file).db.close(), /^Error: ADMIN_PASSWORD /);
    assert.equal(existsSync(file), false);
  }
});

test('admin signing rejects the published JWT example even with whitespace', () => {
  assert.ok(template.JWT_SECRET);
  process.env.ADMIN_JWT_SECRET = ' ' + template.JWT_SECRET + ' ';
  assert.throws(() => buildServer(':memory:').db.close(), /^Error: ADMIN_JWT_SECRET /);
});

test('neither production key accepts the admin development fallback', () => {
  process.env.NODE_ENV = 'development';
  delete process.env.ADMIN_JWT_SECRET;
  const fallback = getJwtSecret('ADMIN_JWT_SECRET');
  process.env.NODE_ENV = 'production';
  process.env.ADMIN_JWT_SECRET = fallback;
  assert.throws(() => buildServer(':memory:').db.close(), /^Error: ADMIN_JWT_SECRET /);
  process.env.ADMIN_JWT_SECRET = fresh();
  process.env.JWT_SECRET = fallback;
  assert.throws(() => buildServer(':memory:').db.close(), /^Error: JWT_SECRET /);
});

test('production can start without creating a bootstrap account', () => {
  delete process.env.ADMIN_EMAIL;
  delete process.env.ADMIN_PASSWORD;
  const { db } = buildServer(':memory:');
  try {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_users').get().n, 0);
  } finally { db.close(); }
});

test('a dashboard email change survives restart without duplicating or resetting the admin', async t => {
  const file = database(t);
  const { server, db } = buildServer(file);
  const email = 'updated@example.invalid';
  let before;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api';
    const login = await fetch(base + '/admin-auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
    const change = await fetch(base + '/admin/settings', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', Cookie: cookie,
        'X-CSRF-Token': /apna_admin_csrf=([^;]+)/.exec(cookie)[1] },
      body: JSON.stringify({ email }),
    });
    assert.equal(change.status, 200);
    before = db.prepare('SELECT * FROM admin_users').get();
    assert.equal(before.email, email);
  } finally {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
  process.env.ADMIN_PASSWORD = fresh();
  const next = buildServer(file);
  try {
    const admins = next.db.prepare('SELECT * FROM admin_users').all();
    assert.equal(admins.length, 1);
    assert.equal(admins[0].id, before.id);
    assert.equal(admins[0].email, email);
    assert.ok(admins[0].password_hash === before.password_hash);
  } finally { next.db.close(); }
});
