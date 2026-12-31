import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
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
const url = 'ws://127.0.0.1:' + (server.address() as {port:number}).port + '/ws/calls';
type Frame = Record<string, unknown>;
async function connect(role: Role, id: string) {
  const socket = new WebSocket(url, { headers: { Authorization: 'Bearer ' + signAccessToken(id, role) } });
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
  console.log('test_calls: OK');
} finally {
  for (const socket of sockets) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
}
