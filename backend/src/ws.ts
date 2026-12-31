import { WebSocketServer, WebSocket } from 'ws';

export class WsHub {
  private clients = new Map<string, Set<WebSocket>>();

  attach(wss: WebSocketServer) {
    wss.on('connection', (ws, req) => {
      const url = new URL(req.url || '/ws', 'http://localhost');
      const userId = url.searchParams.get('userId') || 'guest';

      if (!this.clients.has(userId)) {
        this.clients.set(userId, new Set());
      }
      this.clients.get(userId)!.add(ws);
      ws.send(JSON.stringify({ type: 'connected', userId, ts: Date.now() }));

      ws.on('close', () => {
        this.clients.get(userId)?.delete(ws);
      });
    });
  }

  pushToUser(userId: string, event: { type: string; payload: unknown; actor?: string; event?: string }) {
    const sockets = this.clients.get(userId);
    if (!sockets) return;
    const msg = JSON.stringify({ ...event, ts: Date.now() });
    for (const sock of sockets) {
      if (sock.readyState === WebSocket.OPEN) {
        sock.send(msg);
      }
    }
  }
}
