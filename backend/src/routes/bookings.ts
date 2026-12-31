import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AuthedRequest, requireAuth } from './auth.js';
import { estimateFairPrice } from '../priceModel.js';
import { WsHub } from '../ws.js';
import {
  MAX_MISSED_REPLIES,
  NEW_TIME_LIMIT_MS,
  getBooking,
  notifyUrgentWorkers,
  pushBooking,
  type BookingRow,
} from '../bookingShared.js';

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
        `SELECT b.*, w.name AS worker_name, w.area AS worker_area, w.rating AS worker_rating, w.phone AS worker_phone,
                w.jobs AS worker_jobs, w.years_experience AS worker_years, w.offer_pkr AS worker_base_offer,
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
    const isUrgent = mode === 'urgent';
    if (!workerId && !isUrgent) {
      res.status(400).json({ error: 'workerId is required for a scheduled booking.' });
      return;
    }
    if (workerId) {
      const worker = db
        .prepare('SELECT id, verified, status FROM workers WHERE id = ?')
        .get(workerId) as { id: string; verified: number; status: string } | undefined;
      if (!worker || worker.verified !== 1 || worker.status !== 'approved') {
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
           id, customer_id, worker_id, preferred_worker_id, category, mode, location, latitude, longitude,
           slot_day, slot_from, slot_to, description, status, job_stage, fair_estimate_pkr, idempotency_key, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?)`,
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
    if (!ownBooking(req)) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (!pricePkr || pricePkr <= 0) {
      res.status(400).json({ error: 'Valid pricePkr required' });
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
    if (!ownBooking(req)) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    db.prepare(
      `UPDATE bookings SET status = 'timePending',
           agreed_price_pkr = COALESCE(worker_offer_pkr, customer_offer_pkr) WHERE id = ?`,
    ).run(String(req.params.id));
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
      res.json(reportMissed(db, hub, bk));
      return;
    }
    if (!day || !from || !to) {
      res.status(400).json({ error: 'day, from, to are required' });
      return;
    }
    db.prepare(
      `UPDATE bookings SET proposed_day = ?, proposed_from = ?, proposed_to = ?, proposed_by = 'customer', status = 'timePending', deadline_at = ? WHERE id = ?`,
    ).run(day, from, to, Date.now() + NEW_TIME_LIMIT_MS, String(req.params.id));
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
    if (deadline !== null && deadline > Date.now() + 5000) {
      res.status(409).json({ error: 'The deadline has not run out yet.', deadline_at: deadline });
      return;
    }
    res.json(reportMissed(db, hub, bk));
  });

  // Customer answers "Not yet" to the worker's time: 2-minute countdown to propose another
  router.post('/:id/refuse-time', (req: AuthedRequest, res) => {
    if (!ownBooking(req)) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    db.prepare(`UPDATE bookings SET not_yet_count = not_yet_count + 1, deadline_at = ? WHERE id = ?`).run(
      Date.now() + NEW_TIME_LIMIT_MS,
      String(req.params.id),
    );
    const updated = getBooking(db, String(req.params.id))!;
    pushBooking(hub, updated, 'refuse_time', 'customer');
    res.json(updated);
  });

  // Customer accepts proposed time -> confirmed
  router.post('/:id/accept-time', (req: AuthedRequest, res) => {
    if (!ownBooking(req)) {
      res.status(404).json({ error: 'Booking not found' });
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
    if (!ownBooking(req)) {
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
    db.prepare(`UPDATE bookings SET job_stage = 'inProgress', start_requested = 0, started_at_ms = COALESCE(started_at_ms, ?) WHERE id = ?`).run(Date.now(), bk.id);
    const updated = getBooking(db, bk.id)!;
    pushBooking(hub, updated, 'confirm_start', 'customer', 'job:event', {
      bookingId: bk.id,
      stage: 'inProgress',
    });
    pushBooking(hub, updated, 'confirm_start', 'customer');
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
    const done = db.prepare(
      `UPDATE bookings SET job_stage = 'completed', earnings_credited = 1,
           completed_at = COALESCE(completed_at, ?), completed_at_ms = COALESCE(completed_at_ms, ?)
       WHERE id = ? AND job_stage != 'completed'`,
    ).run(new Date().toISOString(), Date.now(), bk.id);
    if (done.changes > 0 && bk.worker_id) {
      // Job count comes from completions, exactly once (not from ratings).
      db.prepare('UPDATE workers SET jobs = jobs + 1 WHERE id = ?').run(bk.worker_id);
    }
    const updated = getBooking(db, bk.id)!;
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
    if (!stars || stars < 1 || stars > 5) {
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
    const cur = db
      .prepare('INSERT INTO messages (booking_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(bk.id, 'customer', text?.trim() || '', photoUrl || '', new Date().toISOString());
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(cur.lastInsertRowid);
    pushBooking(hub, bk, 'message', 'customer', 'chat:message', msg);
    res.status(201).json(msg);
  });

  return router;
}

function reportMissed(db: DatabaseSync, hub: WsHub, bk: BookingRow): BookingRow {
  const nextMissed = Number(bk.missed_replies || 0) + 1;
  const nextStatus = nextMissed >= MAX_MISSED_REPLIES ? 'ended' : 'timePending';
  db.prepare(`UPDATE bookings SET missed_replies = ?, status = ?, deadline_at = ? WHERE id = ?`).run(
    nextMissed,
    nextStatus,
    nextStatus === 'ended' ? null : Date.now() + NEW_TIME_LIMIT_MS,
    bk.id,
  );
  const updated = getBooking(db, bk.id)!;
  pushBooking(hub, updated, 'missed_time', 'customer');
  return updated;
}
