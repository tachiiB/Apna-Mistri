// From backend/: node --import tsx tests/supportChat.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import WebSocket from 'ws';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.EXPO_PUBLIC_DEMO_MODE = '0';
process.env.ADMIN_EMAIL = 'support-test@example.invalid';
process.env.ADMIN_PASSWORD = randomBytes(24).toString('hex');
process.env.ADMIN_ROLE = 'admin';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const dir = mkdtempSync(join(tmpdir(), 'mistri-support-'));
let server, db, base, adminHeaders;
async function shutdown() {
  await new Promise(resolve => server.close(resolve));
  db.close();
}
async function start() {
  ({ server, db } = buildServer(join(dir, 'test.db')));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = 'http://127.0.0.1:' + server.address().port;
  const res = await fetch(base + '/api/admin-auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.getSetCookie().map(c => c.split(';')[0]).join('; ');
  adminHeaders = { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': /apna_admin_csrf=([^;]+)/.exec(cookie)[1] };
}
await start();
after(async () => { await shutdown(); rmSync(dir, { recursive: true, force: true }); });
async function admin(path, method = 'GET', body) {
  const res = await fetch(base + '/api/admin/support/conversations' + path, {
    headers: adminHeaders, method, body: JSON.stringify(body),
  });
  assert.ok(res.ok, method + ' ' + path + ' ' + res.status);
  return (await res.json()).data;
}

const customer = signAccessToken('cust-demo-1', 'customer');
const worker = signAccessToken('usman-ahmed', 'worker');
const photo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const app = createRequire(import.meta.url);
const staff = createRequire(new URL('../../worker-app/package.json', import.meta.url));
function stub(load, path, exports) {
  const filename = load.resolve(path);
  load.cache[filename] = { filename, loaded: true, exports };
}
// Run the actual app stores, actions and API clients with native rendering/storage stubbed.
let offline = false;
const posts = [];
for (const [load, src, token] of [[app, '../../src', customer], [staff, './src', worker]]) {
  stub(load, 'react', {
    useRef: current => ({ current }), useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {}, useMemo: f => f(), useCallback: f => f,
  });
  stub(load, src + '/i18n/index.ts', { t: key => key });
  stub(load, src + '/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken: token }) });
  stub(load, src + '/services/apiConfig.ts', {
    getApiBaseUrl: () => base, isDemoMode: () => false,
    async fetchWithTimeout(url, options) {
      if (offline) throw Error('offline');
      const res = await fetch(url, options);
      if (options.method === 'POST') posts.push(res.status);
      return res;
    },
  });
}
stub(app, '../../src/data/workers.ts', { sampleWorkers: [{}, {}, {}] });
stub(staff, 'react-native', {});
const assets = registerHooks({
  resolve(name, context, next) {
    return /\.(png|jpg)$/.test(name) ? { url: 'node:path', shortCircuit: true } : next(name, context);
  },
});
const { loadCustomerData } = app('../../src/services/loadCustomerData.ts');
const { supportApi } = app('../../src/services/customerBackend.ts');
const { workerApi } = staff('./src/services/workerApi.ts');
assets.deregister();
const { useSupportFlow } = app('../../src/state/useSupportFlow.ts');
const { useRecords } = app('../../src/state/hooks.ts');
const hooks = staff('./src/state/hooks.ts');
const store = hooks.useRecords(() => ({}));
stub(staff, './src/state/hooks.ts', { ...hooks, useRecords: () => store });
const { useSupportFlow: workerFlow } = staff('./src/state/useSupportFlow.ts');

async function create(role, category) {
  const api = role === 'customer' ? supportApi.submitQuery : workerApi.submitSupport;
  const { id } = await api(category, 'Question');
  await admin('/' + id + '/accept', 'POST');
  return id;
}
async function reload(role, id) {
  if (role === 'customer') {
    const query = (await loadCustomerData()).supportQueries.find(q => q.referenceId === id);
    const records = useRecords();
    records.add(query);
    const flow = useSupportFlow(records, () => {});
    return { read: () => records.read(query.id), send: (text, image) => flow.sendSupportMessage(query.id, text, image), flow };
  }
  const query = (await workerApi.supportQueries()).find(q => q.id === id);
  query.messages = await workerApi.supportMessages(id);
  const flow = workerFlow(() => {});
  flow.replaceQueries({ [id]: query });
  return { read: () => store.read(id), send: (text, image) => flow.supportActions.sendSupportMessage(id, text, image) };
}

for (const role of ['customer', 'worker']) {
  const image = role === 'customer'
    ? { uri: 'file:///local.png', dataUrl: photo, width: 1, height: 1 }
    : { uri: photo, width: 1, height: 1 };
  test(role + ' sends a photo and caption to the correct admin thread exactly once', async () => {
    const id = await create(role, 'Other');
    const chat = await reload(role, id);
    await chat.send('', image);
    await chat.send('caption', image);
    await chat.send('plain text');
    const thread = await admin('/' + id);
    assert.equal(thread.audience, role);
    assert.deepEqual(thread.messages.filter(m => m.photoUrl).map(m => [m.senderType, m.body, m.photoUrl]),
      [[role, '', photo], [role, 'caption', photo]]);
    assert.equal(thread.messages.at(-1).body, 'plain text');
    assert.equal(chat.read().messages.filter(m => m.image).length, 2);
    const restored = await reload(role, id);
    assert.equal(restored.read().messages.filter(m => m.image?.uri === photo).length, 2);
    const other = role === 'worker' ? 'customer' : 'worker';
    assert.ok(!(await admin('?audience=' + other)).some(q => q.id === id));
    assert.ok(!JSON.stringify(await admin('?audience=' + role)).includes(photo));
  });

  test(role + ' never shows a rejected message, even before closure arrives', async () => {
    const id = await create(role, 'Account & profile');
    const chat = await reload(role, id);
    await admin('/' + id, 'PATCH', { status: 'closed' });
    const count = chat.read().messages.length;
    const send = chat.send('after close', image);
    assert.equal(chat.read().messages.length, count, 'optimistic message before acknowledgement');
    await send;
    assert.equal(posts.at(-1), 409);
    assert.equal(chat.read().messages.length, count);
    assert.ok(!(await admin('/' + id)).messages.some(m => m.body === 'after close'));
  });

  test(role + ' reload keeps accepted history read-only until admin reopens it', async () => {
    const id = await create(role, 'App & technical issues');
    await admin('/' + id + '/messages', 'POST', { body: 'Saved reply' });
    for (const status of ['resolved', 'closed']) {
      await admin('/' + id, 'PATCH', { status });
      const chat = await reload(role, id);
      assert.equal(chat.read().readOnly, true);
      assert.ok(chat.read().messages.some(m => m.text === 'Saved reply'));
      const before = posts.length;
      await chat.send('blocked');
      await chat.send('', image);
      assert.equal(posts.length, before);
    }
    await admin('/' + id, 'PATCH', { status: 'open' });
    const reopened = await reload(role, id);
    await reopened.send('back');
    assert.equal(reopened.read().messages.at(-1).text, 'back');
    assert.equal((await admin('/' + id)).messages.at(-1).body, 'back');
  });

  test(role + ' rejects device paths and external URLs, and does not invent offline delivery', async () => {
    const id = await create(role, 'Safety & security');
    const chat = await reload(role, id);
    const count = chat.read().messages.length;
    for (const uri of ['file:///photo.jpg', 'https://example.invalid/pic.jpg', 'data:image/svg+xml;base64,AA==']) {
      await chat.send('', { uri, width: 1, height: 1 });
      assert.equal(posts.at(-1), 400);
    }
    offline = true;
    try { await chat.send('offline'); } finally { offline = false; }
    assert.equal(chat.read().messages.length, count);
    assert.equal((await admin('/' + id)).messages.length, count);
  });
}

test('only the ticket owner receives the workflow event and reconnect restores a missed reopen', async () => {
  const id = await create('customer', 'Price & payment');
  const chat = await reload('customer', id);
  const cust = new WebSocket(base.replace('http', 'ws') + '/ws?token=' + customer);
  const staffSocket = new WebSocket(base.replace('http', 'ws') + '/ws?token=' + worker);
  const received = [];
  staffSocket.on('message', data => received.push(JSON.parse(data.toString())));
  try {
    const [welcome] = await Promise.all([once(cust, 'message'), once(staffSocket, 'message')]);
    const next = once(cust, 'message', { signal: AbortSignal.timeout(4000) });
    await admin('/' + id, 'PATCH', { status: 'closed' });
    const [raw] = await next;
    await chat.flow.applySupportStatus(JSON.parse(welcome[0].toString()));
    const event = JSON.parse(raw.toString());
    assert.equal(event.type, 'support:status');
    await chat.flow.applySupportStatus(event);
    assert.equal(chat.read().readOnly, true);
    assert.ok(!received.some(e => e.payload?.id === id));
    cust.close();
    await admin('/' + id, 'PATCH', { status: 'open' });
    await chat.flow.applySupportStatus({ type: 'connected' });
    assert.equal(chat.read().readOnly, false);
  } finally {
    cust.terminate();
    staffSocket.terminate();
  }
});

test('a delayed rejection cannot lock a conversation the admin has reopened', async () => {
  const id = await create('customer', 'Worker-related issues');
  const chat = await reload('customer', id);
  await admin('/' + id, 'PATCH', { status: 'resolved' });
  const original = supportApi.sendMessage;
  // Replay the actual ordering when the WebSocket beats the HTTP response.
  supportApi.sendMessage = async (...args) => {
    const rejected = await original(...args);
    assert.equal(posts.at(-1), 409);
    const { status } = await admin('/' + id, 'PATCH', { status: 'open' });
    await chat.flow.applySupportStatus({ type: 'support:status', actor: 'admin', payload: { id, audience: 'customer', status } });
    return rejected;
  };
  try { await chat.send('too late'); } finally { supportApi.sendMessage = original; }
  assert.equal(chat.read().readOnly, false);
  assert.ok(!chat.read().messages.some(m => m.text === 'too late'));
  await chat.send('reopened');
  assert.equal((await admin('/' + id)).messages.at(-1).body, 'reopened');
});

test('backend restart preserves both workflow locks and rejects late writes', async () => {
  const cid = await create('customer', 'Job-related issues');
  const wid = await create('worker', 'Job-related issues');
  await admin('/' + cid, 'PATCH', { status: 'closed' });
  await admin('/' + wid, 'PATCH', { status: 'resolved' });
  await shutdown();
  await start();
  for (const [id, status, token, path] of [[cid, 'closed', customer, '/api/support/'], [wid, 'resolved', worker, '/api/worker/support/']]) {
    assert.equal((await admin('/' + id)).status, status);
    const response = await fetch(base + path + id + '/messages', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'late' }),
    });
    assert.equal(response.status, 409);
  }
});
