// From backend/ after installing all three packages: node --import tsx tests/nearbyAvailability.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, base, mount, tokens, until, worker } from './providerFixture.mjs';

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
