import { DatabaseSync } from 'node:sqlite';
import { WsHub } from './ws.js';
import { GeoKDTree } from './kdtree.js';

export const NEW_TIME_LIMIT_MS = 2 * 60 * 1000;
export const MAX_MISSED_REPLIES = 3;
export const MIN_COUNTER_PKR = 300;
export const CATEGORIES = ['Plumber','Electrician','Carpenter','Painter','AC Technician','Mason','Repair & Maintenance'];
export const validPrice = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= MIN_COUNTER_PKR;

export function validCoordinates(latitude: unknown, longitude: unknown) {
  return typeof latitude === 'number' && Math.abs(latitude) <= 90 &&
    typeof longitude === 'number' && Math.abs(longitude) <= 180;
}

export type BookingRow = Record<string, unknown> & {
  id: string;
  customer_id: string;
  worker_id: string | null;
  category: string;
  mode: string;
  status: string;
  job_stage: string;
};

export function getBooking(db: DatabaseSync, id: string): BookingRow | undefined {
  return db.prepare('SELECT * FROM bookings WHERE id = ?').get(id) as BookingRow | undefined;
}

export function parseClock(t: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*$/i.exec(t || '');
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 1 || h > 12 || min > 59) return null;
  return ((h % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0)) * 60 + min;
}

export const ACTIVE_SCHEDULE = "mode = 'scheduled' AND status = 'confirmed' AND job_stage <> 'completed'";

export function isSlotFree(busy: (number | null)[][], start: number, end: number) {
  return busy.every(([a, b]) => a !== null && b !== null && (end <= a || start >= b));
}

/** Same half-open intervals as WorkerProvider.findConflict. Urgent jobs have no reserved time. */
export function scheduleFree(db: DatabaseSync, worker: string, day: string, from: string, to: string) {
  const start = parseClock(from), end = parseClock(to);
  if (start === null || end === null || start >= end) return false;
  const busy = db.prepare(`SELECT slot_from, slot_to FROM bookings
    WHERE worker_id = ? AND slot_day = ? AND ${ACTIVE_SCHEDULE}`).all(worker, day) as
    { slot_from: string; slot_to: string }[];
  return isSlotFree(busy.map(row => [parseClock(row.slot_from), parseClock(row.slot_to)]), start, end);
}

/** Lock before checking the calendar. Both accept paths commit only the proposal they read. */
export function confirmScheduledTime(db: DatabaseSync, bk: BookingRow): boolean {
  const { worker_id: worker, proposed_day: day, proposed_from: from, proposed_to: to,
    proposed_by: by, agreed_price_pkr: price } = bk;
  if (!worker || typeof day !== 'string' || typeof from !== 'string' || typeof to !== 'string' ||
      typeof by !== 'string' || typeof price !== 'number') return false;
  db.exec('BEGIN IMMEDIATE');
  try {
    const ok = scheduleFree(db, worker, day, from, to) && db.prepare(`
      UPDATE bookings SET status = 'confirmed', job_stage = 'confirmed',
        slot_day = proposed_day, slot_from = proposed_from, slot_to = proposed_to
      WHERE id = ? AND worker_id = ? AND mode = 'scheduled' AND status = 'timePending'
        AND deadline_at IS NULL AND agreed_price_pkr = ? AND proposed_by = ?
        AND proposed_day = ? AND proposed_from = ? AND proposed_to = ?
    `).run(bk.id, worker, price, by, day, from, to).changes === 1;
    db.exec('COMMIT');
    return ok;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/** Every booking event goes to BOTH parties, tagged with who caused it. */
export function pushBooking(
  hub: WsHub,
  booking: BookingRow,
  event: string,
  actor: 'customer' | 'worker',
  type = 'booking:update',
  payload: unknown = booking,
) {
  hub.pushToBookingParties(booking, { type, payload, actor, event });
}

/**
 * Open urgent matching: the nearest (KD-tree) up to 10 available, verified,
 * approved workers of the category are notified and may claim; first claim wins.
 */
export function notifyUrgentWorkers(db: DatabaseSync, hub: WsHub, booking: BookingRow) {
  const eligible = db
    .prepare(
      `SELECT id, latitude, longitude FROM workers
       WHERE category = ? AND verified = 1 AND status = 'approved' AND available = 1`,
    )
    .all(booking.category) as Array<{ id: string; latitude: number; longitude: number }>;
  const tree = new GeoKDTree(eligible);
  const nearest = tree.kNearest(Number(booking.latitude), Number(booking.longitude), 10);
  for (const { point, distanceKm } of nearest) {
    db.prepare(
      'INSERT OR IGNORE INTO urgent_notifications (booking_id, worker_id, distance_km, created_at) VALUES (?, ?, ?, ?)',
    ).run(booking.id, point.id, distanceKm, new Date().toISOString());
    hub.pushToWorker(point.id, {
      type: 'urgent:request',
      payload: { ...booking, distance_km: distanceKm },
      actor: 'customer',
      event: 'created',
    });
  }
  return nearest.map(({ point }) => point.id);
}

export type WorkerEventBody = {
  event?: string;
  pricePkr?: number;
  day?: string;
  from?: string;
  to?: string;
  latitude?: number;
  longitude?: number;
};

const CLAIM_EVENTS = new Set(['interested', 'accept', 'claim', 'counter_offer', 'price_agreed']);

/**
 * Apply a worker action to a booking. The caller must already be an approved
 * worker; here we enforce assignment: only the assigned worker may act, except
 * that an unassigned open urgent booking can be claimed by the first worker to
 * show interest / counter / agree a price. The second worker gets 409.
 */
export function applyWorkerEvent(
  db: DatabaseSync,
  hub: WsHub,
  workerId: string,
  bookingId: string,
  body: WorkerEventBody,
): { status: number; body: unknown } {
  const { event, pricePkr, day, from, to, latitude, longitude } = body;
  const bk = getBooking(db, bookingId);
  if (!bk) return { status: 404, body: { error: 'Booking not found' } };
  if (!event) return { status: 400, body: { error: 'event is required' } };

  const isOpenUrgent = bk.worker_id === null && bk.mode === 'urgent';
  const closed = bk.status === 'declined' || bk.status === 'ended' || bk.job_stage === 'completed';
  if (closed) return { status: 409, body: { error: 'This booking is closed.' } };
  // Validate payloads BEFORE claiming an open urgent booking.
  if ((event === 'counter_offer' || (event === 'interested' && pricePkr !== undefined)) && !validPrice(pricePkr)) {
    return { status: 400, body: { error: `pricePkr must be a whole amount of at least Rs. ${MIN_COUNTER_PKR}` } };
  }
  if (event === 'price_agreed') {
    const customerOffer = bk.customer_offer_pkr as number | null;
    if (!customerOffer) return { status: 409, body: { error: 'No customer offer to agree to.' } };
    if (pricePkr !== undefined && pricePkr !== customerOffer) {
      return { status: 400, body: { error: 'price_agreed must match the customer offer; use counter_offer for another price.' } };
    }
  }
  if (event === 'send_time' && (!day || !from || !to)) {
    return { status: 400, body: { error: 'day, from, to are required' } };
  }
  if (event === 'location' && !validCoordinates(latitude, longitude)) {
    return { status: 400, body: { error: 'Valid latitude and longitude are required' } };
  }
  // State guards: price first, then time; job steps in order.
  const st = bk.status, stage = bk.job_stage;
  const guard: Record<string, boolean> = {
    interested: st === 'waiting' || st === 'negotiating',
    accept: st === 'waiting' || st === 'negotiating',
    claim: st === 'waiting' || st === 'negotiating',
    declined: st !== 'confirmed',
    counter_offer: st === 'waiting' || st === 'negotiating',
    price_agreed: st === 'waiting' || st === 'negotiating',
    send_time: st === 'timePending' && bk.agreed_price_pkr != null && bk.deadline_at == null && bk.proposed_by !== 'customer',
    accept_time: st === 'timePending' && bk.deadline_at == null && bk.proposed_by === 'customer' && bk.agreed_price_pkr != null,
    refuse_time: st === 'timePending' && bk.deadline_at == null && bk.proposed_by === 'customer',
    departed: st === 'confirmed' && stage === 'confirmed',
    arrived: st === 'confirmed' && stage === 'departed',
    request_start: st === 'confirmed' && stage === 'arrived',
    request_completion: st === 'confirmed' && stage === 'inProgress',
    location: st === 'confirmed' && ['departed','arrived','inProgress'].includes(stage),
  };
  if (event in guard && !guard[event]) {
    return { status: 409, body: { error: `Cannot ${event} while booking is ${st}/${stage}.` } };
  }
  // Open-urgent claim eligibility: notified, same category, available, approved.
  if (bk.worker_id === null && event !== 'declined') {
    const w = db.prepare('SELECT category, verified, status, available FROM workers WHERE id = ?')
      .get(workerId) as { category: string; verified: number; status: string; available: number } | undefined;
    const notified = db.prepare('SELECT 1 FROM urgent_notifications WHERE booking_id = ? AND worker_id = ?')
      .get(bookingId, workerId);
    if (!w || w.verified !== 1 || w.status !== 'approved' || w.available !== 1 || w.category !== bk.category || !notified) {
      return { status: 403, body: { error: 'Only notified, available workers of this category can claim this urgent booking.' } };
    }
  }
  if (bk.worker_id !== null && bk.worker_id !== workerId) {
    return {
      status: 409,
      body: { error: 'This booking is already assigned to another worker.', worker_id: bk.worker_id },
    };
  }
  if (bk.worker_id === null && !isOpenUrgent) {
    return { status: 409, body: { error: 'This booking has no assigned worker.' } };
  }
  if (bk.worker_id === null && !CLAIM_EVENTS.has(event) && event !== 'declined') {
    return { status: 409, body: { error: 'Claim this urgent booking first (interested/accept).' } };
  }

  // Declining an open urgent booking only removes it from this worker's list;
  // other workers can still claim it. Declining an assigned booking declines it.
  if (event === 'declined' && bk.worker_id === null) {
    db.prepare(
      'INSERT OR IGNORE INTO booking_declines (booking_id, worker_id, created_at) VALUES (?, ?, ?)',
    ).run(bookingId, workerId, new Date().toISOString());
    return { status: 200, body: { ok: true, declined: true, bookingId } };
  }

  // Atomic claim: exactly one worker wins an open urgent booking.
  if (bk.worker_id === null) {
    const claimed = db
      .prepare('UPDATE bookings SET worker_id = ?, claimed_at = ? WHERE id = ? AND worker_id IS NULL')
      .run(workerId, Date.now(), bookingId);
    if (claimed.changes === 0) {
      const now = getBooking(db, bookingId);
      return {
        status: 409,
        body: { error: 'This booking was just claimed by another worker.', worker_id: now?.worker_id },
      };
    }
  }

  const id = bookingId;
  if (event === 'interested' || event === 'accept' || event === 'claim') {
    // Interested without a price means the worker's own listed offer, never the ML estimate.
    // Interested alone is not an offer: the worker sends their own price next.
    // (Previously the listed offer was auto-sent, blocking the opening offer.)
    if (pricePkr !== undefined) {
      db.prepare(`UPDATE bookings SET status = 'negotiating', last_offer_from = 'worker', worker_offer_pkr = ? WHERE id = ?`)
        .run(pricePkr!, id);
    } else {
      db.prepare(`UPDATE bookings SET status = 'negotiating' WHERE id = ?`).run(id);
    }
  } else if (event === 'declined') {
    db.prepare(`UPDATE bookings SET status = 'declined', deadline_at = NULL WHERE id = ?`).run(id);
  } else if (event === 'counter_offer') {
    db.prepare(`UPDATE bookings SET status = 'negotiating', worker_offer_pkr = ?, last_offer_from = 'worker' WHERE id = ?`).run(pricePkr!, id);
  } else if (event === 'price_agreed') {
    if (bk.mode === 'urgent') {
      // Urgent: no time talk; agreeing the price confirms the booking.
      db.prepare(`UPDATE bookings SET status = 'confirmed', job_stage = 'confirmed',
             agreed_price_pkr = customer_offer_pkr, deadline_at = NULL WHERE id = ?`).run(id);
    } else {
      db.prepare(
        `UPDATE bookings SET status = 'timePending',
             agreed_price_pkr = customer_offer_pkr,
             proposed_day = COALESCE(?, slot_day), proposed_from = COALESCE(?, slot_from),
             proposed_to = COALESCE(?, slot_to), proposed_by = 'worker', deadline_at = NULL
         WHERE id = ?`,
      ).run(day ?? null, from ?? null, to ?? null, id);
    }
  } else if (event === 'send_time') {
    db.prepare(
      `UPDATE bookings SET status = 'timePending', proposed_day = ?, proposed_from = ?, proposed_to = ?, proposed_by = 'worker', deadline_at = NULL, time_attempt = 0 WHERE id = ?`,
    ).run(day!, from!, to!, id);
  } else if (event === 'accept_time') {
    // Older workers omit the slot. Newer clients echo what the worker saw before tapping.
    const changed = (day !== undefined || from !== undefined || to !== undefined) &&
      (day !== bk.proposed_day || from !== bk.proposed_from || to !== bk.proposed_to);
    if (changed || !confirmScheduledTime(db, bk)) {
      return { status: 409, body: { error: 'The proposed time is no longer available.' } };
    }
  } else if (event === 'refuse_time') {
    db.prepare(`UPDATE bookings SET status = 'timePending', time_attempt = MAX(1, time_attempt) + 1, deadline_at = ? WHERE id = ?`).run(
      Date.now() + NEW_TIME_LIMIT_MS,
      id,
    );
  } else if (
    event === 'departed' ||
    event === 'arrived' ||
    event === 'request_start' ||
    event === 'request_completion'
  ) {
    const stageMap: Record<string, string> = {
      departed: 'departed',
      arrived: 'arrived',
      request_start: 'arrived',
      request_completion: 'completionRequested',
    };
    const now = Date.now();
    db.prepare(
      `UPDATE bookings SET job_stage = ?, start_requested = ?,
           finished_at_ms = CASE WHEN ? = 'request_completion' THEN ? ELSE finished_at_ms END,
           departed_at = CASE WHEN ? = 'departed' THEN ? ELSE departed_at END
       WHERE id = ?`,
    ).run(stageMap[event], event === 'request_start' ? 1 : 0, event, now, event, now, id);
    const updated = getBooking(db, id)!;
    pushBooking(hub, updated, event, 'worker', 'job:event', {
      bookingId: id,
      event,
      stage: stageMap[event],
      finishedAt: updated.finished_at_ms,
    });
    pushBooking(hub, updated, event, 'worker');
    return { status: 200, body: updated };
  } else if (event === 'location') {
    db.prepare('UPDATE bookings SET worker_latitude = ?, worker_longitude = ? WHERE id = ?').run(
      latitude!,
      longitude!,
      id,
    );
    const updated = getBooking(db, id)!;
    pushBooking(hub, updated, event, 'worker', 'worker:location', { bookingId: id, latitude, longitude });
    return { status: 200, body: { ok: true, bookingId: id, latitude, longitude } };
  } else {
    return { status: 400, body: { error: `Unknown worker event: ${event}` } };
  }

  const updated = getBooking(db, id)!;
  pushBooking(hub, updated, event, 'worker');
  return { status: 200, body: updated };
}

/** Earnings are the agreed price of each completed job, credited exactly once. */
export function earningsFor(db: DatabaseSync, workerId: string) {
  const entries = db
    .prepare(
      `SELECT id AS bookingId, category, completed_at AS completedAt,
              COALESCE(agreed_price_pkr, customer_offer_pkr, worker_offer_pkr, 0) AS amountPkr
       FROM bookings
       WHERE worker_id = ? AND job_stage = 'completed' AND earnings_credited = 1
       ORDER BY completed_at DESC, created_at DESC`,
    )
    .all(workerId) as Array<{ bookingId: string; category: string; completedAt: string; amountPkr: number }>;
  const worker = db
    .prepare('SELECT earnings_goal_pkr, jobs FROM workers WHERE id = ?')
    .get(workerId) as { earnings_goal_pkr: number; jobs: number } | undefined;
  const totalPkr = entries.reduce((sum, e) => sum + Number(e.amountPkr || 0), 0);
  const goalPkr = worker?.earnings_goal_pkr ?? 0;
  const now = new Date();
  const sameDay = (iso: string) => {
    const d = new Date(iso);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  };
  const sameMonth = (iso: string) => {
    const d = new Date(iso);
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
  };
  const today = entries.filter((e) => e.completedAt && sameDay(e.completedAt));
  const month = entries.filter((e) => e.completedAt && sameMonth(e.completedAt));
  const monthPkr = month.reduce((sum, e) => sum + Number(e.amountPkr || 0), 0);
  return {
    totalPkr,
    lifetimePkr: totalPkr,
    completedJobs: entries.length,
    lifetimeJobs: worker?.jobs ?? entries.length,
    todayPkr: today.reduce((sum, e) => sum + Number(e.amountPkr || 0), 0),
    todayJobs: today.length,
    monthPkr,
    goalPkr,
    monthlyGoalPkr: goalPkr,
    goalProgress: goalPkr > 0 ? Math.min(monthPkr / goalPkr, 1) : 0,
    goalPercent: goalPkr > 0 ? Math.min(100, Math.floor((monthPkr * 100) / goalPkr)) : 0,
    entries,
  };
}
