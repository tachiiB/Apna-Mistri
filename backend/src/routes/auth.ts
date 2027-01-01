import { Router } from 'express';
import { validCoordinates } from '../bookingShared.js';
import { DatabaseSync } from 'node:sqlite';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { requireAuth, signAccessToken, type AuthedRequest } from '../authCore.js';

export { requireAuth, type AuthedRequest };

const ACCESS_TTL_MS = 15 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function issueSession(db: DatabaseSync, customerId: string) {
  const expiresAt = Date.now() + ACCESS_TTL_MS;
  const accessToken = signAccessToken(customerId, 'customer');
  const refreshToken = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO refresh_tokens (token, customer_id, expires_at, revoked) VALUES (?, ?, ?, 0)').run(
    refreshToken,
    customerId,
    Date.now() + REFRESH_TTL_MS,
  );
  return { accessToken, refreshToken, expiresAt };
}

export function createAuthRouter(db: DatabaseSync): Router {
  const router = Router();

  // Matches AuthApi.login(identifier, password)
  router.post('/login', (req, res) => {
    const { identifier, password } = req.body as { identifier?: string; password?: string };
    if (!identifier || !password) {
      res.status(400).json({ kind: 'invalidCredentials' });
      return;
    }
    const clean = identifier.trim().toLowerCase();
    const row = db
      .prepare('SELECT id, password_hash FROM customers WHERE LOWER(email) = ? OR phone = ?')
      .get(clean, identifier.trim()) as { id: string; password_hash: string } | undefined;

    if (!row || !bcrypt.compareSync(password, row.password_hash)) {
      res.json({ kind: 'invalidCredentials' });
      return;
    }
    const session = issueSession(db, row.id);
    res.json({ kind: 'signedIn', session });
  });

  // Matches AuthApi.renew(refreshToken)
  router.post('/renew', (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (!refreshToken) {
      res.json({ kind: 'expired' });
      return;
    }
    const row = db
      .prepare('SELECT token, customer_id, expires_at, revoked FROM refresh_tokens WHERE token = ?')
      .get(refreshToken) as { token: string; customer_id: string; expires_at: number; revoked: number } | undefined;

    if (!row || row.revoked === 1 || row.expires_at < Date.now()) {
      res.json({ kind: 'expired' });
      return;
    }
    db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token = ?').run(refreshToken);
    const session = issueSession(db, row.customer_id);
    res.json({ kind: 'signedIn', session });
  });

  // Matches AuthApi.logout(refreshToken)
  router.post('/logout', (req, res) => {
    const { refreshToken } = req.body as { refreshToken?: string };
    if (refreshToken) {
      db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE token = ?').run(refreshToken);
    }
    res.status(204).send();
  });

  // Matches registration-web form (BACKEND(registration-portal))
  router.post('/register', (req, res) => {
    const { fullName, phone, address, email, password, profilePhoto } = req.body as {
      fullName?: string;
      phone?: string;
      address?: string;
      email?: string;
      password?: string;
      profilePhoto?: string;
    };

    if (!fullName?.trim() || !phone?.trim() || !address?.trim() || !email?.trim() || !password || password.length < 6) {
      res.status(400).json({ error: 'All fields are required and password must be at least 6 characters.' });
      return;
    }
    if (profilePhoto && profilePhoto.length > 2_000_000) {
      res.status(413).json({ error: 'Profile photo exceeds 2 MB limit.' });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM customers WHERE LOWER(email) = ? OR phone = ?')
      .get(email.trim().toLowerCase(), phone.trim());
    if (existing) {
      res.status(409).json({ error: 'Email or phone number is already registered.' });
      return;
    }

    const id = `cust-${crypto.randomUUID().slice(0, 8)}`;
    const hash = bcrypt.hashSync(password, 10);
    db.prepare(
      `INSERT INTO customers (id, full_name, email, phone, address, password_hash, profile_photo, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, fullName.trim(), email.trim().toLowerCase(), phone.trim(), address.trim(), hash, profilePhoto || '', new Date().toISOString());

    res.status(201).json({ ok: true, customerId: id });
  });

  // Customer Profile Read & Update (BACKEND(sample-data))
  router.get('/profile', requireAuth, (req: AuthedRequest, res) => {
    const row = db
      .prepare('SELECT id, full_name, email, phone, address, latitude, longitude, has_pin, profile_photo, language_pref FROM customers WHERE id = ?')
      .get(req.customerId!);
    if (!row) {
      res.status(404).json({ error: 'Customer not found' });
      return;
    }
    res.json(row);
  });

  router.patch('/profile', requireAuth, (req: AuthedRequest, res) => {
    const { fullName, address, latitude, longitude, languagePref } = req.body as {
      fullName?: string;
      address?: string;
      latitude?: number;
      longitude?: number;
      languagePref?: string;
    };
    const hasPin = latitude !== undefined || longitude !== undefined;
    if (hasPin && !validCoordinates(latitude, longitude)) {
      res.status(400).json({ error: 'Valid latitude and longitude are required' });
      return;
    }
    if (fullName?.trim()) {
      db.prepare('UPDATE customers SET full_name = ? WHERE id = ?').run(fullName.trim(), req.customerId!);
    }
    if (hasPin) {
      db.prepare('UPDATE customers SET address = COALESCE(?, address), latitude = ?, longitude = ?, has_pin = 1 WHERE id = ?')
        .run(address?.trim() || null, latitude!, longitude!, req.customerId!);
    } else if (address?.trim()) {
      db.prepare('UPDATE customers SET address = ?, has_pin = 0 WHERE id = ? AND address <> ?')
        .run(address.trim(), req.customerId!, address.trim());
    }
    if (languagePref === 'en' || languagePref === 'ur') {
      db.prepare('UPDATE customers SET language_pref = ? WHERE id = ?').run(languagePref, req.customerId!);
    }
    const updated = db
      .prepare('SELECT id, full_name, email, phone, address, latitude, longitude, has_pin, language_pref FROM customers WHERE id = ?')
      .get(req.customerId!);
    res.json(updated);
  });

  return router;
}
