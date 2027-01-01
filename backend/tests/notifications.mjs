// From backend/ with all three installs: node --import tsx tests/notifications.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, customer, hub, key, kv, mount, post, stop, stored, tokens, until, user, worker } from './providerFixture.mjs';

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
