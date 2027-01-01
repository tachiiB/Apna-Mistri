import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { ACTIVE_SCHEDULE, isSlotFree, parseClock } from '../bookingShared.js';
import { GeoKDTree } from '../kdtree.js';
import { estimateFairPrice } from '../priceModel.js';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function formatDay(date: Date): string {
  return `${WEEKDAYS[date.getDay()]}, ${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

const AREA_COORDS: Record<string, [number, number]> = {
  gulberg: [31.512, 74.352],
  baghbanpura: [31.582, 74.379],
  'model town': [31.483, 74.326],
  'johar town': [31.469, 74.272],
  raiwind: [31.351, 74.221],
  cantt: [31.528, 74.39],
  shadbagh: [31.594, 74.338],
  mughalpura: [31.564, 74.365],
  'iqbal town': [31.514, 74.294],
};

function resolveCoords(location: string, lat?: number, lon?: number): [number, number] {
  if (typeof lat === 'number' && !Number.isNaN(lat) && typeof lon === 'number' && !Number.isNaN(lon)) {
    return [lat, lon];
  }
  const low = location.toLowerCase();
  for (const [k, coords] of Object.entries(AREA_COORDS)) {
    if (low.includes(k)) return coords;
  }
  return [31.512, 74.352]; // Default Gulberg, Lahore
}

export function createWorkersRouter(db: DatabaseSync): Router {
  const router = Router();

  // Matches WorkersApi.findNearby({ category, location }) + optional lat/lon
  router.get('/nearby', (req, res) => {
    const category = String(req.query.category || '').trim();
    const location = String(req.query.location || 'Gulberg, Lahore').trim();
    const lat = req.query.lat ? Number(req.query.lat) : undefined;
    const lon = req.query.lon ? Number(req.query.lon) : undefined;

    if (!category) {
      res.status(400).json({ error: 'category is required' });
      return;
    }

    const day = String(req.query.day || formatDay(new Date()));
    const window = req.query.from || req.query.to
      ? { from: String(req.query.from || ''), to: String(req.query.to || '') }
      : undefined;
    const rows = db
      .prepare(
        `SELECT w.id, w.name, w.area, w.latitude, w.longitude, w.rating, w.jobs, w.years_experience,
                w.offer_pkr, ${SCHEDULE}
         WHERE w.category = ? AND w.verified = 1 AND w.status = 'approved' AND w.available = 1`,
      )
      .all(day, day.split(',')[0].trim(), category) as Array<Schedule & {
      id: string;
      name: string;
      area: string;
      latitude: number;
      longitude: number;
      rating: number;
      jobs: number;
      years_experience: number;
      offer_pkr: number;
    }>;

    const [custLat, custLon] = resolveCoords(location, lat, lon);
    const tree = new GeoKDTree(rows);
    const nearest = tree.kNearest(custLat, custLon, rows.length);

    const results = nearest.map(({ point, distanceKm }) => {
      const fair = estimateFairPrice({
        category,
        description: String(req.query.description || category),
        distanceKm,
      });
      return {
        worker: {
          id: point.id,
          name: point.name,
          rating: point.rating,
          jobs: point.jobs,
          yearsExperience: point.years_experience,
          offerPkr: point.offer_pkr,
          estimatedPkr: fair.estimatedPkr,
        },
        area: point.area,
        distanceKm,
        priceRange: [fair.minPkr, fair.maxPkr],
        free: firstWindow(freeSlots(point, day, window, !window)),
      };
    });

    res.json(results);
  });

  // Real free 1-hour slots for a worker on a given day (BACKEND(availability))
  router.get('/:id/slots', (req, res) => {
    const workerId = req.params.id;
    const day = String(req.query.day || formatDay(new Date()));

    const worker = db.prepare(`SELECT ${SCHEDULE} WHERE w.id = ?`)
      .get(day, day.split(',')[0].trim(), workerId) as Schedule | undefined;
    if (!worker) {
      res.status(404).json({ error: 'Worker not found' });
      return;
    }
    res.json(freeSlots(worker, day));
  });

  return router;
}

// One statement per search. The indexed subquery only reads this worker's active day.
const SCHEDULE = `a.working, a.from_time, a.to_time,
  (SELECT json_group_array(json_array(slot_from, slot_to)) FROM bookings
   WHERE worker_id = w.id AND slot_day = ? AND ${ACTIVE_SCHEDULE}) AS busy
  FROM workers w LEFT JOIN worker_availability a ON a.worker_id = w.id AND a.weekday = ?`;

type Schedule = { working: number | null; from_time: string | null; to_time: string | null; busy: string };
type Slot = { day: string; from: string; to: string };

function clock(minutes: number) {
  const h = Math.floor(minutes / 60);
  return `${h % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

function freeSlots(row: Schedule, day: string, window?: Pick<Slot, 'from' | 'to'>, nearby = false) {
  if (row.working === 0) return [];
  // Keep the existing defaults for discovery and for explicit slot searches.
  const open = parseClock(row.from_time ?? (nearby ? '9:00 AM' : '6:00 AM'));
  const close = parseClock(row.to_time ?? (nearby ? '8:00 PM' : '10:00 PM'));
  const from = window ? parseClock(window.from) : open;
  const to = window ? parseClock(window.to) : close;
  if (open === null || close === null || from === null || to === null) return [];
  const busy = (JSON.parse(row.busy) as [string, string][]).map(([a, b]) => [parseClock(a), parseClock(b)]);
  const slots: Slot[] = [];
  // The day picker accepts :00 and :30. A selected window advances in full hours from its start.
  if (window && from % 30 !== 0) return [];
  const step = window ? 60 : 30;
  const start = window ? from + Math.max(0, Math.ceil((open - from) / step)) * step
    : Math.ceil(open / step) * step;
  for (let at = start; at + 60 <= Math.min(close, to); at += step) {
    if (isSlotFree(busy, at, at + 60)) {
      slots.push({ day, from: clock(at), to: clock(at + 60) });
    }
  }
  return slots;
}

function firstWindow(slots: Slot[]) {
  if (!slots.length) return null;
  const first = { ...slots[0] };
  // Extend only by complete hours selectable from the first available start.
  for (const slot of slots) {
    if (slot.from === first.to) first.to = slot.to;
  }
  return first;
}
