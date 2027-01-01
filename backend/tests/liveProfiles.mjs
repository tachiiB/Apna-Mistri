import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { apps, renderProvider, until, user } from './providerFixture.mjs';

for (const role of ['customer', 'worker']) {
  const customer = role === 'customer';
  const path = customer ? '/api/auth/profile' : '/api/worker/profile';
  function intercept(t, reply) {
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (url, options) =>
      String(url).endsWith(path) ? reply(options?.method ?? 'GET') : original(url, options));
  }
  function checkBlank(profile) {
    assert.equal(profile.name, '');
    if (customer) {
      assert.equal(profile.phone, '');
      assert.equal(profile.address, '');
      assert.equal(profile.coords, undefined);
      assert.equal(profile.photoUri, null);
    } else {
      assert.equal(profile.serviceArea, '');
      assert.equal(profile.trade, '');
      assert.equal(profile.verified, false);
      assert.equal(profile.rating, 0);
      assert.deepEqual(profile.skills, []);
      assert.deepEqual(profile.avatar, {});
    }
  }

  test(role + ' starts blank and takes identity only from the live response', async t => {
    const pending = Promise.withResolvers();
    intercept(t, () => pending.promise);
    const app = renderProvider(role);
    await until(() => app.state, 'initial render');
    checkBlank(app.state.profile);
    pending.resolve(Response.json({
      id: user[role], full_name: 'Live User', phone: 'registered', address: 'Registered area',
      trade: 'Painter', profile_photo: 'photo.jpg',
    }));
    await until(() => app.state.profile.name === 'Live User', 'profile response');
    assert.equal(customer ? app.state.profile.photoUri : app.state.profile.avatar.uri, 'photo.jpg');
    assert.equal(customer ? app.state.profile.address : app.state.profile.trade,
      customer ? 'Registered area' : 'Painter');
  });

  for (const fault of ['503', 'offline', 'malformed']) {
    test(role + ' has no sample identity or placeholder writes after ' + fault, async t => {
      const methods = [];
      intercept(t, method => {
        methods.push(method);
        if (fault === 'offline') throw new TypeError('offline');
        return fault === '503' ? new Response(null, { status: 503 }) : Response.json({});
      });
      const app = renderProvider(role);
      await until(() => app.state && methods.length, 'profile request');
      await pause(60);
      checkBlank(app.state.profile);
      app.state.saveProfile(app.state.profile);
      await pause(30);
      assert.ok(methods.every(method => method === 'GET'));
    });
  }

  test(role + ' keeps sample profile in explicit offline demo only', async t => {
    process.env.EXPO_PUBLIC_DEMO_MODE = '1';
    t.after(() => { process.env.EXPO_PUBLIC_DEMO_MODE = '0'; });
    const calls = t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
    const app = renderProvider(role);
    await until(() => app.state, 'demo render');
    const { sampleProfile } = apps[role]('./src/data/profile.ts');
    assert.equal(app.state.profile.name, sampleProfile.name);
    assert.equal(calls.mock.callCount(), 0);
  });
}

test('worker keeps real data without a photo when a later refresh fails', async t => {
  const original = globalThis.fetch;
  let failed = false, retried = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).endsWith('/api/worker/profile')) return original(url, options);
    if (failed) {
      retried = true;
      throw new TypeError('offline');
    }
    return Response.json({ id: user.worker, name: 'Live Worker' });
  });
  const app = renderProvider('worker');
  await until(() => app.state?.profile.name === 'Live Worker', 'worker profile');
  failed = true;
  app.state.refresh();
  await until(() => retried, 'worker refresh');
  await pause(40);
  assert.equal(app.state.profile.name, 'Live Worker');
  assert.deepEqual(app.state.profile.avatar, {});
  assert.equal(app.state.profile.trade, '');
});

test('a live search opened before profile load starts with no sample offers', async () => {
  const load = apps.customer;
  const { createElement: h } = load('react');
  const { SearchProvider, useSearch } = load('./src/state/SearchProvider.tsx');
  let offers;
  function Capture() {
    offers = useSearch().search.offers;
    return null;
  }
  renderProvider('customer', h(SearchProvider, {
    type: 'urgent', category: 'Plumber', address: '', resumed: null,
  }, h(Capture)));
  await until(() => offers, 'first search');
  assert.equal(offers.length, 0);
});
