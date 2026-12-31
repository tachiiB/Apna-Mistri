import { fetchWithTimeout, getApiBaseUrl } from '../apiConfig';
import type { AuthApi, LoginResult, RenewResult } from './types';

export const realAuthApi: AuthApi = {
  async login(identifier: string, password: string): Promise<LoginResult> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier, password }),
    });
    if (!res.ok && res.status !== 400) {
      throw new Error(`Login request failed (${res.status})`);
    }
    return (await res.json()) as LoginResult;
  },

  async renew(refreshToken: string): Promise<RenewResult> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/auth/renew`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
    if (!res.ok) {
      throw new Error(`Renew request failed (${res.status})`);
    }
    return (await res.json()) as RenewResult;
  },

  async logout(refreshToken: string): Promise<void> {
    await fetchWithTimeout(`${getApiBaseUrl()}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken }),
    });
  },
};
