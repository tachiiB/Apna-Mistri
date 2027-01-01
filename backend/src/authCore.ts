import jwt from 'jsonwebtoken';
import type { NextFunction, Request, Response } from 'express';

export type Role = 'customer' | 'worker';
export type TokenIdentity = { sub: string; role: Role; expiresAt?: number };

export type AuthedRequest = Request & {
  customerId?: string;
  workerId?: string;
  role?: Role;
};

const MIN_SECRET_LENGTH = 32;
const EXAMPLE_VALUE = 'replace-with-a-random-secret-at-least-32-characters';
// Development-only fallback. Production startup fails without a real JWT_SECRET
// (see assertJwtConfig), so this value can never sign production tokens.
const DEV_FALLBACK_SECRET = 'dev-only-insecure-secret-do-not-use-in-production';
let warnedAboutDevSecret = false;

export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET?.trim();
  if (process.env.NODE_ENV === 'production' &&
      (secret === EXAMPLE_VALUE || secret === DEV_FALLBACK_SECRET)) {
    throw new Error('JWT_SECRET must not use the example or development value in production.');
  }
  if (secret && secret.length >= MIN_SECRET_LENGTH) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      `JWT_SECRET must be set to a random value of at least ${MIN_SECRET_LENGTH} characters ` +
        'when NODE_ENV=production. Refusing to start with a missing or short secret.',
    );
  }
  if (!warnedAboutDevSecret) {
    warnedAboutDevSecret = true;
    console.warn(
      '[auth] WARNING: JWT_SECRET is missing or shorter than ' +
        `${MIN_SECRET_LENGTH} characters; using an insecure development-only secret. ` +
        'Set JWT_SECRET in backend/.env before deploying.',
    );
  }
  return DEV_FALLBACK_SECRET;
}

/** Reject missing, short and known development values before production startup. */
export function assertJwtConfig(): void {
  getJwtSecret();
}

export function signAccessToken(sub: string, role: Role): string {
  return jwt.sign({ sub, role }, getJwtSecret(), { expiresIn: '15m' });
}

/** Verify a token and return its identity, or null. Legacy tokens without a role are customers. */
export function verifyAccessToken(token: string): TokenIdentity | null {
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, getJwtSecret()) as { sub?: string; role?: string; exp?: number };
    if (!decoded.sub) return null;
    const role: Role = decoded.role === 'worker' ? 'worker' : 'customer';
    if (decoded.role && decoded.role !== 'customer' && decoded.role !== 'worker') return null;
    return { sub: decoded.sub, role, expiresAt: decoded.exp === undefined ? undefined : decoded.exp * 1000 };
  } catch {
    return null;
  }
}

function bearerToken(req: Request): string {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : '';
}

function requireRole(role: Role) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    const identity = verifyAccessToken(bearerToken(req));
    if (!identity) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    if (identity.role !== role) {
      res.status(403).json({ error: `This action requires a ${role} account` });
      return;
    }
    req.role = identity.role;
    if (role === 'customer') req.customerId = identity.sub;
    else req.workerId = identity.sub;
    next();
  };
}

/** Customer-only routes. A worker token gets 403, not access. */
export const requireAuth = requireRole('customer');
export const requireCustomer = requireAuth;
/** Worker-only routes. A customer token gets 403, not access. */
export const requireWorker = requireRole('worker');

/** Either signed-in role (customer or worker); identity from JWT only. */
export function requireAny(req: AuthedRequest, res: Response, next: NextFunction) {
  const identity = verifyAccessToken(bearerToken(req));
  if (!identity) { res.status(401).json({ error: 'Authentication required' }); return; }
  req.role = identity.role;
  if (identity.role === 'customer') req.customerId = identity.sub; else req.workerId = identity.sub;
  next();
}
