import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, worker } from './providerFixture.mjs';

const photo = 'https://example.invalid/user.jpg';

test('nearby workers without photos have no sample image, including known demo IDs', async t => {
  const { realWorkersApi } = apps.customer('./src/services/workers/realWorkersApi.ts');
  const search = { category: 'Plumber', location: 'Lahore' };
  const live = await realWorkersApi.findNearby(search);
  assert.ok(live.some(row => row.worker.id === worker));
  for (const row of live) assert.deepEqual(row.worker.avatar, {});

  t.mock.method(globalThis, 'fetch', async () => Response.json([
    { worker: { id: 'new-worker' } }, { worker: { id: worker, profilePhoto: photo } },
  ]));
  const rows = await realWorkersApi.findNearby(search);
  assert.deepEqual(rows[0].worker.avatar, {});
  assert.deepEqual(rows[1].worker.avatar, { uri: photo });
});

test('booking reload and reassignment never use a photo based on the worker ID', () => {
  const { bookingFromRow } = apps.customer('./src/services/loadCustomerData.ts');
  const booking = (worker_id, worker_photo) => bookingFromRow({
    id: 'booking', mode: 'scheduled', worker_id, worker_photo, status: 'confirmed',
  }, 'local', []);
  for (const id of [null, worker, 'asif-khan', 'new-worker']) {
    assert.deepEqual(booking(id, null).worker.avatar, {});
    assert.deepEqual(booking(id, '  ').worker.avatar, {});
  }
  assert.deepEqual(booking(worker, photo).worker.avatar, { uri: photo });
});

test('worker requests, jobs and chat share the supplied customer photo or a blank source', () => {
  const { mapBooking, mapRequest, mapProfile } = apps.worker('./src/services/workerApi.ts');
  for (const value of [undefined, null, '', '   ', photo]) {
    const expected = value === photo ? { uri: photo } : {};
    for (const map of [mapBooking, mapRequest]) {
      const row = map({ id: 'current', customer_photo: value });
      assert.deepEqual(row.avatar, expected);
      assert.deepEqual(row.chatAvatar, expected);
    }
    assert.deepEqual(mapProfile({ profilePhoto: value }).avatar, expected);
  }
});

test('explicit demo data retains its own pictures', () => {
  assert.ok(apps.customer('./src/data/workers.ts').sampleWorkers[0].avatar);
  assert.ok(apps.worker('./src/data/bookings.ts').sampleBookings[0].avatar);
  assert.ok(apps.worker('./src/data/profile.ts').sampleProfile.avatar);
});
