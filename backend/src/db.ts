import { DatabaseSync } from 'node:sqlite';
import { cleanupStaleTokens } from './pushTokens.js';
import bcrypt from 'bcryptjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DB_PATH = path.join(__dirname, '..', 'apna_mistri.db');

export function createDb(dbPath: string = DB_PATH): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  migrate(db);
  cleanupStaleTokens(db);
  // Demo seed only outside production, or when explicitly requested.
  // Demo seed is opt-in only, never in production (admin phase, part 13).
  if (process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO === '1') seedData(db);
  ensureAdminAccount(db);
  ensureServiceCatalog(db);
  return db;
}

function initSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS customers (
      id TEXT PRIMARY KEY,
      full_name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL UNIQUE,
      address TEXT NOT NULL,
      latitude REAL NOT NULL DEFAULT 31.5204,
      longitude REAL NOT NULL DEFAULT 74.3587,
      password_hash TEXT NOT NULL,
      profile_photo TEXT DEFAULT '',
      language_pref TEXT NOT NULL DEFAULT 'en',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refresh_tokens (
      token TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS workers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      area TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      rating REAL NOT NULL DEFAULT 4.7,
      jobs INTEGER NOT NULL DEFAULT 0,
      years_experience INTEGER NOT NULL DEFAULT 3,
      offer_pkr INTEGER NOT NULL DEFAULT 1500,
      verified INTEGER NOT NULL DEFAULT 1,
      available INTEGER NOT NULL DEFAULT 1,
      phone TEXT NOT NULL,
      email TEXT,
      password_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('approved', 'pending', 'rejected', 'suspended')),
      availability TEXT NOT NULL DEFAULT 'available'
        CHECK(availability IN ('available', 'busy', 'offline')),
      working_hours TEXT NOT NULL DEFAULT '9:00 AM - 8:00 PM',
      earnings_goal_pkr INTEGER NOT NULL DEFAULT 0,
      profile_photo TEXT DEFAULT '',
      bio TEXT DEFAULT '',
      skills TEXT DEFAULT '',
      created_at TEXT
    );

    CREATE TABLE IF NOT EXISTS worker_availability (
      worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      weekday TEXT NOT NULL,
      working INTEGER NOT NULL DEFAULT 1,
      from_time TEXT NOT NULL DEFAULT '9:00 AM',
      to_time TEXT NOT NULL DEFAULT '8:00 PM',
      PRIMARY KEY (worker_id, weekday)
    );

    CREATE TABLE IF NOT EXISTS worker_refresh_tokens (
      token TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL REFERENCES workers(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL,
      revoked INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      worker_id TEXT REFERENCES workers(id), -- NULL while an open urgent booking is unclaimed
      preferred_worker_id TEXT REFERENCES workers(id),
      category TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('urgent', 'scheduled')),
      location TEXT NOT NULL,
      latitude REAL NOT NULL,
      longitude REAL NOT NULL,
      slot_day TEXT NOT NULL,
      slot_from TEXT NOT NULL,
      slot_to TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      job_stage TEXT NOT NULL DEFAULT 'confirmed',
      agreed_price_pkr INTEGER,
      worker_offer_pkr INTEGER,
      customer_offer_pkr INTEGER,
      proposed_day TEXT,
      proposed_from TEXT,
      proposed_to TEXT,
      missed_replies INTEGER NOT NULL DEFAULT 0,
      deadline_at INTEGER,
      time_attempt INTEGER NOT NULL DEFAULT 0,
      start_requested INTEGER NOT NULL DEFAULT 0,
      not_yet_count INTEGER NOT NULL DEFAULT 0,
      worker_latitude REAL,
      worker_longitude REAL,
      claimed_at INTEGER,
      fair_estimate_pkr INTEGER,
      last_offer_from TEXT,
      proposed_by TEXT,
      departed_at INTEGER,
      started_at_ms INTEGER,
      finished_at_ms INTEGER,
      completed_at_ms INTEGER,
      completed_at TEXT,
      earnings_credited INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS urgent_notifications (
      booking_id TEXT NOT NULL REFERENCES bookings(id),
      worker_id TEXT NOT NULL REFERENCES workers(id),
      distance_km REAL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (booking_id, worker_id)
    );

    CREATE TABLE IF NOT EXISTS booking_declines (
      booking_id TEXT NOT NULL REFERENCES bookings(id),
      worker_id TEXT NOT NULL REFERENCES workers(id),
      created_at TEXT NOT NULL,
      PRIMARY KEY (booking_id, worker_id)
    );

    CREATE TABLE IF NOT EXISTS ratings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT NOT NULL UNIQUE REFERENCES bookings(id),
      customer_id TEXT NOT NULL REFERENCES customers(id),
      worker_id TEXT NOT NULL REFERENCES workers(id),
      stars INTEGER NOT NULL CHECK(stars BETWEEN 1 AND 5),
      comment TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT NOT NULL REFERENCES bookings(id),
      sender TEXT NOT NULL CHECK(sender IN ('customer', 'worker')),
      text TEXT NOT NULL,
      photo_url TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS support_queries (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      category TEXT NOT NULL,
      details TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted')),
      created_at TEXT NOT NULL,
      UNIQUE(customer_id, category)
    );

    CREATE TABLE IF NOT EXISTS support_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query_id TEXT NOT NULL REFERENCES support_queries(id),
      sender TEXT NOT NULL CHECK(sender IN ('customer', 'admin')),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worker_support_queries (
      id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL REFERENCES workers(id),
      category TEXT NOT NULL,
      details TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'accepted')),
      created_at TEXT NOT NULL,
      UNIQUE(worker_id, category)
    );

    CREATE TABLE IF NOT EXISTS worker_support_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      query_id TEXT NOT NULL REFERENCES worker_support_queries(id),
      sender TEXT NOT NULL CHECK(sender IN ('worker', 'admin')),
      text TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin' CHECK(role IN ('admin','manager','support')),
      session_version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      id TEXT PRIMARY KEY, admin_id TEXT NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      admin_id TEXT, admin_email TEXT, action TEXT NOT NULL,
      entity_type TEXT, entity_id TEXT, details TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient_type TEXT NOT NULL CHECK(recipient_type IN ('customer','worker','admin')),
      recipient_id TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','sent','failed','read')),
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE, description TEXT DEFAULT '',
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS services (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL REFERENCES service_categories(id),
      name TEXT NOT NULL, description TEXT DEFAULT '',
      base_price_paisa INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT REFERENCES bookings(id), amount_paisa INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'PKR', method TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','succeeded','failed','refunded')),
      provider_reference TEXT DEFAULT '', created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_tokens (
      token TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('customer','worker')),
      user_id TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'unknown',
      created_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS complaints (
      id TEXT PRIMARY KEY, booking_id TEXT REFERENCES bookings(id),
      customer_id TEXT REFERENCES customers(id), worker_id TEXT REFERENCES workers(id),
      description TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','investigating','resolved','dismissed')),
      outcome TEXT, resolution_note TEXT DEFAULT '', created_at TEXT NOT NULL
    );
  `);
}

function tableColumns(db: DatabaseSync, table: string) {
  return db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>;
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string) {
  if (!tableColumns(db, table).some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    return true;
  }
  return false;
}

function migrate(db: DatabaseSync) {
  // The original NOT NULL coordinates also held area defaults for text-only addresses.
  // Only infer legacy pins once. Explicit new pins may equal those defaults.
  if (addColumnIfMissing(db, 'bookings', 'has_pin', 'INTEGER NOT NULL DEFAULT 0')) {
    db.exec('UPDATE bookings SET has_pin = 1 WHERE latitude <> 31.512 OR longitude <> 74.352');
  }
  if (addColumnIfMissing(db, 'customers', 'has_pin', 'INTEGER NOT NULL DEFAULT 0')) {
    db.exec('UPDATE customers SET has_pin = 1 WHERE latitude <> 31.5204 OR longitude <> 74.3587');
  }

  // Worker accounts (phase 2): login + approval status + availability/goal.
  addColumnIfMissing(db, 'workers', 'email', 'TEXT');
  addColumnIfMissing(db, 'workers', 'password_hash', 'TEXT');
  addColumnIfMissing(db, 'workers', 'status', "TEXT NOT NULL DEFAULT 'pending'");
  addColumnIfMissing(db, 'workers', 'availability', "TEXT NOT NULL DEFAULT 'available'");
  addColumnIfMissing(db, 'workers', 'working_hours', "TEXT NOT NULL DEFAULT '9:00 AM - 8:00 PM'");
  addColumnIfMissing(db, 'workers', 'earnings_goal_pkr', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'workers', 'profile_photo', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'workers', 'bio', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'workers', 'created_at', 'TEXT');
  addColumnIfMissing(db, 'workers', 'skills', "TEXT DEFAULT ''");
  // Seeded verified workers are approved; unverified stay pending. Only backfill
  // rows that still carry the column default and were never given an account.
  db.exec(`UPDATE workers SET status = 'approved' WHERE verified = 1 AND status = 'pending' AND email IS NULL`);
  db.exec(`UPDATE workers SET availability = CASE WHEN available = 1 THEN 'available' ELSE 'offline' END
           WHERE email IS NULL`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_email
           ON workers(LOWER(email)) WHERE email IS NOT NULL`);

  addColumnIfMissing(db, 'support_messages', 'photo_url', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'worker_support_messages', 'photo_url', "TEXT DEFAULT ''");
  addColumnIfMissing(db, 'bookings', 'start_requested', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'bookings', 'not_yet_count', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'bookings', 'worker_latitude', 'REAL');
  addColumnIfMissing(db, 'bookings', 'worker_longitude', 'REAL');
  addColumnIfMissing(db, 'bookings', 'preferred_worker_id', 'TEXT REFERENCES workers(id)');
  addColumnIfMissing(db, 'bookings', 'claimed_at', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'completed_at', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'earnings_credited', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'bookings', 'idempotency_key', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'fair_estimate_pkr', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'last_offer_from', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'proposed_by', 'TEXT');
  addColumnIfMissing(db, 'bookings', 'departed_at', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'time_attempt', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'bookings', 'started_at_ms', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'finished_at_ms', 'INTEGER');
  addColumnIfMissing(db, 'bookings', 'completed_at_ms', 'INTEGER');
  // Jobs completed before earnings existed count once, from their completion.
  db.exec(`UPDATE bookings SET earnings_credited = 1, completed_at = COALESCE(completed_at, created_at)
           WHERE job_stage = 'completed' AND earnings_credited = 0`);

  // Open urgent bookings are unassigned until a worker claims them, so
  // bookings.worker_id must be nullable. Rebuild older tables that forbid NULL.
  const workerCol = tableColumns(db, 'bookings').find((c) => c.name === 'worker_id');
  if (workerCol?.notnull === 1) {
    const cols = tableColumns(db, 'bookings').map((c) => c.name).join(', ');
    db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;');
    try {
      db.exec(`ALTER TABLE bookings RENAME TO bookings_old_worker_notnull`);
      initSchema(db); // recreates bookings (nullable worker_id) + any missing tables
      const newCols = new Set(tableColumns(db, 'bookings').map((c) => c.name));
      const shared = cols.split(', ').filter((c) => newCols.has(c)).join(', ');
      db.exec(`INSERT INTO bookings (${shared}) SELECT ${shared} FROM bookings_old_worker_notnull`);
      db.exec('DROP TABLE bookings_old_worker_notnull');
    } finally {
      db.exec('PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;');
    }
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_active_schedule ON bookings(worker_id, slot_day)
           WHERE mode = 'scheduled' AND status = 'confirmed' AND job_stage <> 'completed'`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_booking_deadline ON bookings(deadline_at)
           WHERE status = 'timePending' AND mode = 'scheduled' AND deadline_at IS NOT NULL`);

  // Admin phase: account/verification split, support conversation state, audit.
  addColumnIfMissing(db, 'customers', 'status', "TEXT NOT NULL DEFAULT 'active'");
  addColumnIfMissing(db, 'customers', 'city', "TEXT NOT NULL DEFAULT 'Lahore'");
  addColumnIfMissing(db, 'workers', 'verification_status', "TEXT NOT NULL DEFAULT 'pending'");
  addColumnIfMissing(db, 'workers', 'account_status', "TEXT NOT NULL DEFAULT 'active'");
  addColumnIfMissing(db, 'workers', 'rejection_reason', "TEXT DEFAULT ''");
  db.exec(`UPDATE workers SET verification_status = CASE WHEN status='suspended' THEN 'approved' ELSE status END,
             account_status = CASE WHEN status='suspended' THEN 'suspended' ELSE 'active' END
           WHERE verification_status='pending' AND status != 'pending'`);
  addColumnIfMissing(db, 'bookings', 'cancellation_reason', "TEXT DEFAULT ''");
  for (const t of ['support_queries','worker_support_queries']) {
    // Only pre-workflow tickets need a default. Never reopen a closed ticket on startup.
    if (addColumnIfMissing(db, t, 'workflow_status', "TEXT NOT NULL DEFAULT 'open'")) {
      db.exec(`UPDATE ${t} SET workflow_status='waiting' WHERE status='accepted'`);
    }
    addColumnIfMissing(db, t, 'booking_id', 'TEXT');
    if (addColumnIfMissing(db, t, 'updated_at', 'TEXT')) {
      db.exec(`UPDATE ${t} SET updated_at=created_at`);
    }
  }
  for (const t of ['support_messages', 'worker_support_messages']) {
    db.exec(`CREATE INDEX IF NOT EXISTS idx_${t}_query ON ${t}(query_id, id)`);
  }
  addColumnIfMissing(db, 'support_messages', 'read_at', 'TEXT');
  addColumnIfMissing(db, 'worker_support_messages', 'read_at', 'TEXT');
  addColumnIfMissing(db, 'ratings', 'moderation_status', "TEXT NOT NULL DEFAULT 'visible'");
  addColumnIfMissing(db, 'ratings', 'moderation_note', "TEXT DEFAULT ''");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_push_tokens_seen ON push_tokens(last_seen_at)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_push_tokens_owner ON push_tokens(role, user_id)`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_idempotency
           ON bookings(customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
}

function seedData(db: DatabaseSync) {
  const custCount = (db.prepare('SELECT COUNT(*) AS cnt FROM customers').get() as { cnt: number }).cnt;
  if (custCount === 0) {
    const now = new Date().toISOString();
    const demoHash = bcrypt.hashSync('demo1234', 10);
    db.prepare(`
      INSERT INTO customers (id, full_name, email, phone, address, latitude, longitude, has_pin, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `).run('cust-demo-1', 'Ayesha Khan', 'customer@demo.test', '03011111111', 'Gulberg III, Lahore', 31.5120, 74.3520, demoHash, now);
  }

  const workerCount = (db.prepare('SELECT COUNT(*) AS cnt FROM workers').get() as { cnt: number }).cnt;
  if (workerCount === 0) {
    const workers = [
      ['usman-ahmed', 'Usman Ahmed', 'Plumber', 'Raiwind, Lahore', 31.3510, 74.2210, 4.9, 856, 8, 2500, 1, 1, '03210000001'],
      ['tariq-mahmood', 'Tariq Mahmood', 'Plumber', 'Baghbanpura, Lahore', 31.5820, 74.3790, 4.8, 418, 6, 2200, 1, 1, '03210000002'],
      ['bilal-hussain', 'Bilal Hussain', 'Plumber', 'Gulberg, Lahore', 31.5125, 74.3515, 4.7, 198, 5, 2800, 1, 1, '03210000003'],
      ['kamran-butt', 'Kamran Butt', 'Electrician', 'Model Town, Lahore', 31.4830, 74.3260, 4.9, 512, 7, 1800, 1, 1, '03210000004'],
      ['imran-sheikh', 'Imran Sheikh', 'Electrician', 'Garhi Shahu, Lahore', 31.5600, 74.3420, 4.6, 240, 4, 1500, 1, 1, '03210000005'],
      ['zafar-carpenter', 'Zafar Iqbal', 'Carpenter', 'Shadbagh, Lahore', 31.5940, 74.3380, 4.8, 310, 9, 2400, 1, 1, '03210000006'],
      ['shafiq-wood', 'Shafiq Ahmed', 'Carpenter', 'Johar Town, Lahore', 31.4690, 74.2720, 4.7, 185, 5, 2000, 1, 1, '03210000007'],
      ['rashid-ac', 'Rashid Minhas', 'AC Technician', 'Cantt, Lahore', 31.5280, 74.3900, 4.9, 620, 10, 3000, 1, 1, '03210000008'],
      ['nadeem-ac', 'Nadeem Ali', 'AC Technician', 'Iqbal Town, Lahore', 31.5140, 74.2940, 4.6, 145, 4, 2600, 1, 1, '03210000009'],
      ['javed-paint', 'Javed Akhtar', 'Painter', 'Samanabad, Lahore', 31.5350, 74.3030, 4.7, 205, 6, 3200, 1, 1, '03210000010'],
      ['akram-mason', 'Akram Raza', 'Mason', 'Mughalpura, Lahore', 31.5640, 74.3650, 4.8, 390, 11, 2800, 1, 1, '03210000011'],
      ['qasim-repair', 'Qasim Ali', 'Repair & Maintenance', 'Gulberg, Lahore', 31.5150, 74.3490, 4.7, 275, 5, 1400, 1, 1, '03210000012'],
      // Unverified worker (must NEVER appear in customer search)
      ['pending-worker', 'Hamza Noor', 'Plumber', 'Gulberg, Lahore', 31.5120, 74.3520, 4.5, 0, 1, 1500, 0, 1, '03210000099'],
    ];

    const stmt = db.prepare(`
      INSERT INTO workers (id, name, category, area, latitude, longitude, rating, jobs, years_experience, offer_pkr, verified, available, phone, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of workers) {
      stmt.run(...w, w[10] === 1 ? 'approved' : 'pending');
    }
  }

  // Demo worker login (seeded demo only, same spirit as customer@demo.test):
  // worker@demo.test / demo1234 signs in as the seeded approved worker Usman Ahmed.
  const demoWorker = db
    .prepare('SELECT id, email FROM workers WHERE id = ?')
    .get('usman-ahmed') as { id: string; email: string | null } | undefined;
  if (demoWorker && !demoWorker.email) {
    db.prepare(
      `UPDATE workers SET email = 'worker@demo.test', password_hash = ?,
         status = 'approved', verified = 1 WHERE id = 'usman-ahmed'`,
    ).run(bcrypt.hashSync('demo1234', 10));
  }
}

function ensureAdminAccount(db: DatabaseSync) {
  // Admin account from env (never committed); demo admin only outside production.
  const adminEmail = (process.env.ADMIN_EMAIL || (process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO === '1' ? 'admin@demo.test' : '')).toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD || (process.env.NODE_ENV !== 'production' && process.env.SEED_DEMO === '1' ? 'demo1234' : '');
  if (adminEmail && adminPassword) {
    // The dashboard can change the original admin's email. Never re-create that account.
    const existingAdmin = db.prepare("SELECT id FROM admin_users WHERE id = 'admin-1' OR LOWER(email) = ?").get(adminEmail);
    if (!existingAdmin) {
      const now2 = new Date().toISOString();
      db.prepare(`INSERT INTO admin_users (id,email,name,password_hash,role,created_at,updated_at) VALUES (?,?,?,?,?,?,?)`)
        .run('admin-1', adminEmail, process.env.ADMIN_NAME || 'Admin User', bcrypt.hashSync(adminPassword, 10),
             (['admin','manager','support'].includes(process.env.ADMIN_ROLE || '') ? process.env.ADMIN_ROLE : 'admin') as string, now2, now2);
    }
  }
}

function ensureServiceCatalog(db: DatabaseSync) {
  // Service catalog mirrors the real worker categories (admin-managed from here).
  const catCount = (db.prepare('SELECT COUNT(*) AS cnt FROM service_categories').get() as { cnt: number }).cnt;
  if (catCount === 0) {
    let cats = db.prepare('SELECT category, ROUND(AVG(offer_pkr)) AS avg_offer FROM workers GROUP BY category').all() as Array<{category:string;avg_offer:number}>;
    if (cats.length === 0) cats = ['Electrician','Plumber','AC Technician','Motor Mechanic','Carpenter','Painter','General Technician'].map((category) => ({ category, avg_offer: 1500 }));
    for (const c of cats) {
      const info = db.prepare('INSERT INTO service_categories (name,description,active,created_at) VALUES (?,?,1,?)')
        .run(c.category, `${c.category} services in Lahore`, new Date().toISOString());
      db.prepare('INSERT INTO services (category_id,name,description,base_price_paisa,active,created_at) VALUES (?,?,?,?,1,?)')
        .run(info.lastInsertRowid, c.category, `Book a verified ${c.category.toLowerCase()}`, Math.round((c.avg_offer||1500)*100), new Date().toISOString());
    }
  }
}
