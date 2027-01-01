import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { getJwtSecret, signAccessToken, verifyAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

const saved = process.env;
process.env = { ...saved, NODE_ENV: 'production', SEED_DEMO: '0',
  ADMIN_EMAIL: '', ADMIN_PASSWORD: '', ADMIN_JWT_SECRET: randomBytes(32).toString('hex') };
after(() => { process.env = saved; });
const example = readFileSync(new URL('../.env.example', import.meta.url), 'utf8')
  .match(/^JWT_SECRET=(.+)$/m)?.[1].trim();
assert.ok(example, 'expected a JWT_SECRET placeholder in backend/.env.example');

function mustReject(value) {
  if (value === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = value;
  assert.throws(() => {
    const { db } = buildServer(':memory:');
    db.close();
  }, /^Error: JWT_SECRET /);
}

test('production rejects the example even with surrounding whitespace', () => {
  mustReject(example);
  mustReject('  ' + example + '  ');
});

test('the development fallback cannot be explicitly configured for production', () => {
  process.env.NODE_ENV = 'development';
  delete process.env.JWT_SECRET;
  const fallback = getJwtSecret();
  process.env.JWT_SECRET = example;
  assert.equal(getJwtSecret(), example);
  process.env.NODE_ENV = 'production';
  mustReject(fallback);
});

test('production still rejects absent and short secrets', () => {
  mustReject(undefined);
  mustReject(randomBytes(15).toString('hex'));
});

test('a generated 32-character secret starts production and preserves both roles', () => {
  process.env.JWT_SECRET = randomBytes(24).toString('base64url');
  const { db } = buildServer(':memory:');
  try {
    for (const role of ['customer', 'worker']) {
      const identity = verifyAccessToken(signAccessToken('test-account', role));
      assert.equal(identity?.role, role);
      assert.equal(identity?.sub, 'test-account');
    }
  } finally {
    db.close();
  }
});
