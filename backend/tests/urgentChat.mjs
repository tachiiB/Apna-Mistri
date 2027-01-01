// Run from backend/: node --import tsx tests/urgentChat.mjs
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createRequire, registerHooks } from 'node:module';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import WebSocket from 'ws';
import { signAccessToken } from '../src/authCore.ts';
import { buildServer } from '../src/server.ts';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const { server, db } = buildServer(':memory:');
server.listen(0, '127.0.0.1');
await once(server, 'listening');
after(async () => {
  await new Promise(resolve => server.close(resolve));
  db.close();
});
const base = 'http://127.0.0.1:' + server.address().port;
const worker = { id: 'usman-ahmed', name: 'Usman', offerPkr: 2500 };
const search = { worker, category: 'Plumber', location: 'Lahore', description: 'Tap',
  urgentWindow: { day: 'Today', from: '4:00 PM', to: '6:00 PM' } };
const latest = () => db.prepare('SELECT * FROM bookings ORDER BY rowid DESC LIMIT 1').get();
const rows = id => db.prepare('SELECT * FROM messages WHERE booking_id=? ORDER BY id').all(id);
async function waitFor(check, label) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await pause(20);
  }
  assert.fail(label);
}

// Render the actual route callbacks without native UI. Keep both APIs and the real /ws client.
const app = createRequire(import.meta.url);
const staff = createRequire(new URL('../../worker-app/package.json', import.meta.url));
function stub(load, path, exports) {
  const filename = load.resolve(path);
  load.cache[filename] = { filename, loaded: true, exports };
}
let socket, transport, saved, slots, index, stop;
Reflect.set(globalThis, 'WebSocket', class extends WebSocket {
  constructor(url) { super(url); socket = this; }
});
for (const [load, src, id, role] of [[app, '../../src', 'cust-demo-1', 'customer'], [staff, './src', worker.id, 'worker']]) {
  const accessToken = signAccessToken(id, role);
  stub(load, src + '/services/auth/sessionStore.ts', { readSession: async () => ({ accessToken }) });
  stub(load, src + '/services/apiConfig.ts', {
    getApiBaseUrl: () => base, fetchWithTimeout: (...args) => role === 'customer' ? transport(...args) : fetch(...args),
  });
  stub(load, src + '/i18n/index.ts', { t: key => key, useLanguage() {} });
}
const react = app('react');
Reflect.set(globalThis, 'React', react);
stub(app, 'react', {
  ...react,
  useRef: current => slots[index++] ??= { current },
  useState(initial) {
    const i = index++;
    if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
    return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }];
  },
  useCallback: fn => fn,
  useEffect(fn) { stop ??= fn(); },
});
stub(app, 'expo-router', { router: { replace() {} } });
stub(app, '../../src/state/SearchProvider.tsx', { useSearch: () => ({ search, removeOffer: () => true }) });
stub(app, '../../src/state/CustomerProvider.tsx', { useCustomer: () => ({ addBooking: booking => { saved = booking; return 'local'; } }) });
stub(app, '../../src/screens/NegotiationScreen.tsx', { NegotiationScreen() {} });
stub(app, '../../src/utils/navigation.ts', { goBack() {} });
const Page = app('../../src/app/(customer)/book/negotiation.tsx').default;
const assets = registerHooks({
  resolve(name, context, next) {
    return name.endsWith('.jpg') ? { url: 'node:path', shortCircuit: true } : next(name, context);
  },
});
const { workerApi } = staff('./src/services/workerApi.ts');
assets.deregister();
function screen() {
  index = 0;
  const route = Page();
  return route.type(route.props).props;
}
const messages = () => screen().talk.messages;
async function open(t, demo = false) {
  process.env.EXPO_PUBLIC_DEMO_MODE = demo ? '1' : '0';
  transport = fetch;
  slots = [];
  stop = saved = socket = null;
  t.after(() => stop?.());
  const talk = screen();
  if (!demo) await waitFor(() => socket?.readyState === WebSocket.OPEN, 'open socket');
  return talk;
}

test('first message reaches the selected worker before a price action, without confirming', async t => {
  const talk = await open(t);
  const before = latest()?.id;
  await talk.onSend('early note');
  const booking = latest();
  assert.notEqual(booking?.id, before, 'missing urgent booking');
  assert.equal(booking.mode, 'urgent');
  assert.equal(booking.worker_id, worker.id);
  assert.equal(booking.status, 'negotiating');
  assert.equal(booking.agreed_price_pkr, null);
  assert.equal(saved, null);
  assert.deepEqual((await workerApi.messages(booking.id)).map(m => m.text), ['early note']);
  assert.deepEqual(messages().map(m => m.text), ['early note']);
});

test('worker replies reach this talk only, including photo-only rows and repeated text', async t => {
  const talk = await open(t);
  const { bookingsApi } = app('../../src/services/customerBackend.ts');
  const { id: other } = await bookingsApi.create('separate-talk', {
    workerId: worker.id, category: search.category, mode: 'urgent', location: search.location,
    slotDay: 'Today', slotFrom: '4:00 PM', slotTo: '6:00 PM', description: 'Other talk',
  });
  talk.onOffer(1500);
  await waitFor(() => latest()?.id !== other && latest().customer_offer_pkr === 1500, 'counter saved');
  const { id } = latest();
  await workerApi.sendMessage(other, 'wrong booking');
  await workerApi.sendMessage(id, 'reply');
  await workerApi.sendMessage(id, 'reply');
  const uri = 'data:image/jpeg;base64,/9j/2Q==';
  await workerApi.sendMessage(id, '', uri);
  await waitFor(() => messages().some(m => m.image), 'worker photo missing');
  assert.deepEqual(messages().filter(m => m.from === 'worker').map(m => m.text), ['reply', 'reply', '']);
  assert.equal(messages().at(-1).image.uri, uri);
  assert.equal(screen().counterPkr, 1500);
  assert.equal(screen().agreed, false);
});

test('rapid sends and a counter share one creation, preserve order and recover an early reply', async t => {
  const talk = await open(t);
  let creates = 0;
  transport = async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/bookings')) {
      creates++;
      await workerApi.sendMessage(latest().id, 'before create response');
    }
    return response;
  };
  const image = { uri: 'file:///local.jpg', dataUrl: 'data:image/jpeg;base64,/9j/2Q==', width: 400, height: 900 };
  const sends = [talk.onSend('one'), talk.onSend('', image), talk.onSend('two')];
  talk.onOffer(1800);
  await Promise.all(sends);
  await waitFor(() => latest()?.customer_offer_pkr === 1800, 'offer not saved');
  assert.equal(creates, 1);
  assert.deepEqual(rows(latest().id).map(row => row.text), ['before create response', 'one', '', 'two']);
  assert.equal(rows(latest().id)[2].photo_url, image.dataUrl);
  await waitFor(() => messages().some(m => m.text === 'before create response'), 'reply lost during creation');
  assert.equal(messages().find(m => m.image).image.height, 900);
  assert.equal(messages().filter(m => m.text === 'one').length, 1);
});

test('reconnect restores missed messages and does not replay delivered rows', async t => {
  const talk = await open(t);
  await talk.onSend('initial');
  const { id } = latest();
  await workerApi.sendMessage(id, 'before');
  await waitFor(() => messages().some(m => m.text === 'before'), 'live reply missing');
  const closed = once(socket, 'close');
  socket.close();
  await closed;
  await workerApi.sendMessage(id, 'while disconnected');
  // Hold back the history response until the next live message is on screen.
  transport = async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/messages')) {
      await workerApi.sendMessage(id, 'after reconnect');
      await waitFor(() => messages().some(m => m.text === 'after reconnect'), 'socket did not resume');
    }
    return response;
  };
  await waitFor(() => messages().some(m => m.text === 'while disconnected'), 'history not recovered');
  assert.deepEqual(messages().map(m => m.text), ['initial', 'before', 'while disconnected', 'after reconnect']);
});

test('offline failure is visible, recovery works and a rejected POST is not shown as sent', async t => {
  const talk = await open(t);
  const before = latest()?.id;
  transport = async () => { throw Error('offline'); };
  await talk.onSend('offline');
  assert.equal(latest()?.id, before);
  assert.deepEqual(messages().map(m => m.from), ['system']);
  transport = fetch;
  await talk.onSend('online');
  await talk.onSend('', { uri: 'file:///not-uploaded.jpg', width: 10, height: 20 });
  assert.deepEqual(rows(latest().id).map(m => m.text), ['online']);
  assert.deepEqual(messages().map(m => m.from), ['customer', 'system']);
});

test('confirmation carries the latest messages even when a worker replies during acceptance', async t => {
  const talk = await open(t);
  talk.onOffer(1900);
  await waitFor(() => latest()?.customer_offer_pkr === 1900, 'counter missing');
  const { id } = latest();
  await talk.onSend('confirm please');
  await workerApi.event(id, 'counter_offer', { pricePkr: 2400 });
  await waitFor(() => screen().workerOfferPkr === 2400, 'worker offer missing');
  transport = async (url, options) => {
    const response = await fetch(url, options);
    if (url.endsWith('/accept-offer')) {
      await workerApi.sendMessage(id, 'during confirmation');
      await waitFor(() => messages().some(m => m.text === 'during confirmation'), 'handoff reply missing');
    }
    return response;
  };
  await screen().onConfirm(2400);
  assert.ok(saved, 'missing chat at handoff');
  assert.equal(saved.messages.filter(m => m.text === 'during confirmation').length, 1);
  assert.equal(saved.serverBookingId, id);
  assert.equal(saved.agreedPricePkr, 2400);
  assert.equal(saved.messages.filter(m => m.text === 'confirm please').length, 1);
});

test('ending while the first send is pending closes the same negotiation', async t => {
  const talk = await open(t);
  const sent = talk.onSend('last note');
  await talk.onCannotAgree();
  await sent;
  assert.equal(latest()?.status, 'ended');
  assert.deepEqual(rows(latest().id).map(m => m.text), ['last note']);
});

test('demo chat stays local', async t => {
  const talk = await open(t, true);
  let requests = 0;
  transport = async () => { requests++; throw Error('demo network'); };
  await talk.onSend('demo');
  assert.equal(messages().at(-1).text, 'demo');
  assert.equal(socket, null);
  assert.equal(requests, 0);
});
