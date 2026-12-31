import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { requireAny, type AuthedRequest } from '../authCore.js';
import { isExpoPushToken, registerPushToken, removePushToken } from '../pushTokens.js';

/** Authenticated push-token registry for both apps. Identity (role + id)
 *  comes from the JWT only; a client can never register for someone else. */
export function createPushRouter(db: DatabaseSync) {
  const router = Router();
  router.use(requireAny);

  router.post('/token', (req: AuthedRequest, res) => {
    const { token, platform } = req.body ?? {};
    if (!isExpoPushToken(token)) {
      res.status(400).json({ error: 'A valid Expo push token is required' });
      return;
    }
    const plat = ['ios', 'android', 'web'].includes(platform) ? platform : 'unknown';
    registerPushToken(db, req.role!, req.role === 'customer' ? req.customerId! : req.workerId!, token, plat);
    res.status(201).json({ ok: true });
  });

  router.delete('/token', (req: AuthedRequest, res) => {
    const { token } = req.body ?? {};
    if (!isExpoPushToken(token)) {
      res.status(400).json({ error: 'A valid Expo push token is required' });
      return;
    }
    const removed = removePushToken(db, req.role!, req.role === 'customer' ? req.customerId! : req.workerId!, token);
    res.json({ ok: true, removed });
  });

  return router;
}
