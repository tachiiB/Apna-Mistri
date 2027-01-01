// With all three installs, run in backend/: node --import tsx tests/jobMaps.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '../src/db.ts';
import { setTimeout as pause } from 'node:timers/promises';
import { apps, base, db, mount, post, stop, tokens, until, worker } from './providerFixture.mjs';

const React = apps.customer('react');
const site = { latitude: 31.351, longitude: 74.221 };
const home = { latitude: 31.512, longitude: 74.352 };
const details = { category: 'Plumber', description: 'Leaking tap', location: 'Service address' };
const urgent = { ...details, workerId: worker, mode: 'urgent', slotDay: 'Today', slotFrom: '4:00 PM', slotTo: '6:00 PM' };
const headers = role => ({ Authorization: 'Bearer ' + tokens[role] });
const client = () => apps.customer('./src/services/customerBackend.ts');
const row = id => db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
const point = ({ latitude, longitude }) => ({ latitude, longitude });
const event = (id, name, data = {}) => post('worker/bookings/' + id + '/event', { event: name, ...data }, headers('worker'));

// The native host, image files and GPS sensor are the only device dependencies.
function stub(load, name, value) {
  const filename = load.resolve(name);
  load.cache[filename] = { filename, loaded: true, exports: value };
}
for (const load of Object.values(apps)) {
  Object.assign(load('react-native'), {
    View: 'View', TextInput: 'TextInput', Pressable: 'Pressable', Modal: 'Modal',
    Dimensions: { get: () => ({ width: 390, height: 800 }) }, StyleSheet: { create: x => x },
  });
  load('expo-router').useIsFocused = () => true;
  stub(load, 'react-native-safe-area-context', { useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) });
  stub(load, 'react-native-svg', {});
  stub(load, 'expo-status-bar', {});
  try { stub(load, 'react-native-webview', { WebView: 'WebView' }); }
  catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
}
function find(node, matches) {
  if (Array.isArray(node)) return node.map(child => find(child, matches)).find(Boolean);
  if (!node?.props) return;
  return matches(node) ? node.props : find(node.props.children, matches);
}

test('pin, suggestion and GPS return the selected coordinates, never an earlier address or free-text pin', async t => {
  const { mapsApi } = client();
  const first = Promise.withResolvers();
  t.mock.method(mapsApi, 'reverse', async lat => lat === home.latitude ? first.promise : 'Job site');
  t.mock.method(mapsApi, 'search', async () => [{ ...home, displayName: 'Home suggestion' }]);
  Object.assign(apps.customer('expo-location'), {
    Accuracy: { Balanced: 3 }, requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
    getCurrentPositionAsync: async () => ({ coords: site }),
  });
  const { LocationPicker } = apps.customer('./src/components/LocationPicker.tsx');
  let tree, selection;
  function Picker() {
    tree = LocationPicker({ location: 'Home', coords: home, onConfirm: (...args) => { selection = args; } });
    return null;
  }
  await mount('customer', React.createElement(Picker));
  const tap = p => find(tree, n => n.props.onSelectCoord).onSelectCoord(p.latitude, p.longitude);
  const confirm = () => { find(tree, n => n.props.label === 'Use this location').onPress(); return selection; };
  const type = value => find(tree, n => n.type === 'TextInput').onChangeText(value);
  tap(home);
  tap(site);
  await until(() => confirm()[0] === 'Job site', 'second address lookup');
  first.resolve('Old address');
  await pause(30);
  assert.deepEqual(confirm(), ['Job site', site]);
  type('Manual');
  await until(() => confirm()[0] === 'Manual', 'typed address');
  assert.equal(confirm()[1], undefined);
  const suggestion = () => find(tree, n => n.key === home.latitude + '-' + home.longitude);
  await until(suggestion, 'address result');
  suggestion().onPress();
  await until(() => confirm()[0] === 'Home suggestion', 'selected address');
  assert.deepEqual(confirm()[1], home);
  await find(tree, n => n.props.accessibilityLabel === 'Use my current GPS location').onPress();
  await until(() => confirm()[0] === 'Job site', 'GPS selection');
  assert.deepEqual(confirm()[1], site);
});

test('nearby search uses the pin even if the text is unchanged', async () => {
  const { useNearbyWorkers } = apps.customer('./src/state/useNearbyWorkers.ts');
  let select, result;
  function Nearby() {
    const [coords, set] = React.useState(home);
    select = set;
    result = useNearbyWorkers('Plumber', { ...details, coords }).result;
    return null;
  }
  await mount('customer', React.createElement(Nearby));
  const first = () => result?.workers?.[0];
  await until(first, 'nearest to home');
  assert.equal(first().worker.id, 'bilal-hussain');
  select(site);
  await until(() => first()?.worker.id === worker, 'nearest to job site');
  assert.equal(first().distanceKm, 0);
});

test('an urgent chat sends the selected coordinates with its first message', async () => {
  const { useNegotiation } = apps.customer('./src/state/useNegotiation.ts');
  const slot = { day: 'Today', from: urgent.slotFrom, to: urgent.slotTo };
  let talk;
  function Talk() {
    talk = useNegotiation({ id: worker, name: 'Usman' }, { ...details, coords: site, slot });
    return null;
  }
  await mount('customer', React.createElement(Talk));
  await talk.send('Please check the tap');
  const booking = row(talk.getServerBookingId());
  assert.equal(booking.mode, 'urgent');
  assert.deepEqual(point(booking), site);
});

test('scheduled pin survives a profile change, cold restart, worker mapping and resumed search', async () => {
  const app = await mount('customer');
  const { getServerBookingId, profileApi } = client();
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const day = apps.customer('./src/utils/bookingTimes.ts').formatDay(tomorrow);
  const local = app.state.addBooking({
    ...details, type: 'scheduled', status: 'waiting', worker: { id: worker, name: 'Usman' },
    slot: { day, from: urgent.slotFrom, to: urgent.slotTo }, messages: [], agreedPricePkr: null,
    search: { ...details, coords: site, closed: [] },
  });
  await until(() => getServerBookingId(local) !== local, 'scheduled request');
  const id = getServerBookingId(local);
  assert.deepEqual(point(row(id)), site);
  const other = { latitude: 31.528, longitude: 74.39 };
  await profileApi.save('Ayesha', 'New home', other);
  await stop();
  const restored = await mount('customer');
  const booking = restored.state.bookings.find(item => client().getServerBookingId(item.id) === id);
  assert.deepEqual(restored.state.profile.coords, other);
  assert.deepEqual(booking.search.coords, site);
  assert.deepEqual(apps.customer('./src/state/SearchProvider.tsx').resumeSearch(booking).coords, site);
  const { workerApi } = apps.worker('./src/services/workerApi.ts');
  const { request } = (await workerApi.requests()).find(item => item.request.id === id);
  assert.deepEqual(point(request), site);
  const converted = apps.worker('./src/data/bookings.ts').bookingFromRequest(request, null, 2100);
  assert.deepEqual(point(converted), site);
  await profileApi.save('Ayesha', 'Text only');
  assert.equal((await profileApi.load()).has_pin, 0);
});

test('text-only bookings never display the fallback as a pin, explicit matching and zero values survive', async () => {
  const { bookingFromRow } = apps.customer('./src/services/loadCustomerData.ts');
  const { mapBooking } = apps.worker('./src/services/workerApi.ts');
  for (const coords of [undefined, home, { latitude: 0, longitude: 0 }]) {
    const record = await post('bookings', { ...urgent, ...coords }, headers('customer'));
    assert.deepEqual(bookingFromRow(record, record.id, []).search.coords, coords);
    assert.deepEqual(point(mapBooking(record)), { latitude: coords?.latitude, longitude: coords?.longitude });
  }
});

test('invalid or partial coordinate pairs are rejected before a write', async () => {
  for (const coords of [{ latitude: 30 }, { ...site, longitude: 181 }, { ...site, latitude: '31' }]) {
    const res = await fetch(base + '/api/bookings', {
      method: 'POST', headers: { ...headers('customer'), 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...urgent, ...coords }),
    });
    assert.equal(res.status, 400);
  }
});

async function trip() {
  const { id } = await post('bookings', { ...urgent, ...site }, headers('customer'));
  await event(id, 'counter_offer', { pricePkr: 2100 });
  await post('bookings/' + id + '/accept-offer', { expected: { workerId: worker, pricePkr: 2100 } }, headers('customer'));
  await event(id, 'departed');
  return id;
}

test('one watch updates both sides, measures distance to the job, restores GPS and stops on arrival', async t => {
  const id = await trip();
  let watches = 0, removed = 0, send;
  Object.assign(apps.worker('expo-location'), {
    Accuracy: { Balanced: 3 }, requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
    watchPositionAsync: async (_, callback) => {
      watches++;
      send = coords => callback({ coords });
      return { remove: () => removed++ };
    },
  });
  const app = await mount('customer');
  const staff = await mount('worker');
  const job = () => app.state.bookings.find(b => client().getServerBookingId(b.id) === id)?.job;
  await until(() => send && job(), 'active trip');
  const start = Date.now();
  const now = t.mock.method(Date, 'now', () => start);
  send(home);
  send(site);
  await until(() => job().workerLocation, 'socket position');
  assert.deepEqual(job().workerLocation, home);
  assert.deepEqual(staff.state.sessionFor(id).workerLocation, home);
  now.mock.mockImplementation(() => start + 11000);
  send(site);
  await until(() => job().workerLocation?.latitude === site.latitude, 'second position');
  assert.equal(job().tripProgress, 0.9);
  assert.equal(watches, 1);
  const { workerApi } = apps.worker('./src/services/workerApi.ts');
  const restored = (await workerApi.bookings()).find(item => item.booking.id === id);
  assert.deepEqual(point(restored.booking), site);
  assert.deepEqual(restored.session.workerLocation, site);
  await staff.state.arrive(id);
  await until(() => removed === 1, 'watch removed');
  now.mock.mockImplementation(() => start + 22000);
  send(home);
  await pause(50);
  assert.equal(row(id).worker_latitude, site.latitude);
});

test('permission denial, setup failure and a late sensor callback never send profile coordinates', async () => {
  const id = await trip();
  const gps = apps.worker('expo-location');
  let calls = 0, late;
  Object.assign(gps, {
    Accuracy: { Balanced: 3 }, requestForegroundPermissionsAsync: async () => ({ status: 'denied' }),
    watchPositionAsync: async () => { calls++; throw new Error('GPS unavailable'); },
  });
  const denied = await mount('worker');
  await until(() => denied.state.sessionFor(id).stage === 'departed', 'trip with permission denied');
  await stop();
  assert.equal(calls, 0);
  gps.requestForegroundPermissionsAsync = async () => ({ status: 'granted' });
  await mount('worker');
  await until(() => calls > 0, 'GPS unavailable');
  await stop();
  const pending = Promise.withResolvers();
  let releases = 0;
  gps.watchPositionAsync = (_, cb) => { late = cb; return pending.promise; };
  await mount('worker');
  await until(() => late, 'watch starting');
  await stop();
  pending.resolve({ remove: () => releases++ });
  await until(() => releases === 1, 'release late subscription');
  late({ coords: home });
  await pause(60);
  assert.equal(row(id).worker_latitude, null);
  await event(id, 'arrived');
});

test('both booking screens use the same site and GPS in the card and expanded view, demo keeps artwork', async () => {
  for (const load of Object.values(apps)) stub(load, 'expo-image-picker', {});
  const { BookingChatScreen } = apps.customer('./src/screens/BookingChatScreen.tsx');
  const { JobChatScreen } = apps.worker('./src/screens/JobChatScreen.tsx');
  const { JobMapCard } = apps.customer('./src/components/job/JobMapCard.tsx');
  const { EnRouteMapCard } = apps.worker('./src/components/job/EnRouteMapCard.tsx');
  const session = { stage: 'departed', sent: [], workerLocation: home, departedAt: null };
  const booking = { ...details, ...site, date: 'Today', time: '4:00 PM', agreedPricePkr: 2100, slot: { day: 'Today' }, job: session,
    search: { coords: site }, customerName: 'Customer', worker: { name: 'Usman' } };
  let cards, render;
  function Screens() {
    [, render] = React.useReducer(n => n + 1, 0);
    const customer = BookingChatScreen({ booking }).props.status.content;
    const staff = JobChatScreen({ booking, session, messages: [] });
    cards = [JobMapCard(find(customer, n => n.type === JobMapCard)),
      EnRouteMapCard(find(staff, n => n.type === EnRouteMapCard))];
    return null;
  }
  const maps = () => cards.flatMap(card => card.props.children.map(view => find(view, n => n.props.destination)));
  await mount('customer', React.createElement(Screens));
  assert.equal(maps().length, 4);
  for (const props of maps()) {
    assert.deepEqual(props?.destination, site);
    assert.deepEqual(props.worker, home);
  }
  process.env.EXPO_PUBLIC_DEMO_MODE = '1';
  try {
    cards = null;
    render();
    await until(() => cards, 'demo render');
    assert.ok(maps().every(item => !item));
  } finally { process.env.EXPO_PUBLIC_DEMO_MODE = '0'; }
});

test('moving GPS updates the same WebView and failed tiles restore the existing fallback', async () => {
  const { JobMap } = apps.customer('@apna-mistri/job-map');
  let map, move;
  function Layer() {
    const [position, setPosition] = React.useState(home);
    move = setPosition;
    map = JobMap({ destination: site, worker: position, children: 'artwork' });
    return null;
  }
  await mount('customer', React.createElement(Layer));
  const updates = [];
  const { ref, source, onMessage } = map.props;
  ref.current = { injectJavaScript: script => updates.push(script) };
  onMessage({ nativeEvent: { data: 'ready' } });
  move({ latitude: 31.38, longitude: 74.25 });
  await until(() => updates.length === 2, 'marker movement');
  assert.equal(map.props.source, source);
  assert.ok(source.html.includes('OpenStreetMap contributors'));
  assert.ok(updates[1].includes('[31.351,74.221],[31.38,74.25]'));
  onMessage({ nativeEvent: { data: 'failed' } });
  await until(() => map === 'artwork', 'fallback');
});

test('a late saved address fills an untouched search, never a selected job pin', async () => {
  const { SearchProvider, useSearch } = apps.customer('./src/state/SearchProvider.tsx');
  let current, loadProfile;
  function Capture() {
    current = useSearch();
    return null;
  }
  function Search() {
    const [profile, setProfile] = React.useState({ address: 'Loading' });
    loadProfile = setProfile;
    return React.createElement(SearchProvider, { type: 'urgent', ...profile }, React.createElement(Capture));
  }
  await mount('customer', React.createElement(Search));
  loadProfile({ address: 'Saved', coords: home });
  await until(() => current.search.coords === home, 'saved pin');
  current.update({ location: 'Work', coords: site });
  await until(() => current.search.location === 'Work', 'job selection');
  loadProfile({ address: 'Moved' });
  await pause(20);
  assert.deepEqual(current.search.coords, site);
  current.update({ location: 'Typed address', coords: undefined });
  await until(() => current.search.location === 'Typed address', 'manual override');
  assert.equal(current.search.coords, undefined);
});

test('legacy DB keeps non-default pins and does not reclassify a new explicit pin on restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'job-maps-'));
  const path = join(dir, 'legacy.db');
  let connection;
  try {
    connection = createDb(path);
    connection.exec('ALTER TABLE bookings DROP COLUMN has_pin; ALTER TABLE customers DROP COLUMN has_pin');
    const insert = connection.prepare(`INSERT INTO bookings
      (id,customer_id,worker_id,mode,category,location,latitude,longitude,slot_day,slot_from,slot_to,
       description,status,job_stage,created_at)
      VALUES (?,'cust-demo-1','usman-ahmed','urgent','Plumber','Service address',?,?,'Today','4','6',
       'Tap','confirmed','departed','now')`);
    insert.run('old', home.latitude, home.longitude);
    insert.run('known', site.latitude, site.longitude);
    connection.close();
    connection = createDb(path);
    const flags = () => connection.prepare('SELECT has_pin FROM bookings ORDER BY id').all().map(r => r.has_pin);
    assert.deepEqual(flags(), [1, 0]);
    assert.equal(connection.prepare('SELECT has_pin FROM customers').get().has_pin, 1);
    connection.exec("UPDATE bookings SET has_pin=1 WHERE id='old'");
    connection.close();
    connection = createDb(path);
    assert.deepEqual(flags(), [1, 1]);
  } finally {
    if (connection?.isOpen) connection.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
