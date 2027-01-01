// Run in its own process with node --import tsx tests/urgent.mjs from backend/.
// Exercise the customer route and state actions against a real, in-memory backend.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.EXPO_PUBLIC_DEMO_MODE = '0';
process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const { server, db } = buildServer(':memory:');
const customer = signAccessToken('cust-demo-1', 'customer');
const worker = { id: 'usman-ahmed', name: 'Usman', offerPkr: 2500 };
const workerToken = signAccessToken(worker.id, 'worker');
const search = { worker, category: 'Plumber', location: 'Lahore', description: 'Leaking tap',
  urgentWindow: { day: 'Today', from: '4:00 PM', to: '6:00 PM' } };
const load = createRequire(import.meta.url);
function stub(path, exports) {
  const filename = load.resolve(path);
  load.cache[filename] = { filename, loaded: true, exports };
}

// No native screen or scheduler. Keep the actual API, ID mapping, route callback and store actions.
const routes = [], requests = [], records = [];
let offline = false;
let loseResponse = false;
// tsx uses classic JSX from backend/ and automatic JSX from the Expo project.
const react = load('react');
Reflect.set(globalThis, 'React', react);
stub('react', {
  ...react,
  useRef: current => ({ current }), useMemo: fn => fn(), useCallback: fn => fn,
  useState: value => [typeof value === 'function' ? value() : value, () => {}], useEffect: () => {},
});
stub('expo-router', { router: { replace: path => routes.push(path) } });
stub('../../src/i18n/index.ts', { t: key => key, useLanguage() {} });
stub('../../src/state/SearchProvider.tsx', { useSearch: () => ({ search }) });
stub('../../src/screens/NegotiationScreen.tsx', { NegotiationScreen() {} });
stub('../../src/utils/navigation.ts', {});
stub('../../src/data/workers.ts', { firstName: person => person.name });
stub('../../src/services/liveEvents.ts', {});
stub('../../src/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken: customer }) });
stub('../../src/services/apiConfig.ts', {
  getApiBaseUrl: () => base,
  async fetchWithTimeout(url, options) {
    requests.push(new URL(url).pathname);
    if (offline) throw new Error('Offline');
    const response = await fetch(url, options);
    if (loseResponse && url.endsWith('/accept-offer')) {
      loseResponse = false;
      await response.text();
      throw new Error('Response lost');
    }
    return response;
  },
});
const store = {
  read: id => records.find(b => b.id === id),
  add: booking => records.push(booking),
  patch: (id, changes) => Object.assign(store.read(id), changes),
};
const { useBookingFlow: bookingActions } = load('../../src/state/useBookingFlow.ts');
const { useJobFlow: jobActions } = load('../../src/state/useJobFlow.ts');
const { bookingsApi, getLocalBookingId, getServerBookingId } = load('../../src/services/customerBackend.ts');
const flow = bookingActions(store, () => {}, () => {});
stub('../../src/state/CustomerProvider.tsx', { useCustomer: () => flow });
const Page = load('../../src/app/(customer)/book/negotiation.tsx').default;
function openTalk() {
  const route = Page();
  return route.type(route.props).props;
}
async function workerAction(id, event, pricePkr) {
  const response = await fetch(base + '/api/worker/bookings/' + id + '/event', {
    method: 'POST', headers: { Authorization: 'Bearer ' + workerToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, pricePkr }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
const rows = db.prepare('SELECT * FROM bookings ORDER BY rowid');
try {
  const talk = openTalk();
  offline = true;
  await talk.onConfirm(2500);
  offline = false;
  assert.equal(rows.all().length, 0);
  assert.equal(records.length + routes.length, 0, 'network failure cannot confirm');

  await talk.onConfirm(2500);
  const { id } = rows.get();
  assert.equal(rows.get().status, 'negotiating');
  assert.equal(rows.get().worker_offer_pkr, null);
  assert.equal(records.length + routes.length, 0, 'listed price is not a worker offer');
  await workerAction(id, 'counter_offer', 2600);
  await talk.onConfirm(2500);
  assert.equal(rows.get().status, 'negotiating', 'stale tap cannot accept a different price');
  const mismatch = await bookingsApi.acceptOffer(id, { workerId: 'other', pricePkr: 2600 });
  assert.equal(mismatch.confirmed, false);
  assert.equal(records.length + routes.length, 0);

  loseResponse = true;
  await talk.onConfirm(2600);
  assert.equal(rows.get().status, 'confirmed');
  assert.equal(records.length, 0, 'a lost acknowledgement must be checked again');
  await Promise.all([talk.onConfirm(2600), talk.onConfirm(2600)]);
  assert.equal(rows.all().length, 1);
  assert.equal(records.length, 1);
  const booking = records[0];
  assert.deepEqual(routes, ['/booking/' + booking.id]);
  assert.equal(booking.agreedPricePkr, rows.get().agreed_price_pkr);
  assert.equal(getLocalBookingId(id), booking.id);
  assert.equal(getServerBookingId(booking.id), id);
  flow.applyWorkerMessage({ payload: { booking_id: id, text: 'Here' } });
  assert.equal(booking.messages.at(-1).text, 'Here');
  const job = jobActions(store, () => {});
  job.applyWorkerLocation({ payload: { bookingId: id, latitude: 31, longitude: 74 } });
  assert.deepEqual(booking.job.workerLocation, { latitude: 31, longitude: 74 });

  // A real worker accepting the customer counter already confirms the urgent booking.
  const second = openTalk();
  await second.onConfirm(2500);
  const next = rows.all()[1];
  await bookingsApi.counter(next.id, 2100);
  await workerAction(next.id, 'price_agreed', 2100);
  await second.onConfirm(2100);
  assert.equal(records[1].agreedPricePkr, 2100);
  assert.equal(records[1].status, 'confirmed');
  assert.ok(!requests.some(path => path.endsWith('/accept-time')));

  // A restored urgent negotiation also skips the scheduled time step.
  const third = openTalk();
  await third.onConfirm(2500);
  const restored = rows.all()[2];
  await workerAction(restored.id, 'counter_offer', 2300);
  const local = flow.addBooking({ ...booking, serverBookingId: restored.id });
  store.patch(local, { status: 'negotiating', offer: { from: 'worker', amountPkr: 2300 } });
  await flow.acceptOffer(local);
  assert.equal(store.read(local).status, 'confirmed');
  assert.equal(rows.all()[2].agreed_price_pkr, 2300);

  process.env.EXPO_PUBLIC_DEMO_MODE = '1';
  const sent = requests.length;
  await openTalk().onConfirm(2500);
  assert.equal(requests.length, sent);
  assert.equal(records.length, 4);
  console.log('Urgent confirmation OK (customer actions + HTTP + SQLite, native UI mocked)');
} finally {
  await new Promise(resolve => server.close(resolve));
  db.close();
}
