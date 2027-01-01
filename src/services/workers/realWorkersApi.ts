import type { ImageSourcePropType } from 'react-native';
import { sampleWorkers, type NearbyWorker } from '../../data/workers';
import { fetchWithTimeout, getApiBaseUrl } from '../apiConfig';
import type { WorkersApi } from './types';

const AVATAR_BY_ID: Record<string, ImageSourcePropType> = {
  'usman-ahmed': sampleWorkers[0].avatar,
  'tariq-mahmood': sampleWorkers[1].avatar,
  'bilal-hussain': sampleWorkers[2].avatar,
  'rashid-ali': require('../../../assets/customer/rashid-ali.png'),
  'asif-khan': require('../../../assets/customer/asif-khan.png'),
};

type ApiNearbyRow = {
  worker: {
    id: string;
    name: string;
    rating: number;
    jobs: number;
    yearsExperience: number;
    offerPkr: number;
    phone?: string;
  };
  area: string;
  distanceKm: number;
  free: { day: string; from: string; to: string };
};

export const realWorkersApi: WorkersApi = {
  async findNearby({ category, location, coords, description }): Promise<NearbyWorker[]> {
    const params: Record<string, string> = { category, location };
    if (coords) {
      params.lat = String(coords.latitude);
      params.lon = String(coords.longitude);
    }
    if (description) params.description = description;
    const qs = new URLSearchParams(params).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/workers/nearby?${qs}`);
    if (!res.ok) {
      throw new Error(`Nearby workers request failed (${res.status})`);
    }
    const rows = (await res.json()) as ApiNearbyRow[];
    return rows.map((r) => ({
      worker: {
        ...r.worker,
        avatar: AVATAR_BY_ID[r.worker.id] ?? sampleWorkers[0].avatar,
      },
      area: r.area,
      distanceKm: r.distanceKm,
      free: r.free,
    }));
  },

  async freeSlots(workerId, day) {
    const qs = new URLSearchParams({ day }).toString();
    const res = await fetchWithTimeout(`${getApiBaseUrl()}/api/workers/${workerId}/slots?${qs}`);
    if (!res.ok) throw new Error(`Free slots request failed (${res.status})`);
    return (await res.json()) as { day: string; from: string; to: string }[];
  },
};
