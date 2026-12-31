import { DatabaseSync } from 'node:sqlite';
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
  // Demo seed only outside production, or when explicitly requested.
  if (process.env.NODE_ENV !== 'production' || process.env.SEED_DEMO === '1') seedData(db);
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
  `);
}

function tableColumns(db: DatabaseSync, table: string) {
  return db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>;
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string) {
  if (!tableColumns(db, table).some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function migrate(db: DatabaseSync) {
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
  addColumnIfMissing(db, 'bookings', 'started_at_ms', 'INTEGER');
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
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_idempotency
           ON bookings(customer_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
}

function seedData(db: DatabaseSync) {
  const custCount = (db.prepare('SELECT COUNT(*) AS cnt FROM customers').get() as { cnt: number }).cnt;
  if (custCount === 0) {
    const now = new Date().toISOString();
    const demoHash = bcrypt.hashSync('demo1234', 10);
    db.prepare(`
      INSERT INTO customers (id, full_name, email, phone, address, latitude, longitude, password_hash, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
