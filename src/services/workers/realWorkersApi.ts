import type { NearbyWorker } from '../../data/workers';
import { workerAvatar } from './avatar';
import { hourSlots, type TimeSlot } from '../../utils/bookingTimes';
import { fetchWithTimeout, getApiBaseUrl } from '../apiConfig';
import type { WorkersApi } from './types';

type ApiNearbyRow = {
  worker: {
    id: string;
    name: string;
    rating: number;
    jobs: number;
    yearsExperience: number;
    offerPkr: number;
    phone?: string;
    profilePhoto?: string;
  };
  area: string;
  distanceKm: number;
  free: NearbyWorker['free'];
};

export const realWorkersApi: WorkersApi = {
  async findNearby({ category, location, coords, description, window }): Promise<NearbyWorker[]> {
    const params: Record<string, string> = { category, location };
    if (coords) {
      params.lat = String(coords.latitude);
      params.lon = String(coords.longitude);
    }
    if (description) params.description = description;
    if (window) {
      params.day = window.day;
      params.from = window.from;
      params.to = window.to;
    }
    const qs = new URLSearchParams(params).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/workers/nearby?${qs}`);
    if (!res.ok) {
      throw new Error(`Nearby workers request failed (${res.status})`);
    }
    const rows = (await res.json()) as ApiNearbyRow[];
    return rows.map((r) => ({
      worker: {
        ...r.worker,
        avatar: workerAvatar(r.worker.profilePhoto),
      },
      area: r.area,
      distanceKm: r.distanceKm,
      free: r.free ?? null,
    }));
  },

  async freeSlots(workerId, window) {
    const qs = new URLSearchParams({ day: window.day }).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/workers/${workerId}/slots?${qs}`);
    if (!res.ok) throw new Error(`Free slots request failed (${res.status})`);
    const free = (await res.json()) as TimeSlot[];
    return hourSlots(window).filter((slot) =>
      free.some((f) => f.day === slot.day && f.from === slot.from),
    );
  },
};
