import { Router, type NextFunction, type Response } from 'express';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { requireWorker, signAccessToken, type AuthedRequest } from '../authCore.js';
import { applyWorkerEvent, earningsFor, getBooking, pushBooking } from '../bookingShared.js';
import { WsHub } from '../ws.js';
import { isValidPhoto } from './bookings.js';

const ACCESS_TTL_MS = 15 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type WorkerRow = Record<string, unknown> & {
  id: string;
  status: string;
  verified: number;
  available: number;
  availability: string;
};

/** Public worker profile shape (never includes password_hash). */
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function weeklyAvailability(db: DatabaseSync, workerId: string) {
  const rows = db
    .prepare('SELECT weekday, working, from_time, to_time FROM worker_availability WHERE worker_id = ?')
    .all(workerId) as Array<{ weekday: string; working: number; from_time: string; to_time: string }>;
  if (!rows.length) return undefined;
  const out: Record<string, { working: boolean; from: string; to: string }> = {};
  for (const r of rows) out[r.weekday] = { working: r.working === 1, from: r.from_time, to: r.to_time };
  return out;
}

function publicWorker(row: WorkerRow, db?: DatabaseSync) {
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? null,
    phone: row.phone,
    category: row.category,
    area: row.area,
    latitude: row.latitude,
    longitude: row.longitude,
    rating: row.rating,
    jobs: row.jobs,
    yearsExperience: row.years_experience,
    offerPkr: row.offer_pkr,
    verified: row.verified === 1,
    status: row.status,
    available: row.available === 1,
    online: row.available === 1,
    availabilityStatus: row.availability,
    // Weekly schedule object when the worker saved one (worker app shape).
    availability: db ? weeklyAvailability(db, row.id) : undefined,
    trade: row.category,
    serviceArea: row.area,
    about: row.bio ?? '',
    skills: typeof row.skills === 'string' && row.skills ? row.skills.split(',').map((x) => x.trim()).filter(Boolean) : [],
    monthlyGoalPkr: row.earnings_goal_pkr,
    workingHours: row.working_hours,
    earningsGoalPkr: row.earnings_goal_pkr,
    profilePhoto: row.profile_photo ?? '',
    bio: row.bio ?? '',
  };
}

function getWorker(db: DatabaseSync, id: string): WorkerRow | undefined {
  return db.prepare('SELECT * FROM workers WHERE id = ?').get(id) as WorkerRow | undefined;
}

function issueWorkerSession(db: DatabaseSync, workerId: string) {
  const accessToken = signAccessToken(workerId, 'worker');
  const refreshToken = crypto.randomBytes(32).toString('hex');
  db.prepare(
    'INSERT INTO worker_refresh_tokens (token, worker_id, expires_at, revoked) VALUES (?, ?, ?, 0)',
  ).run(refreshToken, workerId, Date.now() + REFRESH_TTL_MS);
  return { accessToken, refreshToken, expiresAt: Date.now() + ACCESS_TTL_MS };
}

/** Booking work needs an approved (admin-verified) worker; pending workers wait. */
function requireApprovedWorker(db: DatabaseSync) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const worker = getWorker(db, req.workerId!);
    if (!worker) {
      res.status(401).json({ error: 'Worker account not found' });
      return;
    }
    if (worker.status !== 'approved' || worker.verified !== 1) {
      res.status(403).json({
        error: 'Your worker account is not approved yet.',
        status: worker.status,
      });
      return;
    }
    next();
  };
}

const BOOKING_SELECT = `
  SELECT b.*, b.fair_estimate_pkr AS estimate_pkr, c.full_name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
         (SELECT stars FROM ratings r WHERE r.booking_id = b.id) AS rating_stars
  FROM bookings b JOIN customers c ON c.id = b.customer_id`;

export function createWorkerRouter(db: DatabaseSync, hub: WsHub): Router {
  const router = Router();
  const approved = requireApprovedWorker(db);

  // --- Auth ---
  router.post('/auth/login', (req, res) => {
    const { identifier, email, password } = req.body as {
      identifier?: string;
      email?: string;
      password?: string;
    };
    const idValue = (identifier || email || '').trim();
    if (!idValue || !password) {
      res.status(400).json({ kind: 'invalidCredentials' });
      return;
    }
    const row = db
      .prepare(
        'SELECT * FROM workers WHERE (LOWER(email) = ? OR phone = ?) AND password_hash IS NOT NULL',
      )
      .get(idValue.toLowerCase(), idValue) as (WorkerRow & { password_hash: string }) | undefined;
    if (!row || !bcrypt.compareSync(password, row.password_hash)) {
      res.json({ kind: 'invalidCredentials' });
      return;
    }
    if (row.status === 'suspended' || row.status === 'rejected') {
      res.status(403).json({ kind: row.status, status: row.status, worker: publicWorker(row, db) });
      return;
    }
    // Pending workers can sign in and see their status; booking routes stay 403.
    const session = issueWorkerSession(db, row.id);
    res.json({ kind: 'signedIn', session, token: session.accessToken, accessToken: session.accessToken,
      refreshToken: session.refreshToken, expiresAt: session.expiresAt, worker: publicWorker(row, db) });
  });

  router.post('/auth/register', (req, res) => {
    const body = req.body as Record<string, unknown>;
    const name = String(body.name || body.fullName || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();
    const password = String(body.password || '');
    const category = String(body.category || '').trim();
    const area = String(body.area || '').trim();
    if (!name || !email || !phone || !category || password.length < 6) {
      res.status(400).json({
        error: 'name, email, phone, category are required and password must be at least 6 characters.',
      });
      return;
    }
    const existing = db
      .prepare('SELECT id FROM workers WHERE LOWER(email) = ? OR phone = ?')
      .get(email, phone);
    if (existing) {
      res.status(409).json({ error: 'Email or phone number is already registered.' });
      return;
    }
    const id = `worker-${crypto.randomUUID().slice(0, 8)}`;
    db.prepare(
      `INSERT INTO workers (id, name, category, area, latitude, longitude, rating, jobs,
         years_experience, offer_pkr, verified, available, phone, email, password_hash, status,
         availability, working_hours, earnings_goal_pkr, profile_photo, bio, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0, 1, ?, ?, ?, 'pending', 'available', ?, ?, ?, ?, ?)`,
    ).run(
      id,
      name,
      category,
      area || 'Lahore',
      typeof body.latitude === 'number' ? body.latitude : 31.5204,
      typeof body.longitude === 'number' ? body.longitude : 74.3587,
      typeof body.yearsExperience === 'number' ? body.yearsExperience : 0,
      typeof body.offerPkr === 'number' && body.offerPkr > 0 ? body.offerPkr : 1500,
      phone,
      email,
      bcrypt.hashSync(password, 10),
      typeof body.workingHours === 'string' && body.workingHours ? body.workingHours : '9:00 AM - 8:00 PM',
      typeof body.earningsGoalPkr === 'number' ? body.earningsGoalPkr : 0,
      typeof body.profilePhoto === 'string' ? body.profilePhoto : '',
      typeof body.bio === 'string' ? body.bio : '',
      new Date().toISOString(),
    );
    const worker = getWorker(db, id)!;
    const session = issueWorkerSession(db, id);
    res.status(201).json({
      kind: 'registered',
      status: 'pending',
      session, token: session.accessToken, accessToken: session.accessToken,
      refreshToken: session.refreshToken, expiresAt: session.expiresAt,
      worker: publicWorker(worker, db),
    });
  });

  router.post('/auth/renew', (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (!refreshToken) {
      res.json({ kind: 'expired' });
      return;
    }
    const row = db
      .prepare('SELECT * FROM worker_refresh_tokens WHERE token = ?')
      .get(refreshToken) as { worker_id: string; expires_at: number; revoked: number } | undefined;
    if (!row || row.revoked === 1 || row.expires_at < Date.now()) {
      res.json({ kind: 'expired' });
      return;
    }
    const worker = getWorker(db, row.worker_id);
    if (!worker || worker.status === 'suspended' || worker.status === 'rejected') {
      res.json({ kind: 'expired' });
      return;
    }
    db.prepare('UPDATE worker_refresh_tokens SET revoked = 1 WHERE token = ?').run(refreshToken);
    const session = issueWorkerSession(db, row.worker_id);
    res.json({
      kind: 'signedIn',
      session, token: session.accessToken, accessToken: session.accessToken,
      refreshToken: session.refreshToken, expiresAt: session.expiresAt,
      worker: publicWorker(worker, db),
    });
  });

  router.post('/auth/logout', (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (refreshToken) {
      db.prepare('UPDATE worker_refresh_tokens SET revoked = 1 WHERE token = ?').run(refreshToken);
    }
    res.status(204).send();
  });

  // --- Profile & availability ---
  router.get('/profile', requireWorker, (req: AuthedRequest, res) => {
    const worker = getWorker(db, req.workerId!);
    if (!worker) {
      res.status(404).json({ error: 'Worker not found' });
      return;
    }
    res.json(publicWorker(worker, db));
  });

  router.patch('/profile', requireWorker, (req: AuthedRequest, res) => {
    const body = req.body as Record<string, unknown>;
    const sets: string[] = [];
    const values: Array<string | number> = [];
    const text = (key: string, column: string) => {
      if (typeof body[key] === 'string' && (body[key] as string).trim()) {
        sets.push(`${column} = ?`);
        values.push((body[key] as string).trim());
      }
    };
    const num = (key: string, column: string) => {
      if (typeof body[key] === 'number' && Number.isFinite(body[key] as number)) {
        sets.push(`${column} = ?`);
        values.push(body[key] as number);
      }
    };
    text('name', 'name');
    text('area', 'area');
    text('category', 'category');
    text('phone', 'phone');
    text('workingHours', 'working_hours');
    text('bio', 'bio');
    text('about', 'bio');
    text('trade', 'category');
    text('serviceArea', 'area');
    if (Array.isArray(body.skills)) {
      sets.push('skills = ?');
      values.push(body.skills.filter((x) => typeof x === 'string').join(','));
    }
    if (typeof body.profilePhoto === 'string') {
      sets.push('profile_photo = ?');
      values.push(body.profilePhoto);
    }
    num('latitude', 'latitude');
    num('longitude', 'longitude');
    num('yearsExperience', 'years_experience');
    num('offerPkr', 'offer_pkr');
    num('earningsGoalPkr', 'earnings_goal_pkr');
    num('monthlyGoalPkr', 'earnings_goal_pkr');
    num('monthly_goal_pkr', 'earnings_goal_pkr');
    if (typeof body.available === 'boolean') {
      sets.push('available = ?', 'availability = ?');
      values.push(body.available ? 1 : 0, body.available ? 'available' : 'offline');
    }
    if (sets.length) {
      db.prepare(`UPDATE workers SET ${sets.join(', ')} WHERE id = ?`).run(...values, req.workerId!);
    }
    res.json(publicWorker(getWorker(db, req.workerId!)!, db));
  });

  router.patch('/availability', requireWorker, (req: AuthedRequest, res) => {
    const { available, online, availability } = req.body as {
      available?: boolean;
      online?: boolean;
      availability?: string | Record<string, { working?: boolean; from?: string; to?: string }>;
    };
    // Weekly schedule (worker app): { availability: { Monday: {working, from, to}, ... } }
    if (availability && typeof availability === 'object') {
      const stmt = db.prepare(
        `INSERT INTO worker_availability (worker_id, weekday, working, from_time, to_time)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(worker_id, weekday) DO UPDATE SET working = excluded.working,
           from_time = excluded.from_time, to_time = excluded.to_time`,
      );
      for (const day of WEEKDAYS) {
        const entry = availability[day] ?? availability[day.toLowerCase()];
        if (entry && typeof entry === 'object') {
          stmt.run(req.workerId!, day, entry.working === false ? 0 : 1,
            String(entry.from || '9:00 AM'), String(entry.to || '8:00 PM'));
        }
      }
      res.json(publicWorker(getWorker(db, req.workerId!)!, db));
      return;
    }
    let next: string | null = null;
    if (availability === 'available' || availability === 'busy' || availability === 'offline') {
      next = availability;
    } else if (typeof available === 'boolean') {
      next = available ? 'available' : 'offline';
    } else if (typeof online === 'boolean') {
      next = online ? 'available' : 'offline';
    }
    if (!next) {
      res.status(400).json({ error: "Send { available: boolean }, { online: boolean }, { availability: 'available'|'busy'|'offline' } or a weekly availability object" });
      return;
    }
    db.prepare('UPDATE workers SET availability = ?, available = ? WHERE id = ?').run(
      next,
      next === 'available' ? 1 : 0,
      req.workerId!,
    );
    res.json(publicWorker(getWorker(db, req.workerId!)!, db));
  });

  // --- Requests & bookings ---
  // Assigned active bookings + open urgent bookings in my category I have not declined.
  router.get('/requests', requireWorker, approved, (req: AuthedRequest, res) => {
    const worker = getWorker(db, req.workerId!)!;
    const rows = db
      .prepare(
        `${BOOKING_SELECT}
         WHERE (b.worker_id = ? AND b.status IN ('waiting', 'negotiating', 'timePending'))
            OR (b.worker_id IS NULL AND b.mode = 'urgent' AND b.category = ?
                AND b.status IN ('waiting', 'negotiating')
                AND EXISTS (SELECT 1 FROM urgent_notifications n
                            WHERE n.booking_id = b.id AND n.worker_id = ?)
                AND NOT EXISTS (SELECT 1 FROM booking_declines d
                                WHERE d.booking_id = b.id AND d.worker_id = ?))
         ORDER BY b.created_at DESC`,
      )
      .all(req.workerId!, String(worker.category), req.workerId!, req.workerId!);
    res.json(rows);
  });

  router.get('/bookings', requireWorker, approved, (req: AuthedRequest, res) => {
    const rows = db
      .prepare(`${BOOKING_SELECT} WHERE b.worker_id = ? AND b.status = 'confirmed' ORDER BY b.created_at DESC`)
      .all(req.workerId!);
    res.json(rows);
  });

  router.get('/bookings/:id', requireWorker, approved, (req: AuthedRequest, res) => {
    const row = db
      .prepare(`${BOOKING_SELECT} WHERE b.id = ? AND b.worker_id = ?`)
      .get(String(req.params.id), req.workerId!);
    if (!row) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    res.json(row);
  });

  router.post('/bookings/:id/event', requireWorker, approved, (req: AuthedRequest, res) => {
    const result = applyWorkerEvent(db, hub, req.workerId!, String(req.params.id), req.body ?? {});
    res.status(result.status).json(result.body);
  });

  // --- Chat on my bookings (sender is always the worker) ---
  router.get('/bookings/:id/messages', requireWorker, approved, (req: AuthedRequest, res) => {
    const bk = getBooking(db, String(req.params.id));
    if (!bk || bk.worker_id !== req.workerId) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    res.json(
      db.prepare('SELECT * FROM messages WHERE booking_id = ? ORDER BY id ASC').all(String(req.params.id)),
    );
  });

  router.post('/bookings/:id/messages', requireWorker, approved, (req: AuthedRequest, res) => {
    const { sender, text, photoUrl } = req.body as { sender?: string; text?: string; photoUrl?: string };
    if (sender && sender !== 'worker') {
      res.status(403).json({ error: 'Workers can only send messages as themselves.' });
      return;
    }
    const bk = getBooking(db, String(req.params.id));
    if (!bk || bk.worker_id !== req.workerId) {
      res.status(404).json({ error: 'Booking not found' });
      return;
    }
    if (!text?.trim() && !photoUrl) {
      res.status(400).json({ error: 'text or photoUrl is required' });
      return;
    }
    const cur = db
      .prepare('INSERT INTO messages (booking_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(req.params.id), 'worker', text?.trim() || '', photoUrl || '', new Date().toISOString());
    const msg = db.prepare('SELECT * FROM messages WHERE id = ?').get(cur.lastInsertRowid);
    pushBooking(hub, bk, 'message', 'worker', 'chat:message', msg);
    res.status(201).json(msg);
  });

  // --- Earnings ---
  router.get('/earnings', requireWorker, (req: AuthedRequest, res) => {
    res.json(earningsFor(db, req.workerId!));
  });

  router.patch('/earnings/goal', requireWorker, (req: AuthedRequest, res) => {
    const { goalPkr, earningsGoalPkr } = req.body as { goalPkr?: number; earningsGoalPkr?: number };
    const goal = goalPkr ?? earningsGoalPkr;
    if (typeof goal !== 'number' || !Number.isFinite(goal) || goal < 0) {
      res.status(400).json({ error: 'goalPkr must be a non-negative number' });
      return;
    }
    db.prepare('UPDATE workers SET earnings_goal_pkr = ? WHERE id = ?').run(Math.round(goal), req.workerId!);
    res.json(earningsFor(db, req.workerId!));
  });

  // --- Support (own queries, one per category; Admin accept comes in the admin phase) ---
  router.get('/support', requireWorker, (req: AuthedRequest, res) => {
    res.json(
      db
        .prepare('SELECT * FROM worker_support_queries WHERE worker_id = ? ORDER BY created_at DESC')
        .all(req.workerId!),
    );
  });

  router.post('/support', requireWorker, (req: AuthedRequest, res) => {
    const { category, details } = req.body as { category?: string; details?: string };
    if (!category?.trim() || !['Job-related issues','Payment & earnings','Account & profile','Customer-related issues','Safety & security','App & technical issues','Other'].includes(category.trim())) {
      res.status(400).json({ error: 'Unknown support category.' });
      return;
    }
    if ((details?.trim().length || 0) > 500) {
      res.status(400).json({ error: 'details must be 500 characters or fewer.' });
      return;
    }
    const existing = db
      .prepare('SELECT id FROM worker_support_queries WHERE worker_id = ? AND category = ?')
      .get(req.workerId!, category.trim());
    if (existing) {
      res.status(409).json({ error: 'A support query in this category already exists.' });
      return;
    }
    const id = `WSUP-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO worker_support_queries (id, worker_id, category, details, status, workflow_status, booking_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 'open', ?, ?, ?)`,
    ).run(id, req.workerId!, category.trim(), details?.trim() || '',
      typeof req.body?.bookingId === 'string' ? req.body.bookingId : null, ts, ts);
    if (details?.trim()) {
      db.prepare('INSERT INTO worker_support_messages (query_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'worker', details.trim(), '', ts);
    }
    res.status(201).json(db.prepare('SELECT * FROM worker_support_queries WHERE id = ?').get(id));
  });

  router.get('/support/:id/messages', requireWorker, (req: AuthedRequest, res) => {
    const q = db
      .prepare('SELECT id FROM worker_support_queries WHERE id = ? AND worker_id = ?')
      .get(String(req.params.id), req.workerId!);
    if (!q) {
      res.status(404).json({ error: 'Support query not found' });
      return;
    }
    res.json(
      db.prepare('SELECT * FROM worker_support_messages WHERE query_id = ? ORDER BY id ASC').all(String(req.params.id)),
    );
  });

  router.post('/support/:id/messages', requireWorker, (req: AuthedRequest, res) => {
    const { sender, text, photoUrl } = req.body as { sender?: string; text?: string; photoUrl?: string };
    if (sender && sender !== 'worker') {
      res.status(403).json({ error: 'Workers can only send messages as themselves.' });
      return;
    }
    const q = db
      .prepare('SELECT status, workflow_status FROM worker_support_queries WHERE id = ? AND worker_id = ?')
      .get(String(req.params.id), req.workerId!) as { status: string; workflow_status: string } | undefined;
    if (!q) {
      res.status(404).json({ error: 'Support query not found' });
      return;
    }
    if (q.workflow_status === 'resolved' || q.workflow_status === 'closed') {
      res.status(409).json({ error: 'This support conversation is resolved/closed and read-only.' });
      return;
    }
    if (q.status !== 'accepted') {
      res.status(400).json({ error: 'Support chat is not open until Admin accepts the query.' });
      return;
    }
    if (!text?.trim() && !photoUrl) {
      res.status(400).json({ error: 'text or photoUrl is required' });
      return;
    }
    if (photoUrl != null && (typeof photoUrl !== 'string' || (photoUrl && !isValidPhoto(photoUrl)))) {
      res.status(400).json({ error: 'Invalid support photo.' });
      return;
    }
    const cur = db
      .prepare('INSERT INTO worker_support_messages (query_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(req.params.id), 'worker', text?.trim() || '', photoUrl || '', new Date().toISOString());
    db.prepare("UPDATE worker_support_queries SET workflow_status='open', updated_at=? WHERE id=?")
      .run(new Date().toISOString(), String(req.params.id));
    const msg = db.prepare('SELECT * FROM worker_support_messages WHERE id = ?').get(cur.lastInsertRowid);
    hub.pushToWorker(req.workerId!, { type: 'support:message', payload: msg, actor: 'worker' });
    res.status(201).json(msg);
  });

  return router;
}
