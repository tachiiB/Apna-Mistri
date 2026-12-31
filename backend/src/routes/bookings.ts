import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AuthedRequest, requireAuth } from './auth.js';
import { estimateFairPrice } from '../priceModel.js';
import { WsHub } from '../ws.js';

const NEW_TIME_LIMIT_MS = 2 * 60 * 1000;
const MAX_MISSED_REPLIES = 3;

export function createBookingsRouter(db: DatabaseSync, hub: WsHub): Router {
  const router = Router();
  router.use(requireAuth);

  // List customer's bookings
  router.get('/', (req: AuthedRequest, res) => {
    const rows = db
      .prepare(
        `SELECT b.*, w.name AS worker_name, w.area AS worker_area, w.rating AS worker_rating, w.phone AS worker_phone,
                w.jobs AS worker_jobs, w.years_experience AS worker_years, w.offer_pkr AS worker_base_offer,
                (SELECT stars FROM ratings r WHERE r.booking_id = b.id) AS rating_stars
         FROM bookings b
         JOIN workers w ON w.id = b.worker_id
         WHERE b.customer_id = ?
         ORDER BY b.created_at DESC`,
      )
      .all(req.customerId!);
    res.json(rows);
  });

  // Create a booking (urgent or scheduled)
  router.post('/', (req: AuthedRequest, res) => {
    const { workerId, category, mode, location, latitude, longitude, slotDay, slotFrom, slotTo, description } = req.body as {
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
    };

    if (!workerId || !category || !location || !slotDay || !slotFrom || !slotTo) {
      res.status(400).json({ error: 'Missing required booking fields.' });
      return;
    }

    const worker = db.prepare('SELECT id, offer_pkr, verified FROM workers WHERE id = ?').get(workerId) as
      | { id: string; offer_pkr: number; verified: number }
      | undefined;
    if (!worker || worker.verified !== 1) {
      res.status(404).json({ error: 'Verified worker not found.' });
      return;
    }

    const id = `bk-${crypto.randomUUID().slice(0, 8)}`;
    const initialStatus = mode === 'urgent' ? 'negotiating' : 'waiting';
    const fair = estimateFairPrice({
      category,
      description: description || category,
      distanceKm: 1.5,
    });
    db.prepare(
      `INSERT INTO bookings (
         id, customer_id, worker_id, category, mode, location, latitude, longitude,
         slot_day, slot_from, slot_to, description, status, job_stage, worker_offer_pkr, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
    ).run(
      id,
      req.customerId!,
      workerId,
      category,
      mode || 'scheduled',
      location,
      latitude ?? 31.512,
      longitude ?? 74.352,
      slotDay,
      slotFrom,
      slotTo,
      description || '',
      initialStatus,
      fair.estimatedPkr,
      new Date().toISOString(),
    );

    const created = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
    hub.pushToUser(req.customerId!, { type: 'booking:created', payload: created, actor: 'customer', event: 'created' });
    res.status(201).json(created);
  });

  // Customer sends price counteroffer (BACKEND(negotiation), BACKEND(price-reply))
  router.post('/:id/counter', (req: AuthedRequest, res) => {
    const { pricePkr } = req.body as { pricePkr?: number };
    const bk = db.prepare('SELECT * FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!) as
      | Record<string, unknown>
      | undefined;
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (!pricePkr || pricePkr <= 0) {
      res.status(400).json({ error: 'Valid pricePkr required' });
      return;
    }

    db.prepare(`UPDATE bookings SET customer_offer_pkr = ?, status = 'negotiating' WHERE id = ?`).run(pricePkr, String(req.params.id));
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer' });
    res.json(updated);
  });

  // Customer accepts the worker's price; the worker sends a time next
  router.post('/:id/accept-offer', (req: AuthedRequest, res) => {
    const bk = db.prepare('SELECT id FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!);
    if (!bk) { res.status(404).json({ error: 'Booking not found' }); return; }
    db.prepare(
      `UPDATE bookings SET status = 'timePending',
           agreed_price_pkr = COALESCE(worker_offer_pkr, customer_offer_pkr) WHERE id = ?`,
    ).run(String(req.params.id));
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer', event: 'accept_offer' });
    res.json(updated);
  });

  // Customer proposes another time within 2-min limit (BACKEND(time-reply), BACKEND(time-limit))
  router.post('/:id/propose-time', (req: AuthedRequest, res) => {
    const { day, from, to, missed } = req.body as { day?: string; from?: string; to?: string; missed?: boolean };
    const bk = db.prepare('SELECT * FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!) as
      | { id: string; missed_replies: number }
      | undefined;
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }

    if (missed) {
      const nextMissed = bk.missed_replies + 1;
      const nextStatus = nextMissed >= MAX_MISSED_REPLIES ? 'ended' : 'timePending';
      db.prepare(`UPDATE bookings SET missed_replies = ?, status = ?, deadline_at = ? WHERE id = ?`).run(
        nextMissed,
        nextStatus,
        Date.now() + NEW_TIME_LIMIT_MS,
        String(req.params.id),
      );
      const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
      hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer' });
      res.json(updated);
      return;
    }

    if (!day || !from || !to) {
      res.status(400).json({ error: 'day, from, to are required' });
      return;
    }
    db.prepare(
      `UPDATE bookings SET proposed_day = ?, proposed_from = ?, proposed_to = ?, status = 'timePending', deadline_at = ? WHERE id = ?`,
    ).run(day, from, to, Date.now() + NEW_TIME_LIMIT_MS, String(req.params.id));
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer' });
    res.json(updated);
  });

  // Customer answers "Not yet" to the worker's time: 2-minute countdown to propose another
  router.post('/:id/refuse-time', (req: AuthedRequest, res) => {
    const bk = db.prepare('SELECT id FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!);
    if (!bk) { res.status(404).json({ error: 'Booking not found' }); return; }
    db.prepare(`UPDATE bookings SET not_yet_count = not_yet_count + 1, deadline_at = ? WHERE id = ?`)
      .run(Date.now() + NEW_TIME_LIMIT_MS, String(req.params.id));
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer', event: 'refuse_time' });
    res.json(updated);
  });

  // Customer accepts proposed time -> confirmed
  router.post('/:id/accept-time', (req: AuthedRequest, res) => {
    const bk = db.prepare('SELECT * FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!) as
      | { id: string; proposed_day: string | null; proposed_from: string | null; proposed_to: string | null; worker_offer_pkr: number }
      | undefined;
    if (!bk) {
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
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer' });
    res.json(updated);
  });

  // Customer ends price talk (BACKEND(request-ended))
  router.post('/:id/end-negotiation', (req: AuthedRequest, res) => {
    db.prepare(`UPDATE bookings SET status = 'ended', deadline_at = NULL WHERE id = ? AND customer_id = ?`).run(
      String(req.params.id),
      req.customerId!,
    );
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'customer' });
    res.json(updated);
  });

  // Worker-side / Simulator Events (interested, declined, price_agreed, departed, arrived, request_start, request_completion, location)
  router.post('/:id/worker-event', (req: AuthedRequest, res) => {
    const { event, pricePkr, day, from, to, latitude, longitude } = req.body as {
      event?: string;
      pricePkr?: number;
      day?: string;
      from?: string;
      to?: string;
      latitude?: number;
      longitude?: number;
    };
    const bk = db.prepare('SELECT * FROM bookings WHERE id = ? AND customer_id = ?').get(String(req.params.id), req.customerId!) as
      | Record<string, unknown>
      | undefined;
    if (!bk) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }

    const id = String(req.params.id);
    if (event === 'interested') {
      db.prepare(`UPDATE bookings SET status = 'negotiating', worker_offer_pkr = COALESCE(?, worker_offer_pkr) WHERE id = ?`).run(pricePkr ?? null, id);
    } else if (event === 'declined') {
      db.prepare(`UPDATE bookings SET status = 'declined' WHERE id = ?`).run(id);
    } else if (event === 'counter_offer') {
      if (!pricePkr || pricePkr <= 0) { res.status(400).json({ error: 'Valid pricePkr required' }); return; }
      db.prepare(`UPDATE bookings SET status = 'negotiating', worker_offer_pkr = ? WHERE id = ?`).run(pricePkr, id);
    } else if (event === 'price_agreed') {
      db.prepare(
        `UPDATE bookings SET status = 'timePending',
             agreed_price_pkr = COALESCE(?, customer_offer_pkr, worker_offer_pkr),
             proposed_day = COALESCE(?, slot_day), proposed_from = COALESCE(?, slot_from),
             proposed_to = COALESCE(?, slot_to), deadline_at = ?
         WHERE id = ?`,
      ).run(pricePkr ?? null, day ?? null, from ?? null, to ?? null, Date.now() + NEW_TIME_LIMIT_MS, id);
    } else if (event === 'send_time') {
      if (!day || !from || !to) { res.status(400).json({ error: 'day, from, to are required' }); return; }
      db.prepare(`UPDATE bookings SET status = 'timePending', proposed_day = ?, proposed_from = ?, proposed_to = ?, deadline_at = NULL WHERE id = ?`)
        .run(day, from, to, id);
    } else if (event === 'accept_time') {
      db.prepare(
        `UPDATE bookings SET status = 'confirmed', job_stage = 'confirmed',
             slot_day = COALESCE(proposed_day, slot_day), slot_from = COALESCE(proposed_from, slot_from),
             slot_to = COALESCE(proposed_to, slot_to), deadline_at = NULL
         WHERE id = ?`,
      ).run(id);
    } else if (event === 'refuse_time') {
      db.prepare(`UPDATE bookings SET status = 'timePending', deadline_at = ? WHERE id = ?`).run(Date.now() + NEW_TIME_LIMIT_MS, id);
    } else if (event === 'departed' || event === 'arrived' || event === 'request_start' || event === 'request_completion') {
      const stageMap: Record<string, string> = {
        departed: 'departed', arrived: 'arrived', request_start: 'arrived', request_completion: 'completionRequested',
      };
      db.prepare('UPDATE bookings SET job_stage = ?, start_requested = ? WHERE id = ?')
        .run(stageMap[event], event === 'request_start' ? 1 : 0, id);
      hub.pushToUser(req.customerId!, {
        type: 'job:event',
        payload: { bookingId: id, event, stage: stageMap[event] },
        actor: 'worker', event,
      });
    } else if (event === 'location' && typeof latitude === 'number' && typeof longitude === 'number') {
      db.prepare('UPDATE bookings SET worker_latitude = ?, worker_longitude = ? WHERE id = ?').run(latitude, longitude, id);
      hub.pushToUser(req.customerId!, {
        type: 'worker:location',
        payload: { bookingId: id, latitude, longitude },
        actor: 'worker', event,
      });
      res.json({ ok: true });
      return;
    } else {
      res.status(400).json({ error: `Unknown worker event: ${event}` });
      return;
    }

    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'booking:update', payload: updated, actor: 'worker', event });
    res.json(updated);
  });

  // Customer confirms job start -> inProgress (BACKEND(job-events))
  router.post('/:id/confirm-start', (req: AuthedRequest, res) => {
    db.prepare(`UPDATE bookings SET job_stage = 'inProgress', start_requested = 0 WHERE id = ? AND customer_id = ?`).run(String(req.params.id), req.customerId!);
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'job:event', payload: { bookingId: String(req.params.id), stage: 'inProgress' }, actor: 'customer', event: 'confirm_start' });
    res.json(updated);
  });

  // Customer confirms job completion -> completed (BACKEND(job-events))
  router.post('/:id/confirm-complete', (req: AuthedRequest, res) => {
    db.prepare(`UPDATE bookings SET job_stage = 'completed' WHERE id = ? AND customer_id = ?`).run(String(req.params.id), req.customerId!);
    const updated = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'job:event', payload: { bookingId: String(req.params.id), stage: 'completed' }, actor: 'customer', event: 'confirm_complete' });
    res.json(updated);
  });

  // Save 1-5 star rating once per completed job (BACKEND(ratings))
  router.post('/:id/rate', (req: AuthedRequest, res) => {
    const { stars, comment } = req.body as { stars?: number; comment?: string };
    if (!stars || stars < 1 || stars > 5) {
      res.status(400).json({ error: 'stars must be between 1 and 5' });
      return;
    }
    const bk = db
      .prepare('SELECT id, worker_id, job_stage FROM bookings WHERE id = ? AND customer_id = ?')
      .get(String(req.params.id), req.customerId!) as { id: string; worker_id: string; job_stage: string } | undefined;
    if (!bk || bk.job_stage !== 'completed') {
      res.status(400).json({ error: 'Only completed jobs can be rated.' });
      return;
    }
    try {
      db.prepare(
        `INSERT INTO ratings (booking_id, customer_id, worker_id, stars, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(String(req.params.id), req.customerId!, bk.worker_id, stars, comment || '', new Date().toISOString());
    } catch {
      res.status(409).json({ error: 'Job already rated.' });
      return;
    }

    const avg = db.prepare('SELECT AVG(stars) AS avg_stars FROM ratings WHERE worker_id = ?').get(bk.worker_id) as { avg_stars: number };
    db.prepare('UPDATE workers SET rating = ROUND(?, 1), jobs = jobs + 1 WHERE id = ?').run(avg.avg_stars, bk.worker_id);
    res.status(201).json({ ok: true, newWorkerRating: Math.round(avg.avg_stars * 10) / 10 });
  });

  // Booking Chat Messages (BACKEND(messages), BACKEND(photos))
  router.get('/:id/messages', (req: AuthedRequest, res) => {
    const rows = db.prepare('SELECT * FROM messages WHERE booking_id = ? ORDER BY id ASC').all(String(req.params.id));
    res.json(rows);
  });

  router.post('/:id/messages', (req: AuthedRequest, res) => {
    const { sender, text, photoUrl } = req.body as { sender?: 'customer' | 'worker'; text?: string; photoUrl?: string };
    if (!text?.trim() && !photoUrl) {
      res.status(400).json({ error: 'text or photoUrl is required' });
      return;
    }
    const now = new Date().toISOString();
    const cur = db
      .prepare('INSERT INTO messages (booking_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(req.params.id), sender || 'customer', text?.trim() || '', photoUrl || '', now);

    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(cur.lastInsertRowid);
    hub.pushToUser(req.customerId!, { type: 'chat:message', payload: msg, actor: sender || 'customer' });
    res.status(201).json(msg);
  });

  return router;
}
