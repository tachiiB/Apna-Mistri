import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire, registerHooks } from 'node:module';
import { after, afterEach } from 'node:test';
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
export function renderProvider(role, child = null) {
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
  root.render(React.createElement(provider[name + 'Provider'], null, React.createElement(Capture), child));
  return app;
}
async function mount(role, child = null) {
  const app = renderProvider(role, child);
  await until(() => app.state && wss.clients.size >= roots.length && writes.has(key(role)), role + ' startup');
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

export {
  admin, apps, base, customer, db, hub, key, kv, mount, post, stop, stored, tokens, until, user, worker, wss,
};
