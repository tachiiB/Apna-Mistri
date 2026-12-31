import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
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

    const rows = db
      .prepare(
        `SELECT id, name, area, latitude, longitude, rating, jobs, years_experience, offer_pkr, phone
         FROM workers
         WHERE category = ? AND verified = 1 AND status = 'approved' AND available = 1`,
      )
      .all(category) as Array<{
      id: string;
      name: string;
      area: string;
      latitude: number;
      longitude: number;
      rating: number;
      jobs: number;
      years_experience: number;
      offer_pkr: number;
      phone: string;
    }>;

    const [custLat, custLon] = resolveCoords(location, lat, lon);
    const tree = new GeoKDTree(rows);
    const nearest = tree.kNearest(custLat, custLon, rows.length);
    const todayStr = formatDay(new Date());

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
        free: freeWindow(db, point.id, todayStr),
      };
    });

    res.json(results);
  });

  // Real free 1-hour slots for a worker on a given day (BACKEND(availability))
  router.get('/:id/slots', (req, res) => {
    const workerId = req.params.id;
    const day = String(req.query.day || formatDay(new Date()));

    const worker = db.prepare('SELECT id FROM workers WHERE id = ?').get(workerId);
    if (!worker) {
      res.status(404).json({ error: 'Worker not found' });
      return;
    }
    const fmtH = (h: number) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 || h === 24 ? 'AM' : 'PM'}`;
    let allSlots = Array.from({ length: 16 }, (_, i) => ({ from: fmtH(6 + i), to: fmtH(7 + i) }));
    // Worker's own weekly schedule wins when saved: off day = no slots,
    // otherwise hourly slots inside their working hours.
    const weekday = day.split(',')[0].trim();
    const schedule = db
      .prepare('SELECT working, from_time, to_time FROM worker_availability WHERE worker_id = ? AND weekday = ?')
      .get(workerId, weekday) as { working: number; from_time: string; to_time: string } | undefined;
    if (schedule) {
      if (schedule.working !== 1) {
        res.json([]);
        return;
      }
      const parseHour = (t: string) => {
        const m = t.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i);
        if (!m) return null;
        let h = Number(m[1]) % 12;
        if ((m[3] || '').toUpperCase() === 'PM') h += 12;
        return h;
      };
      const fmt = (h: number) => `${h % 12 === 0 ? 12 : h % 12}:00 ${h < 12 || h === 24 ? 'AM' : 'PM'}`;
      const start = parseHour(schedule.from_time);
      const end = parseHour(schedule.to_time);
      if (start !== null && end !== null && end > start) {
        allSlots = Array.from({ length: end - start }, (_, i) => ({ from: fmt(start + i), to: fmt(start + i + 1) }));
      }
    }

    const taken = db
      .prepare(
        `SELECT slot_from, slot_to FROM bookings
         WHERE worker_id = ? AND slot_day = ? AND status = 'confirmed'`,
      )
      .all(workerId, day) as Array<{ slot_from: string; slot_to: string }>;
    const mins = (t: string) => {
      const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(t.trim());
      return m ? ((Number(m[1]) % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(m[2]) : null;
    };
    const freeSlots = allSlots
      .filter((s) => !taken.some((r) => {
        const a = mins(s.from), b = mins(s.to), c = mins(r.slot_from), d = mins(r.slot_to);
        return a !== null && b !== null && c !== null && d !== null && a < d && c < b;
      }))
      .map((s) => ({ day, ...s }));
    res.json(freeSlots);
  });

  return router;
}

/** Today's real free window: weekly schedule minus confirmed bookings; null if off/full. */
function freeWindow(db: DatabaseSync, workerId: string, day: string) {
  const weekday = day.split(',')[0].trim();
  const sched = db.prepare('SELECT working, from_time, to_time FROM worker_availability WHERE worker_id = ? AND weekday = ?')
    .get(workerId, weekday) as { working: number; from_time: string; to_time: string } | undefined;
  if (sched && sched.working !== 1) return null;
  const from = sched?.from_time || '9:00 AM';
  const to = sched?.to_time || '8:00 PM';
  return { day, from, to };
}
