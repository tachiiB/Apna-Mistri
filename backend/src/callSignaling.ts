import { createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { WebSocket, WebSocketServer } from 'ws';
import { verifyAccessToken, type TokenIdentity } from './authCore.js';
import { identityFromUpgrade } from './ws.js';

type Peer = { socket: WebSocket; who: TokenIdentity };
type Call = { id: string; bookingId: string; caller: Peer; callee: Peer;
  state: 'ringing' | 'accepted' | 'offered' | 'answered'; deadline: number };
type Frame = Record<string, unknown>;
const key = (p: TokenIdentity) => p.role + ':' + p.sub;
const text = (x: unknown, max: number): x is string =>
  typeof x === 'string' && x.length <= max && x.trim().length > 0;
// Only signed, verified expiry times are cached. Keep the original socket pinned.
function valid(p: Peer) {
  return p.socket.readyState === WebSocket.OPEN && Date.now() < (p.who.expiresAt ?? 0);
}
function send(p: Peer, type: string, data: Frame = {}) {
  if (p.socket.readyState !== WebSocket.OPEN) return;
  p.socket.send(JSON.stringify({ type: 'call:' + type, ...data }));
}
function audio(s: unknown): s is string {
  if (!text(s, 48000) || !/^v=0\r?\n/.test(s)) return false;
  const media = s.split(/\r?\n/).filter(line => line.startsWith('m='));
  return media.length === 1 && media[0].startsWith('m=audio ');
}

// Issue short-lived coturn REST credentials only on acceptance. The secret stays here.
function iceServers() {
  const urls = (process.env.CALL_ICE_URLS ?? '').split(',').map(url => url.trim());
  const stun = urls.filter(url => /^stuns?:[^@\s]+$/i.test(url));
  const turn = urls.filter(url => /^turns?:[^@\s]+$/i.test(url));
  const secret = process.env.CALL_TURN_SECRET;
  const servers: { urls: string[]; username?: string; credential?: string }[] = [];
  if (stun.length) servers.push({ urls: stun });
  if (turn.length && secret) {
    const username = Math.floor(Date.now() / 1000 + 3600) + ':' + randomUUID();
    const credential = createHmac('sha1', secret).update(username).digest('base64');
    servers.push({ urls: turn, username, credential });
  }
  return servers;
}

// Dedicated authenticated sockets keep call frames out of the booking event stream.
// No device identifiers, SDP, ICE or audio are stored in the database.
export function callSockets(db: DatabaseSync, ringMs = 30000) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 65536 });
  const peers = new Map<string, Set<Peer>>();
  const active = new Map<string, Call>();
  const query = db.prepare(`SELECT b.customer_id, b.worker_id FROM bookings b
    JOIN customers c ON b.customer_id=c.id JOIN workers w ON b.worker_id=w.id
    WHERE b.id=? AND b.status='confirmed' AND b.job_stage!='completed'
      AND c.status='active' AND w.account_status='active' AND w.status='approved' AND w.verified=1`);
  function opposite(id: string, who: TokenIdentity): TokenIdentity | undefined {
    const b = query.get(id);
    if (!b) return;
    if (who.role === 'customer' && b.customer_id === who.sub)
      return { role: 'worker', sub: String(b.worker_id) };
    if (who.role === 'worker' && b.worker_id === who.sub)
      return { role: 'customer', sub: String(b.customer_id) };
  }
  function finish(call: Call, reason: string) {
    for (const p of [call.caller, call.callee]) {
      active.delete(key(p.who));
      send(p, 'ended', { callId: call.id, bookingId: call.bookingId, reason });
    }
  }
  function check(call: Call) {
    const other = opposite(call.bookingId, call.caller.who);
    if (!other || key(other) !== key(call.callee.who)) return finish(call, 'closed');
    if (!valid(call.caller) || !valid(call.callee)) return finish(call, 'disconnected');
    if (Date.now() >= call.deadline) return finish(call, 'timeout');
    return true;
  }
  function handle(p: Peer, m: Frame) {
    const fail = (reason: string) => send(p, 'error', { reason });
    if (!valid(p)) return p.socket.close(4401, 'Unauthorized');
    const current = active.get(key(p.who));
    if (m.type === 'call:reauth') {
      const next = text(m.accessToken, 4096) ? verifyAccessToken(m.accessToken) : null;
      if (!next?.expiresAt || key(next) !== key(p.who) || next.expiresAt < (p.who.expiresAt ?? 0))
        return fail('unauthorized');
      if (current && !check(current)) return;
      p.who = next;
      return send(p, 'reauthenticated');
    }
    if (m.type === 'call:invite') {
      if (!text(m.bookingId, 256)) return fail('invalid');
      const who = opposite(m.bookingId, p.who);
      if (!who) return fail('unavailable');
      if (current || active.has(key(who))) return fail('busy');
      // Pin signaling to one device. A sibling socket cannot answer or relay ICE.
      const callee = [...(peers.get(key(who)) ?? [])].reverse().find(valid);
      if (!callee) return fail('offline');
      const call: Call = { id: randomUUID(), bookingId: m.bookingId, caller: p, callee,
        state: 'ringing', deadline: Date.now() + ringMs };
      active.set(key(p.who), call);
      active.set(key(who), call);
      const ids = { callId: call.id, bookingId: call.bookingId };
      send(p, 'ringing', ids);
      send(callee, 'invite', ids);
      return;
    }
    if (!current || m.callId !== current.id || (current.caller !== p && current.callee !== p))
      return fail('unavailable');
    if (!check(current)) return;
    const caller = current.caller === p;
    const target = caller ? current.callee : current.caller;
    const ids = { callId: current.id, bookingId: current.bookingId };
    if (m.type === 'call:hangup') return finish(current, 'hangup');
    if (current.state === 'ringing' && !caller) {
      if (m.type === 'call:reject') return finish(current, 'rejected');
      if (m.type === 'call:accept') {
        current.state = 'accepted';
        current.deadline = Date.now() + 30000;
        send(p, 'accepted', { ...ids, iceServers: iceServers() });
        return send(target, 'accepted', { ...ids, iceServers: iceServers() });
      }
    }
    if (m.type === 'call:offer' && caller && current.state === 'accepted' && audio(m.sdp)) {
      current.state = 'offered';
      return send(target, 'offer', { ...ids, sdp: m.sdp });
    }
    if (m.type === 'call:answer' && !caller && current.state === 'offered' && audio(m.sdp)) {
      current.state = 'answered';
      current.deadline = Infinity;
      return send(target, 'answer', { ...ids, sdp: m.sdp });
    }
    if (m.type === 'call:ice' && (current.state === 'offered' || current.state === 'answered')) {
      const ice = m.candidate as Frame | null;
      if (!ice || !text(ice.candidate, 4096) || !ice.candidate.startsWith('candidate:') ||
          (ice.sdpMid != null && !text(ice.sdpMid, 64)) ||
          (ice.sdpMLineIndex != null && ice.sdpMLineIndex !== 0)) return fail('invalid');
      return send(target, 'ice', { ...ids, candidate: { candidate: ice.candidate,
        sdpMid: ice.sdpMid ?? null, sdpMLineIndex: ice.sdpMLineIndex ?? null } });
    }
    fail('invalid');
  }

  const nodeInterval: (callback: () => void, ms: number) => NodeJS.Timeout = setInterval;
  let timer: NodeJS.Timeout | undefined;
  sockets.on('connection', (socket, req) => {
    const who = identityFromUpgrade(req);
    if (!who?.expiresAt) return socket.close(4401, 'Unauthorized');
    const p: Peer = { socket, who };
    const k = key(who);
    const set = peers.get(k) ?? new Set<Peer>();
    set.add(p);
    peers.set(k, set);
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      set.delete(p);
      if (!set.size) peers.delete(k);
      const call = active.get(k);
      if (call && (call.caller === p || call.callee === p)) finish(call, 'disconnected');
      if (!peers.size) { clearInterval(timer); timer = undefined; }
    });
    socket.on('message', (data, binary) => {
      if (binary) return send(p, 'error', { reason: 'invalid' });
      let frame: unknown;
      try { frame = JSON.parse(data.toString()); } catch { frame = null; }
      if (!frame || typeof frame !== 'object' || Array.isArray(frame))
        return send(p, 'error', { reason: 'invalid' });
      try { handle(p, frame as Frame); } catch { socket.close(1011, 'Signaling unavailable'); }
    });
    timer ??= nodeInterval(() => {
      for (const call of new Set(active.values())) {
        try { check(call); } catch { finish(call, 'closed'); }
      }
    }, Math.min(1000, ringMs)).unref();
    send(p, 'ready');
  });
  return sockets;
}
