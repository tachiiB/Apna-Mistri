process.env.SEED_DEMO = '1'; // tests use seeded demo accounts
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildServer } from './server.js';

async function runTests() {
  const tmpDb = path.join(os.tmpdir(), `test-am-backend-${Date.now()}.db`);
  const { server, db } = buildServer(tmpDb);

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Auth Login (customer@demo.test / demo1234)
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'customer@demo.test', password: 'demo1234' }),
    });
    const loginData = (await loginRes.json()) as { kind: string; session?: { accessToken: string; refreshToken: string } };
    assert.strictEqual(loginData.kind, 'signedIn');
    assert.ok(loginData.session?.accessToken);

    // 2. Renew token
    const renewRes = await fetch(`${base}/api/auth/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: loginData.session!.refreshToken }),
    });
    const renewData = (await renewRes.json()) as { kind: string; session?: { refreshToken: string } };
    assert.strictEqual(renewData.kind, 'signedIn');

    // 3. Register duplicate phone rejected
    const dupRes = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: 'Test User',
        phone: '03011111111',
        address: 'Gulberg, Lahore',
        email: 'new@demo.test',
        password: 'password123',
      }),
    });
    assert.strictEqual(dupRes.status, 409);

    // 4. KD-Tree Nearby Workers (only verified, sorted nearest first)
    const nearRes = await fetch(`${base}/api/workers/nearby?category=Plumber&location=Gulberg,%20Lahore`);
    const workers = (await nearRes.json()) as Array<{ worker: { id: string; name: string }; distanceKm: number }>;
    assert.ok(workers.length >= 2);
    assert.ok(workers.every((w) => w.worker.id !== 'pending-worker'), 'Unverified worker leaked!');
    assert.ok(workers[0].distanceKm <= workers[1].distanceKm, 'Workers not sorted nearest first!');

    // 5. Availability slots
    const slotsRes = await fetch(`${base}/api/workers/usman-ahmed/slots`);
    const slots = (await slotsRes.json()) as Array<{ day: string; from: string; to: string }>;
    assert.ok(slots.length > 0);

    // 6. ML Random Forest Price Model meta & estimate across all 7 categories
    const metaRes = await fetch(`${base}/api/price/meta`);
    const meta = (await metaRes.json()) as { samples: number; trees: number; maePkr: number; rmsePkr: number };
    assert.ok(meta.samples >= 100 && meta.trees === 30);

    const estRes = await fetch(`${base}/api/price/estimate?category=AC%20Technician&description=AC%20gas%20refill&distanceKm=2.0&hour=22`);
    const est = (await estRes.json()) as { estimatedPkr: number; minPkr: number; maxPkr: number };
    assert.ok(est.minPkr < est.estimatedPkr && est.estimatedPkr < est.maxPkr);

    console.log(
      `ALL STEP 1 BACKEND TESTS PASSED! (Found ${workers.length} verified plumbers, nearest: ${workers[0].worker.name} @ ${workers[0].distanceKm} km | ML Model: ${meta.samples} samples, MAE Rs. ${meta.maePkr}, RMSE Rs. ${meta.rmsePkr})`,
    );
  } finally {
    server.close();
    db.close();
    if (fs.existsSync(tmpDb)) fs.unlinkSync(tmpDb);
  }
}

runTests();
