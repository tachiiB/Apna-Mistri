// From backend/ run node --import tsx tests/scheduled.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import { createRequire, registerHooks } from 'node:module';
import WebSocket from 'ws';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.NODE_ENV = 'test';
process.env.EXPO_PUBLIC_DEMO_MODE = '0';
process.env.SEED_DEMO = '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const { server, db } = buildServer(':memory:');
const customer = signAccessToken('cust-demo-1', 'customer');
const workerId = 'usman-ahmed';
const worker = signAccessToken(workerId, 'worker');

// Stub only the native environment. Use the actual store, HTTP, WebSocket frames and SQLite.
const load = createRequire(import.meta.url);
function stub(path, exports) {
  const filename = load.resolve(path);
  load.cache[filename] = { filename, loaded: true, exports };
}
stub('react', {
  useRef: current => ({ current }), useMemo: fn => fn(), useCallback: fn => fn,
  useState: value => [value, () => {}], useEffect: () => {},
});
stub('expo-secure-store', { getItem: () => null });
stub('../../src/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken: customer }) });
stub('../../src/data/workers.ts', { firstName: p => p.name, sampleWorkers: [{}, {}, {}] });
let offline = false;
let loseReply = '';
stub('../../src/services/apiConfig.ts', {
  getApiBaseUrl: () => base,
  async fetchWithTimeout(url, options) {
    if (offline) throw new Error('Offline');
    const res = await fetch(url, options);
    if (loseReply && url.endsWith(loseReply)) {
      loseReply = '';
      await res.text();
      throw new Error('Response lost');
    }
    return res;
  },
});
// A source-only checkout need not contain the native avatar files.
const avatars = registerHooks({
  resolve(name, context, next) {
    return name.endsWith('.png') ? { url: 'node:path', shortCircuit: true } : next(name, context);
  },
});
const { loadCustomerData } = load('../../src/services/loadCustomerData.ts');
avatars.deregister();
const { bookingsApi, getServerBookingId } = load('../../src/services/customerBackend.ts');
const { useRecords: records } = load('../../src/state/hooks.ts');
const { useBookingFlow: actions } = load('../../src/state/useBookingFlow.ts');
const { bookingState } = load('../../src/data/bookingStatus.ts');
const { formatDay } = load('../../src/utils/bookingTimes.ts');
const store = records();
const alerts = [], confirmed = [];
const flow = actions(store, (_, alert) => alerts.push(alert), id => confirmed.push(id));
const tomorrow = new Date();
tomorrow.setDate(tomorrow.getDate() + 1);
const slot = { day: formatDay(tomorrow), from: '4:00 PM', to: '5:00 PM' };

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const socket = new WebSocket(base.replace('http', 'ws') + '/ws', { headers: { Authorization: 'Bearer ' + customer } });
const frames = on(socket, 'message', { signal: AbortSignal.timeout(20000) });
async function workerEvent(id, event, extra = {}) {
  const serverId = getServerBookingId(id);
  const res = await fetch(base + '/api/worker/bookings/' + serverId + '/event', {
    method: 'POST', headers: { Authorization: 'Bearer ' + worker, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, ...extra }),
  });
  assert.equal(res.status, 200);
  const row = await res.json();
  for (;;) {
    const frame = JSON.parse((await frames.next()).value[0].toString());
    if (frame.actor !== 'worker' || frame.payload?.id !== serverId) continue;
    assert.equal(frame.event, event);
    assert.deepEqual(frame.payload, row);
    return frame;
  }
}
async function request(key) {
  const res = await fetch(base + '/api/bookings', {
    method: 'POST', headers: { Authorization: 'Bearer ' + customer, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'scheduled', workerId, category: 'Plumber', location: 'Lahore', description: 'Leaking tap',
      slotDay: slot.day, slotFrom: slot.from, slotTo: slot.to, idempotencyKey: key,
    }),
  });
  assert.equal(res.status, 201);
  const row = await res.json();
  const booking = (await loadCustomerData()).bookings.find(b => getServerBookingId(b.id) === row.id);
  store.add(booking);
  return booking.id;
}

try {
  await once(socket, 'open');
  const id = await request('first');
  const read = () => store.read(id);
  const row = () => db.prepare('SELECT * FROM bookings WHERE id = ?').get(getServerBookingId(id));
  assert.ok(read().worker.offerPkr > 0, 'worker has a listed estimate');
  const interest = await workerEvent(id, 'interested');
  flow.applyWorkerEvent(interest);
  assert.equal(read().status, 'negotiating');
  assert.equal(read().offer, null, 'interest alone cannot generate a worker price');
  assert.equal(bookingState(read()).tone, 'wait');
  assert.ok(!read().messages.some(m => m.from === 'worker'));
  assert.doesNotMatch(JSON.stringify(alerts), /PKR|their offer/i);
  await flow.acceptOffer(id);
  assert.equal(read().agreedPricePkr, null);
  assert.equal(row().worker_offer_pkr, null);

  const first = await workerEvent(id, 'counter_offer', { pricePkr: 2700 });
  flow.applyWorkerEvent({ ...first, payload: { ...first.payload, worker_id: 'other' } });
  flow.applyWorkerEvent({ ...first, payload: { ...first.payload, worker_offer_pkr: null } });
  assert.equal(read().offer, null);
  flow.applyWorkerEvent(first);
  assert.deepEqual(read().offer, { from: 'worker', amountPkr: 2700 });
  assert.equal(bookingState(read()).tone, 'turn');
  assert.match(alerts.at(-1).text, /2,700/);
  assert.doesNotMatch(alerts.at(-1).text, /you offered/i);
  const count = alerts.length;
  flow.applyWorkerEvent(first);
  assert.equal(alerts.length, count);
  assert.equal(read().messages.filter(m => m.from === 'worker').length, 1);

  offline = true;
  await flow.acceptOffer(id);
  offline = false;
  assert.equal(read().status, 'negotiating');
  const revised = await workerEvent(id, 'counter_offer', { pricePkr: 2600 });
  await flow.acceptOffer(id); // HTTP sees the newer offer before the delayed frame.
  assert.equal(row().status, 'negotiating');
  assert.equal(read().agreedPricePkr, null);
  assert.equal(read().offer.amountPkr, 2600, '409 refreshes the price without accepting it');
  flow.applyWorkerEvent(revised);
  assert.equal(read().offer.amountPkr, 2600);
  loseReply = '/accept-offer';
  await flow.acceptOffer(id);
  assert.equal(read().status, 'negotiating');
  assert.equal(row().status, 'timePending');
  await Promise.all([flow.acceptOffer(id), flow.acceptOffer(id)]);
  assert.equal(read().agreedPricePkr, 2600);
  assert.equal(read().status, 'timePending');
  assert.equal(read().proposal, null);
  assert.deepEqual(confirmed, []);

  assert.equal(await bookingsApi.acceptTime(id, { workerId, pricePkr: 2600, ...slot }), false);
  flow.applyWorkerEvent(await workerEvent(id, 'send_time', slot));
  const later = { ...slot, from: '5:00 PM', to: '6:00 PM' };
  const changed = await workerEvent(id, 'send_time', later);
  await flow.acceptTime(id);
  assert.equal(read().status, 'timePending');
  assert.equal(row().status, 'timePending');
  flow.applyWorkerEvent(changed);
  assert.deepEqual(read().proposal, later);
  loseReply = '/accept-time';
  await flow.acceptTime(id);
  assert.equal(read().status, 'timePending');
  assert.equal(row().status, 'confirmed');
  await Promise.all([flow.acceptTime(id), flow.acceptTime(id)]);
  assert.deepEqual(read().slot, later);
  assert.deepEqual(confirmed, [id]);

  const second = await request('second');
  flow.applyWorkerEvent(await workerEvent(second, 'interested', { pricePkr: 2300 }));
  assert.equal(store.read(second).offer.amountPkr, 2300);
  await bookingsApi.counter(second, 2100);
  const stale = await bookingsApi.acceptOffer(second, { mode: 'scheduled', workerId, pricePkr: 2300 });
  assert.equal(stale.confirmed, false);
  assert.equal(stale.waiting, true);
  const restored = (await loadCustomerData()).bookings.find(b => b.id === second);
  assert.deepEqual(restored.offer, { from: 'customer', amountPkr: 2100 });
  store.patch(second, restored);
  await flow.acceptOffer(second);
  assert.equal(store.read(second).status, 'negotiating');
  flow.applyWorkerEvent(await workerEvent(second, 'price_agreed', { pricePkr: 2100 }));
  assert.equal(store.read(second).agreedPricePkr, 2100);
  assert.equal(store.read(second).status, 'timePending');

  // The first job now occupies "later". Negotiate the original adjacent hour instead.
  await bookingsApi.proposeTime(second, slot);
  assert.equal(await bookingsApi.acceptTime(second, { workerId, pricePkr: 2100, ...slot }), false);
  const proposed = (await loadCustomerData()).bookings.find(b => b.id === second);
  assert.equal(proposed.proposal, null, 'cannot accept your own proposal after restart');
  store.patch(second, proposed);
  flow.applyWorkerEvent(await workerEvent(second, 'accept_time'));
  assert.deepEqual(store.read(second).slot, slot);
  assert.equal(store.read(second).status, 'confirmed');

  const third = await request('third');
  flow.applyWorkerEvent(await workerEvent(third, 'counter_offer', { pricePkr: 1900 }));
  assert.equal(store.read(third).offer.amountPkr, 1900, 'opening offer without a preceding interest frame');
  loseReply = '/accept-offer';
  await flow.acceptOffer(third);
  flow.applyWorkerEvent(await workerEvent(third, 'send_time', later));
  assert.equal(store.read(third).agreedPricePkr, 1900);
  assert.deepEqual(store.read(third).proposal, later);

  const fourth = await request('fourth');
  flow.applyWorkerEvent(await workerEvent(fourth, 'interested'));
  flow.applyWorkerEvent(await workerEvent(fourth, 'declined'));
  assert.equal(store.read(fourth).status, 'declined');
  assert.equal(store.read(fourth).offer, null);
  console.log('Scheduled offers OK (customer state + authenticated HTTP and WS + SQLite)');
} finally {
  await frames.return();
  socket.terminate();
  await new Promise(resolve => server.close(resolve));
  db.close();
}
