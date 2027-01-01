// From backend/ after installing all three packages: node --import tsx tests/nearbyAvailability.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, base, customer, db, mount, tokens, until, worker } from './providerFixture.mjs';

const app = apps.customer;
const { createElement: h } = app('react');
const search = { category: 'Plumber', location: 'Lahore' };
Object.assign(app('react-native'), {
  View: 'View', Pressable: 'Pressable', Dimensions: { get: () => ({ width: 390, height: 800 }) },
  StyleSheet: { create: x => x },
});
Object.assign(app('expo-router'), { useLocalSearchParams: () => ({}), router: { push() {} } });
for (const [name, exports] of Object.entries({
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) },
  'react-native-svg': {}, 'expo-status-bar': {}, 'react-native-webview': {},
})) {
  const filename = app.resolve(name);
  app.cache[filename] = { filename, loaded: true, exports };
}

// A verified worker can be online while their weekly schedule is off today.
async function offDay() {
  const { formatDay } = app('./src/utils/bookingTimes.ts');
  const weekday = formatDay(new Date()).split(',')[0];
  const response = await fetch(base + '/api/worker/availability', {
    method: 'PATCH', headers: { Authorization: 'Bearer ' + tokens.worker, 'Content-Type': 'application/json' },
    body: JSON.stringify({ availability: { [weekday]: { working: false } } }),
  });
  assert.ok(response.ok);
  const rows = await app('./src/services/workers/index.ts').workersApi.findNearby(search);
  const off = rows.find(row => row.worker.id === worker);
  assert.equal(off.free, null);
  return { off, rows };
}

async function openSearch() {
  const { SearchProvider, useSearch } = app('./src/state/SearchProvider.tsx');
  const find = app('./src/app/(customer)/book/find.tsx').default;
  const scheduled = app('./src/app/(customer)/book/workers.tsx').default;
  const setup = app('./src/app/(customer)/book/index.tsx').default;
  const view = {};
  function Capture() {
    view.find = find().props;
    view.scheduled = scheduled().props;
    view.setup = setup().props;
    view.search = useSearch().search;
    return null;
  }
  await mount('customer', h(SearchProvider, { type: 'scheduled', category: search.category,
    address: search.location, resumed: null }, h(Capture)));
  view.find.onSelectCategory(search.category);
  await until(() => view.find.result?.status === 'found', 'Find Workers results');
  return view;
}

test('the actual off-day response cannot crash a worker card or display invented hours', async () => {
  const { off } = await offDay();
  const { NearbyWorkerCard } = app('./src/components/NearbyWorkerCard.tsx');
  assert.equal(NearbyWorkerCard({ item: off, category: search.category }), null);
});

test('only Find Workers drops unavailable cards, preserving distance order and future bookings', async () => {
  const { off, rows } = await offDay();
  const available = rows.filter(row => row.free);
  assert.ok(available.length);
  const view = await openSearch();
  assert.deepEqual(view.find.result.workers, available);
  await until(() => view.scheduled.workers.some(item => item.id === worker), 'scheduled worker kept');
  view.find.onViewProfile(off);
  assert.equal(view.search.worker, null);
  view.find.onViewProfile(available[0]);
  await until(() => view.search.worker?.id === available[0].worker.id, 'valid worker selected');
  assert.deepEqual(view.search.scheduledWindow, available[0].free);
});

test('no free windows uses the existing empty result, urgent offers still use nearby workers', async t => {
  const { off } = await offDay();
  t.mock.method(app('./src/services/workers/index.ts').workersApi, 'findNearby', async () => [off]);
  const view = await openSearch();
  assert.deepEqual(view.find.result.workers, []);
  view.setup.onChange({ type: 'urgent', description: 'Tap leaking' });
  await until(() => view.search.type === 'urgent', 'urgent mode');
  await view.setup.onSearch();
  await until(() => view.search.offers.length === 1, 'urgent offers');
  assert.deepEqual(view.search.offers, [off.worker]);
});

const { bookableDays, formatDay } = app('./src/utils/bookingTimes.ts');
const days = bookableDays(new Date()).map(formatDay);
const nearby = () => app('./src/services/workers/index.ts').workersApi;

function reserve(t, day, from, to, open = from, close = to) {
  const weekday = day.split(',')[0];
  db.prepare('INSERT OR REPLACE INTO worker_availability VALUES (?, ?, 1, ?, ?)')
    .run(worker, weekday, open, close);
  db.prepare(`INSERT INTO bookings
    (id, customer_id, worker_id, category, mode, location, latitude, longitude,
     slot_day, slot_from, slot_to, description, status, created_at)
    VALUES ('reserved', ?, ?, 'Plumber', 'scheduled', 'Lahore', 31, 74, ?, ?, ?, 'Tap', 'confirmed', ?)`)
    .run(customer, worker, day, from, to, new Date().toISOString());
  t.after(() => {
    db.prepare("DELETE FROM bookings WHERE id = 'reserved'").run();
    db.prepare('DELETE FROM worker_availability WHERE worker_id = ? AND weekday = ?').run(worker, weekday);
  });
}

async function windowFor(window) {
  const workers = await nearby().findNearby({ ...search, window });
  return workers.find(r => r.worker.id === worker).free;
}

test('fully booked today stays eligible for urgent requests but advertises no free time', async t => {
  const day = days[0];
  reserve(t, day, '10:00 AM', '11:00 AM');
  assert.deepEqual(await nearby().freeSlots(worker, { day, from: '10:00 AM', to: '11:00 AM' }), []);
  assert.equal(await windowFor(), null);
  const view = await openSearch();
  assert.ok(!view.find.result.workers.some(r => r.worker.id === worker));
});

test('a free window cannot span a reservation and released time is available again', async t => {
  const day = days[0];
  reserve(t, day, '11:00 AM', '12:00 PM', '9:00 AM', '2:00 PM');
  assert.deepEqual(await windowFor(), { day, from: '9:00 AM', to: '11:00 AM' });
  for (const change of ["status = 'cancelled'", "status = 'confirmed', job_stage = 'completed'",
    "job_stage = 'confirmed', mode = 'urgent'"]) {
    db.exec("UPDATE bookings SET " + change + " WHERE id = 'reserved'");
    assert.deepEqual(await windowFor(), { day, from: '9:00 AM', to: '2:00 PM' });
  }
});

test('scheduled results use the selected day and show each worker’s actual first free hour', async t => {
  const day = days[1];
  reserve(t, day, '10:00 AM', '11:00 AM', '9:00 AM', '2:00 PM');
  const window = { day, from: '10:00 AM', to: '12:00 PM' };
  assert.deepEqual(await windowFor(window), { ...window, from: '11:00 AM' });
  const view = await openSearch();
  await until(() => view.scheduled.workers.some(item => item.id === worker), 'partial match');
  assert.equal(view.scheduled.firstSlots.get(worker).from, '11:00 AM');
  view.setup.onChange({ scheduledWindow: { ...window, to: '11:00 AM' } });
  await until(() => view.scheduled.workers.length &&
    !view.scheduled.workers.some(item => item.id === worker), 'fully booked worker removed');
  assert.equal(await windowFor({ ...window, to: '11:00 AM' }), null);
});

test('half-hour search keeps the requested grid, including across noon', async t => {
  const day = days[1];
  reserve(t, day, '9:30 AM', '10:30 AM', '9:00 AM', '6:00 PM');
  const window = { day, from: '10:30 AM', to: '12:30 PM' };
  assert.deepEqual(await nearby().freeSlots(worker, window), [
    { day, from: '10:30 AM', to: '11:30 AM' },
    { day, from: '11:30 AM', to: '12:30 PM' },
  ]);
  assert.deepEqual(await windowFor(window), window);
  const view = await openSearch();
  view.setup.onChange({ scheduledWindow: window });
  await until(() => view.scheduled.firstSlots.get(worker)?.from === window.from, 'half-hour search');
  const whole = { day, from: '10:00 AM', to: '12:00 PM' };
  assert.deepEqual(await nearby().freeSlots(worker, whole), [{ ...whole, from: '11:00 AM' }]);
});

test('half-hour choices never overlap a job or exceed opening hours', async t => {
  const day = days[2];
  reserve(t, day, '10:00 AM', '11:00 AM', '9:00 AM', '1:00 PM');
  const window = { day, from: '8:30 AM', to: '1:30 PM' };
  const only = { day, from: '11:30 AM', to: '12:30 PM' };
  assert.deepEqual(await nearby().freeSlots(worker, window), [only]);
  assert.deepEqual(await windowFor(window), only);
  assert.equal(await windowFor({ ...window, to: '12:00 PM' }), null);
});

test('discovery and picker agree on a single remaining half-hour-aligned start', async t => {
  const day = days[0];
  reserve(t, day, '9:00 AM', '10:30 AM', '9:00 AM', '11:30 AM');
  const last = { day, from: '10:30 AM', to: '11:30 AM' };
  assert.deepEqual(await windowFor(), last);
  assert.deepEqual(await nearby().freeSlots(worker, last), [last]);
});
