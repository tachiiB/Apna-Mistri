import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { WebSocket } from 'ws';
import { buildServer } from './server.js';
import { signAccessToken, type Role } from './authCore.js';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
const { db, server } = buildServer(':memory:', 450);
const sockets: WebSocket[] = [];
const c = 'cust-demo-1', w = 'usman-ahmed', stranger = 'tariq-mahmood';
db.prepare(`INSERT INTO bookings(id,customer_id,worker_id,category,mode,location,latitude,longitude,
  slot_day,slot_from,slot_to,description,status,created_at)
  VALUES ('b',?,?,'Plumber','scheduled','test',31,74,'test','10','11','','confirmed','now')`).run(c,w);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const host = '127.0.0.1:' + (server.address() as {port:number}).port;
const url = 'ws://' + host + '/ws/calls';
type Frame = Record<string, unknown>;
async function connect(role: Role, id: string, token = signAccessToken(id, role)) {
  const socket = new WebSocket(url, { headers: { Authorization: 'Bearer ' + token } });
  sockets.push(socket);
  const inbox: Frame[] = [];
  socket.on('message', data => inbox.push(JSON.parse(data.toString())));
  async function read(type: string) {
    const end = Date.now() + 3000;
    while (!inbox.length && Date.now() < end) await new Promise(r => setTimeout(r, 5));
    const frame = inbox.shift();
    assert.equal(frame?.type, 'call:' + type);
    return frame!;
  }
  await read('ready');
  return { socket, inbox, read, send: (type: string, data: Frame = {}) =>
    socket.send(JSON.stringify({ type: 'call:' + type, ...data })) };
}
// Exercise both real login and refresh routes with a password unique to this in-memory DB.
const password = randomBytes(24).toString('hex');
const passwordHash = bcrypt.hashSync(password, 4);
db.prepare('UPDATE customers SET password_hash=? WHERE id=?').run(passwordHash, c);
db.prepare('UPDATE workers SET password_hash=? WHERE id=?').run(passwordHash, w);
async function session(role: Role, refreshToken?: string) {
  const path = role === 'worker' ? '/api/worker/auth' : '/api/auth';
  const body = refreshToken ? { refreshToken } : { identifier: role + '@demo.test', password };
  const res = await fetch('http://' + host + path + (refreshToken ? '/renew' : '/login'), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const data = await res.json() as { session: { accessToken: string; refreshToken: string } };
  assert.ok(data.session?.accessToken && data.session.refreshToken);
  return data.session;
}
const realNow = Date.now;
try {
  const denied = new WebSocket(url);
  const [error] = await once(denied, 'error');
  assert.match(error.message, /401/);
  const customer = await connect('customer', c);
  const invite = { bookingId: 'b', recipientId: stranger };
  customer.send('invite', invite);
  assert.equal((await customer.read('error')).reason, 'offline');
  const sibling = await connect('worker', w);
  const worker = await connect('worker', w);
  const outsider = await connect('worker', stranger);
  outsider.send('invite', invite);
  assert.equal((await outsider.read('error')).reason, 'unavailable');
  for (const change of ["status='waiting'", "status='confirmed',job_stage='completed'"]) {
    db.exec('UPDATE bookings SET ' + change);
    customer.send('invite', invite);
    assert.equal((await customer.read('error')).reason, 'unavailable');
  }
  db.exec("UPDATE bookings SET job_stage='departed'");
  async function ring(from = customer, to = worker) {
    from.send('invite', invite);
    const {callId} = await from.read('ringing');
    assert.equal(typeof callId, 'string');
    assert.equal((await to.read('invite')).callId, callId);
    return { callId };
  }
  const first = await ring();
  for (const peer of [customer, sibling, outsider]) {
    peer.send('accept', first);
    await peer.read('error');
  }
  customer.send('invite', invite);
  assert.equal((await customer.read('error')).reason, 'busy');
  worker.send('reject', first);
  assert.equal((await customer.read('ended')).reason, 'rejected');
  await worker.read('ended');
  const call = await ring(worker, customer);
  const sdp = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n';
  worker.send('offer', { ...call, sdp });
  await worker.read('error');
  customer.send('accept', call);
  await customer.read('accepted');
  await worker.read('accepted');
  worker.send('offer', { ...call, sdp: sdp + 'm=video 9 RTP/AVP 96\r\n' });
  await worker.read('error');
  worker.send('offer', { ...call, sdp });
  assert.equal((await customer.read('offer')).sdp, sdp);
  customer.send('answer', { ...call, sdp });
  assert.equal((await worker.read('answer')).sdp, sdp);
  const candidate = { candidate: 'candidate:test', sdpMid: '0', sdpMLineIndex: 0 };
  outsider.send('ice', { ...call, candidate });
  await outsider.read('error');
  customer.send('ice', { ...call, candidate, recipientId: stranger });
  assert.deepEqual((await worker.read('ice')).candidate, candidate);
  worker.send('hangup', call);
  await worker.read('ended');
  assert.equal((await customer.read('ended')).reason, 'hangup');
  await ring();
  assert.equal((await customer.read('ended')).reason, 'timeout');
  await worker.read('ended');
  const closed = await ring();
  db.exec("UPDATE bookings SET job_stage='completed'");
  worker.send('accept', closed);
  assert.equal((await worker.read('ended')).reason, 'closed');
  await customer.read('ended');
  db.exec("UPDATE bookings SET job_stage='arrived'");
  const suspended = await ring();
  db.prepare("UPDATE workers SET account_status='suspended' WHERE id=?").run(w);
  worker.send('accept', suspended);
  assert.equal((await worker.read('ended')).reason, 'closed');
  await customer.read('ended');
  db.prepare("UPDATE workers SET account_status='active' WHERE id=?").run(w);
  await ring();
  customer.socket.close();
  assert.equal((await worker.read('ended')).reason, 'disconnected');
  assert.deepEqual(outsider.inbox, []);
  assert.deepEqual(sibling.inbox, []);
  // Advance only the wall clock. WebSockets, HTTP, JWT checks and timers are real.
  let elapsed = 0;
  Date.now = () => realNow() + elapsed;
  let cs = await session('customer');
  let ws = await session('worker');
  const a = await connect('customer', c, cs.accessToken);
  const b = await connect('worker', w, ws.accessToken);
  const longCall = await ring(a, b);
  b.send('accept', longCall);
  await a.read('accepted');
  await b.read('accepted');
  a.send('offer', { ...longCall, sdp });
  await b.read('offer');
  b.send('answer', { ...longCall, sdp });
  await a.read('answer');

  for (let cycle = 1; cycle <= 2; cycle++) {
    elapsed = cycle * 14 * 60000;
    const previous = cs.accessToken;
    cs = await session('customer', cs.refreshToken);
    ws = await session('worker', ws.refreshToken);
    a.send('reauth', { accessToken: cs.accessToken });
    b.send('reauth', { accessToken: ws.accessToken });
    assert.deepEqual(await a.read('reauthenticated'), { type: 'call:reauthenticated' });
    assert.deepEqual(await b.read('reauthenticated'), { type: 'call:reauthenticated' });
    // No role switch, account switch, malformed credential or expiry rollback.
    for (const accessToken of [signAccessToken(c, 'worker'), signAccessToken('other', 'customer'),
      'invalid', previous]) {
      a.send('reauth', { accessToken });
      assert.equal((await a.read('error')).reason, 'unauthorized');
    }
    elapsed += 2 * 60000;
    a.send('reauth', { accessToken: previous });
    assert.equal((await a.read('error')).reason, 'unauthorized');
    for (const [from, to] of [[a, b], [b, a]]) {
      from.send('ice', { ...longCall, candidate });
      assert.equal((await to.read('ice')).callId, longCall.callId);
    }
  }
  // A different socket, even for this customer, cannot extend the pinned session.
  elapsed = 42 * 60000;
  cs = await session('customer', cs.refreshToken);
  await connect('customer', c, cs.accessToken);
  ws = await session('worker', ws.refreshToken);
  b.send('reauth', { accessToken: ws.accessToken });
  await b.read('reauthenticated');
  elapsed += 2 * 60000;
  assert.equal((await b.read('ended')).reason, 'disconnected');
  assert.equal((await a.read('ended')).reason, 'disconnected');
  const expired = once(a.socket, 'close', { signal: AbortSignal.timeout(3000) });
  a.send('reauth', { accessToken: cs.accessToken });
  assert.equal((await expired)[0], 4401);
  console.log('test_calls: OK');
} finally {
  Date.now = realNow;
  for (const socket of sockets) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
}
