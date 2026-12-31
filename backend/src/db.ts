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
  seedData(db);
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
      phone TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL REFERENCES customers(id),
      worker_id TEXT NOT NULL REFERENCES workers(id),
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
      created_at TEXT NOT NULL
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
  `);
}

function migrate(db: DatabaseSync) {
  const cols = (db.prepare('PRAGMA table_info(bookings)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!cols.includes('start_requested')) db.exec('ALTER TABLE bookings ADD COLUMN start_requested INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('not_yet_count')) db.exec('ALTER TABLE bookings ADD COLUMN not_yet_count INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('worker_latitude')) db.exec('ALTER TABLE bookings ADD COLUMN worker_latitude REAL');
  if (!cols.includes('worker_longitude')) db.exec('ALTER TABLE bookings ADD COLUMN worker_longitude REAL');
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
      INSERT INTO workers (id, name, category, area, latitude, longitude, rating, jobs, years_experience, offer_pkr, verified, available, phone)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const w of workers) {
      stmt.run(...w);
    }
  }
}
