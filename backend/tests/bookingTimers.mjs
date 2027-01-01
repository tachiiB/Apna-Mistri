// From backend/ with all three lockfiles installed: node --import tsx tests/bookingTimers.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import WebSocket from 'ws';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.EXPO_PUBLIC_DEMO_MODE = '0';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const dir = mkdtempSync(join(tmpdir(), 'apna-timers-'));
const customer = signAccessToken('cust-demo-1', 'customer');
const worker = signAccessToken('usman-ahmed', 'worker');
let server, db, base;
async function restart() {
  if (server) {
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
  ({ server, db } = buildServer(join(dir, 'test.db')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
}
await restart();
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// Native rendering, credentials and absent avatar files are the only test doubles.
const app = createRequire(import.meta.url);
const staff = createRequire(new URL('../../worker-app/package.json', import.meta.url));
function stub(load, name, exports) {
  const filename = load.resolve(name);
  load.cache[filename] = { filename, loaded: true, exports };
}
for (const [load, src, token] of [[app, '../../src', customer], [staff, './src', worker]]) {
  stub(load, src + '/services/apiConfig.ts', { getApiBaseUrl: () => base, fetchWithTimeout: fetch });
  stub(load, src + '/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken: token }) });
  stub(load, 'expo-secure-store', { getItem: () => null });
}
stub(app, '../../src/data/workers.ts', { firstName: person => person.name, sampleWorkers: [{}, {}, {}] });
stub(app, 'react', {
  useRef: current => ({ current }), useMemo: fn => fn(), useCallback: fn => fn,
  useState: value => [value, () => {}], useEffect: () => {},
});
const assets = registerHooks({
  resolve(name, context, next) {
    return /\.(jpg|png)$/.test(name) ? { url: 'node:path', shortCircuit: true } : next(name, context);
  },
});
const { loadCustomerData } = app('../../src/services/loadCustomerData.ts');
const { workerApi } = staff('./src/services/workerApi.ts');
assets.deregister();
const { setServerBookingId, getServerBookingId, getLocalBookingId } = app('../../src/services/customerBackend.ts');
const { useBookingFlow } = app('../../src/state/useBookingFlow.ts');
const { useRecords } = app('../../src/state/hooks.ts');
const { jobSeconds } = app('../../src/data/job.ts');
const { formatDay } = app('../../src/utils/bookingTimes.ts');
const day = formatDay(new Date(Date.now() + 86400000));
const first = { day, from: '4:00 PM', to: '5:00 PM' };
const later = { day, from: '6:00 PM', to: '7:00 PM' };
const row = id => db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
async function post(id, action, body = {}, expected = 200) {
  const res = await fetch(base + '/api/bookings/' + id + '/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer ' + customer, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, expected, action);
  return res.json();
}
function fixture(id, status = 'timePending') {
  db.prepare(`INSERT INTO bookings (id,customer_id,worker_id,mode,category,location,latitude,longitude,
    slot_day,slot_from,slot_to,description,status,agreed_price_pkr,created_at)
    VALUES (?,'cust-demo-1','usman-ahmed','scheduled','Plumber','Test',31,74,?,'2:00 PM','3:00 PM','',?,2100,'now')`)
    .run(id, day, status);
}
async function restore(id) {
  const record = (await loadCustomerData()).bookings.find(b => getServerBookingId(b.id) === id);
  const store = useRecords();
  store.add(record);
  return {
    read: () => store.read(record.id),
    flow: useBookingFlow(store, () => {}, () => {}),
    session: (await workerApi.requests()).find(r => r.request.id === id)?.session,
  };
}

test('active hold retains its absolute deadline, refused slot and counters on both apps', async () => {
  const id = 'active';
  fixture(id);
  await workerApi.event(id, 'send_time', first);
  assert.deepEqual((await restore(id)).read().proposal, first);
  await post(id, 'refuse-time');
  const deadline = Date.now() + 90000;
  db.prepare('UPDATE bookings SET deadline_at=?, missed_replies=1 WHERE id=?').run(deadline, id);
  await restart();
  const { read, session } = await restore(id);
  assert.deepEqual(read().hold, { status: 'waiting', refused: first, attempt: 1, deadline });
  assert.equal(session.hold.deadline, deadline);
  assert.equal(read().proposal, null);
  assert.equal(read().notYetCount, 1);
  assert.equal(read().missedReplies, 1);
  assert.equal(row(id).deadline_at, deadline);
  await post(id, 'missed-time', {}, 409);
});

test('customer counter survives restart, worker refusal starts the next real window', async () => {
  const id = 'counter';
  fixture(id);
  await workerApi.event(id, 'send_time', first);
  await post(id, 'refuse-time');
  await post(id, 'propose-time', later);
  const proposed = await restore(id);
  assert.equal(proposed.read().hold?.status, 'proposed');
  assert.equal(proposed.read().proposal, null);
  assert.deepEqual(proposed.read().slot, later);
  assert.deepEqual(proposed.session.slot, later);
  const refused = await workerApi.event(id, 'refuse_time');
  const { read, session, flow } = await restore(id);
  assert.equal(read().hold.status, 'waiting');
  assert.equal(read().hold.attempt, 2);
  assert.equal(read().hold.deadline, refused.deadline_at);
  assert.equal(session.hold.status, 'waiting');
  assert.equal(session.hold.deadline, read().hold.deadline);
  await assert.rejects(workerApi.event(id, 'accept_time'), /409/);
  await post(id, 'propose-time', { ...first, deadline: refused.deadline_at - 1 }, 409);
  assert.equal(row(id).deadline_at, refused.deadline_at);
  await flow.proposeTime(read().id, first);
  assert.equal(row(id).deadline_at, null);
  assert.equal(row(id).proposed_by, 'customer');
  await workerApi.event(id, 'accept_time');
  const confirmed = (await restore(id)).read();
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.hold, null);
  assert.deepEqual(confirmed.slot, first);
});

test('an overdue hold counts once after downtime, a third distinct miss ends the request', async () => {
  const id = 'expiry';
  fixture(id);
  for (let miss = 1; miss <= 3; miss++) {
    await workerApi.event(id, 'send_time', first);
    await post(id, 'refuse-time');
    db.prepare('UPDATE bookings SET deadline_at=? WHERE id=?').run(Date.now() - 1000, id);
    await restart();
    const { read, session } = await restore(id);
    assert.equal(read().missedReplies, miss);
    assert.equal(read().status, miss === 3 ? 'ended' : 'timePending');
    if (miss < 3) {
      assert.equal(read().hold?.status, 'expired');
      assert.equal(session.hold?.status, 'expired');
    } else assert.equal(read().hold, null);
    await post(id, 'missed-time', {}, 409);
    assert.equal(row(id).missed_replies, miss);
    assert.equal(row(id).deadline_at, null);
  }
});

test('customer and worker restore 60 seconds from the same start, with no demo offset', async () => {
  const id = 'running';
  fixture(id, 'confirmed');
  const now = Date.now();
  db.prepare("UPDATE bookings SET job_stage='inProgress', started_at_ms=? WHERE id=?").run(now - 60000, id);
  await restart();
  const { job } = (await restore(id)).read();
  const { session } = (await workerApi.bookings()).find(b => b.booking.id === id);
  assert.equal(jobSeconds(job, now), 60);
  assert.equal(session.elapsed, 0);
  assert.equal(session.elapsed + Math.floor((now - session.runningSince) / 1000), 60);
});

test('duration freezes at worker finish and excludes the wait for approval', async () => {
  const id = 'finish';
  fixture(id, 'confirmed');
  for (const event of ['departed', 'arrived', 'request_start']) await workerApi.event(id, event);
  await post(id, 'confirm-start');
  const started = Date.now() - 61000;
  db.prepare('UPDATE bookings SET started_at_ms=? WHERE id=?').run(started, id);
  const result = await workerApi.event(id, 'request_completion');
  assert.ok(result.finished_at_ms >= started + 61000);
  const elapsed = Math.floor((result.finished_at_ms - started) / 1000);
  for (const stage of ['completionRequested', 'completed']) {
    if (stage === 'completed') {
      await post(id, 'confirm-complete');
      db.prepare('UPDATE bookings SET completed_at_ms=? WHERE id=?').run(result.finished_at_ms + 120000, id);
    }
    await restart();
    const { job } = (await restore(id)).read();
    const { session } = (await workerApi.bookings()).find(b => b.booking.id === id);
    assert.equal(job.stage, stage);
    assert.equal(job.finishedAt, result.finished_at_ms);
    assert.equal(jobSeconds(job), elapsed);
    assert.equal(session.elapsed, elapsed);
    assert.equal(session.runningSince, null);
  }
});

test('remount keeps the mapped ID and a live expiry reaches that booking exactly once', async () => {
  const id = 'remount';
  fixture(id);
  setServerBookingId('phone-7', id);
  await workerApi.event(id, 'send_time', first);
  const initial = await restore(id);
  assert.equal(initial.read().id, getLocalBookingId(id));
  await Promise.all([initial.flow.refuseTime('phone-7'), initial.flow.refuseTime('phone-7')]);
  assert.equal(initial.read().hold.deadline, row(id).deadline_at);
  assert.equal(row(id).not_yet_count, 1);
  const { read, flow } = await restore(id);
  assert.equal(read().id, 'phone-7');
  const socket = new WebSocket(base.replace('http', 'ws') + '/ws', {
    headers: { Authorization: 'Bearer ' + customer },
  });
  const frames = on(socket, 'message', { signal: AbortSignal.timeout(6000) });
  try {
    await once(socket, 'open');
    db.prepare('UPDATE bookings SET deadline_at=? WHERE id=?').run(Date.now() - 1, id);
    for await (const [data] of frames) {
      const event = JSON.parse(data.toString());
      if (event.event !== 'missed_time' || event.payload.id !== id) continue;
      flow.applyWorkerEvent(event);
      flow.applyWorkerEvent(event);
      break;
    }
    assert.equal(read().hold.status, 'expired');
    assert.equal(read().missedReplies, 1);
    assert.equal(row(id).missed_replies, 1);
    assert.equal((await restore(id)).session.hold.status, 'expired');
  } finally {
    socket.terminate();
  }
});

test('pre-migration bookings retain real timestamps and never get a sample duration', async () => {
  const id = 'legacy';
  fixture(id, 'confirmed');
  db.prepare("UPDATE bookings SET job_stage='completed', started_at_ms=100000, completed_at_ms=124999 WHERE id=?").run(id);
  for (const field of ['finished_at_ms', 'time_attempt']) {
    if (Object.hasOwn(row(id), field)) db.exec('ALTER TABLE bookings DROP COLUMN ' + field);
  }
  await restart();
  assert.equal(row(id).finished_at_ms, null);
  assert.equal(row(id).time_attempt, 0);
  const { job } = (await restore(id)).read();
  const { session } = (await workerApi.bookings()).find(b => b.booking.id === id);
  assert.equal(jobSeconds(job), 24);
  assert.equal(session.elapsed, 24);
  assert.equal(session.runningSince, null);
});
