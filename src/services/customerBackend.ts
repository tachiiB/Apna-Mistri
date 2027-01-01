import type { BookingType } from '../data/bookingType';
import type { PriceOffer } from '../data/bookings';
import type { TimeSlot } from '../utils/bookingTimes';
import { fetchWithTimeout, getApiBaseUrl } from './apiConfig';
import { readSession } from './auth/sessionStore';
import { isDemoMode } from './demoMode';

async function authHeaders(): Promise<Record<string, string>> {
  const session = await readSession();
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (!isDemoMode() && session?.accessToken && !session.accessToken.startsWith('mock-')) {
    headers.Authorization = `Bearer ${session.accessToken}`;
  }
  return headers;
}

// Maps local UI booking IDs -> server SQLite booking IDs
const serverBookingIds = new Map<string, string>();

export function setServerBookingId(localId: string, serverId: string) {
  serverBookingIds.set(localId, serverId);
}

/** A confirmed urgent booking uses the same ID before and after a reload. */
export function registerServerBooking(serverId: string): string {
  const localId = 'booking-server-' + serverId;
  setServerBookingId(localId, serverId);
  return localId;
}

export function getServerBookingId(localId: string): string {
  return serverBookingIds.get(localId) ?? localId;
}

/** Local ID for a server booking ID, once the server has accepted the booking. */
export function getLocalBookingId(serverId: string): string | null {
  for (const [localId, id] of serverBookingIds) if (id === serverId) return localId;
  return null;
}

/** True once the server accepted this booking: real events drive it, demo timers must not. */
export function isLiveBooking(localId: string): boolean {
  return serverBookingIds.has(localId);
}

let customerCoords: { latitude: number; longitude: number } | null = null;
export function setCustomerCoords(coords: { latitude: number; longitude: number }) {
  customerCoords = coords;
}
export function getCustomerCoords() {
  return customerCoords;
}

export type MapPlace = { displayName: string; latitude: number; longitude: number };

export const mapsApi = {
  async search(query: string): Promise<MapPlace[]> {
    const qs = new URLSearchParams({ q: query }).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/maps/search?${qs}`);
    if (!res.ok) return [];
    return (await res.json()) as MapPlace[];
  },

  async reverse(lat: number, lon: number): Promise<string | null> {
    const qs = new URLSearchParams({ lat: String(lat), lon: String(lon) }).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/maps/reverse?${qs}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { address?: string };
    return data.address || null;
  },
};

export const profileApi = {
  async load(): Promise<{ id?: string; full_name: string; phone: string; address: string; latitude?: number; longitude?: number; profile_photo?: string } | null> {
    if (isDemoMode()) return null;
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/auth/profile`, {
      headers: await authHeaders(),
    });
    if (!res.ok) return null;
    return (await res.json()) as { id?: string; full_name: string; phone: string; address: string; latitude?: number; longitude?: number; profile_photo?: string };
  },

  async save(fullName: string, address: string) {
    if (isDemoMode()) return null;
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/auth/profile`, {
      method: 'PATCH',
      headers: await authHeaders(),
      body: JSON.stringify({ fullName, address }),
    });
    if (!res.ok) throw new Error(`Save profile failed (${res.status})`);
    return res.json();
  },
};

/** Both live events and reloads include the previous side's price. Only the last one is open. */
export function currentOffer(row: Record<string, unknown>): PriceOffer | null {
  const from = row.last_offer_from;
  if (row.status !== 'negotiating' || (from !== 'worker' && from !== 'customer')) return null;
  const amountPkr = from === 'worker' ? row.worker_offer_pkr : row.customer_offer_pkr;
  return typeof amountPkr === 'number' && Number.isSafeInteger(amountPkr) && amountPkr > 0
    ? { from, amountPkr } : null;
}

type ExpectedPrice = { workerId: string; pricePkr: number };

export const bookingsApi = {
  async create(
    localId: string,
    body: {
      workerId: string;
      category: string;
      mode: 'urgent' | 'scheduled';
      location: string;
      slotDay: string;
      slotFrom: string;
      slotTo: string;
      description: string;
    },
  ) {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings`, {
      method: 'POST',
      // Same local booking retried = same key, so the server never duplicates it.
      headers: { ...(await authHeaders()), 'Idempotency-Key': `customer-${localId}` },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Create booking failed (${res.status})`);
    const created = (await res.json()) as ServerBookingRow;
    if (!created.id || created.mode !== body.mode || created.worker_id !== body.workerId)
      throw new Error('Booking does not match request');
    // The urgent talk ID is only an idempotency key, never a chat or GPS target.
    if (body.mode === 'scheduled') setServerBookingId(localId, created.id);
    return created;
  },

  async counter(localId: string, pricePkr: number) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/counter`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ pricePkr }),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async acceptOffer(localId: string, expected: ExpectedPrice & { mode?: BookingType }) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/accept-offer`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ expected }),
    });
    if (res.status === 409) {
      const conflict = await res.json() as { status?: string; workerOfferPkr?: number };
      return { confirmed: false, waiting: conflict.status === 'negotiating', offer: conflict.workerOfferPkr };
    }
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
    const row = await res.json() as ServerBookingRow;
    const mode = expected.mode ?? 'urgent';
    if (row.id !== id || row.mode !== mode || row.worker_id !== expected.workerId ||
        row.status !== (mode === 'urgent' ? 'confirmed' : 'timePending') || row.agreed_price_pkr !== expected.pricePkr)
      throw new Error('Booking price was not accepted');
    return { confirmed: row.status === 'confirmed', timePending: row.status === 'timePending' };
  },

  async refuseTime(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/refuse-time`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async proposeTime(localId: string, slot: { day: string; from: string; to: string }) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/propose-time`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify(slot),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async reportMissedTime(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/missed-time`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async acceptTime(localId: string, expected: ExpectedPrice & TimeSlot) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/accept-time`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ expected }),
    });
    if (!res.ok) return false;
    const row = await res.json() as ServerBookingRow;
    return row.id === id && row.mode === 'scheduled' && row.worker_id === expected.workerId &&
      row.status === 'confirmed' && row.agreed_price_pkr === expected.pricePkr &&
      row.slot_day === expected.day && row.slot_from === expected.from && row.slot_to === expected.to;
  },

  async endNegotiation(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/end-negotiation`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async confirmStart(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/confirm-start`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async refuseStart(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/refuse-start`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Refuse start failed (${res.status})`);
  },

  async confirmComplete(localId: string) {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/confirm-complete`, {
      method: 'POST',
      headers: await authHeaders(),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
  },

  async rate(localId: string, stars: number, comment = '') {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/rate`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ stars, comment }),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
    if (!res.ok) throw new Error(`Rating failed (${res.status})`);
    return res.json();
  },

  async sendMessage(localId: string, text: string, photoUrl = '') {
    const id = getServerBookingId(localId);
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${id}/messages`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ sender: 'customer', text, photoUrl }),
    });
    if (!res.ok) throw new Error(`Booking action failed (${res.status})`);
    if (!res.ok) throw new Error(`Send message failed (${res.status})`);
    return res.json();
  },
};

const supportLocalIds = new Map<string, string>();
export function registerSupportReference(localId: string, referenceId: string) {
  supportLocalIds.set(referenceId, localId);
}
export function getLocalSupportId(referenceId: string): string | null {
  return supportLocalIds.get(referenceId) ?? null;
}

export type ServerBookingRow = Record<string, unknown> & { id: string };
export type ServerSupportRow = Record<string, unknown> & { id: string };

export const customerDataApi = {
  async listBookings(): Promise<ServerBookingRow[]> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings`, { headers: await authHeaders() });
    if (!res.ok) throw new Error(`List bookings failed (${res.status})`);
    return (await res.json()) as ServerBookingRow[];
  },
  async listBookingMessages(serverId: string): Promise<Record<string, unknown>[]> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/bookings/${serverId}/messages`, {
      headers: await authHeaders(),
    });
    if (!res.ok) return [];
    return (await res.json()) as Record<string, unknown>[];
  },
  async listSupport(): Promise<ServerSupportRow[]> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/support`, { headers: await authHeaders() });
    if (!res.ok) throw new Error(`List support failed (${res.status})`);
    return (await res.json()) as ServerSupportRow[];
  },
  async listSupportMessages(referenceId: string): Promise<Record<string, unknown>[]> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/support/${referenceId}/messages`, {
      headers: await authHeaders(),
    });
    if (!res.ok) return [];
    return (await res.json()) as Record<string, unknown>[];
  },
};

export const supportApi = {
  async submitQuery(category: string, details: string): Promise<{ id: string; status: string }> {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/support`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ category, details }),
    });
    if (!res.ok) throw new Error(`Support query failed (${res.status})`);
    return (await res.json()) as { id: string; status: string };
  },

  async sendMessage(queryId: string, text: string) {
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/support/${queryId}/messages`, {
      method: 'POST',
      headers: await authHeaders(),
      body: JSON.stringify({ sender: 'customer', text }),
    });
    if (!res.ok) throw new Error(`Support message failed (${res.status})`);
    return res.json();
  },
};
