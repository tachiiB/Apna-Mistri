import { getApiBaseUrl } from './apiConfig';
import { readSession } from './auth/sessionStore';
import { isDemoMode } from './demoMode';

export type ServerEvent = {
  type: string;
  userId?: string;
  role?: string;
  actor?: 'customer' | 'worker' | 'admin';
  event?: string;
  payload?: Record<string, unknown>;
  ts?: number;
};

/** Customer id from the access token's subject (the server verifies the token itself). */
export async function currentCustomerId(): Promise<string | null> {
  const session = await readSession();
  if (!session?.accessToken) return null;
  try {
    const payload = session.accessToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const json = JSON.parse(globalThis.atob(payload)) as { sub?: string };
    return json.sub ?? null;
  } catch {
    return null;
  }
}

/**
 * Live events from the backend (`/ws?token=`; the server derives identity from the JWT
 * and rejects unauthenticated sockets). Reconnects with backoff while mounted, re-reading
 * the session each time so a renewed token is used. Returns a stop function. Events the
 * customer caused carry `actor: 'customer'`.
 */
export function connectLiveEvents(onEvent: (event: ServerEvent) => void): () => void {
  if (isDemoMode()) return () => {};
  let stopped = false;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let delay = 1000;

  const connect = async () => {
    const session = await readSession();
    if (stopped) return;
    if (!session?.accessToken) {
      // Not signed in yet: keep retrying instead of giving up for good.
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
      return;
    }
    const url = `${getApiBaseUrl().replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(session.accessToken)}`;
    socket = new WebSocket(url);
    socket.onopen = () => {
      delay = 1000;
    };
    socket.onmessage = (message) => {
      try {
        onEvent(JSON.parse(String(message.data)) as ServerEvent);
      } catch {
        // Ignore malformed frames; the next event still arrives.
      }
    };
    socket.onclose = () => {
      if (stopped) return;
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15000);
    };
    socket.onerror = () => socket?.close();
  };

  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  };
}
