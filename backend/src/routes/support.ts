import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import { AuthedRequest, requireAuth } from './auth.js';
import { WsHub } from '../ws.js';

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
    if (!category?.trim()) {
      res.status(400).json({ error: 'category is required' });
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
    db.prepare(
      'INSERT INTO support_queries (id, customer_id, category, details, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, req.customerId!, category.trim(), details?.trim() || '', 'pending', new Date().toISOString());

    const created = db.prepare('SELECT * FROM support_queries WHERE id = ?').get(id);
    res.status(201).json(created);
  });

  // Admin accepts query -> opens chat (BACKEND(support-accept))
  router.post('/:id/accept', (req: AuthedRequest, res) => {
    db.prepare(`UPDATE support_queries SET status = 'accepted' WHERE id = ? AND customer_id = ?`).run(
      String(req.params.id),
      req.customerId!,
    );
    const updated = db.prepare('SELECT * FROM support_queries WHERE id = ?').get(String(req.params.id));
    hub.pushToUser(req.customerId!, { type: 'support:accepted', payload: updated, actor: 'admin', event: 'accepted' });
    res.json(updated);
  });

  // Support chat messages (BACKEND(support-chat))
  router.get('/:id/messages', (req: AuthedRequest, res) => {
    const rows = db.prepare('SELECT * FROM support_messages WHERE query_id = ? ORDER BY id ASC').all(String(req.params.id));
    res.json(rows);
  });

  router.post('/:id/messages', (req: AuthedRequest, res) => {
    const { sender, text } = req.body as { sender?: 'customer' | 'admin'; text?: string };
    const q = db
      .prepare('SELECT status FROM support_queries WHERE id = ? AND customer_id = ?')
      .get(String(req.params.id), req.customerId!) as { status: string } | undefined;
    if (!q || q.status !== 'accepted') {
      res.status(400).json({ error: 'Support chat is not open until Admin accepts the query.' });
      return;
    }
    if (!text?.trim()) {
      res.status(400).json({ error: 'text is required' });
      return;
    }
    const cur = db
      .prepare('INSERT INTO support_messages (query_id, sender, text, created_at) VALUES (?, ?, ?, ?)')
      .run(String(req.params.id), sender || 'customer', text.trim(), new Date().toISOString());

    const msg = db.prepare('SELECT * FROM support_messages WHERE id = ?').get(cur.lastInsertRowid);
    hub.pushToUser(req.customerId!, { type: 'support:message', payload: msg, actor: sender || 'customer' });
    res.status(201).json(msg);
  });

  return router;
}
