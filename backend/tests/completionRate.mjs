import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apps, customer, db, mount, until, worker } from './providerFixture.mjs';

const load = apps.worker;
const { createElement: h } = load('react');
load('expo-router').useIsFocused = () => false;

async function dashboard(t, stages) {
  // Keep the real route, provider, booking periods and worker API. Only replace native views.
  for (const [module, exports] of [['expo-status-bar', {}], ['./src/screens/WorkerHomeScreen.tsx', () => null]]) {
    const filename = load.resolve(module);
    load.cache[filename] = { filename, loaded: true, exports };
  }
  const route = load('./src/app/(worker)/index.tsx').default;
  db.prepare('UPDATE workers SET jobs = 42 WHERE id = ?').run(worker);
  const insert = db.prepare(`INSERT INTO bookings
    (id, customer_id, worker_id, category, mode, location, latitude, longitude,
     slot_day, slot_from, slot_to, description, status, job_stage, created_at)
    VALUES (?, ?, ?, 'Plumber', ?, 'Lahore', 31, 74, 'Monday, Jan 4', '10:00 AM', '11:00 AM',
            'Tap', ?, ?, ?)`);
  const add = (id, status, stage, mode = 'scheduled') =>
    insert.run('rate-' + id, customer, worker, mode, status, stage, new Date().toISOString());
  stages.forEach((stage, i) => add(i, 'confirmed', stage, i % 2 ? 'scheduled' : 'urgent'));
  for (const status of ['cancelled', 'declined', 'waiting', 'negotiating', 'timePending']) {
    add(status, status, 'confirmed');
  }
  t.after(() => db.exec("DELETE FROM bookings WHERE id LIKE 'rate-%'"));
  const view = {};
  function Capture() {
    view.worker = route().props.children[1].props.data.worker;
    return null;
  }
  const app = await mount('worker', h(Capture));
  await until(() => app.state.bookings.length === stages.length && view.worker.jobs > 0, 'worker data');
  return { app, view };
}

for (const [stages, percent] of [
  [[], 0],
  [['confirmed', 'departed', 'arrived', 'inProgress', 'completionRequested'], 0],
  [['completed', 'completed', 'inProgress'], 67],
  [['completed', 'confirmed', 'completionRequested', 'departed'], 25],
  [['completed', 'completed'], 100],
]) {
  test('dashboard counts ' + stages.length + ' confirmed jobs at ' + percent + '%', async t => {
    const { view } = await dashboard(t, stages);
    assert.equal(view.worker.completionRate, percent);
  });
}

test('refresh drops a cancelled job and counts a newly completed job once', async t => {
  const { app, view } = await dashboard(t, ['completed', 'confirmed', 'completionRequested']);
  assert.equal(view.worker.completionRate, 33);
  db.exec("UPDATE bookings SET status = 'cancelled' WHERE id = 'rate-1'");
  app.state.refresh();
  await until(() => app.state.bookings.length === 2, 'cancellation');
  assert.equal(view.worker.completionRate, 50);
  db.exec("UPDATE bookings SET job_stage = 'completed' WHERE id = 'rate-2'");
  app.state.refresh();
  await until(() => app.state.sessionFor('rate-2').stage === 'completed', 'completion');
  assert.equal(view.worker.completionRate, 100);
});
