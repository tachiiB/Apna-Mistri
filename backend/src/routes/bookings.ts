import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AuthedRequest, requireAuth } from './auth.js';
import { estimateFairPrice } from '../priceModel.js';
import { WsHub } from '../ws.js';
import {
  CATEGORIES,
  MAX_MISSED_REPLIES,
  validPrice,
  validCoordinates,
  NEW_TIME_LIMIT_MS,
  getBooking,
  notifyUrgentWorkers,
  pushBooking,
  type BookingRow,
} from '../bookingShared.js';

// Keep the customer list and live assignment snapshots on the same worker projection.
export const BOOKING_WORKER_FIELDS = `w.name AS worker_name, w.area AS worker_area, w.rating AS worker_rating,
  w.phone AS worker_phone, w.jobs AS worker_jobs, w.years_experience AS worker_years, w.offer_pkr AS worker_base_offer`;

/**
 * Customer booking actions only. Worker actions live in routes/worker.ts
 * (POST /api/worker/bookings/:id/event) and need a worker token: a customer
 * token gets 403 there, and a worker token gets 403 here (requireAuth).
 */
export function createBookingsRouter(db: DatabaseSync, hub: WsHub): Router {
  const router = Router();
  router.use(requireAuth);

  const ownBooking = (req: AuthedRequest): BookingRow | undefined => {
    const bk = getBooking(db, String(req.params.id));
    return bk && bk.customer_id === req.customerId ? bk : undefined;
  };

  // List customer's bookings (worker may be null on an unclaimed open urgent booking)
  router.get('/', (req: AuthedRequest, res) => {
    const rows = db
      .prepare(
        `SELECT b.*, ${BOOKING_WORKER_FIELDS},
                (SELECT stars FROM ratings r WHERE r.booking_id = b.id) AS rating_stars
         FROM bookings b
         LEFT JOIN workers w ON w.id = b.worker_id
         WHERE b.customer_id = ?
         ORDER BY b.created_at DESC`,
      )
      .all(req.customerId!);
    res.json(rows);
  });

  /**
   * Create a booking.
   * - Scheduled: workerId required, assigned to that worker.
   * - Urgent with workerId (customer picked a worker from offers): assigned to
   *   that worker, as before, so the customer UI keeps its chosen worker.
   * - Urgent without workerId: open request, worker_id NULL, broadcast to
   *   available verified workers of the category; first to claim wins.
   * Idempotent when the client sends Idempotency-Key (or idempotencyKey):
   * a repeat returns the original booking instead of creating a duplicate.
   */
  router.post('/', (req: AuthedRequest, res) => {
    const body = req.body as {
      workerId?: string;
      category?: string;
      mode?: 'urgent' | 'scheduled';
      location?: string;
      latitude?: number;
      longitude?: number;
      slotDay?: string;
      slotFrom?: string;
      slotTo?: string;
      description?: string;
      idempotencyKey?: string;
    };
    const { workerId, category, mode, location, latitude, longitude, slotDay, slotFrom, slotTo, description } = body;
    const idempotencyKey =
      (typeof req.headers['idempotency-key'] === 'string' && req.headers['idempotency-key']) ||
      body.idempotencyKey ||
      null;

    if (idempotencyKey) {
      const existing = db
        .prepare('SELECT * FROM bookings WHERE customer_id = ? AND idempotency_key = ?')
        .get(req.customerId!, idempotencyKey) as BookingRow | undefined;
      if (existing) {
        res.status(200).json(existing);
        return;
      }
    }

    if (!category || !location || !slotDay || !slotFrom || !slotTo) {
      res.status(400).json({ error: 'Missing required booking fields.' });
      return;
    }
    const hasPin = latitude !== undefined || longitude !== undefined;
    if (hasPin && !validCoordinates(latitude, longitude)) {
      res.status(400).json({ error: 'Valid latitude and longitude are required' });
      return;
    }
    if (!CATEGORIES.includes(category)) {
      res.status(400).json({ error: 'Unknown service category.' });
      return;
    }
    const slotError = validateSlot(slotDay, slotFrom, slotTo, mode === 'urgent');
    if (slotError) {
      res.status(400).json({ error: slotError });
      return;
    }
    const isUrgent = mode === 'urgent';
    if (!workerId && !isUrgent) {
      res.status(400).json({ error: 'workerId is required for a scheduled booking.' });
      return;
    }
    if (workerId) {
      const worker = db
        .prepare('SELECT id, verified, status, category FROM workers WHERE id = ?')
        .get(workerId) as { id: string; verified: number; status: string; category: string } | undefined;
      if (!worker || worker.verified !== 1 || worker.status !== 'approved' || worker.category !== category) {
        res.status(404).json({ error: 'Verified worker not found.' });
        return;
      }
    }

    const id = `bk-${crypto.randomUUID().slice(0, 8)}`;
    // ML fair-price estimate is guidance only; it is never the worker's offer.
    const fair = estimateFairPrice({ category, description: description || category, distanceKm: 1.5 });
    try {
      db.prepare(
        `INSERT INTO bookings (
           id, customer_id, worker_id, preferred_worker_id, category, mode, location, latitude, longitude, has_pin,
           slot_day, slot_from, slot_to, description, status, job_stage, fair_estimate_pkr, idempotency_key, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
      ).run(
        id,
        req.customerId!,
        workerId ?? null,
        workerId ?? null,
        category,
        mode || 'scheduled',
        location,
        latitude ?? 31.512,
        longitude ?? 74.352,
        Number(hasPin),
        slotDay,
        slotFrom,
        slotTo,
        description || '',
        isUrgent ? 'negotiating' : 'waiting',
        fair.estimatedPkr,
        idempotencyKey,
        new Date().toISOString(),
      );
    } catch {
      // Lost an idempotency race: return the booking that won.
      if (idempotencyKey) {
        const existing = db
          .prepare('SELECT * FROM bookings WHERE customer_id = ? AND idempotency_key = ?')
          .get(req.customerId!, idempotencyKey);
        if (existing) {
          res.status(200).json(existing);
          return;
        }
      }
      throw new Error('Could not create booking');
    }

    const created = getBooking(db, id)!;
    pushBooking(hub, created, 'created', 'customer', 'booking:created');
    if (isUrgent && !workerId) {
      // Open urgent: notify every available verified worker of this category.
      notifyUrgentWorkers(db, hub, created);
    } else if (workerId) {
      hub.pushToWorker(workerId, {
        type: isUrgent ? 'urgent:request' : 'booking:created',
        payload: created,
        actor: 'customer',
        event: 'created',
      });
    }
    res.status(201).json(created);
  });

  // Customer sends price counteroffer
  router.post('/:id/counter', (req: AuthedRequest, res) => {
    const { pricePkr } = req.body as { pricePkr?: number };
    const bk0 = ownBooking(req);
    if (!bk0) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (!validPrice(pricePkr)) {
      res.status(400).json({ error: 'pricePkr must be a whole amount of at least Rs. 300' });
      return;
    }
    if (bk0.status !== 'waiting' && bk0.status !== 'negotiating') {
      res.status(409).json({ error: `Cannot counter while booking is ${bk0.status}.` });
      return;
    }
    db.prepare(`UPDATE bookings SET customer_offer_pkr = ?, status = 'negotiating', last_offer_from = 'customer' WHERE id = ?`).run(
      pricePkr,
      String(req.params.id),
    );
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'counter_offer', 'customer');
    res.json(updated);
  });

  // Customer accepts the worker's price; the worker sends a time next
  router.post('/:id/accept-offer', (req: AuthedRequest, res) => {
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    // Older clients omit mode for urgent bookings.
    const expected = req.body?.expected;
    if (expected !== undefined) {
      if (bk.mode !== (expected?.mode ?? 'urgent') || bk.worker_id !== expected?.workerId || !validPrice(expected?.pricePkr)) {
        res.status(409).json({ error: 'Booking no longer matches this request.' });
        return;
      }
      // The worker may have accepted the counter, or the first acknowledgement was lost.
      const accepted = bk.mode === 'urgent' ? bk.status === 'confirmed' : bk.status === 'timePending';
      if (accepted && bk.agreed_price_pkr === expected.pricePkr && bk.job_stage !== 'completed') {
        res.json(bk);
        return;
      }
      if (bk.status !== 'negotiating' || bk.last_offer_from !== 'worker' || bk.worker_offer_pkr !== expected.pricePkr) {
        const current = bk.status === 'negotiating' && bk.last_offer_from === 'worker';
        res.status(409).json({ error: 'Offer unavailable or changed.', status: bk.status,
          workerOfferPkr: current ? bk.worker_offer_pkr : null });
        return;
      }
    }
    if ((bk.status !== 'waiting' && bk.status !== 'negotiating') || !validPrice(bk.worker_offer_pkr) ||
        (bk.mode === 'scheduled' && bk.last_offer_from !== 'worker')) {
      res.status(409).json({ error: 'No worker offer to accept.' });
      return;
    }
    if (bk.mode === 'urgent') {
      db.prepare(`UPDATE bookings SET status = 'confirmed', job_stage = 'confirmed',
             agreed_price_pkr = worker_offer_pkr, deadline_at = NULL WHERE id = ?`).run(bk.id);
    } else {
      db.prepare(
        `UPDATE bookings SET status = 'timePending', agreed_price_pkr = worker_offer_pkr WHERE id = ?`,
      ).run(bk.id);
    }
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'accept_offer', 'customer');
    res.json(updated);
  });

  // Customer proposes another time within the 2-minute limit.
  // Legacy { missed: true } still reports a missed deadline; see /missed-time.
  router.post('/:id/propose-time', (req: AuthedRequest, res) => {
    const { day, from, to, missed } = req.body as { day?: string; from?: string; to?: string; missed?: boolean };
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (missed) {
      // Legacy bypass removed: a miss must go through /missed-time deadline check.
      res.status(400).json({ error: 'Use /missed-time to report a missed deadline.' });
      return;
    }
    if (bk.status !== 'timePending' || !bk.agreed_price_pkr) {
      res.status(409).json({ error: 'Agree the price before proposing a time.' });
      return;
    }
    if (!day || !from || !to) {
      res.status(400).json({ error: 'day, from, to are required' });
      return;
    }
    const slotError = validateSlot(day, from, to, false);
    if (slotError) {
      res.status(400).json({ error: slotError });
      return;
    }
    // A response from a previous countdown cannot consume a newer one.
    if ((req.body.deadline !== undefined && req.body.deadline !== bk.deadline_at) ||
        (typeof bk.deadline_at === 'number' && bk.deadline_at <= Date.now()) ||
        (bk.proposed_by == null && Number(bk.time_attempt) > 0)) {
      res.status(409).json({ error: 'This time window is no longer active.' });
      return;
    }
    db.prepare(
      `UPDATE bookings SET proposed_day = ?, proposed_from = ?, proposed_to = ?, proposed_by = 'customer', status = 'timePending', deadline_at = NULL WHERE id = ?`,
    ).run(day, from, to, String(req.params.id));
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'propose_time', 'customer');
    res.json(updated);
  });

  // The 2-minute deadline ran out with no new time proposed. The server checks
  // its own deadline (5s grace for clock skew); 3 misses end the request.
  router.post('/:id/missed-time', (req: AuthedRequest, res) => {
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    const deadline = typeof bk.deadline_at === 'number' ? bk.deadline_at : null;
    if (bk.status !== 'timePending' || deadline === null) {
      res.status(409).json({ error: 'No running deadline on this booking.' });
      return;
    }
    if (deadline > Date.now() + 5000) {
      res.status(409).json({ error: 'The deadline has not run out yet.', deadline_at: deadline });
      return;
    }
    const updated = reportMissed(db, hub, bk.id, deadline);
    if (!updated) {
      res.status(409).json({ error: 'No running deadline on this booking.' });
      return;
    }
    res.json(updated);
  });

  // Customer answers "Not yet" to the worker's time: 2-minute countdown to propose another
  router.post('/:id/refuse-time', (req: AuthedRequest, res) => {
    const bkR = ownBooking(req);
    if (!bkR || bkR.status !== 'timePending' || bkR.proposed_by !== 'worker') {
      res.status(409).json({ error: 'No worker time to refuse.' });
      return;
    }
    if (bkR.deadline_at != null) {
      res.json(bkR);
      return;
    }
    db.prepare(`UPDATE bookings SET not_yet_count = not_yet_count + 1, time_attempt = 1, deadline_at = ? WHERE id = ?`).run(
      Date.now() + NEW_TIME_LIMIT_MS,
      String(req.params.id),
    );
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'refuse_time', 'customer');
    res.json(updated);
  });

  // Customer accepts proposed time -> confirmed
  router.post('/:id/accept-time', (req: AuthedRequest, res) => {
    const bkA = ownBooking(req);
    const expected = req.body?.expected;
    if (bkA && expected !== undefined) {
      if (bkA.mode !== 'scheduled' || bkA.worker_id !== expected?.workerId ||
          !validPrice(expected?.pricePkr) || bkA.agreed_price_pkr !== expected.pricePkr) {
        res.status(409).json({ error: 'Booking no longer matches this request.' });
        return;
      }
      // Retry after a lost acknowledgement must not send a second confirmation.
      if (bkA.status === 'confirmed' && bkA.job_stage !== 'completed' && bkA.slot_day === expected.day &&
          bkA.slot_from === expected.from && bkA.slot_to === expected.to) {
        res.json(bkA);
        return;
      }
      if (bkA.proposed_day !== expected.day || bkA.proposed_from !== expected.from || bkA.proposed_to !== expected.to) {
        res.status(409).json({ error: 'Proposed time changed.' });
        return;
      }
    }
    if (!bkA || bkA.status !== 'timePending' || !bkA.agreed_price_pkr ||
        bkA.proposed_by !== 'worker' || bkA.deadline_at != null ||
        !bkA.proposed_day || !bkA.proposed_from || !bkA.proposed_to) {
      res.status(409).json({ error: 'Agree the price and a proposed time before confirming.' });
      return;
    }
    db.prepare(
      `UPDATE bookings
       SET status = 'confirmed',
           job_stage = 'confirmed',
           agreed_price_pkr = COALESCE(agreed_price_pkr, customer_offer_pkr, worker_offer_pkr),
           slot_day = COALESCE(proposed_day, slot_day),
           slot_from = COALESCE(proposed_from, slot_from),
           slot_to = COALESCE(proposed_to, slot_to),
           deadline_at = NULL
       WHERE id = ?`,
    ).run(String(req.params.id));
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'accept_time', 'customer');
    res.json(updated);
  });

  // Customer ends price talk
  router.post('/:id/end-negotiation', (req: AuthedRequest, res) => {
    const bkE = ownBooking(req);
    if (!bkE || !['waiting', 'negotiating', 'timePending'].includes(bkE.status)) {
      res.status(409).json({ error: 'This booking can no longer be ended.' });
      return;
    }
    if (false) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    db.prepare(`UPDATE bookings SET status = 'ended', deadline_at = NULL WHERE id = ?`).run(String(req.params.id));
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'end_negotiation', 'customer');
    res.json(updated);
  });

  // Worker actions are NOT customer actions any more.
  router.post('/:id/worker-event', (_req: AuthedRequest, res) => {
    res.status(403).json({
      error: 'Worker actions need a worker account: POST /api/worker/bookings/:id/event',
    });
  });

  // Customer confirms job start -> inProgress
  router.post('/:id/confirm-start', (req: AuthedRequest, res) => {
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    const started = db.prepare(
      `UPDATE bookings SET job_stage = 'inProgress', start_requested = 0, started_at_ms = COALESCE(started_at_ms, ?)
       WHERE id = ? AND status = 'confirmed' AND job_stage = 'arrived' AND start_requested = 1`,
    ).run(Date.now(), bk.id);
    if (!started.changes) {
      res.status(409).json({ error: 'The worker has not asked to start yet.' });
      return;
    }
    const updated = getBooking(db, bk.id)!;
    pushBooking(hub, updated, 'confirm_start', 'customer', 'job:event', {
      bookingId: bk.id,
      stage: 'inProgress',
    });
    pushBooking(hub, updated, 'confirm_start', 'customer');
    res.json(updated);
  });

  // Customer answers "Not yet" to a start request: worker is told, can re-ask.
  router.post('/:id/refuse-start', (req: AuthedRequest, res) => {
    const bk = ownBooking(req);
    if (!bk || !db.prepare(
      `UPDATE bookings SET start_requested = 0
       WHERE id = ? AND status = 'confirmed' AND job_stage = 'arrived' AND start_requested = 1`,
    ).run(bk.id).changes) {
      res.status(409).json({ error: 'No start request to refuse.' });
      return;
    }
    const updated = getBooking(db, bk.id)!;
    pushBooking(hub, updated, 'refuse_start', 'customer', 'job:event', { bookingId: bk.id, stage: 'arrived' });
    pushBooking(hub, updated, 'refuse_start', 'customer');
    res.json(updated);
  });

  // Customer confirms completion -> completed. Idempotent: earnings are
  // credited on the first transition only, repeats change nothing.
  router.post('/:id/confirm-complete', (req: AuthedRequest, res) => {
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    // Commit the credit and job count together, before publishing either event.
    db.exec('BEGIN IMMEDIATE');
    let updated: BookingRow;
    let completed: boolean;
    try {
      const done = db.prepare(
        `UPDATE bookings SET job_stage = 'completed', earnings_credited = 1,
           completed_at = COALESCE(completed_at, ?), completed_at_ms = COALESCE(completed_at_ms, ?)
         WHERE id = ? AND status = 'confirmed' AND job_stage = 'completionRequested' AND worker_id IS NOT NULL`,
      ).run(new Date().toISOString(), Date.now(), bk.id);
      completed = done.changes > 0;
      updated = getBooking(db, bk.id)!;
      if (completed) {
        const worker = db.prepare('UPDATE workers SET jobs = jobs + 1 WHERE id = ?').run(updated.worker_id);
        if (!worker.changes) throw new Error('Missing worker');
      }
      db.exec('COMMIT');
    } catch {
      db.exec('ROLLBACK');
      res.status(500).json({ error: 'Could not confirm completion.' });
      return;
    }
    if (!completed) {
      if (updated.status === 'confirmed' && updated.job_stage === 'completed') res.json(updated);
      else res.status(409).json({ error: 'The worker has not asked for completion yet.' });
      return;
    }
    pushBooking(hub, updated, 'confirm_complete', 'customer', 'job:event', {
      bookingId: bk.id,
      stage: 'completed',
    });
    pushBooking(hub, updated, 'confirm_complete', 'customer');
    res.json(updated);
  });

  // Save 1-5 star rating once per completed job
  router.post('/:id/rate', (req: AuthedRequest, res) => {
    const { stars, comment } = req.body as { stars?: number; comment?: string };
    if (!stars || !Number.isInteger(stars) || stars < 1 || stars > 5) {
      res.status(400).json({ error: 'stars must be between 1 and 5' });
      return;
    }
    const bk = ownBooking(req);
    if (!bk || bk.job_stage !== 'completed' || !bk.worker_id) {
      res.status(400).json({ error: 'Only completed jobs can be rated.' });
      return;
    }
    try {
      db.prepare(
        `INSERT INTO ratings (booking_id, customer_id, worker_id, stars, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(bk.id, req.customerId!, bk.worker_id, stars, comment || '', new Date().toISOString());
    } catch {
      res.status(409).json({ error: 'Job already rated.' });
      return;
    }
    const avg = db.prepare('SELECT AVG(stars) AS avg_stars FROM ratings WHERE worker_id = ?').get(bk.worker_id) as {
      avg_stars: number;
    };
    db.prepare('UPDATE workers SET rating = ROUND(?, 1) WHERE id = ?').run(avg.avg_stars, bk.worker_id);
    pushBooking(hub, bk, 'rated', 'customer');
    res.status(201).json({ ok: true, newWorkerRating: Math.round(avg.avg_stars * 10) / 10 });
  });

  // Booking chat: own bookings only, sender is always the customer.
  router.get('/:id/messages', (req: AuthedRequest, res) => {
    if (!ownBooking(req)) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    res.json(db.prepare('SELECT * FROM messages WHERE booking_id = ? ORDER BY id ASC').all(String(req.params.id)));
  });

  router.post('/:id/messages', (req: AuthedRequest, res) => {
    const { sender, text, photoUrl } = req.body as { sender?: string; text?: string; photoUrl?: string };
    if (sender && sender !== 'customer') {
      res.status(403).json({ error: 'Customers can only send messages as themselves.' });
      return;
    }
    const bk = ownBooking(req);
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (!text?.trim() && !photoUrl) {
      res.status(400).json({ error: 'text or photoUrl is required' });
      return;
    }
    if (photoUrl && !isValidPhoto(photoUrl)) {
      res.status(400).json({ error: 'photoUrl must be a JPEG/PNG/WebP data URL under 2.5M characters.' });
      return;
    }
    if (bk.status === 'declined' || bk.status === 'ended' || bk.job_stage === 'completed') {
      res.status(409).json({ error: 'Chat is closed for this booking.' });
      return;
    }
    const cur = db
      .prepare('INSERT INTO messages (booking_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(bk.id, 'customer', text?.trim() || '', photoUrl || '', new Date().toISOString());
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(cur.lastInsertRowid);
    pushBooking(hub, bk, 'message', 'customer', 'chat:message', msg);
    res.status(201).json(msg);
  });

  return router;
}

// Consume one specific countdown once, even if a phone also reports the miss.
// The worker may ask again. Only a new refusal opens another countdown.
function reportMissed(db: DatabaseSync, hub: WsHub, id: string, deadline: number) {
  const updated = db.prepare(
    `UPDATE bookings SET missed_replies = missed_replies + 1,
       status = CASE WHEN missed_replies + 1 >= ? THEN 'ended' ELSE 'timePending' END,
       proposed_by = NULL, deadline_at = NULL, time_attempt = MAX(1, time_attempt)
     WHERE id = ? AND status = 'timePending' AND deadline_at = ? RETURNING *`,
  ).get(MAX_MISSED_REPLIES, id, deadline) as BookingRow | undefined;
  if (updated) pushBooking(hub, updated, 'missed_time', 'customer');
  return updated;
}

export function expireTimeHolds(db: DatabaseSync, hub: WsHub) {
  const due = db.prepare(
    `SELECT id, deadline_at FROM bookings WHERE status = 'timePending' AND mode = 'scheduled'
       AND deadline_at <= ? ORDER BY deadline_at LIMIT 100`,
  ).all(Date.now()) as Array<{ id: string; deadline_at: number }>;
  for (const booking of due) reportMissed(db, hub, booking.id, booking.deadline_at);
}

const WEEKDAYS = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
export function parseClock(t: string): number | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*(AM|PM)\s*$/i.exec(t || '');
  if (!m) return null;
  const h = Number(m[1]), min = Number(m[2]);
  if (h < 1 || h > 12 || min > 59) return null;
  return ((h % 12) + (m[3].toUpperCase() === 'PM' ? 12 : 0)) * 60 + min;
}
/** Scheduled slots: today..+6 days, 6 AM-10 PM, from<to. Urgent: Today/Tomorrow windows. */
export function validateSlot(day: string, from: string, to: string, urgent: boolean): string | null {
  const f = parseClock(from), t = parseClock(to);
  if (f === null || t === null) return 'Slot times must look like "4:00 PM".';
  if (urgent) {
    if (day !== 'Today' && day !== 'Tomorrow' && !/^\w+, \w{3} \d{1,2}$/.test(day)) return 'Unknown urgent day.';
    return null;
  }
  if (f < 6 * 60 || t > 22 * 60 || f >= t) return 'Scheduled slots run 6:00 AM-10:00 PM, start before end.';
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(); d.setDate(d.getDate() + i);
    return `${WEEKDAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;
  });
  if (!days.includes(day)) return 'Scheduled bookings run today and the next 6 days.';
  return null;
}
export function isValidPhoto(v: string): boolean {
  return v.length <= 2_500_000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$/.test(v);
}
