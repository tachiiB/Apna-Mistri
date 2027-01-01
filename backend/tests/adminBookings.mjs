// From backend/ with all three installs: node --import tsx tests/adminBookings.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signAccessToken } from '../src/authCore.ts';
import {
  admin, apps, base, customer, db, hub, mount, post, tokens, until, worker, wss,
} from './providerFixture.mjs';

const other = 'tariq-mahmood';
const headers = token => ({ Authorization: 'Bearer ' + token });
const cancel = { status: 'cancelled', cancellationReason: 'Test cancellation' };
const api = () => apps.customer('./src/services/customerBackend.ts');
const booking = id => db.prepare('SELECT * FROM bookings WHERE id=?').get(id);
const event = (id, action, extra = {}, token = tokens.worker) =>
  post('worker/bookings/' + id + '/event', { event: action, ...extra }, headers(token));
async function change(path, body, status = 200) {
  const res = await fetch(base + '/api/admin/' + path, {
    method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, status);
  return (await res.json()).data;
}
for (const id of [worker, other, 'bilal-hussain']) {
  await change('workers/' + id + '/decision', { status: 'approved', identityChecked: true, tradeChecked: true });
}
const replacement = signAccessToken(other, 'worker');
const tomorrow = new Date();
tomorrow.setDate(tomorrow.getDate() + 1);
const slot = { day: apps.customer('./src/utils/bookingTimes.ts').formatDay(tomorrow), from: '4:00 PM', to: '5:00 PM' };
const details = { category: 'Plumber', location: 'Lahore', description: 'Leaking tap' };
const selected = { id: worker, name: 'Usman Ahmed', offerPkr: 2500 };
async function request(app) {
  const local = app.state.addBooking({
    ...details, type: 'scheduled', status: 'waiting', worker: selected, slot, messages: [],
    agreedPricePkr: null, search: { worker: selected, location: details.location, closed: [] },
  });
  await until(() => api().getServerBookingId(local) !== local, 'create booking');
  const id = api().getServerBookingId(local);
  return { id, local, read: () => app.state.bookings.find(b => b.id === local) };
}

test('cancel closes the matching request, rejects late actions and leaves other bookings alone', async () => {
  const app = await mount('customer');
  const { id, local, read } = await request(app);
  const sibling = await request(app);
  await change('bookings/' + id, { status: 'cancelled' }, 400);
  await change('bookings/' + id, { workerId: 'pending-worker' }, 400);
  assert.equal(booking(id).status, 'waiting');
  const frame = { type: 'booking:update', event: 'admin_update', actor: 'admin' };
  const fake = { ...booking(sibling.id), worker_name: selected.name, status: 'ended' };
  hub.pushToCustomer(customer, { ...frame, payload: { ...fake, customer_id: 'someone-else' } });
  hub.pushToCustomer(customer, { ...frame, payload: { ...fake, mode: 'urgent' } });
  hub.pushToCustomer(customer, { ...frame, payload: { ...fake, id: 'missing' } });
  const result = await change('bookings/' + id, cancel);
  assert.equal(result.internalStatus, 'ended');
  await until(() => read()?.status === 'ended', 'live cancellation');
  assert.ok(read().cancelledByAdmin);
  assert.equal(sibling.read().status, 'waiting');
  assert.ok(!app.state.bookings.some(b => b.id === 'booking-server-missing'));
  app.state.sendMessage(local, 'after closure');
  hub.pushToCustomer(customer, { ...frame, payload: { ...booking(id), worker_id: other, worker_name: 'Stale', status: 'waiting' } });
  await event(sibling.id, 'interested');
  await until(() => sibling.read().status === 'negotiating', 'ordered socket barrier');
  assert.equal(read().status, 'ended');
  assert.deepEqual(read().messages, []);
  assert.equal(read().worker.id, worker);
  await change('bookings/' + id, { workerId: other }, 409);
});

test('assignment refreshes worker details and drops the former quote without losing chat or the local ID', async t => {
  const app = await mount('customer');
  const previous = await mount('worker');
  const { id, local, read } = await request(app);
  await until(() => previous.state.requestSessions[id], 'old worker request');
  await event(id, 'counter_offer', { pricePkr: 1870 });
  await until(() => read().offer?.amountPkr === 1870, 'old worker price');
  const history = read().messages;
  const sent = [];
  const push = hub.pushToWorker.bind(hub);
  t.mock.method(hub, 'pushToWorker', (recipient, frame) => {
    if (recipient === worker && frame.event === 'admin_update') sent.push(frame.payload);
    push(recipient, frame);
  });
  const result = await change('bookings/' + id, { workerId: other });
  assert.equal(result.workerId, other);
  await until(() => read()?.worker.id === other, 'customer sees assignment');
  await until(() => !previous.state.requestSessions[id], 'old worker drops assignment');
  assert.deepEqual(sent, [{ id }]);
  assert.equal(api().getLocalBookingId(id), local);
  assert.equal(app.state.bookings.filter(b => api().getServerBookingId(b.id) === id).length, 1);
  assert.equal(read().search.worker.id, other);
  assert.equal(read().search.location, details.location);
  assert.deepEqual(read().messages, history);
  assert.equal(read().offer, null);
  const expected = db.prepare('SELECT * FROM workers WHERE id=?').get(other);
  assert.equal(read().worker.name, expected.name);
  assert.equal(read().worker.phone, expected.phone);
  assert.equal(read().worker.rating, expected.rating);
  assert.equal(read().worker.offerPkr, expected.offer_pkr);
  const reload = await apps.customer('./src/services/loadCustomerData.ts').loadCustomerData();
  const restored = reload.bookings.find(b => b.id === local);
  assert.deepEqual(read().worker, restored.worker);
  assert.equal(restored.offer, null);
  await event(id, 'counter_offer', { pricePkr: 2090 }, replacement);
  await until(() => read().offer?.amountPkr === 2090, 'new worker price');
  await change('bookings/' + id, { workerId: '' });
  await until(() => read().worker.id === '', 'unassigned');
  assert.equal(read().worker.phone, undefined);
  assert.equal(read().offer, null);
});

test('agreed price and live countdown survive reassignment, then cancellation clears action controls', async () => {
  const app = await mount('customer');
  const { id, local, read } = await request(app);
  await event(id, 'counter_offer', { pricePkr: 1800 });
  await until(() => read().offer, 'worker offer');
  await app.state.acceptOffer(local);
  await event(id, 'send_time', slot);
  await until(() => read().proposal, 'worker proposal');
  await change('bookings/' + id, { workerId: other });
  await until(() => read().worker.id === other, 'time assignment');
  assert.equal(read().proposal, null);
  assert.equal(read().agreedPricePkr, 1800);
  await event(id, 'send_time', slot, replacement);
  await until(() => read().proposal, 'replacement proposes');
  await app.state.refuseTime(local);
  await until(() => read().hold?.status === 'waiting', 'customer countdown');
  const hold = read().hold;
  assert.equal(hold.status, 'waiting');
  await change('bookings/' + id, { workerId: 'bilal-hussain' });
  await until(() => read().worker.id === 'bilal-hussain', 'countdown reassignment');
  assert.deepEqual(read().hold, hold);
  await change('bookings/' + id, cancel);
  await until(() => read().status === 'ended', 'cancel pending time');
  assert.equal(read().hold, null);
  assert.equal(read().proposal, null);
  assert.equal(read().agreedPricePkr, 1800);
});

test('a confirmed urgent job changes worker and clears stale GPS without resetting job progress or price', async () => {
  const row = await post('bookings', { ...details, mode: 'urgent', workerId: worker,
    slotDay: 'Today', slotFrom: slot.from, slotTo: slot.to }, headers(tokens.customer));
  await event(row.id, 'counter_offer', { pricePkr: 2100 });
  await post('bookings/' + row.id + '/accept-offer', { expected: { workerId: worker, pricePkr: 2100 } }, headers(tokens.customer));
  await event(row.id, 'departed');
  await event(row.id, 'location', { latitude: 31.48, longitude: 74.31 });
  const app = await mount('customer');
  const read = () => app.state.bookings.find(b => api().getServerBookingId(b.id) === row.id);
  await until(() => read()?.job.workerLocation, 'original live position');
  const departed = read().job.departedAt;
  await change('bookings/' + row.id, { workerId: other });
  await until(() => read().worker.id === other, 'confirmed assignment');
  assert.equal(read().job.stage, 'departed');
  assert.equal(read().job.departedAt, departed);
  assert.equal(read().job.workerLocation, null);
  assert.equal(booking(row.id).worker_latitude, null);
  assert.equal(read().agreedPricePkr, 2100);
  await event(row.id, 'location', { latitude: 31.49, longitude: 74.32 }, replacement);
  await until(() => read().job.workerLocation?.latitude === 31.49, 'replacement GPS');
  await change('bookings/' + row.id, cancel);
  await until(() => read().status === 'ended', 'confirmed job cancellation');
  assert.equal(booking(row.id).earnings_credited, 0);
});

test('a cancellation received during cold startup wins over the older booking list', async t => {
  const row = await post('bookings', { ...details, mode: 'scheduled', workerId: worker,
    slotDay: slot.day, slotFrom: slot.from, slotTo: slot.to }, headers(tokens.customer));
  const hold = Promise.withResolvers();
  const data = api().customerDataApi;
  const load = data.listBookingMessages;
  let pending = false;
  t.mock.method(data, 'listBookingMessages', async id => {
    if (id === row.id) {
      pending = true;
      await hold.promise;
    }
    return load(id);
  });
  const app = await mount('customer');
  await until(() => pending, 'delayed startup');
  await change('bookings/' + row.id, cancel);
  await post('admin/notifications', { recipientType: 'customer', recipientId: customer, title: 'Barrier', body: 'OK' });
  await until(() => app.state.alert?.title === 'Barrier', 'admin frame received');
  hold.resolve();
  const read = () => app.state.bookings.find(b => api().getServerBookingId(b.id) === row.id);
  await until(read, 'cold list');
  assert.equal(read().status, 'ended');
});

test('reconnect catches missed assignments without overwriting a newer live change or refreshing chats', async t => {
  const app = await mount('customer');
  const a = await request(app);
  const b = await request(app);
  const data = api().customerDataApi;
  const messages = t.mock.method(data, 'listBookingMessages');
  const load = data.listBookings;
  const resume = Promise.withResolvers();
  let snapshot;
  const refetch = t.mock.method(data, 'listBookings', async () => {
    snapshot = await load();
    await resume.promise;
    return snapshot;
  });
  for (const client of wss.clients) client.terminate();
  await until(() => !wss.clients.size, 'disconnect');
  for (const item of [a, b]) await change('bookings/' + item.id, { workerId: other });
  await until(() => snapshot, 'reconnect snapshot');
  await change('bookings/' + a.id, { workerId: worker });
  await post('admin/notifications', { recipientType: 'customer', recipientId: customer, title: 'After', body: 'OK' });
  await until(() => app.state.alert?.title === 'After', 'new assignment delivered');
  resume.resolve();
  await until(() => b.read().worker.id === other, 'missed assignment');
  assert.equal(a.read().worker.id, worker);
  assert.equal(refetch.mock.callCount(), 1);
  assert.equal(messages.mock.callCount(), 0);
});

test('an active urgent negotiation hands off the same booking and chat on admin reassignment', async () => {
  const React = apps.customer('react');
  const { useCustomer } = apps.customer('./src/state/CustomerProvider.tsx');
  const { useNegotiation } = apps.customer('./src/state/useNegotiation.ts');
  let talk;
  function Talk() {
    const { watchTalk } = useCustomer();
    talk = useNegotiation(selected, { ...details, slot: { ...slot, day: 'Today' }, watchTalk });
    return null;
  }
  const app = await mount('customer', React.createElement(Talk));
  await talk.send('Urgent help');
  const id = talk.getServerBookingId();
  assert.ok(id);
  await change('bookings/' + id, { workerId: other });
  await until(() => talk.movedTo, 'handoff');
  const read = () => app.state.bookings.find(b => b.id === talk.movedTo);
  assert.equal(api().getServerBookingId(talk.movedTo), id);
  assert.equal(read().worker.id, other);
  assert.equal(read().status, 'negotiating');
  assert.equal(read().messages.filter(m => m.text === 'Urgent help').length, 1);
  await change('bookings/' + id, cancel);
  await until(() => read().status === 'ended', 'same active talk cancelled');
  assert.equal(app.state.bookings.filter(b => api().getServerBookingId(b.id) === id).length, 1);
});

test('admin update before the scheduled create reply keeps one local ID', async t => {
  const app = await mount('customer');
  const release = Promise.withResolvers();
  const original = globalThis.fetch;
  let id;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const res = await original(url, options);
    if (String(url).endsWith('/api/bookings') && options?.method === 'POST') {
      id = (await res.clone().json()).id;
      await release.promise;
    }
    return res;
  });
  const local = app.state.addBooking({
    ...details, type: 'scheduled', status: 'waiting', worker: selected, slot, messages: [], search: {},
    agreedPricePkr: null,
  });
  try {
    await until(() => id, 'request created');
    await change('bookings/' + id, { workerId: other });
    await until(() => app.state.bookings.find(b => b.id === local)?.worker.id === other, 'early reassignment');
    assert.equal(api().getLocalBookingId(id), local);
  } finally {
    release.resolve();
  }
  await event(id, 'interested', {}, replacement);
  await until(() => app.state.bookings.find(b => b.id === local)?.status === 'negotiating', 'new worker active');
  assert.equal(app.state.bookings.filter(b => api().getServerBookingId(b.id) === id).length, 1);
});
