// Run from backend/ with the app dependencies installed: node --import tsx tests/demoSlots.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, base, db, wss } from './providerFixture.mjs';

const load = apps.customer;
const { act, createElement: h } = load('react');
const { createRoot } = load('react-dom/client');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
Object.assign(load('react-native'), {
  View: 'View', Pressable: 'Pressable', ScrollView: 'ScrollView',
  Dimensions: { get: () => ({ width: 390, height: 800 }) }, StyleSheet: { create: x => x },
});
Object.assign(load('expo-router'), { useLocalSearchParams: () => ({}), router: { push() {}, replace() {} } });
for (const [name, exports] of Object.entries({
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
  'react-native-svg': {}, 'expo-status-bar': {}, 'react-native-webview': {},
})) {
  const filename = load.resolve(name);
  load.cache[filename] = { filename, loaded: true, exports };
}

function demo(t, transport = async () => { throw Error('backend offline'); }) {
  process.env.EXPO_PUBLIC_DEMO_MODE = '1';
  t.after(() => { process.env.EXPO_PUBLIC_DEMO_MODE = '0'; });
  return t.mock.method(globalThis, 'fetch', transport);
}

// Exercise the real route callbacks, providers and profile buttons without a native phone.
async function open(t, type = 'scheduled') {
  const { CustomerProvider, useCustomer } = load('./src/state/CustomerProvider.tsx');
  const { SearchProvider, useSearch } = load('./src/state/SearchProvider.tsx');
  const route = name => load('./src/app/(customer)/book/' + name + '.tsx').default;
  const setup = route('index'), workers = route('workers'), profile = route('worker'), review = route('review');
  const app = {};
  function Profile() {
    const screen = profile();
    const tree = screen.type(screen.props);
    app.radios = [];
    app.request = null;
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit);
      if (!node?.props) return;
      if (node.props.accessibilityRole === 'radio') app.radios.push(node.props);
      if (node.props.label === 'Request booking') app.request = node.props;
      visit(node.props.children);
    }
    visit(tree);
    return null;
  }
  function Capture() {
    app.customer = useCustomer();
    app.setup = setup().props;
    app.list = workers().props;
    app.review = review().props;
    return useSearch().search.worker ? h(Profile) : null;
  }
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: window.document, addEventListener() {} });
  t.after(() => act(async () => root.unmount()));
  const props = { type, category: 'Plumber', address: 'Test address', resumed: null };
  await act(async () => root.render(h(CustomerProvider, null, h(SearchProvider, props, h(Capture)))));
  return app;
}

test('offline login, default scheduled slots, review and time confirmation stay on the device', async t => {
  const network = demo(t);
  const storage = load('expo-secure-store');
  const saved = new Map();
  t.mock.method(storage, 'getItemAsync', async key => saved.get(key));
  storage.setItemAsync = async (key, value) => saved.set(key, value);
  t.after(() => { delete storage.setItemAsync; });
  const [account] = load('./src/services/auth/mock/demoAccounts.ts').demoAccounts;
  const { authApi } = load('./src/services/auth/index.ts');
  const login = await authApi.login(account.username, account.password);
  assert.equal(login.kind, 'signedIn');
  await load('./src/services/auth/sessionStore.ts').saveSession(login.session);
  assert.deepEqual([...saved.keys()], ['customer-demo-session']);
  assert.match(login.session.accessToken, /^mock-access[.]/);
  const app = await open(t);
  await act(async () => app.setup.onChange({ description: 'Fix tap' }));
  await act(async () => app.setup.onSearch());
  assert.deepEqual(app.list.workers, load('./src/data/workers.ts').sampleWorkers);
  const [worker] = app.list.workers;
  await act(async () => app.list.onViewProfile(worker));
  assert.equal(app.radios.length, 2, '10 AM to noon must offer two complete hours');
  await act(async () => app.radios[1].onPress());
  const slot = { day: app.setup.search.scheduledWindow.day, from: '11:00 AM', to: '12:00 PM' };
  assert.deepEqual(app.review.slot, slot);
  assert.equal(app.request.disabled, false);
  app.request.onPress();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await act(async () => app.review.onSend());
  const booking = () => app.customer.bookings[0];
  const { id } = booking();
  assert.equal(booking().status, 'waiting');
  await act(async () => t.mock.timers.tick(5999));
  assert.equal(booking().offer, null);
  await act(async () => t.mock.timers.tick(1));
  assert.deepEqual(booking().offer, { from: 'worker', amountPkr: worker.offerPkr });
  await act(async () => app.customer.sendMessage(id, 'Can we agree?'));
  await act(async () => app.customer.sendOffer(id, 2000));
  await act(async () => t.mock.timers.tick(2500));
  assert.equal(booking().status, 'timePending');
  await act(async () => t.mock.timers.tick(3000));
  assert.deepEqual(booking().proposal, slot);
  await act(async () => app.customer.acceptTime(id));
  assert.equal(booking().status, 'confirmed');
  assert.equal(load('./src/services/customerBackend.ts').isLiveBooking(id), false);
  assert.equal(network.mock.callCount(), 0);
  assert.equal(wss.clients.size, 0);
});

test('switching days drops the previous selection and a partial hour is never offered', async t => {
  const network = demo(t);
  const app = await open(t);
  await act(async () => app.list.onViewProfile(app.list.workers[1]));
  await act(async () => app.radios[0].onPress());
  assert.ok(app.setup.search.slot);
  const { bookableDays, formatDay } = load('./src/utils/bookingTimes.ts');
  const date = bookableDays(new Date())[2];
  const scheduledWindow = { day: formatDay(date), from: '10:00 AM', to: '11:30 AM' };
  await act(async () => app.setup.onChange({ date, scheduledWindow }));
  assert.equal(app.setup.search.slot, null);
  assert.equal(app.request, null);
  assert.equal(app.radios.length, 1);
  await act(async () => app.radios[0].onPress());
  assert.deepEqual(app.review.slot, { ...scheduledWindow, to: '11:00 AM' });
  assert.equal(network.mock.callCount(), 0);
});

test('Find Workers keeps its advertised half-hour starts and never invents unknown workers', async t => {
  const network = demo(t);
  const { workersApi } = load('./src/services/workers/index.ts');
  const rows = await workersApi.findNearby({ category: 'Plumber', location: 'Test address' });
  const { worker, free } = rows.find(row => row.worker.id === 'bilal-hussain');
  const { day } = free;
  assert.deepEqual(await workersApi.freeSlots(worker.id, free), [
    { day, from: '4:30 PM', to: '5:30 PM' }, { day, from: '5:30 PM', to: '6:30 PM' },
  ]);
  assert.deepEqual(await workersApi.freeSlots('unknown', free), []);
  assert.equal(network.mock.callCount(), 0);
});

test('a reachable backend receives no demo booking, even on direct client use', async t => {
  // Pass through to the fixture's isolated in-memory server if the guard ever regresses.
  const network = demo(t, globalThis.fetch);
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM bookings').get().n;
  const before = count();
  const { bookingsApi } = load('./src/services/customerBackend.ts');
  await assert.rejects(bookingsApi.create('local', {
    workerId: 'usman-ahmed', mode: 'scheduled', category: 'Plumber', location: 'Test address',
    slotDay: 'Friday', slotFrom: '10:00 AM', slotTo: '11:00 AM', description: 'Fix tap',
  }));
  assert.equal(count(), before);
  assert.equal(network.mock.callCount(), 0);
});

test('urgent demo still offers only the three original workers', async t => {
  const network = demo(t);
  const app = await open(t, 'urgent');
  await act(async () => app.setup.onSearch());
  assert.deepEqual(app.setup.search.offers, load('./src/data/workers.ts').sampleWorkers);
  assert.equal(network.mock.callCount(), 0);
});

test('live slots use the existing day query, exclude unavailable hours and never fall back on failure', async t => {
  const { workersApi } = load('./src/services/workers/index.ts');
  const day = 'Monday, Jan 4';
  const window = { day, from: '10:00 AM', to: '12:00 PM' };
  const slot = { day, from: '11:00 AM', to: '12:00 PM' };
  const network = t.mock.method(globalThis, 'fetch', async () =>
    Response.json([slot, { ...slot, day: 'Tuesday, Jan 5' }, { day, from: '2:00 PM', to: '3:00 PM' }]));
  const slots = () => workersApi.freeSlots('usman-ahmed', window);
  assert.deepEqual(await slots(), [slot]);
  assert.equal(network.mock.calls[0].arguments[0], base + '/api/workers/usman-ahmed/slots?' + new URLSearchParams({ day }));
  network.mock.mockImplementation(async () => Response.json([]));
  assert.deepEqual(await slots(), []);
  network.mock.mockImplementation(async () => { throw Error('backend offline'); });
  await assert.rejects(slots(), /backend offline/);
});

test('restoring live mode respects the real backend schedule and off days', async () => {
  const { workersApi } = load('./src/services/workers/index.ts');
  const day = 'Monday, Jan 4';
  const window = { day, from: '10:00 AM', to: '12:00 PM' };
  const schedule = db.prepare(`INSERT OR REPLACE INTO worker_availability
    (worker_id, weekday, working, from_time, to_time) VALUES ('usman-ahmed', 'Monday', ?, '11:00 AM', '2:00 PM')`);
  schedule.run(1);
  assert.deepEqual(await workersApi.freeSlots('usman-ahmed', window), [{ day, from: '11:00 AM', to: '12:00 PM' }]);
  schedule.run(0);
  assert.deepEqual(await workersApi.freeSlots('usman-ahmed', window), []);
});
