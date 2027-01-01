// From backend/ after installing all three packages: node --import tsx tests/scheduleConflicts.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admin, apps, base, db, mount, post, tokens, until, worker } from './providerFixture.mjs';
import { signAccessToken } from '../src/authCore.ts';

const headers = token => ({ Authorization: 'Bearer ' + token });
const { bookableDays, formatDay } = apps.customer('./src/utils/bookingTimes.ts');
const days = bookableDays(new Date()).map(formatDay);
const row = id => db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
const slot = (day, from = '10:00 AM', to = '11:00 AM') => ({ day, from, to });

async function pending(time, by = 'worker', workerId = worker) {
  const { id } = await post('bookings', {
    mode: 'scheduled', workerId, category: 'Plumber', location: 'Lahore', description: 'Fix tap',
    slotDay: time.day, slotFrom: time.from, slotTo: time.to,
  }, headers(tokens.customer));
  const path = 'bookings/' + id;
  const event = body => post('worker/' + path + '/event', body, headers(signAccessToken(workerId, 'worker')));
  await event({ event: 'interested', pricePkr: 2200 });
  await post(path + '/accept-offer', { expected: { mode: 'scheduled', workerId, pricePkr: 2200 } }, headers(tokens.customer));
  if (by === 'worker') await event({ event: 'send_time', ...time });
  else await post(path + '/propose-time', time, headers(tokens.customer));
  return id;
}

async function accept(id, workerSide = false, extra = {}) {
  const path = workerSide ? 'worker/bookings/' + id + '/event' : 'bookings/' + id + '/accept-time';
  const res = await fetch(base + '/api/' + path, {
    method: 'POST', headers: { ...headers(workerSide ? tokens.worker : tokens.customer), 'Content-Type': 'application/json' },
    body: JSON.stringify(workerSide ? { event: 'accept_time', ...extra } : extra),
  });
  return res.status;
}

async function adminChange(id, body) {
  const res = await fetch(base + '/api/admin/bookings/' + id, {
    method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  return res.status;
}

test('two outstanding proposals can confirm only once for the same worker and time', async () => {
  const time = slot(days[1]);
  const ids = await Promise.all([pending(time), pending(time)]);
  const expected = { workerId: worker, pricePkr: 2200, ...time };
  const results = await Promise.all(ids.map(id => accept(id, false, { expected })));
  assert.deepEqual([...results].sort(), [200, 409]);
  const winner = ids[results.indexOf(200)], other = ids[results.indexOf(409)];
  assert.equal(row(other).status, 'timePending');
  assert.equal(await accept(winner, false, { expected }), 200, 'lost acknowledgement retry');
  assert.equal(await adminChange(winner, { status: 'cancelled', cancellationReason: 'Customer cancelled' }), 200);
  assert.equal(await accept(other), 200, 'cancelled time released');
});

test('partial overlaps in either direction fail, touching endpoints are allowed', async () => {
  const day = days[2];
  assert.equal(await accept(await pending(slot(day))), 200);
  const early = await pending(slot(day, '9:30 AM', '10:30 AM'));
  const late = await pending(slot(day, '10:30 AM', '11:30 AM'), 'customer');
  assert.equal(await accept(early), 409);
  assert.equal(await accept(late, true), 409);
  assert.equal(row(late).status, 'timePending');
  assert.equal(await accept(await pending(slot(day, '11:00 AM', '12:00 PM'), 'customer'), true), 200);
});

test('worker cannot accidentally accept a different, newer customer proposal', async () => {
  const time = slot(days[3]);
  const id = await pending(time, 'customer');
  assert.equal(await accept(id, true, slot(days[3], '2:00 PM', '3:00 PM')), 409);
  assert.equal(row(id).status, 'timePending');
  assert.equal(await accept(id, true, time), 200);
});

test('different workers can share a time but admin cannot reassign into a conflict', async () => {
  const other = 'tariq-mahmood';
  for (const id of [worker, other]) {
    const approved = await fetch(base + '/api/admin/workers/' + id + '/decision', {
      method: 'PATCH', headers: { ...admin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', identityChecked: true, tradeChecked: true }),
    });
    assert.equal(approved.status, 200);
  }
  const time = slot(days[4]);
  assert.equal(await accept(await pending(time)), 200);
  const id = await pending(time, 'worker', other);
  assert.equal(await accept(id), 200);
  assert.equal(await adminChange(id, { workerId: worker }), 409);
  assert.equal(row(id).worker_id, other);
});

test('worker app never confirms a pending, offline or refused acceptance', async t => {
  const time = slot(days[5]);
  const id = await pending(time, 'customer');
  const app = await mount('worker');
  const session = () => app.state.requestSessions[id];
  await until(() => session()?.hold?.status === 'proposed', 'customer proposal');
  const { workerApi } = apps.worker('./src/services/workerApi.ts');
  const gate = Promise.withResolvers();
  const call = t.mock.method(workerApi, 'event', () => gate.promise);
  const sent = app.state.acceptNewTime(id);
  app.state.acceptNewTime(id);
  await new Promise(resolve => setTimeout(resolve, 30));
  const pendingStatus = session().status;
  gate.reject(new Error('offline'));
  await sent;
  assert.equal(pendingStatus, 'priceAgreed');
  assert.equal(call.mock.callCount(), 1);
  assert.equal(session().status, 'priceAgreed');
  call.mock.restore();
  const other = await pending(time);
  assert.equal(await accept(other), 200);
  await app.state.acceptNewTime(id);
  assert.equal(row(id).status, 'timePending');
  assert.equal(session().status, 'priceAgreed');
  assert.equal(await adminChange(other, { status: 'cancelled', cancellationReason: 'Time freed' }), 200);
  await app.state.acceptNewTime(id);
  await until(() => session().status === 'confirmed', 'server confirmed');
  assert.equal(row(id).status, 'confirmed');
});
