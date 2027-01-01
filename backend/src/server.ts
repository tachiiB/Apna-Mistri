import { callSockets } from './callSignaling.js';
import express from 'express';
import cors from 'cors';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { createDb } from './db.js';
import { createAuthRouter } from './routes/auth.js';
import { createWorkersRouter } from './routes/workers.js';
import { createMapsRouter } from './routes/maps.js';
import { createBookingsRouter, expireTimeHolds } from './routes/bookings.js';
import { createSupportRouter } from './routes/support.js';
import { createWorkerRouter } from './routes/worker.js';
import { createPushRouter } from './routes/push.js';
import { createAdminRouter, createAdminAuthRouter, assertAdminConfig } from './routes/admin.js';
import { estimateFairPrice, getModelMeta, trainPriceModel } from './priceModel.js';
import { WsHub, identityFromUpgrade } from './ws.js';
import { assertJwtConfig, verifyAccessToken } from './authCore.js';
import fs from 'node:fs';
import path from 'node:path';
// Load backend/.env when present (documented in .env.example); real env wins.
for (const candidate of [path.resolve(process.cwd(), '.env'), path.resolve(process.cwd(), 'backend/.env')]) {
  if (fs.existsSync(candidate)) {
    for (const line of fs.readFileSync(candidate, 'utf8').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    break;
  }
}

export function buildServer(dbPath?: string, callRingMs?: number) {
  assertJwtConfig(); // production: fail clearly if JWT_SECRET is missing/short
  assertAdminConfig(); // ADMIN_JWT_SECRET likewise
  const db = createDb(dbPath);
  trainPriceModel(db);
  const app = express();
  app.use(cors());
  app.use(express.json({ limit: '3mb' }));

  const server = http.createServer(app);
  // Authenticated sockets: /ws (customer + worker) and /me/live (worker alias).
  // Identity is the JWT subject + role; unauthenticated handshakes get 401.
  const wss = new WebSocketServer({ noServer: true });
  const calls = callSockets(db, callRingMs);
  const hub = new WsHub();
  // A single indexed check also covers deadlines while both phones are closed.
  server.once('listening', () => {
    const expire = () => {
      if (db.isOpen === false) return;
      try {
        expireTimeHolds(db, hub);
      } catch (error) {
        // The next pass retries any rows still due, e.g. after a busy database.
        console.error('Scheduled deadline check failed', error);
      }
    };
    expire();
    const timer = setInterval(expire, 1000);
    server.once('close', () => clearInterval(timer));
  });
  hub.attach(wss);
  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname !== '/ws' && pathname !== '/me/live' && pathname !== '/ws/calls') {
      socket.destroy();
      return;
    }
    if (!identityFromUpgrade(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const channel = pathname === '/ws/calls' ? calls : wss;
    channel.handleUpgrade(req, socket, head, (ws) => channel.emit('connection', ws, req));
  });

  // Admin dashboard UI (static, same origin so its session cookie works).
  const adminDir = [path.resolve(process.cwd(), 'admin-dashboard'), path.resolve(process.cwd(), '../admin-dashboard')]
    .find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (adminDir) app.use('/admin', express.static(adminDir));

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'apna-mistri-backend' });
  });

  app.get('/api/price/meta', (_req, res) => {
    res.json(getModelMeta());
  });

  app.get('/api/price/estimate', (req, res) => {
    const category = String(req.query.category || 'Plumber');
    const description = String(req.query.description || '');
    const distanceKm = Number(req.query.distanceKm || 1.5);
    const hour = req.query.hour ? Number(req.query.hour) : undefined;
    res.json(estimateFairPrice({ category, description, distanceKm, hour }));
  });

  app.post('/api/price/retrain', (req, res) => {
    const header = req.headers.authorization || '';
    if (!verifyAccessToken(header.startsWith('Bearer ') ? header.slice(7) : '')) {
      res.status(401).json({ error: 'Authentication required' });
      return;
    }
    res.json(trainPriceModel(db));
  });

  app.use('/api/auth', createAuthRouter(db));
  app.use('/api/workers', createWorkersRouter(db));
  app.use('/api/maps', createMapsRouter());
  app.use('/api/bookings', createBookingsRouter(db, hub));
  app.use('/api/support', createSupportRouter(db, hub));
  app.use('/api/worker', createWorkerRouter(db, hub));
  app.use('/api/push', createPushRouter(db));
  app.use('/api/admin-auth', createAdminAuthRouter(db)); // admin login/me/logout (separate from customer /api/auth)
  app.use('/api/admin', createAdminRouter(db, hub));

  return { app, server, wss, db, hub };
}

const isMain = process.argv[1]?.endsWith('server.ts');
if (isMain) {
  const port = Number(process.env.PORT || 3000);
  const { server } = buildServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`Apna Mistri Node.js/TypeScript backend running on http://0.0.0.0:${port}`);
  });
}
