import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import { verifyAccessToken, type Role, type TokenIdentity } from './authCore.js';

export type WsEvent = { type: string; payload: unknown; actor?: string; event?: string };

/** Identity comes from the JWT (`?token=` or Authorization header), never from a userId param. */
export function identityFromUpgrade(req: IncomingMessage): TokenIdentity | null {
  const url = new URL(req.url || '/ws', 'http://localhost');
  const queryToken = url.searchParams.get('token') || '';
  const header = req.headers.authorization || '';
  const headerToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return verifyAccessToken(queryToken || headerToken);
}

export class WsHub {
  private clients = new Map<string, Set<WebSocket>>();

  private key(role: Role, id: string) {
    return `${role}:${id}`;
  }

  attach(wss: WebSocketServer) {
    wss.on('connection', (ws, req) => {
      const identity = identityFromUpgrade(req);
      if (!identity) {
        ws.close(4401, 'Unauthorized');
        return;
      }
      const key = this.key(identity.role, identity.sub);
      if (!this.clients.has(key)) this.clients.set(key, new Set());
      this.clients.get(key)!.add(ws);
      ws.send(
        JSON.stringify({ type: 'connected', userId: identity.sub, role: identity.role, ts: Date.now() }),
      );
      ws.on('close', () => {
        this.clients.get(key)?.delete(ws);
      });
    });
  }

  private push(key: string, event: WsEvent) {
    const sockets = this.clients.get(key);
    if (!sockets) return;
    const msg = JSON.stringify({ ...event, ts: Date.now() });
    for (const sock of sockets) {
      if (sock.readyState === WebSocket.OPEN) sock.send(msg);
    }
  }

  /** Force-disconnect a participant (e.g. worker suspended by admin). */
  disconnect(role: Role, id: string) {
    const sockets = this.clients.get(this.key(role, id));
    if (sockets) for (const sock of sockets) { try { sock.close(4403, 'Account suspended'); } catch { /* ignore */ } }
    this.clients.delete(this.key(role, id));
  }

  pushToCustomer(customerId: string, event: WsEvent) {
    if (customerId) this.push(this.key('customer', customerId), event);
  }

  pushToWorker(workerId: string, event: WsEvent) {
    if (workerId) this.push(this.key('worker', workerId), event);
  }

  /** Backwards compatible: delivers to that id in either role. Prefer the role-specific methods. */
  pushToUser(userId: string, event: WsEvent) {
    this.pushToCustomer(userId, event);
    this.pushToWorker(userId, event);
  }

  /** Push a booking event to both parties (worker may be unassigned on open urgent bookings). */
  pushToBookingParties(booking: { customer_id?: unknown; worker_id?: unknown }, event: WsEvent) {
    if (booking.customer_id) this.pushToCustomer(String(booking.customer_id), event);
    if (booking.worker_id) this.pushToWorker(String(booking.worker_id), event);
  }
}
