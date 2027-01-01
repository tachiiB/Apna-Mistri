import { getApiBaseUrl, isDemoMode } from './apiConfig';
import { readSession } from './auth/sessionStore';

export type ServerEvent = {
  type: string;
  actor?: 'customer' | 'worker' | 'admin';
  event?: string;
  payload?: Record<string, unknown>;
  ts?: number;
};

/**
 * Live events from the backend (`ws://host:3000/ws?token=<jwt>`).
 * Reconnects with backoff while mounted and calls `onReconnect` after every
 * (re)connect so the caller can refetch anything missed. Returns a stop fn.
 */
export function connectLiveEvents(
  onEvent: (event: ServerEvent) => void,
  onReconnect?: () => void,
): () => void {
  if (isDemoMode()) return () => {};
  let stopped = false;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let delay = 1000;

  const connect = async () => {
    const session = await readSession();
    if (stopped || !session?.accessToken) return;
    const url = `${getApiBaseUrl().replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(session.accessToken)}`;
    socket = new WebSocket(url);
    socket.onopen = () => {
      delay = 1000;
      onReconnect?.();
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

  void connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    socket?.close();
  };
}
