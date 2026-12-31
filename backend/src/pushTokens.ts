import { DatabaseSync } from 'node:sqlite';
import type { Role } from './authCore.js';

/** Expo push token registry. One row per device token; the token is unique,
 *  so a device that switches account moves to the new owner (audience
 *  isolation: a token only ever receives its current owner's pushes). */

export const EXPO_TOKEN_RE = /^ExponentPushToken\[[A-Za-z0-9_-]+\]$|^ExpoPushToken\[[A-Za-z0-9_-]+\]$/;
export const STALE_TOKEN_DAYS = 90;

export function isExpoPushToken(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 200 && EXPO_TOKEN_RE.test(v);
}

function staleBefore(days = STALE_TOKEN_DAYS): string {
  return new Date(Date.now() - days * 86400000).toISOString();
}

// Pending workers can access support. Booking authorization stays in booking handlers.
function eligible(db: DatabaseSync, role: Role, id: string): boolean {
  const sql = role === 'customer'
    ? "SELECT 1 FROM customers WHERE id = ? AND status = 'active'"
    : "SELECT 1 FROM workers WHERE id = ? AND account_status = 'active' AND status IN ('approved','pending')";
  return Boolean(db.prepare(sql).get(id));
}

export function registerPushToken(
  db: DatabaseSync, role: Role, userId: string, token: string, platform: string,
): boolean {
  if (!isExpoPushToken(token) || !eligible(db, role, userId)) return false;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO push_tokens (token, role, user_id, platform, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(token) DO UPDATE SET role = excluded.role, user_id = excluded.user_id,
       platform = excluded.platform, last_seen_at = excluded.last_seen_at`,
  ).run(token, role, userId, platform, now, now);
  cleanupStaleTokens(db);
  return true;
}

/** Remove only the caller's own token; another account's token is untouched. */
export function removePushToken(db: DatabaseSync, role: Role, userId: string, token: string): boolean {
  const info = db.prepare('DELETE FROM push_tokens WHERE token = ? AND role = ? AND user_id = ?')
    .run(token, role, userId);
  return Number(info.changes) > 0;
}

export function tokensFor(db: DatabaseSync, role: Role, userId: string): string[] {
  if (!eligible(db, role, userId)) return [];
  return (db.prepare('SELECT token FROM push_tokens WHERE role = ? AND user_id = ? AND last_seen_at >= ? ORDER BY last_seen_at DESC, token')
    .all(role, userId, staleBefore()) as Array<{ token: string }>).map((r) => r.token);
}

/** Drop tokens not seen for STALE_TOKEN_DAYS (app uninstalled / device gone). */
export function cleanupStaleTokens(db: DatabaseSync, days = STALE_TOKEN_DAYS): number {
  const cutoff = staleBefore(days);
  const info = db.prepare('DELETE FROM push_tokens WHERE last_seen_at < ?').run(cutoff);
  return Number(info.changes);
}

/** Remove a token Expo reports as DeviceNotRegistered. */
export function dropToken(db: DatabaseSync, token: string): void {
  db.prepare('DELETE FROM push_tokens WHERE token = ?').run(token);
}
