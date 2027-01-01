import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AuthedRequest, requireAuth } from './auth.js';
import { WsHub } from '../ws.js';
import { isValidPhoto } from './bookings.js';

export function createSupportRouter(db: DatabaseSync, hub: WsHub): Router {
  const router = Router();
  router.use(requireAuth);

  // List customer support queries
  router.get('/', (req: AuthedRequest, res) => {
    const rows = db
      .prepare('SELECT * FROM support_queries WHERE customer_id = ? ORDER BY created_at DESC')
      .all(req.customerId!);
    res.json(rows);
  });

  // Create support query; refuse duplicate category (BACKEND(support))
  router.post('/', (req: AuthedRequest, res) => {
    const { category, details } = req.body as { category?: string; details?: string };
    if (!category?.trim() || !['Job-related issues','Price & payment','Account & profile','Worker-related issues','Safety & security','App & technical issues','Other'].includes(category.trim())) {
      res.status(400).json({ error: 'Unknown support category.' });
      return;
    }
    if ((details?.trim().length || 0) > 500) {
      res.status(400).json({ error: 'details must be 500 characters or fewer.' });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM support_queries WHERE customer_id = ? AND category = ?')
      .get(req.customerId!, category.trim());
    if (existing) {
      res.status(409).json({ error: 'A support query in this category already exists.' });
      return;
    }

    const id = `SUP-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
    const ts = new Date().toISOString();
    db.prepare(
      `INSERT INTO support_queries (id, customer_id, category, details, status, workflow_status, booking_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'pending', 'open', ?, ?, ?)`,
    ).run(id, req.customerId!, category.trim(), details?.trim() || '',
      typeof req.body?.bookingId === 'string' ? req.body.bookingId : null, ts, ts);
    if (details?.trim()) {
      db.prepare('INSERT INTO support_messages (query_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, 'customer', details.trim(), '', ts);
    }

    const created = db.prepare('SELECT * FROM support_queries WHERE id = ?').get(id);
    res.status(201).json(created);
  });

  // Admin accepts query -> opens chat. That is an Admin action and arrives with
  // the admin phase; a customer token must not be able to fake it.
  router.post('/:id/accept', (_req: AuthedRequest, res) => {
    res.status(403).json({ error: 'Only Admin can accept a support query.' });
  });

  // Support chat messages (BACKEND(support-chat))
  router.get('/:id/messages', (req: AuthedRequest, res) => {
    const q = db
      .prepare('SELECT id FROM support_queries WHERE id = ? AND customer_id = ?')
      .get(String(req.params.id), req.customerId!);
    if (!q) {
      res.status(404).json({ error: 'Support query not found' });
      return;
    }
    const rows = db.prepare('SELECT * FROM support_messages WHERE query_id = ? ORDER BY id ASC').all(String(req.params.id));
    res.json(rows);
  });

  router.post('/:id/messages', (req: AuthedRequest, res) => {
    const { sender, text, photoUrl } = req.body as { sender?: string; text?: string; photoUrl?: string };
    if (sender && sender !== 'customer') {
      res.status(403).json({ error: 'Customers can only send messages as themselves.' });
      return;
    }
    const q = db
      .prepare('SELECT status, workflow_status FROM support_queries WHERE id = ? AND customer_id = ?')
      .get(String(req.params.id), req.customerId!) as { status: string; workflow_status: string } | undefined;
    if (!q) { res.status(404).json({ error: 'Support query not found' }); return; }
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
      .prepare('INSERT INTO support_messages (query_id, sender, text, photo_url, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(String(req.params.id), 'customer', text?.trim() || '', photoUrl || '', new Date().toISOString());

    db.prepare("UPDATE support_queries SET workflow_status='open', updated_at=? WHERE id=?")
      .run(new Date().toISOString(), String(req.params.id));
    const msg = db.prepare('SELECT * FROM support_messages WHERE id = ?').get(cur.lastInsertRowid);
    hub.pushToCustomer(req.customerId!, { type: 'support:message', payload: msg, actor: 'customer' });
    res.status(201).json(msg);
  });

  return router;
}
