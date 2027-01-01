import { Router, type NextFunction, type Request, type Response } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { scheduleFree } from '../bookingShared.js';
import { WsHub } from '../ws.js';
import { BOOKING_WORKER_FIELDS, isValidPhoto } from './bookings.js';

/**
 * Admin API on the unified backend (same DB customer/worker apps use).
 * Auth: env-configured admin_users, dedicated ADMIN_JWT_SECRET, HttpOnly
 * session cookie + admin_sessions revocation, CSRF double-submit for cookie
 * mutations, login rate limit, origin restriction. Roles: admin (all),
 * manager (operations), support (read-only).
 */
export type AdminRole = 'admin' | 'manager' | 'support';
type AdminReq = Request & { admin?: { id: string; email: string; name: string; role: AdminRole }; adminViaCookie?: boolean };

const COOKIE = 'apna_admin_session';
const CSRF_COOKIE = 'apna_admin_csrf';
let warned = false;
function adminSecret(): string {
  const s = process.env.ADMIN_JWT_SECRET?.trim();
  if (s && s.length >= 32) return s;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('ADMIN_JWT_SECRET must be set (32+ chars) in production.');
  }
  if (!warned) { warned = true; console.warn('[admin] WARNING: ADMIN_JWT_SECRET missing/short; dev-only secret in use.'); }
  return 'dev-only-admin-secret-do-not-use-in-production';
}
export function assertAdminConfig(): void { adminSecret(); }

const now = () => new Date().toISOString();
function err(res: Response, status: number, message: string, code = 'error') {
  res.status(status).json({ error: { code, message } });
}
function page(req: Request) {
  const p = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 10));
  return { p, limit, offset: (p - 1) * limit, search: String(req.query.search || '').slice(0, 100).trim() };
}
function listRes(res: Response, data: unknown[], total: number, p: number, limit: number, extraMeta: object = {}) {
  res.json({ data, meta: { page: p, limit, total, pages: Math.max(1, Math.ceil(total / limit)), ...extraMeta } });
}
function audit(db: DatabaseSync, req: AdminReq, action: string, entityType: string, entityId: string, details = '') {
  db.prepare('INSERT INTO admin_audit_logs (admin_id,admin_email,action,entity_type,entity_id,details,created_at) VALUES (?,?,?,?,?,?,?)')
    .run(req.admin?.id || null, req.admin?.email || null, action, entityType, entityId, details.slice(0, 300), now());
}
function cookies(req: Request): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function createAdminAuthRouter(db: DatabaseSync): Router {
  const router = Router();
  const attempts = new Map<string, { count: number; reset: number }>();

  router.post('/login', (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const key = `${req.ip}:${email}`;
    const rec = attempts.get(key);
    if (rec && rec.reset > Date.now() && rec.count >= 10) return err(res, 429, 'Too many sign-in attempts. Try again later.', 'rate_limited');
    const admin = db.prepare('SELECT * FROM admin_users WHERE LOWER(email) = ?').get(email) as any;
    if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
      attempts.set(key, { count: (rec && rec.reset > Date.now() ? rec.count : 0) + 1, reset: Date.now() + 15 * 60_000 });
      return err(res, 401, 'Invalid email or password.', 'invalid_credentials');
    }
    attempts.delete(key);
    const sid = crypto.randomUUID();
    const exp = Date.now() + 8 * 3600_000;
    db.prepare('INSERT INTO admin_sessions (id,admin_id,expires_at,created_at) VALUES (?,?,?,?)').run(sid, admin.id, exp, now());
    const token = jwt.sign({ sub: admin.id, email: admin.email, role: admin.role, typ: 'admin', sid, ver: admin.session_version }, adminSecret(), { expiresIn: '8h' });
    const csrf = crypto.randomBytes(24).toString('hex');
    const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
    res.setHeader('Set-Cookie', [
      `${COOKIE}=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${8 * 3600}${secure}`,
      `${CSRF_COOKIE}=${csrf}; SameSite=Lax; Path=/; Max-Age=${8 * 3600}${secure}`,
    ]);
    audit(db, { admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role } } as AdminReq, 'admin.login', 'admin', admin.id);
    res.json({ data: { admin: { id: admin.id, name: admin.name, email: admin.email, role: admin.role } } });
  });

  router.post('/logout', (req: AdminReq, res) => {
    const identity = verifyAdmin(db, req);
    if (identity?.sid) db.prepare('UPDATE admin_sessions SET revoked = 1 WHERE id = ?').run(identity.sid);
    res.setHeader('Set-Cookie', [`${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, `${CSRF_COOKIE}=; SameSite=Lax; Path=/; Max-Age=0`]);
    res.json({ data: { ok: true } });
  });

  router.get('/me', (req: AdminReq, res) => {
    const identity = verifyAdmin(db, req);
    if (!identity) return err(res, 401, 'Authentication required.', 'unauthorized');
    res.json({ data: { admin: identity.admin } });
  });
  return router;
}

function verifyAdmin(db: DatabaseSync, req: Request): { admin: { id: string; email: string; name: string; role: AdminRole }; sid?: string; viaCookie: boolean } | null {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const cookieToken = cookies(req)[COOKIE] || '';
  const token = bearer || cookieToken;
  if (!token) return null;
  try {
    const d = jwt.verify(token, adminSecret()) as any;
    if (d.typ !== 'admin' || !d.sub) return null;
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(d.sub) as any;
    if (!admin || admin.session_version !== d.ver) return null;
    if (d.sid) {
      const sess = db.prepare('SELECT revoked, expires_at FROM admin_sessions WHERE id = ?').get(d.sid) as any;
      if (!sess || sess.revoked || sess.expires_at < Date.now()) return null;
    }
    return { admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role }, sid: d.sid, viaCookie: !bearer };
  } catch { return null; }
}

function requireAdmin(db: DatabaseSync, write = false, adminOnly = false) {
  return (req: AdminReq, res: Response, next: NextFunction) => {
    // Restrict CORS/origin for admin routes: browser origins must be same-host or allow-listed.
    const origin = req.headers.origin;
    if (origin) {
      const allowed = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
      let host = ''; try { host = new URL(origin).host; } catch { /* ignore */ }
      if (host !== req.headers.host && !allowed.includes(origin)) return err(res, 403, 'Origin not allowed for admin routes.', 'origin_forbidden');
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') { res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-CSRF-Token'); return res.status(204).end(); }
    const identity = verifyAdmin(db, req);
    if (!identity) return err(res, 401, 'Authentication required.', 'unauthorized');
    req.admin = identity.admin; req.adminViaCookie = identity.viaCookie;
    if (write && identity.admin.role === 'support') return err(res, 403, 'Support role is read-only.', 'forbidden');
    if (adminOnly && identity.admin.role !== 'admin') return err(res, 403, 'Admin role required.', 'forbidden');
    if (write && identity.viaCookie) {
      const csrf = String(req.headers['x-csrf-token'] || '');
      if (!csrf || csrf !== cookies(req)[CSRF_COOKIE]) return err(res, 403, 'CSRF token missing or invalid.', 'csrf');
    }
    next();
  };
}

// ---- row mappers (dashboard contract) ----
const mapCustomer = (r: any) => ({ id: r.id, name: r.full_name, email: r.email, phone: r.phone, area: r.address, city: r.city || 'Lahore', status: r.status || 'active', createdAt: r.created_at });
const mapWorker = (r: any) => ({
  id: r.id, name: r.name, email: r.email, phone: r.phone, trade: r.category, area: r.area, city: 'Lahore',
  skills: r.skills || '', experienceYears: r.years_experience,
  verificationStatus: r.verification_status || (r.status === 'suspended' ? 'approved' : r.status),
  accountStatus: r.account_status || (r.status === 'suspended' ? 'suspended' : 'active'),
  rejectionReason: r.rejection_reason || '', completedJobs: r.jobs, rating: r.rating, createdAt: r.created_at,
});
export function adminBookingStatus(r: any): string {
  if (r.job_stage === 'completed') return 'completed';
  if (r.status === 'declined') return 'declined';
  if (r.status === 'ended') return 'cancelled';
  if (r.status === 'confirmed') return r.job_stage === 'inProgress' || r.job_stage === 'completionRequested' ? 'in_progress' : 'accepted';
  return 'requested';
}
const mapBooking = (r: any) => ({
  id: r.id, customerId: r.customer_id, customerName: r.customer_name, workerId: r.worker_id, workerName: r.worker_name,
  trade: r.category, serviceName: r.category, area: r.location, description: r.description,
  status: adminBookingStatus(r), internalStatus: r.status, jobStage: r.job_stage, mode: r.mode,
  estimateMin: r.fair_estimate_pkr, estimateMax: r.agreed_price_pkr, agreedPricePkr: r.agreed_price_pkr,
  slotDay: r.slot_day, slotFrom: r.slot_from, slotTo: r.slot_to, createdAt: r.created_at,
});
const BOOKING_SELECT = `SELECT b.*, c.full_name AS customer_name, ${BOOKING_WORKER_FIELDS} FROM bookings b
  JOIN customers c ON c.id = b.customer_id LEFT JOIN workers w ON w.id = b.worker_id`;

export function createAdminRouter(db: DatabaseSync, hub: WsHub): Router {
  const router = Router();
  const read = requireAdmin(db);
  const write = requireAdmin(db, true);
  const adminOnly = requireAdmin(db, true, true);
  const count = (sql: string, ...args: any[]) => (db.prepare(sql).get(...args) as any).cnt as number;

  // ---- dashboard / reports (real DB, Lahore TZ for "today") ----
  function metrics() {
    const revenuePaisa = count(`SELECT COALESCE(SUM(agreed_price_pkr),0)*100 AS cnt FROM bookings WHERE job_stage='completed'`);
    return {
      customers: count('SELECT COUNT(*) cnt FROM customers'),
      workers: count('SELECT COUNT(*) cnt FROM workers'),
      pendingWorkers: count("SELECT COUNT(*) cnt FROM workers WHERE verification_status='pending'"),
      approvedWorkers: count("SELECT COUNT(*) cnt FROM workers WHERE verification_status='approved'"),
      suspendedWorkers: count("SELECT COUNT(*) cnt FROM workers WHERE account_status='suspended'"),
      pendingBookings: count("SELECT COUNT(*) cnt FROM bookings WHERE status IN ('waiting','negotiating','timePending')"),
      activeBookings: count("SELECT COUNT(*) cnt FROM bookings WHERE status IN ('waiting','negotiating','timePending','confirmed') AND job_stage != 'completed'"),
      completedBookings: count("SELECT COUNT(*) cnt FROM bookings WHERE job_stage='completed'"),
      openSupportChats: count("SELECT COUNT(*) cnt FROM support_queries WHERE workflow_status='open'") +
        count("SELECT COUNT(*) cnt FROM worker_support_queries WHERE workflow_status='open'"),
      // Completed booking agreed value (not provider-verified revenue).
      revenue: revenuePaisa, grossServiceValue: revenuePaisa,
      complaintsByStatus: Object.fromEntries((db.prepare('SELECT status, COUNT(*) cnt FROM complaints GROUP BY status').all() as any[]).map((r) => [r.status, r.cnt])),
      timezone: 'Asia/Karachi',
    };
  }
  router.get('/dashboard', read, (_req, res) => res.json({ data: metrics() }));
  function reports() {
    const areas = db.prepare(`SELECT location AS label, COUNT(*) value FROM bookings GROUP BY location ORDER BY value DESC LIMIT 10`).all();
    const services = db.prepare(`SELECT category AS label, COUNT(*) value FROM bookings GROUP BY category ORDER BY value DESC LIMIT 10`).all();
    const workers = (db.prepare(`SELECT name, category AS trade, area, rating, jobs FROM workers
      WHERE verification_status='approved' AND account_status='active' ORDER BY rating DESC, jobs DESC LIMIT 10`).all() as any[])
      .map((w) => ({ name: w.name, trade: w.trade, area: w.area, rating: w.rating, completedJobs: w.jobs }));
    const m = metrics();
    return { areas, services, workers, activity: {
      totalBookings: count('SELECT COUNT(*) cnt FROM bookings'), completedBookings: m.completedBookings,
      acceptedBookings: count("SELECT COUNT(*) cnt FROM bookings WHERE status='confirmed'"),
      openComplaints: count("SELECT COUNT(*) cnt FROM complaints WHERE status IN ('open','investigating')"),
      verifiedRevenue: m.revenue, grossServiceValue: m.grossServiceValue } };
  }
  router.get('/reports', read, (_req, res) => res.json({ data: reports() }));
  router.get('/reports.csv', read, (_req, res) => {
    const r = reports();
    const lines = ['section,label,value',
      ...r.areas.map((a: any) => `area,"${String(a.label).replace(/"/g, '""')}",${a.value}`),
      ...r.services.map((a: any) => `service,"${String(a.label).replace(/"/g, '""')}",${a.value}`),
      `activity,totalBookings,${r.activity.totalBookings}`, `activity,completedBookings,${r.activity.completedBookings}`,
      `activity,grossServiceValuePaisa,${r.activity.grossServiceValue}`];
    res.setHeader('Content-Type', 'text/csv'); res.setHeader('Content-Disposition', 'attachment; filename="apna-mistri-admin-report.csv"');
    res.send(lines.join('\n'));
  });
  router.get('/activity', requireAdmin(db, false, true), (req, res) => {
    const { p, limit, offset } = page(req);
    const rows = db.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT ? OFFSET ?').all(limit, offset);
    listRes(res, rows as any[], count('SELECT COUNT(*) cnt FROM admin_audit_logs'), p, limit);
  });

  // ---- customers ----
  router.get('/customers', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const status = String(req.query.status || '');
    const where = ['(full_name LIKE ? OR email LIKE ? OR phone LIKE ? OR id LIKE ?)'];
    const args: any[] = [`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`];
    if (status) { where.push('status = ?'); args.push(status); }
    const total = count(`SELECT COUNT(*) cnt FROM customers WHERE ${where.join(' AND ')}`, ...args);
    const rows = db.prepare(`SELECT * FROM customers WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as any[];
    listRes(res, rows.map(mapCustomer), total, p, limit);
  });
  router.get('/customers/:id', read, (req, res) => {
    const r = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Customer not found.');
    res.json({ data: mapCustomer(r) });
  });
  router.patch('/customers/:id', write, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM customers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Customer not found.');
    const b = req.body || {};
    try {
      db.exec('BEGIN');
      const address = String(b.area ?? r.address).slice(0, 200);
      db.prepare('UPDATE customers SET full_name=?, email=?, phone=?, address=?, has_pin=?, city=?, status=? WHERE id=?').run(
        String(b.name ?? r.full_name).slice(0, 120), String(b.email ?? r.email).slice(0, 254), String(b.phone ?? r.phone).slice(0, 40),
        address, address === r.address ? r.has_pin : 0, String(b.city ?? r.city ?? 'Lahore').slice(0, 120),
        ['active', 'inactive'].includes(b.status) ? b.status : r.status, r.id);
      audit(db, req, 'customer.update', 'customer', r.id);
      db.exec('COMMIT');
    } catch (e: any) { db.exec('ROLLBACK'); return err(res, 409, 'Could not update customer (duplicate email/phone?).'); }
    res.json({ data: mapCustomer(db.prepare('SELECT * FROM customers WHERE id = ?').get(r.id)) });
  });
  router.delete('/customers/:id', write, (req: AdminReq, res) => {
    db.prepare("UPDATE customers SET status='inactive' WHERE id=?").run(String(req.params.id));
    audit(db, req, 'customer.deactivate', 'customer', String(req.params.id));
    res.json({ data: { ok: true } });
  });

  // ---- workers: verification + suspension ----
  router.get('/workers', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const where = ['(name LIKE ? OR category LIKE ? OR area LIKE ? OR id LIKE ?)'];
    const args: any[] = [`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`];
    if (req.query.status) { where.push('verification_status = ?'); args.push(String(req.query.status)); }
    if (req.query.accountStatus) { where.push('account_status = ?'); args.push(String(req.query.accountStatus)); }
    const total = count(`SELECT COUNT(*) cnt FROM workers WHERE ${where.join(' AND ')}`, ...args);
    const rows = db.prepare(`SELECT * FROM workers WHERE ${where.join(' AND ')} ORDER BY created_at DESC, name LIMIT ? OFFSET ?`).all(...args, limit, offset) as any[];
    listRes(res, rows.map(mapWorker), total, p, limit);
  });
  router.get('/workers/:id', read, (req, res) => {
    const r = db.prepare('SELECT * FROM workers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Worker not found.');
    res.json({ data: mapWorker(r) });
  });
  router.patch('/workers/:id/decision', write, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM workers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Worker not found.');
    const { status, reason, identityChecked, tradeChecked } = req.body || {};
    if (!['pending', 'approved', 'rejected'].includes(status)) return err(res, 400, 'status must be pending, approved or rejected.');
    if (status === 'approved' && !(identityChecked && tradeChecked)) return err(res, 400, 'Approval requires identityChecked and tradeChecked.');
    if (status === 'rejected' && !String(reason || '').trim()) return err(res, 400, 'Rejection requires a reason.');
    db.exec('BEGIN');
    try {
      const suspended = r.account_status === 'suspended';
      db.prepare('UPDATE workers SET verification_status=?, rejection_reason=?, verified=?, status=? WHERE id=?').run(
        status, status === 'rejected' ? String(reason).slice(0, 500) : '', status === 'approved' ? 1 : 0,
        suspended ? 'suspended' : status, r.id);
      audit(db, req, `worker.${status}`, 'worker', r.id, status === 'rejected' ? 'reason recorded' : '');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.json({ data: mapWorker(db.prepare('SELECT * FROM workers WHERE id = ?').get(r.id)) });
  });
  router.patch('/workers/:id/account-status', write, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM workers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Worker not found.');
    const status = req.body?.status;
    if (!['active', 'suspended'].includes(status)) return err(res, 400, 'status must be active or suspended.');
    db.exec('BEGIN');
    try {
      if (status === 'suspended') {
        db.prepare("UPDATE workers SET account_status='suspended', status='suspended', available=0, availability='offline' WHERE id=?").run(r.id);
        db.prepare('UPDATE worker_refresh_tokens SET revoked=1 WHERE worker_id=?').run(r.id);
      } else {
        db.prepare('UPDATE workers SET account_status=?, status=?, verified=? WHERE id=?')
          .run('active', r.verification_status || 'pending', r.verification_status === 'approved' ? 1 : 0, r.id);
      }
      audit(db, req, `worker.account.${status}`, 'worker', r.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (status === 'suspended') (hub as any).disconnect?.('worker', r.id);
    res.json({ data: mapWorker(db.prepare('SELECT * FROM workers WHERE id = ?').get(r.id)) });
  });
  router.patch('/workers/:id', write, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM workers WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Worker not found.');
    const b = req.body || {};
    db.prepare('UPDATE workers SET name=?, area=?, category=?, skills=?, years_experience=? WHERE id=?').run(
      String(b.name ?? r.name).slice(0, 120), String(b.area ?? r.area).slice(0, 200), String(b.trade ?? r.category).slice(0, 80),
      String(b.skills ?? r.skills ?? '').slice(0, 500), Number(b.experienceYears ?? r.years_experience) || 0, r.id);
    audit(db, req, 'worker.update', 'worker', r.id);
    res.json({ data: mapWorker(db.prepare('SELECT * FROM workers WHERE id = ?').get(r.id)) });
  });

  // ---- bookings ----
  router.get('/bookings', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const rows = db.prepare(`${BOOKING_SELECT} WHERE (b.id LIKE ? OR c.full_name LIKE ? OR w.name LIKE ? OR b.category LIKE ? OR b.location LIKE ?)
      ORDER BY b.created_at DESC`).all(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`) as any[];
    let mapped = rows.map(mapBooking);
    if (req.query.status) mapped = mapped.filter((b) => b.status === req.query.status);
    listRes(res, mapped.slice(offset, offset + limit), mapped.length, p, limit);
  });
  router.get('/bookings/:id', read, (req, res) => {
    const r = db.prepare(`${BOOKING_SELECT} WHERE b.id = ?`).get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Booking not found.');
    res.json({ data: mapBooking(r) });
  });
  router.patch('/bookings/:id', write, (req: AdminReq, res) => {
    const b = req.body || {};
    let r;
    db.exec('BEGIN IMMEDIATE');
    try {
      r = db.prepare('SELECT * FROM bookings WHERE id = ?').get(String(req.params.id)) as any;
      if (!r) { db.exec('ROLLBACK'); return err(res, 404, 'Booking not found.'); }
      const current = adminBookingStatus(r);
      if (b.workerId !== undefined && b.workerId !== r.worker_id) {
        if (['completed', 'cancelled', 'declined'].includes(current)) { db.exec('ROLLBACK'); return err(res, 409, 'Closed bookings cannot be reassigned.'); }
        if (b.workerId) {
          const w = db.prepare('SELECT * FROM workers WHERE id = ?').get(String(b.workerId)) as any;
          if (!w || w.verification_status !== 'approved' || w.account_status !== 'active') { db.exec('ROLLBACK'); return err(res, 400, 'Assigned worker must be approved and active.'); }
          if (r.mode === 'scheduled' && r.status === 'confirmed' && b.status !== 'cancelled' &&
              !scheduleFree(db, w.id, r.slot_day, r.slot_from, r.slot_to)) {
            db.exec('ROLLBACK');
            return err(res, 409, 'Worker already booked at this time.');
          }
        }
        // A replacement cannot inherit the old worker's GPS or outstanding offer.
        db.prepare(`UPDATE bookings SET worker_id = ?, worker_latitude = NULL, worker_longitude = NULL
                    WHERE id = ?`).run(b.workerId || null, r.id);
        if (r.status === 'negotiating' && r.last_offer_from === 'worker') {
          db.prepare('UPDATE bookings SET worker_offer_pkr = NULL, last_offer_from = NULL WHERE id = ?').run(r.id);
        }
        // Keep an active customer countdown, customer proposal and any agreed price intact.
        if (r.status === 'timePending' && r.proposed_by === 'worker' && r.deadline_at == null) {
          db.prepare(`UPDATE bookings SET proposed_by = NULL, proposed_day = NULL, proposed_from = NULL,
                      proposed_to = NULL WHERE id = ?`).run(r.id);
        }
      }
      if (b.status && b.status !== current) {
        if (b.status === 'cancelled') {
          if (!String(b.cancellationReason || '').trim()) { db.exec('ROLLBACK'); return err(res, 400, 'cancellationReason is required when cancelling.'); }
          if (current === 'completed') { db.exec('ROLLBACK'); return err(res, 409, 'Completed bookings cannot be cancelled.'); }
          db.prepare("UPDATE bookings SET status='ended', cancellation_reason=? WHERE id=?").run(String(b.cancellationReason).slice(0, 500), r.id);
        } else if (b.status === 'declined' && current === 'requested') {
          db.prepare("UPDATE bookings SET status='declined' WHERE id=?").run(r.id);
        } else {
          db.exec('ROLLBACK');
          return err(res, 409, 'Booking lifecycle transitions are owned by customer/worker actions; admin can assign, decline a request, or cancel with a reason.');
        }
      }
      audit(db, req, 'booking.update', 'booking', r.id, String(b.status || 'assign'));
      db.exec('COMMIT');
    } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already */ } throw e; }
    const updated = db.prepare(`${BOOKING_SELECT} WHERE b.id = ?`).get(r.id) as any;
    hub.pushToBookingParties(updated, { type: 'booking:update', payload: updated, actor: 'admin', event: 'admin_update' });
    if (r.worker_id && r.worker_id !== updated.worker_id) {
      // Trigger the previous worker's existing refresh without sharing the new assignment.
      hub.pushToWorker(r.worker_id, { type: 'booking:update', actor: 'admin', event: 'admin_update', payload: { id: r.id } });
    }
    res.json({ data: mapBooking(updated) });
  });

  // ---- services / categories (admin only writes) ----
  router.get('/service-categories', read, (req, res) => {
    const { p, limit, offset } = page(req);
    const rows = db.prepare('SELECT * FROM service_categories ORDER BY name LIMIT ? OFFSET ?').all(limit, offset) as any[];
    listRes(res, rows.map((r) => ({ id: r.id, name: r.name, description: r.description, active: !!r.active })),
      count('SELECT COUNT(*) cnt FROM service_categories'), p, limit);
  });
  router.post('/service-categories', adminOnly, (req: AdminReq, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return err(res, 400, 'name is required.');
    try {
      const info = db.prepare('INSERT INTO service_categories (name,description,active,created_at) VALUES (?,?,1,?)')
        .run(name.slice(0, 100), String(req.body?.description || '').slice(0, 500), now());
      audit(db, req, 'category.create', 'service_category', String(info.lastInsertRowid));
      res.status(201).json({ data: { id: Number(info.lastInsertRowid), name } });
    } catch { return err(res, 409, 'Category already exists.'); }
  });
  router.patch('/service-categories/:id', adminOnly, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM service_categories WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Category not found.');
    db.prepare('UPDATE service_categories SET name=?, description=?, active=? WHERE id=?').run(
      String(req.body?.name ?? r.name).slice(0, 100), String(req.body?.description ?? r.description).slice(0, 500),
      req.body?.active === undefined ? r.active : req.body.active ? 1 : 0, r.id);
    audit(db, req, 'category.update', 'service_category', String(r.id));
    res.json({ data: { id: r.id, ok: true } });
  });
  router.delete('/service-categories/:id', adminOnly, (req: AdminReq, res) => {
    db.prepare('UPDATE service_categories SET active=0 WHERE id=?').run(String(req.params.id));
    audit(db, req, 'category.deactivate', 'service_category', String(req.params.id));
    res.json({ data: { ok: true } });
  });
  const serviceRow = (r: any) => ({ id: r.id, name: r.name, description: r.description, categoryId: r.category_id, categoryName: r.category_name, basePrice: r.base_price_paisa, active: !!r.active });
  router.get('/services', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const where = ['s.name LIKE ?']; const args: any[] = [`%${search}%`];
    if (req.query.active !== undefined) { where.push('s.active = ?'); args.push(req.query.active === 'true' ? 1 : 0); }
    const total = count(`SELECT COUNT(*) cnt FROM services s WHERE ${where.join(' AND ')}`, ...args);
    const rows = db.prepare(`SELECT s.*, c.name AS category_name FROM services s JOIN service_categories c ON c.id=s.category_id
      WHERE ${where.join(' AND ')} ORDER BY s.name LIMIT ? OFFSET ?`).all(...args, limit, offset) as any[];
    listRes(res, rows.map(serviceRow), total, p, limit);
  });
  router.post('/services', adminOnly, (req: AdminReq, res) => {
    const name = String(req.body?.name || '').trim(); const categoryId = Number(req.body?.categoryId);
    if (!name || !categoryId) return err(res, 400, 'name and categoryId are required.');
    const info = db.prepare('INSERT INTO services (category_id,name,description,base_price_paisa,active,created_at) VALUES (?,?,?,?,1,?)')
      .run(categoryId, name.slice(0, 120), String(req.body?.description || '').slice(0, 1000), Math.max(0, Math.round(Number(req.body?.basePrice) || 0)), now());
    audit(db, req, 'service.create', 'service', String(info.lastInsertRowid));
    res.status(201).json({ data: { id: Number(info.lastInsertRowid), name } });
  });
  router.patch('/services/:id', adminOnly, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM services WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Service not found.');
    db.prepare('UPDATE services SET name=?, category_id=?, description=?, base_price_paisa=?, active=? WHERE id=?').run(
      String(req.body?.name ?? r.name).slice(0, 120), Number(req.body?.categoryId ?? r.category_id),
      String(req.body?.description ?? r.description).slice(0, 1000),
      Math.max(0, Math.round(Number(req.body?.basePrice ?? r.base_price_paisa) || 0)),
      req.body?.active === undefined ? r.active : req.body.active ? 1 : 0, r.id);
    audit(db, req, 'service.update', 'service', String(r.id));
    res.json({ data: { id: r.id, ok: true } });
  });
  router.delete('/services/:id', adminOnly, (req: AdminReq, res) => {
    db.prepare('UPDATE services SET active=0 WHERE id=?').run(String(req.params.id));
    audit(db, req, 'service.deactivate', 'service', String(req.params.id));
    res.json({ data: { ok: true } });
  });

  // ---- payments (completed bookings = cash value; admin rows = pending records) ----
  router.get('/payments', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const derived = (db.prepare(`SELECT b.id AS booking_id, c.full_name AS customer_name, b.agreed_price_pkr*100 AS amount, b.completed_at, b.created_at
      FROM bookings b JOIN customers c ON c.id=b.customer_id WHERE b.job_stage='completed' AND b.agreed_price_pkr IS NOT NULL`).all() as any[])
      .map((r) => ({ id: `booking-${r.booking_id}`, bookingId: r.booking_id, customerName: r.customer_name, amount: r.amount, currency: 'PKR', method: 'cash', status: 'succeeded', createdAt: r.completed_at || r.created_at }));
    const stored = (db.prepare(`SELECT p.*, c.full_name AS customer_name FROM admin_payments p
      LEFT JOIN bookings b ON b.id=p.booking_id LEFT JOIN customers c ON c.id=b.customer_id`).all() as any[])
      .map((r) => ({ id: r.id, bookingId: r.booking_id, customerName: r.customer_name, amount: r.amount_paisa, currency: r.currency, method: r.method, status: r.status, createdAt: r.created_at }));
    let all = [...stored, ...derived].filter((x) => !search || JSON.stringify(x).toLowerCase().includes(search.toLowerCase()));
    if (req.query.status) all = all.filter((x) => x.status === req.query.status);
    listRes(res, all.slice(offset, offset + limit), all.length, p, limit);
  });
  router.post('/payments', write, (req: AdminReq, res) => {
    const amount = Math.round(Number(req.body?.amount) || 0);
    if (!req.body?.bookingId || amount <= 0) return err(res, 400, 'bookingId and positive integer amount (paisa) are required.');
    const info = db.prepare('INSERT INTO admin_payments (booking_id,amount_paisa,currency,method,status,created_at) VALUES (?,?,?,?,?,?)')
      .run(String(req.body.bookingId), amount, String(req.body.currency || 'PKR').slice(0, 8), String(req.body.method || '').slice(0, 40), 'pending', now());
    audit(db, req, 'payment.create', 'payment', String(info.lastInsertRowid));
    res.status(201).json({ data: { id: Number(info.lastInsertRowid), status: 'pending' } });
  });

  // ---- complaints / reviews / notifications ----
  router.get('/complaints', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const rows = db.prepare(`SELECT cp.*, c.full_name AS customer_name, w.name AS worker_name, b.category AS trade, b.location AS area
      FROM complaints cp LEFT JOIN customers c ON c.id=cp.customer_id LEFT JOIN workers w ON w.id=cp.worker_id
      LEFT JOIN bookings b ON b.id=cp.booking_id WHERE cp.description LIKE ? ORDER BY cp.created_at DESC`).all(`%${search}%`) as any[];
    let mapped = rows.map((r) => ({ id: r.id, bookingId: r.booking_id, customerName: r.customer_name, workerName: r.worker_name, trade: r.trade, area: r.area, description: r.description, status: r.status, outcome: r.outcome, resolutionNote: r.resolution_note, createdAt: r.created_at }));
    if (req.query.status) mapped = mapped.filter((x) => x.status === req.query.status);
    listRes(res, mapped.slice(offset, offset + limit), mapped.length, p, limit);
  });
  router.patch('/complaints/:id', write, (req: AdminReq, res) => {
    const r = db.prepare('SELECT * FROM complaints WHERE id = ?').get(String(req.params.id)) as any;
    if (!r) return err(res, 404, 'Complaint not found.');
    const { status, outcome, resolutionNote } = req.body || {};
    if (status === 'resolved' || status === 'dismissed') {
      if (!['upheld', 'not_upheld'].includes(outcome) || !String(resolutionNote || '').trim())
        return err(res, 400, 'Resolution requires outcome and resolutionNote.');
    }
    db.prepare('UPDATE complaints SET status=?, outcome=?, resolution_note=? WHERE id=?').run(
      ['open', 'investigating', 'resolved', 'dismissed'].includes(status) ? status : r.status,
      outcome ?? r.outcome, String(resolutionNote ?? r.resolution_note ?? '').slice(0, 1000), r.id);
    audit(db, req, 'complaint.update', 'complaint', r.id, String(status || ''));
    res.json({ data: { id: r.id, ok: true } });
  });
  router.get('/reviews', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const rows = db.prepare(`SELECT r.*, c.full_name AS customer_name, w.name AS worker_name FROM ratings r
      JOIN customers c ON c.id=r.customer_id JOIN workers w ON w.id=r.worker_id
      WHERE (c.full_name LIKE ? OR w.name LIKE ? OR r.comment LIKE ?) ORDER BY r.created_at DESC`)
      .all(`%${search}%`, `%${search}%`, `%${search}%`) as any[];
    let mapped = rows.map((r) => ({ id: r.id, bookingId: r.booking_id, customerName: r.customer_name, workerName: r.worker_name, rating: r.stars, body: r.comment, moderationStatus: r.moderation_status || 'visible', createdAt: r.created_at }));
    if (req.query.status) mapped = mapped.filter((x) => x.moderationStatus === req.query.status);
    listRes(res, mapped.slice(offset, offset + limit), mapped.length, p, limit);
  });
  router.patch('/reviews/:id/moderation', write, (req: AdminReq, res) => {
    const { status, note } = req.body || {};
    if (!['visible', 'hidden'].includes(status)) return err(res, 400, 'status must be visible or hidden.');
    if (status === 'hidden' && !String(note || '').trim()) return err(res, 400, 'Hiding a review requires a note.');
    db.prepare('UPDATE ratings SET moderation_status=?, moderation_note=? WHERE id=?').run(status, String(note || '').slice(0, 500), String(req.params.id));
    audit(db, req, `review.${status}`, 'review', String(req.params.id));
    res.json({ data: { id: Number(String(req.params.id)), moderationStatus: status } });
  });
  router.get('/notifications', read, (req, res) => {
    const { p, limit, offset, search } = page(req);
    const where = ['(title LIKE ? OR body LIKE ? OR recipient_id LIKE ?)']; const args: any[] = [`%${search}%`, `%${search}%`, `%${search}%`];
    if (req.query.status) { where.push('status = ?'); args.push(String(req.query.status)); }
    const total = count(`SELECT COUNT(*) cnt FROM admin_notifications WHERE ${where.join(' AND ')}`, ...args);
    const rows = db.prepare(`SELECT * FROM admin_notifications WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset) as any[];
    listRes(res, rows.map((r) => ({ id: r.id, recipientType: r.recipient_type, recipientId: r.recipient_id, title: r.title, body: r.body, status: r.status, createdAt: r.created_at })), total, p, limit);
  });
  router.post('/notifications', write, (req: AdminReq, res) => {
    const { recipientType, recipientId, title, body } = req.body || {};
    if (!['customer', 'worker', 'admin'].includes(recipientType) || !recipientId || !String(title || '').trim() || !String(body || '').trim())
      return err(res, 400, 'recipientType, recipientId, title and body are required.');
    const info = db.prepare('INSERT INTO admin_notifications (recipient_type,recipient_id,title,body,status,created_at) VALUES (?,?,?,?,?,?)')
      .run(recipientType, String(recipientId).slice(0, 80), String(title).slice(0, 120), String(body).slice(0, 1000), 'queued', now());
    const payload = { id: Number(info.lastInsertRowid), title: String(title), body: String(body) };
    if (recipientType === 'customer') hub.pushToCustomer(String(recipientId), { type: 'notification', payload, actor: 'admin' });
    if (recipientType === 'worker') hub.pushToWorker(String(recipientId), { type: 'notification', payload, actor: 'admin' });
    audit(db, req, 'notification.queue', 'notification', String(info.lastInsertRowid), recipientType);
    res.status(201).json({ data: { id: Number(info.lastInsertRowid), status: 'queued' } });
  });
  router.patch('/notifications/:id', write, (req: AdminReq, res) => {
    if (req.body?.status !== 'read') return err(res, 400, 'Only status=read is supported.');
    db.prepare("UPDATE admin_notifications SET status='read' WHERE id=?").run(String(req.params.id));
    res.json({ data: { id: Number(String(req.params.id)), status: 'read' } });
  });

  // ---- support inbox (audience-isolated; identity = audience + ticket id) ----
  const supportTables = (audience: string) => audience === 'worker'
    ? { q: 'worker_support_queries', m: 'worker_support_messages', participant: 'worker_id', join: 'workers', nameCol: 'name' }
    : { q: 'support_queries', m: 'support_messages', participant: 'customer_id', join: 'customers', nameCol: 'full_name' };
  function findConversation(id: string) {
    for (const audience of ['customer', 'worker'] as const) {
      const t = supportTables(audience);
      const row = db.prepare(`SELECT q.*, p.${t.nameCol} AS participant_name FROM ${t.q} q JOIN ${t.join} p ON p.id = q.${t.participant} WHERE q.id = ?`).get(id) as any;
      if (row) return { audience, t, row };
    }
    return null;
  }
  const convSummary = (audience: string, r: any) => ({
    id: r.id, audience, customerId: audience === 'customer' ? r.customer_id : undefined,
    workerId: audience === 'worker' ? r.worker_id : undefined,
    customerName: audience === 'customer' ? r.participant_name : undefined,
    workerName: audience === 'worker' ? r.participant_name : undefined,
    subject: r.category, status: r.workflow_status || 'open', bookingId: r.booking_id || null,
    lastMessage: r.last_message || r.details || '', lastMessageAt: r.last_message_at || r.updated_at || r.created_at,
    updatedAt: r.updated_at || r.created_at, unreadCount: r.unread_count || 0, createdAt: r.created_at,
  });
  router.get('/support/conversations', read, (req, res) => {
    const audience = String(req.query.audience || '');
    if (!['customer', 'worker'].includes(audience)) return err(res, 400, 'audience (customer|worker) is required.');
    const { p, limit, offset, search } = page(req);
    const t = supportTables(audience);
    const status = String(req.query.status || 'all');
    const rows = db.prepare(`SELECT q.*, p.${t.nameCol} AS participant_name,
        (SELECT text FROM ${t.m} WHERE query_id=q.id ORDER BY id DESC LIMIT 1) AS last_message,
        (SELECT created_at FROM ${t.m} WHERE query_id=q.id ORDER BY id DESC LIMIT 1) AS last_message_at,
        (SELECT COUNT(*) FROM ${t.m} WHERE query_id=q.id AND sender != 'admin' AND read_at IS NULL) AS unread_count
      FROM ${t.q} q JOIN ${t.join} p ON p.id = q.${t.participant}
      WHERE (p.${t.nameCol} LIKE ? OR q.id LIKE ? OR q.category LIKE ? OR q.details LIKE ?)
      ORDER BY COALESCE(q.updated_at, q.created_at) DESC`).all(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`) as any[];
    const counts = { open: 0, waiting: 0, resolved: 0, closed: 0 } as Record<string, number>;
    for (const r of rows) counts[r.workflow_status || 'open'] = (counts[r.workflow_status || 'open'] || 0) + 1;
    const filtered = status === 'all' ? rows : rows.filter((r) => (r.workflow_status || 'open') === status);
    listRes(res, filtered.slice(offset, offset + limit).map((r) => convSummary(audience, r)), filtered.length, p, limit, { counts });
  });
  router.get('/support/conversations/:id', read, (req, res) => {
    const found = findConversation(String(req.params.id));
    if (!found) return err(res, 404, 'Conversation not found.');
    const { audience, t, row } = found;
    const after = req.query.after;
    if (after !== undefined && (typeof after !== 'string' || !/^\d+$/.test(after) || !Number.isSafeInteger(Number(after)))) {
      return err(res, 400, 'Invalid message cursor.');
    }
    // Bound photo-heavy catch-up reads. A normal open still returns the full thread.
    const batch = 8;
    const rows = after === undefined
      ? db.prepare(`SELECT * FROM ${t.m} WHERE query_id = ? ORDER BY id ASC`).all(row.id)
      : db.prepare(`SELECT * FROM ${t.m} WHERE query_id = ? AND id > ? ORDER BY id ASC LIMIT ?`).all(row.id, Number(after), batch + 1);
    const more = after !== undefined && rows.length > batch;
    if (more) rows.pop();
    const messages = rows.map((m: any) => ({ id: m.id, conversationId: row.id, senderType: m.sender, senderId: m.sender === 'admin' ? 'admin' : row[t.participant],
        senderName: m.sender === 'admin' ? 'Admin' : row.participant_name, body: m.text,
        photoUrl: m.photo_url && isValidPhoto(m.photo_url) ? m.photo_url : undefined,
        readAt: m.read_at, createdAt: m.created_at }));
    if (after !== undefined) {
      return res.json({ data: { id: row.id, audience, status: row.workflow_status || 'open', messages, more } });
    }
    let booking: any = null;
    if (row.booking_id) booking = db.prepare('SELECT status, location FROM bookings WHERE id = ?').get(row.booking_id);
    res.json({ data: { ...convSummary(audience, row), bookingStatus: booking ? adminBookingStatus({ ...booking, job_stage: booking.job_stage }) : undefined,
      bookingArea: booking?.location, messages } });
  });
  router.post('/support/conversations/:id/read', write, (req, res) => {
    const found = findConversation(String(req.params.id));
    if (!found) return err(res, 404, 'Conversation not found.');
    // A reply may arrive between rendering a batch and acknowledging it.
    const through = req.body?.through === undefined ? Number.MAX_SAFE_INTEGER : req.body.through;
    if (!Number.isSafeInteger(through) || through < 0) return err(res, 400, 'Invalid read cursor.');
    db.prepare(`UPDATE ${found.t.m} SET read_at = ? WHERE query_id = ? AND id <= ? AND sender != 'admin' AND read_at IS NULL`)
      .run(now(), found.row.id, through);
    res.json({ data: { ok: true } });
  });
  function deliverSupport(audience: string, row: any, msgRow: any, wasPending: boolean) {
    const payload = { ...msgRow, query_id: row.id, audience };
    if (wasPending) {
      const ev = { type: 'support:accepted', payload: { id: row.id, audience }, actor: 'admin' };
      if (audience === 'customer') hub.pushToCustomer(row.customer_id, ev); else hub.pushToWorker(row.worker_id, ev);
    }
    const ev = { type: 'support:message', payload, actor: 'admin' };
    if (audience === 'customer') hub.pushToCustomer(row.customer_id, ev); else hub.pushToWorker(row.worker_id, ev);
  }
  router.post('/support/conversations/:id/accept', write, (req: AdminReq, res) => {
    const found = findConversation(String(req.params.id));
    if (!found) return err(res, 404, 'Conversation not found.');
    const { audience, t, row } = found;
    if (['resolved', 'closed'].includes(row.workflow_status)) return err(res, 409, 'Conversation is resolved/closed; reopen it first.');
    const wasPending = row.status !== 'accepted';
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE ${t.q} SET status='accepted', workflow_status='open', updated_at=? WHERE id=?`).run(now(), row.id);
      audit(db, req, 'support.accept', 'support', row.id, audience);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    if (wasPending) {
      const ev = { type: 'support:accepted', payload: { id: row.id, audience }, actor: 'admin' };
      if (audience === 'customer') hub.pushToCustomer(row.customer_id, ev); else hub.pushToWorker(row.worker_id, ev);
    }
    res.json({ data: { id: row.id, status: 'open', accepted: true } });
  });
  router.post('/support/conversations/:id/messages', write, (req: AdminReq, res) => {
    const found = findConversation(String(req.params.id));
    if (!found) return err(res, 404, 'Conversation not found.');
    const { audience, t, row } = found;
    const body = String(req.body?.body || '').trim();
    if (!body || body.length > 5000) return err(res, 400, 'body must be 1-5000 characters.');
    if (['resolved', 'closed'].includes(row.workflow_status)) return err(res, 409, 'Conversation is resolved/closed; reopen it to reply.');
    const wasPending = row.status !== 'accepted';
    let msgRow: any;
    db.exec('BEGIN');
    try {
      const info = db.prepare(`INSERT INTO ${t.m} (query_id,sender,text,photo_url,created_at) VALUES (?,'admin',?,'',?)`).run(row.id, body, now());
      db.prepare(`UPDATE ${t.q} SET status='accepted', workflow_status='waiting', updated_at=? WHERE id=?`).run(now(), row.id);
      audit(db, req, 'support.reply', 'support', row.id, audience);
      msgRow = db.prepare(`SELECT * FROM ${t.m} WHERE id = ?`).get(info.lastInsertRowid);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    deliverSupport(audience, row, msgRow, wasPending);
    res.status(201).json({ data: { id: msgRow.id, conversationId: row.id, senderType: 'admin', body, status: 'waiting', createdAt: msgRow.created_at } });
  });
  router.patch('/support/conversations/:id', write, (req: AdminReq, res) => {
    const found = findConversation(String(req.params.id));
    if (!found) return err(res, 404, 'Conversation not found.');
    const { audience, t, row } = found;
    const status = req.body?.status;
    if (!['open', 'waiting', 'resolved', 'closed'].includes(status)) return err(res, 400, 'status must be open, waiting, resolved or closed.');
    const wasPending = row.status !== 'accepted';
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE ${t.q} SET workflow_status=?, status=?, updated_at=? WHERE id=?`)
        .run(status, status === 'open' || status === 'waiting' ? 'accepted' : row.status, now(), row.id);
      audit(db, req, `support.${status}`, 'support', row.id, audience);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const accepted = wasPending && (status === 'open' || status === 'waiting');
    if (accepted || status !== row.workflow_status) {
      const ev = { type: accepted ? 'support:accepted' : 'support:status',
        payload: { id: row.id, audience, status }, actor: 'admin' };
      if (audience === 'customer') hub.pushToCustomer(row.customer_id, ev); else hub.pushToWorker(row.worker_id, ev);
    }
    res.json({ data: { id: row.id, status } });
  });

  // ---- settings ----
  router.get('/settings', read, (req: AdminReq, res) => res.json({ data: { admin: req.admin } }));
  router.patch('/settings', adminOnly, (req: AdminReq, res) => {
    const name = String(req.body?.name || req.admin!.name).slice(0, 120);
    const email = String(req.body?.email || req.admin!.email).trim().toLowerCase();
    try {
      db.prepare('UPDATE admin_users SET name=?, email=?, updated_at=? WHERE id=?').run(name, email, now(), req.admin!.id);
    } catch { return err(res, 409, 'Email already in use.'); }
    audit(db, req, 'admin.settings.update', 'admin', req.admin!.id);
    res.json({ data: { admin: { ...req.admin, name, email } } });
  });
  router.patch('/settings/password', adminOnly, (req: AdminReq, res) => {
    const admin = db.prepare('SELECT * FROM admin_users WHERE id = ?').get(req.admin!.id) as any;
    if (!bcrypt.compareSync(String(req.body?.currentPassword || ''), admin.password_hash))
      return err(res, 400, 'Current password is incorrect.');
    const nextPw = String(req.body?.newPassword || '');
    if (nextPw.length < 12) return err(res, 400, 'New password must be at least 12 characters.');
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE admin_users SET password_hash=?, session_version=session_version+1, updated_at=? WHERE id=?')
        .run(bcrypt.hashSync(nextPw, 10), now(), admin.id);
      db.prepare('UPDATE admin_sessions SET revoked=1 WHERE admin_id=?').run(admin.id);
      audit(db, req, 'admin.password.change', 'admin', admin.id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    res.setHeader('Set-Cookie', [`${COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`, `${CSRF_COOKIE}=; SameSite=Lax; Path=/; Max-Age=0`]);
    res.json({ data: { ok: true } });
  });

  return router;
}
