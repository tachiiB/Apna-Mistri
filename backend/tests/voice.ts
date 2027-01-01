// Real HTTP server, authenticated call sockets and mobile controller. No native audio hardware.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { WebSocket as Socket } from 'ws';
import { signAccessToken, type Role } from '../src/authCore.js';
import { buildServer } from '../src/server.js';
import { CallClient } from '../../shared/calls/client';
import type { AudioDevice, IceServer } from '../../shared/calls/audio';

process.env.NODE_ENV = 'test';
process.env.SEED_DEMO = '1';
process.env.JWT_SECRET = randomBytes(32).toString('hex');
process.env.ADMIN_JWT_SECRET = randomBytes(32).toString('hex');
process.env.CALL_ICE_URLS = 'stun:stun.invalid:3478,turn:turn.invalid:3478';
const secret = process.env.CALL_TURN_SECRET = randomBytes(32).toString('hex');
const { server, db } = buildServer(':memory:');
const ids = { customer: 'cust-demo-1', worker: 'usman-ahmed' };
db.prepare(`INSERT INTO bookings(id,customer_id,worker_id,category,mode,location,latitude,longitude,
  slot_day,slot_from,slot_to,description,status,created_at)
  VALUES ('book',?,?,'Plumber','scheduled','test',31,74,'test','10','11','','confirmed','now')`)
  .run(ids.customer, ids.worker);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = 'ws://127.0.0.1:' + (server.address() as { port: number }).port + '/ws/calls';
const now = Date.now;
async function until(check: () => boolean) {
  const deadline = now() + 4000;
  while (!check()) {
    if (now() >= deadline) throw new Error('Timed out: ' + check.toString());
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

class TestPeer {
  events = new Map<string, (event: unknown) => void>();
  remoteDescription?: { type: string };
  connectionState = 'new';
  received = 0;
  addEventListener(type: string, cb: (evt: unknown) => void) { this.events.set(type, cb); }
  addTrack(track: { kind: string }) { assert.equal(track.kind, 'audio'); }
  async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n' }; }
  async createAnswer() { return { ...await this.createOffer(), type: 'answer' }; }
  async setLocalDescription() {
    // Fire before the SDP promise resolves. Sending this first would fail server validation.
    this.events.get('icecandidate')!({ candidate: { candidate: 'candidate:test', toJSON: () =>
      ({ candidate: 'candidate:test', sdpMid: '0', sdpMLineIndex: 0 }) } });
  }
  async setRemoteDescription(description: {type: string}) { this.remoteDescription = description; }
  async addIceCandidate() { assert.ok(this.remoteDescription); this.received++; }
  connect() { this.connectionState = 'connected'; this.events.get('connectionstatechange')!({}); }
  close() { this.connectionState = 'closed'; }
}

function phone(role: Role) {
  const state = { allowed: true, requests: 0, microphones: 0, stopped: 0, released: 0, speaker: false,
    ended: 0, status: '', dials: 0, sockets: 0, servers: [] as IceServer[], peer: new TestPeer(),
    track: { kind: 'audio', enabled: true, stop() { state.stopped++; } } };
  const frames: { type: string; callId?: string; reason?: string }[] = [];
  const device: AudioDevice = {
    permission: async () => { state.requests++; return state.allowed; },
    microphone: async () => {
      state.microphones++;
      return { getTracks: () => [state.track], getAudioTracks: () => [state.track],
        release: () => { state.released++; } } as unknown as Awaited<ReturnType<AudioDevice['microphone']>>;
    },
    peer: servers => {
      state.servers = servers;
      state.peer = new TestPeer();
      return state.peer as unknown as ReturnType<AudioDevice['peer']>;
    },
    route: { start() {}, stop() { state.speaker = false; }, setForceSpeakerphoneOn(on) { state.speaker = on; } },
  };
  const client = new CallClient(token => {
    state.sockets++;
    const socket = new Socket(url, { headers: { Authorization: 'Bearer ' + token } });
    socket.on('message', raw => {
      const value = raw.toString();
      assert.ok(!value.includes(secret) && !value.includes(token));
      frames.push(JSON.parse(value));
    });
    return socket as unknown as WebSocket;
  }, device);
  client.changed = view => { if (view) state.status = view.status; else state.ended++; };
  client.incoming = id => id === 'book';
  const authenticate = () => client.authenticate(signAccessToken(ids[role], role));
  const dial = (id = 'book') => client.dial(id, () => { state.dials++; });
  return { state, frames, client, device, authenticate, dial };
}

const a = phone('customer'), b = phone('worker');
try {
  a.authenticate();
  await until(() => a.frames.some(f => f.type === 'call:ready'));
  a.state.allowed = false;
  await a.dial();
  assert.equal(a.state.dials, 0);
  assert.equal(a.state.ended, 1);
  a.state.allowed = true;
  await a.dial();
  await until(() => a.state.dials === 1);
  assert.equal(a.state.microphones, 0);
  b.authenticate();
  await until(() => b.frames.some(f => f.type === 'call:ready'));

  // Rejected incoming and denied microphone cannot open the dialer or capture audio.
  await a.dial();
  await until(() => !!b.client.ringing('book'));
  assert.equal(b.state.requests, 0);
  b.client.end();
  await until(() => a.state.ended === 2);
  b.state.allowed = false;
  await a.dial();
  await until(() => !!b.client.ringing('book'));
  await b.client.answer();
  await until(() => a.state.ended === 3);
  assert.equal(b.state.microphones + a.state.microphones, 0);
  assert.equal(a.state.dials, 1);
  b.state.allowed = true;

  // Worker calls customer. Acceptance alone cannot mark the media connected.
  await b.dial();
  await until(() => !!a.client.ringing('book'));
  await a.client.answer();
  await until(() => a.state.peer.received === 1 && b.state.peer.received === 1);
  for (const p of [a, b]) {
    assert.equal(p.state.status, 'connecting');
    assert.equal(p.state.microphones, 1);
    const turn = p.state.servers[1];
    assert.deepEqual(turn.urls, ['turn:turn.invalid:3478']);
    assert.equal(turn.credential, createHmac('sha1', secret).update(turn.username!).digest('base64'));
    p.state.peer.connect();
    assert.equal(p.state.status, 'connected');
    p.client.toggleMute();
    assert.equal(p.state.track.enabled, false);
    p.client.toggleMute();
    assert.equal(p.state.track.enabled, true);
    p.client.toggleSpeaker();
    assert.equal(p.state.speaker, true);
  }
  Date.now = () => now() + 14 * 60000;
  for (const p of [a, b]) p.authenticate();
  await until(() => [a,b].every(p => p.frames.some(f => f.type === 'call:reauthenticated')));
  Date.now = () => now() + 16 * 60000;
  const callId = a.frames.find(f => f.type === 'call:accepted')!.callId;
  b.client.end();
  await until(() => a.frames.some(f => f.type === 'call:ended' && f.callId === callId));
  for (const p of [a, b]) {
    assert.equal(p.state.sockets, 1);
    assert.equal(p.state.peer.connectionState, 'closed');
    assert.equal(p.state.stopped, 1);
    assert.equal(p.state.released, 1);
    assert.equal(p.state.speaker, false);
    assert.deepEqual(p.frames.filter(f => f.type === 'call:error').map(f => f.reason),
      p === a ? ['offline'] : []);
    assert.equal(p.frames.find(f => f.type === 'call:ended' && f.callId === callId)?.reason, 'hangup');
  }

  // The mic can resolve after logout or remote cancellation. It must be released immediately.
  delete process.env.CALL_TURN_SECRET;
  delete process.env.CALL_ICE_URLS;
  const original = b.device.microphone;
  let resume!: () => void;
  b.device.microphone = () => new Promise(resolve => { resume = () => resolve(original()); });
  await a.dial();
  await until(() => !!b.client.ringing('book'));
  await b.client.answer();
  await until(() => !!resume && a.state.microphones === 2);
  assert.deepEqual(a.state.servers, []);
  b.client.stop();
  resume();
  await until(() => b.state.released === 2 && a.state.released === 2);
  assert.equal(b.state.stopped, 2);
  assert.equal(a.state.dials, 1);
  console.log('Voice integration OK (local WebSockets, mock microphone and RTC)');
} finally {
  Date.now = now;
  a.client.stop();
  b.client.stop();
  await new Promise<void>(resolve => server.close(() => resolve()));
  db.close();
}
