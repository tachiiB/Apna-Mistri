// From backend/ with all three lockfiles installed: node --import tsx tests/jobs.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { createRequire, registerHooks } from 'node:module';
import { after, test } from 'node:test';
import WebSocket from 'ws';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.EXPO_PUBLIC_DEMO_MODE = '0';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const { server, db } = buildServer(':memory:');
const customerId = 'cust-demo-1', workerId = 'usman-ahmed';
const customer = signAccessToken(customerId, 'customer');
const worker = signAccessToken(workerId, 'worker');
const app = createRequire(import.meta.url);
const staff = createRequire(new URL('../../worker-app/package.json', import.meta.url));

// The two real hooks have different React installations. Keep their stores and
// API methods, replacing only rendering, native dependencies and the network fault.
function stub(load, path, exports) {
  const filename = load.resolve(path);
  load.cache[filename] = { filename, loaded: true, exports };
}
let transport = fetch;
const hooks = {
  useRef: current => ({ current }), useMemo: fn => fn(), useCallback: fn => fn,
  useState: init => [typeof init === 'function' ? init() : init, () => {}], useEffect() {},
};
for (const [load, src, token] of [[app, '../../src', customer], [staff, './src', worker]]) {
  stub(load, 'react', hooks);
  stub(load, src + '/i18n/index.ts', { t: key => key });
  stub(load, src + '/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken: token }) });
  stub(load, src + '/services/apiConfig.ts', {
    getApiBaseUrl: () => base, isDemoMode: () => process.env.EXPO_PUBLIC_DEMO_MODE === '1',
    fetchWithTimeout: (...args) => transport(...args),
  });
}
stub(app, '../../src/data/workers.ts', { firstName: person => person.name });
let workerJobs;
stub(staff, 'react', { ...hooks, useState: init => [init(), value => { workerJobs = value; }] });
stub(staff, 'react-native', {});
stub(staff, 'expo-location', {});
const avatars = registerHooks({
  resolve(name, context, next) {
    return name.endsWith('.jpg') ? { url: 'node:path', shortCircuit: true } : next(name, context);
  },
});
const { useJobFlow: customerFlow } = app('../../src/state/useJobFlow.ts');
const { registerServerBooking } = app('../../src/services/customerBackend.ts');
const { useRecords } = app('../../src/state/hooks.ts');
const { newJob } = app('../../src/data/job.ts');
const { workerApi, mapJobSession } = staff('./src/services/workerApi.ts');
const { useJobFlow: workerFlow } = staff('./src/state/useJobFlow.ts');
avatars.deregister();

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
after(() => { server.close(); db.close(); });

function fixture(id, stage, requested = false) {
  transport = fetch;
  db.prepare(`INSERT INTO bookings
    (id,customer_id,worker_id,category,mode,location,latitude,longitude,slot_day,slot_from,slot_to,
     description,status,job_stage,start_requested,agreed_price_pkr,created_at)
    VALUES (?,?,?,'Plumber','scheduled','Test',31,74,'Today','10','11','','confirmed',?,?,2100,'now')`)
    .run(id, customerId, workerId, stage, Number(requested));
  const row = () => db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
  const key = registerServerBooking(id);
  const store = useRecords();
  store.add({ id: key, type: 'scheduled', status: 'confirmed', worker: { id: workerId },
    job: { ...newJob(), stage, startRequested: requested }, messages: [] });
  return { row, key, read: () => store.read(key), flow: customerFlow(store, () => {}) };
}

const offline = async () => { throw new Error('Offline'); };
const complete = id => fetch(base + '/api/bookings/' + id + '/confirm-complete', {
  method: 'POST', headers: { Authorization: 'Bearer ' + customer },
});

for (const [action, stage] of [['confirmStart', 'arrived'], ['refuseStart', 'arrived'],
  ['confirmCompletion', 'completionRequested']]) {
  test(action + ': offline keeps the request and chat intact, retry sends once', async () => {
    const { row, key, read, flow } = fixture(action, stage, stage === 'arrived');
    const before = read();
    transport = offline;
    await flow[action](key);
    assert.deepEqual(read(), before);
    assert.equal(row().job_stage, stage);
    assert.equal(row().earnings_credited, 0);

    let posts = 0;
    transport = (...args) => { posts++; return fetch(...args); };
    const first = flow[action](key);
    assert.deepEqual(read(), before, 'do not advance while a reply is pending');
    await Promise.all([first, flow[action](key), flow.refuseStart(key)]);
    assert.equal(posts, 1);
    const expected = { confirmStart: 'inProgress', refuseStart: 'arrived', confirmCompletion: 'completed' };
    assert.equal(row().job_stage, expected[action]);
    assert.equal(read().job.stage, row().job_stage);
    assert.equal(read().job.startRequested, false);
    assert.equal(read().messages.length, 1);
    if (action === 'confirmStart') assert.equal(read().job.startedAt, row().started_at_ms);
  });
}

for (const [action, stage, next] of [['depart', 'confirmed', 'departed'], ['arrive', 'departed', 'arrived'],
  ['requestStart', 'arrived', 'arrived'], ['requestCompletion', 'inProgress', 'completionRequested']]) {
  test('worker ' + action + ': offline, mismatched reply, then retry', async () => {
    const { row } = fixture(action, stage);
    const state = () => workerJobs[action];
    const { jobActions, replaceJobs } = workerFlow(() => {}, () => assert.fail('local credit'));
    replaceJobs({ [action]: mapJobSession(row()) });
    const send = () => jobActions[action](action.startsWith('request') ? { id: action } : action);
    const before = state();
    transport = offline;
    await send();
    assert.deepEqual(state(), before);
    transport = async () => Response.json({ ...row(), id: 'other', job_stage: next, start_requested: 1 });
    await send();
    assert.deepEqual(state(), before);
    assert.equal(row().job_stage, stage);
    let posts = 0;
    transport = (...args) => { posts++; return fetch(...args); };
    await Promise.all([send(), send()]);
    assert.equal(posts, 1);
    assert.equal(state().stage, next);
    assert.equal(row().job_stage, next);
    assert.equal(state().startRequested, action === 'requestStart');
    assert.equal(row().start_requested, Number(state().startRequested));
    assert.equal(row().earnings_credited, 0);
  });
}

test('wrong booking, stage, worker or missing credit cannot close the chat', async () => {
  const { row, key, read, flow } = fixture('wrong', 'completionRequested');
  for (const change of [{ id: 'other' }, { job_stage: 'inProgress' }, { worker_id: 'other' },
    { earnings_credited: 0 }, { status: 'ended' }]) {
    transport = async () => Response.json({ ...row(), job_stage: 'completed', earnings_credited: 1, ...change });
    await flow.confirmCompletion(key);
    assert.equal(read().job.stage, 'completionRequested');
    assert.equal(read().messages.length, 0);
  }
});

test('cancelled booking cannot earn credit from an old completion request', async () => {
  const { row, key, read, flow } = fixture('cancelled', 'completionRequested');
  db.prepare("UPDATE bookings SET status='ended' WHERE id=?").run('cancelled');
  assert.equal((await complete('cancelled')).status, 409);
  await flow.confirmCompletion(key);
  assert.equal(read().job.stage, 'completionRequested');
  assert.equal(row().earnings_credited, 0);
});

test('lost completion response and repeated confirmation credit exactly once', async () => {
  const { row, key, read, flow } = fixture('lost', 'completionRequested');
  const before = await workerApi.earnings(0);
  transport = async (...args) => {
    const res = await fetch(...args);
    assert.equal(res.status, 200);
    await res.text();
    throw new Error('Lost reply after commit');
  };
  await flow.confirmCompletion(key);
  assert.equal(read().job.stage, 'completionRequested');
  assert.equal(row().earnings_credited, 1);
  transport = fetch;
  await flow.confirmCompletion(key);
  assert.equal(read().job.stage, 'completed');
  assert.equal(read().messages.length, 1);
  assert.equal((await complete('lost')).status, 200);
  const result = await workerApi.earnings(0);
  assert.equal(result.lifetimePkr - before.lifetimePkr, 2100);
  assert.equal(result.lifetimeJobs - before.lifetimeJobs, 1);
});

test('failure updating the worker rolls back the completion and permits retry', async () => {
  const { row, key, read, flow } = fixture('rollback', 'completionRequested');
  db.exec(`CREATE TEMP TRIGGER fail_credit BEFORE UPDATE OF jobs ON workers
    BEGIN SELECT RAISE(ABORT, 'test credit failure'); END`);
  try {
    await flow.confirmCompletion(key);
    assert.equal(row().job_stage, 'completionRequested');
    assert.equal(row().earnings_credited, 0);
    assert.equal(read().job.stage, 'completionRequested');
  } finally {
    db.exec('DROP TRIGGER fail_credit');
  }
  await flow.confirmCompletion(key);
  assert.equal(read().job.stage, 'completed');
  assert.equal(row().earnings_credited, 1);
});

test('server echo confirms a lost start reply once, including duplicate frames', async () => {
  const { row, key, read, flow } = fixture('echo', 'arrived', true);
  const socket = new WebSocket(base.replace('http', 'ws') + '/ws', {
    headers: { Authorization: 'Bearer ' + customer },
  });
  const frames = on(socket, 'message', { signal: AbortSignal.timeout(5000) });
  try {
    await once(socket, 'open');
    transport = async (...args) => {
      const res = await fetch(...args);
      await res.text();
      throw new Error('Response lost');
    };
    await flow.confirmStart(key);
    assert.equal(read().job.stage, 'arrived');
    for await (const [data] of frames) {
      const event = JSON.parse(data.toString());
      if (event.type !== 'booking:update') continue;
      assert.equal(event.event, 'confirm_start');
      assert.equal(event.actor, 'customer');
      flow.applyJobEvent(event);
      flow.applyJobEvent(event);
      break;
    }
    assert.equal(read().job.stage, 'inProgress');
    assert.equal(read().job.startedAt, row().started_at_ms);
    assert.equal(read().messages.length, 1);
  } finally {
    socket.terminate();
  }
});

test('only explicit demo mode can advance a local booking without a server ID', async () => {
  const store = useRecords();
  store.add({ id: 'local', status: 'confirmed', messages: [], job: { ...newJob(), stage: 'completionRequested' } });
  const flow = customerFlow(store, () => {});
  let attempts = 0;
  transport = async () => { attempts++; throw new Error('Unexpected network request'); };
  await flow.confirmCompletion('local');
  assert.equal(store.read('local').job.stage, 'completionRequested');
  process.env.EXPO_PUBLIC_DEMO_MODE = '1';
  try {
    await flow.confirmCompletion('local');
    assert.equal(store.read('local').job.stage, 'completed');
    const { jobActions } = workerFlow(() => {}, () => assert.fail('No payment on departure'));
    await jobActions.depart('demo-job');
    assert.equal(workerJobs['demo-job'].stage, 'departed');
    assert.equal(attempts, 0);
  } finally {
    process.env.EXPO_PUBLIC_DEMO_MODE = '0';
    transport = fetch;
  }
});
