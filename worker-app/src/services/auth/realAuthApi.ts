import { fetchWithTimeout, getApiBaseUrl } from '../apiConfig';
import type { AccountStatus, AuthApi, LoginResult, RenewResult, Restriction, Session } from './types';

/**
 * Real worker auth against the unified backend:
 *   POST /api/worker/auth/login    { email, password } -> { token, refreshToken, worker }
 *   POST /api/worker/auth/register { ... }             -> same shape
 *   POST /api/worker/auth/renew    { refreshToken }    -> same shape
 *   POST /api/worker/auth/logout   { refreshToken }
 * Only an `approved` worker is signed in; pending/rejected/suspended map to the
 * existing account-status screens through `Restriction`.
 */

type WorkerPayload = {
  status?: string;
  reason?: string | null;
  restrictionReason?: string | null;
  rejectionReason?: string | null;
};

type AuthPayload = {
  token?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  expiresIn?: number;
  worker?: WorkerPayload;
  session?: { accessToken?: string; refreshToken?: string; expiresAt?: number };
  status?: string;
  reason?: string | null;
  error?: string;
};

const ACCESS_FALLBACK_MS = 15 * 60 * 1000;

function restrictionOf(payload: AuthPayload): Restriction | null {
  const status = (payload.worker?.status ?? payload.status) as AccountStatus | undefined;
  if (!status || status === 'approved') return null;
  if (status !== 'pending' && status !== 'rejected' && status !== 'suspended') return null;
  return {
    status,
    reason:
      payload.worker?.reason ??
      payload.worker?.restrictionReason ??
      payload.worker?.rejectionReason ??
      payload.reason ??
      null,
  };
}

function sessionOf(payload: AuthPayload): Session | null {
  const accessToken = payload.token ?? payload.accessToken ?? payload.session?.accessToken;
  const refreshToken = payload.refreshToken ?? payload.session?.refreshToken;
  if (!accessToken || !refreshToken) return null;
  return {
    accessToken,
    refreshToken,
    expiresAt:
      payload.expiresAt ?? payload.session?.expiresAt ??
      (payload.expiresIn ? Date.now() + payload.expiresIn * 1000 : Date.now() + ACCESS_FALLBACK_MS),
  };
}

async function post(path: string, body: Record<string, unknown>): Promise<Response> {
  return fetchWithTimeout(`${getApiBaseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function readPayload(res: Response): Promise<AuthPayload> {
  try {
    return (await res.json()) as AuthPayload;
  } catch {
    return {};
  }
}

export const realAuthApi: AuthApi = {
  async login(identifier: string, password: string): Promise<LoginResult> {
    const email = identifier.trim().toLowerCase();
    const res = await post('/api/worker/auth/login', { email, identifier: email, password });
    const payload = await readPayload(res);
    const restriction = restrictionOf(payload);
    if (restriction) return { kind: 'restricted', restriction };
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return { kind: 'invalidCredentials' };
    }
    if (!res.ok) throw new Error(`Login request failed (${res.status})`);
    const session = sessionOf(payload);
    if (!session) return { kind: 'invalidCredentials' };
    return { kind: 'signedIn', session };
  },

  async renew(refreshToken: string): Promise<RenewResult> {
    const res = await post('/api/worker/auth/renew', { refreshToken });
    const payload = await readPayload(res);
    const restriction = restrictionOf(payload);
    if (restriction) return { kind: 'restricted', restriction };
    if (res.status === 400 || res.status === 401 || res.status === 403) return { kind: 'expired' };
    if (!res.ok) throw new Error(`Renew request failed (${res.status})`);
    const session = sessionOf(payload);
    return session ? { kind: 'signedIn', session } : { kind: 'expired' };
  },

  async logout(refreshToken: string): Promise<void> {
    await post('/api/worker/auth/logout', { refreshToken });
  },
};

/** Registration (the registration portal posts the same fields). */
export async function registerWorker(fields: Record<string, unknown>): Promise<LoginResult> {
  const res = await post('/api/worker/auth/register', fields);
  const payload = await readPayload(res);
  const restriction = restrictionOf(payload);
  if (restriction) return { kind: 'restricted', restriction };
  if (!res.ok) throw new Error(payload.error ?? `Register request failed (${res.status})`);
  const session = sessionOf(payload);
  // A fresh registration is normally pending admin approval.
  return session
    ? { kind: 'signedIn', session }
    : { kind: 'restricted', restriction: { status: 'pending', reason: null } };
}
