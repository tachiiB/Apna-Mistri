// From backend/ with all three installs: node --import tsx tests/notifications.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire, registerHooks } from 'node:module';
import { after, afterEach, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

Object.assign(process.env, {
  NODE_ENV: 'test', SEED_DEMO: '1', EXPO_PUBLIC_DEMO_MODE: '0',
  ADMIN_ROLE: 'admin', ADMIN_EMAIL: 'notifications@example.invalid',
  ADMIN_PASSWORD: randomBytes(24).toString('hex'), JWT_SECRET: randomBytes(32).toString('hex'),
  ADMIN_JWT_SECRET: randomBytes(32).toString('hex'),
});
const { server, db, wss, hub } = buildServer(':memory:');
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = 'http://127.0.0.1:' + server.address().port;
process.env.EXPO_PUBLIC_API_URL = base;
const customer = 'cust-demo-1', worker = 'usman-ahmed';
const user = { customer, worker };
const tokens = { customer: signAccessToken(customer, 'customer'), worker: signAccessToken(worker, 'worker') };
const json = { 'Content-Type': 'application/json' };
const login = await fetch(base + '/api/admin-auth/login', {
  method: 'POST', headers: json,
  body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
});
assert.equal(login.status, 200);
const cookie = login.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
const admin = { Cookie: cookie, 'X-CSRF-Token': /apna_admin_csrf=([^;]+)/.exec(cookie)[1] };
async function post(path, body, headers = admin) {
  const res = await fetch(base + '/api/' + path, {
    method: 'POST', headers: { ...json, ...headers }, body: JSON.stringify(body),
  });
  assert.ok(res.ok, path + ' ' + res.status);
  return res.json();
}
async function until(check, label) {
  for (let n = 0; n < 200; n++) {
    if (check()) return;
    await pause(20);
  }
  assert.fail(label);
}

// Use the actual React providers, router actions, API clients and authenticated sockets.
// No screens render. Stand in for the native host, image files, navigation and phone storage.
const apps = {
  customer: createRequire(new URL('../../package.json', import.meta.url)),
  worker: createRequire(new URL('../../worker-app/package.json', import.meta.url)),
};
const React = apps.customer('react');
const { createRoot } = apps.customer('react-dom/client');
const doc = { nodeType: 9, documentElement: {}, addEventListener() {} };
Object.assign(globalThis, { React, WebSocket, window: { document: doc, HTMLIFrameElement: class {} } });
doc.defaultView = globalThis.window;
const kv = new Map(), roots = [], paths = {}, writes = new Set();
const key = role => 'notifications:v1:' + role + ':' + user[role];
const stored = role => JSON.parse(kv.get(key(role)) ?? '[]');
const assets = registerHooks({
  resolve(name, ctx, next) {
    return /\.(png|jpe?g|webp)$/.test(name) ? { url: 'node:path', shortCircuit: true } : next(name, ctx);
  },
});
for (const [role, load] of Object.entries(apps)) {
  const stub = (path, exports) => {
    const filename = load.resolve(path);
    load.cache[filename] = { filename, loaded: true, exports };
  };
  stub('react', React);
  stub('react-native', { AppState: { addEventListener: () => ({ remove() {} }) } });
  stub('expo-location', {});
  stub('expo-constants', {});
  stub('expo-router', { router: { navigate: path => { paths[role] = path; } } });
  stub('expo-secure-store', { getItemAsync: async () => JSON.stringify({ accessToken: tokens[role] }) });
  stub('expo-sqlite/kv-store', { getItemSync: k => kv.get(k), setItemSync: (k, v) => { kv.set(k, v); writes.add(k); } });
}
async function mount(role) {
  writes.delete(key(role));
  const load = apps[role];
  const name = role === 'customer' ? 'Customer' : 'Worker';
  const provider = load('./src/state/' + name + 'Provider.tsx');
  const { useOpenNotification } = load('./src/state/useOpenNotification.ts');
  const app = {};
  function Capture() {
    app.state = provider['use' + name]();
    const open = useOpenNotification();
    app.open = item => {
      delete paths[role];
      open(item);
      return paths[role];
    };
    return null;
  }
  const root = createRoot({ nodeType: 1, tagName: 'DIV', ownerDocument: doc, addEventListener() {} });
  roots.push(root);
  root.render(React.createElement(provider[name + 'Provider'], null, React.createElement(Capture)));
  await until(() => app.state && wss.clients.size === roots.length && writes.has(key(role)), role + ' startup');
  return app;
}
async function stop() {
  for (const root of roots.splice(0)) root.unmount();
  await until(() => !wss.clients.size, 'socket cleanup');
  // Drop in-memory booking/reference maps. Only the backend and device KV survive.
  for (const dir of ['../../src/', '../../worker-app/src/']) {
    const prefix = fileURLToPath(new URL(dir, import.meta.url));
    for (const file of Object.keys(apps.customer.cache)) {
      if (file.startsWith(prefix)) delete apps.customer.cache[file];
    }
  }
}
afterEach(async () => { await stop(); kv.clear(); });
after(async () => {
  assets.deregister();
  await new Promise(resolve => server.close(resolve));
  db.close();
});

test('cold start restores booking and support alerts, read state, routes and removal', async () => {
  const first = await mount('customer');
  const { getServerBookingId } = apps.customer('./src/services/customerBackend.ts');
  const { formatDay } = apps.customer('./src/utils/bookingTimes.ts');
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const id = first.state.addBooking({
    type: 'scheduled', status: 'waiting', worker: { id: worker, name: 'Usman Ahmed' },
    category: 'Plumber', location: 'Lahore', description: 'Tap', messages: [], search: {},
    agreedPricePkr: null, slot: { day: formatDay(tomorrow), from: '4:00 PM', to: '5:00 PM' },
  });
  await until(() => getServerBookingId(id) !== id, 'booking created');
  const serverId = getServerBookingId(id);
  await post('worker/bookings/' + serverId + '/event', { event: 'declined' }, { Authorization: 'Bearer ' + tokens.worker });
  await until(() => first.state.alert?.targetId === id, 'booking alert');
  first.state.markTargetRead(id);
  const query = first.state.submitQuery({ category: 'Other', details: 'Test help' });
  await until(() => first.state.supportQueries[0]?.referenceId, 'ticket created');
  const ref = first.state.supportQueries[0].referenceId;
  await post('admin/support/conversations/' + ref + '/messages', { body: 'Test answer' });
  await until(() => stored('customer').length === 3 && first.state.alert?.targetId === query, 'support alerts');
  const before = first.state.notifications.map(n => [n.title, n.unread]);
  await stop();

  const next = await mount('customer');
  await until(() => next.state.bookings.length && next.state.supportQueries.length, 'records restored');
  const booking = next.state.bookings[0].id, ticket = next.state.supportQueries[0].id;
  assert.notEqual(booking, id);
  assert.notEqual(ticket, query);
  assert.deepEqual(next.state.notifications.map(n => [n.title, n.unread]), before);
  assert.equal(next.state.alert, null);
  assert.equal(next.state.unreadCount, 2);
  assert.equal(next.state.notifications[2].targetId, booking);
  assert.equal(next.open(next.state.notifications[0]), '/support/' + ticket);
  await until(() => stored('customer').every(n => !n.unread), 'read state persisted');
  next.state.removeBooking(booking);
  await until(() => next.state.notifications.length === 2, 'removed target hidden');
  assert.ok(next.state.notifications.every(n => n.targetId === ticket));
});

test('legacy v1 alerts match only an owned creation key or exact support reference', async () => {
  const headers = { Authorization: 'Bearer ' + tokens.customer };
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const row = await post('bookings', {
    workerId: worker, category: 'Plumber', mode: 'scheduled', location: 'Lahore', description: 'Leak',
    slotDay: apps.customer('./src/utils/bookingTimes.ts').formatDay(tomorrow), slotFrom: '6:00 PM',
    slotTo: '7:00 PM', idempotencyKey: 'customer-booking-123-1',
  }, headers);
  const q = await post('support', { category: 'Safety & security', details: 'Help' }, headers);
  kv.set(key('customer'), JSON.stringify([
    { id: 'a', targetId: 'booking-123-1', bookingType: 'scheduled', unread: false },
    { id: 'b', targetId: 'query-321-2', bookingType: null, about: 'Other · ' + q.id, unread: true },
    { id: 'c', targetId: 'booking-123-9', bookingType: 'scheduled', unread: true },
    { id: 'd', targetId: 'query-321-9', bookingType: null, about: 'Other · ' + q.id + 'X', unread: true },
  ]));
  const app = await mount('customer');
  await until(() => app.state.bookings.some(b => b.id === 'booking-server-' + row.id), 'legacy records');
  assert.deepEqual(app.state.notifications.map(n => n.targetId), ['booking-server-' + row.id, 'query-server-' + q.id]);
  assert.equal(app.state.unreadCount, 1);
  assert.equal(app.open(app.state.notifications[0]), '/booking/booking-server-' + row.id);
});

for (const role of Object.keys(user)) {
  test(role + ' receives only its own admin notices, ignores replays and restores read state', async () => {
    const app = await mount(role);
    const other = await mount(role === 'customer' ? 'worker' : 'customer');
    await post('admin/notifications', { recipientType: role, recipientId: 'elsewhere', title: 'Private', body: 'Other' });
    const send = () => post('admin/notifications', {
      recipientType: role, recipientId: user[role], title: role, body: 'For ' + role,
    });
    const { data } = await send();
    await until(() => app.state.alert?.title === role, role + ' admin alert missing');
    const alert = app.state.alert;
    assert.equal(alert.text ?? alert.lines[0].text, 'For ' + role);
    assert.equal(app.open(alert), '/notifications');
    await until(() => stored(role).some(n => n.id === alert.id && !n.unread), 'read saved');
    const replay = { type: 'notification', actor: 'admin', payload: { id: data.id, title: role, body: 'For ' + role } };
    const push = e => role === 'customer' ? hub.pushToCustomer(customer, e) : hub.pushToWorker(worker, e);
    push(replay);
    push({ ...replay, actor: 'customer', payload: { ...replay.payload, id: 998 } });
    push({ ...replay, payload: { id: 999, title: 'Missing body' } });
    await send();
    await until(() => stored(role).length >= 2, 'same title, distinct ID');
    assert.deepEqual(other.state.notifications, []);
    await stop();
    const next = await mount(role);
    assert.deepEqual(next.state.notifications.map(n => [n.title, n.unread]), [[role, true], [role, false]]);
    assert.equal(next.state.alert, null);
    assert.equal(next.state.unreadCount, 1);
    next.state.markAllRead();
    await until(() => stored(role).every(n => !n.unread), 'mark all persisted');
  });
}

test('each account retains only its latest 100 alerts, isolated from demo and other roles', () => {
  for (const [role, load] of Object.entries(apps)) {
    const store = load('./src/services/notificationStore.ts');
    const items = Array.from({ length: 105 }, (_, id) => ({ id: role + id }));
    store.saveNotifications(role, 'same-id', items);
    assert.deepEqual(store.loadNotifications(role, 'same-id'), items.slice(0, 100));
    assert.deepEqual(store.loadNotifications(role, 'demo'), []);
    assert.deepEqual(store.loadNotifications(role, 'another'), []);
  }
  assert.equal(apps.customer('./src/services/notificationStore.ts').loadNotifications('customer', 'same-id')[0].id, 'customer0');
});
