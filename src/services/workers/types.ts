import type { Coordinates } from '@apna-mistri/job-map/coordinates';
import type { Category } from '../../data/categories';
import type { NearbyWorker } from '../../data/workers';
import type { TimeSlot } from '../../utils/bookingTimes';

/** What the app needs from the server to find workers. */
export type WorkersApi = {
  /**
   * Verified workers of a category who are near `location`, nearest first. The server works out the
   * distances and the order; the app shows the list as it comes. Rejects when the server cannot be
   * reached.
   */
  findNearby: (search: { category: Category; location: string; coords?: Coordinates; description?: string; window?: TimeSlot }) => Promise<NearbyWorker[]>;
  /** Complete one-hour slots inside the chosen window, limited to server availability in live mode. */
  freeSlots: (workerId: string, window: TimeSlot) => Promise<TimeSlot[]>;
};
