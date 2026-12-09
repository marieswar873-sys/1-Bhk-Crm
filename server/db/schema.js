const Database = require('better-sqlite3');
const path = require('path');
const bcrypt = require('bcryptjs');
const { v4: uuid } = require('uuid');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', '..', 'data', 'restaurant.db');

let db;

function getDb() {
  if (!db) {
    const fs = require('fs');
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function initDb() {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS outlets (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, address TEXT, phone TEXT,
      gstin TEXT, fssai_no TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','manager','staff')),
      outlet_id TEXT REFERENCES outlets(id), created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, outlet_id TEXT NOT NULL REFERENCES outlets(id),
      sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS menu_items (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, category_id TEXT NOT NULL REFERENCES categories(id),
      outlet_id TEXT NOT NULL REFERENCES outlets(id), price REAL NOT NULL,
      tax_percent REAL DEFAULT 5.0, hsn_code TEXT DEFAULT '996331',
      is_veg INTEGER DEFAULT 1, is_available INTEGER DEFAULT 1, packing_charge REAL DEFAULT 10,
      platform_zomato INTEGER DEFAULT 1, platform_swiggy INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS menu_variants (
      id TEXT PRIMARY KEY, menu_item_id TEXT NOT NULL REFERENCES menu_items(id),
      name TEXT NOT NULL, price_delta REAL DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tables_config (
      id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlets(id),
      table_number TEXT NOT NULL, capacity INTEGER DEFAULT 4,
      status TEXT DEFAULT 'available' CHECK(status IN ('available','occupied','reserved')),
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlets(id),
      order_number TEXT NOT NULL, order_type TEXT NOT NULL CHECK(order_type IN ('dine_in','takeaway','delivery','zomato','swiggy')),
      table_id TEXT REFERENCES tables_config(id), customer_name TEXT, customer_phone TEXT, customer_email TEXT,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','preparing','ready','served','completed','cancelled')),
      subtotal REAL DEFAULT 0, tax_amount REAL DEFAULT 0, discount_amount REAL DEFAULT 0,
      packing_charges REAL DEFAULT 0, delivery_charges REAL DEFAULT 0, total REAL DEFAULT 0,
      delivery_address TEXT,
      payment_method TEXT CHECK(payment_method IN ('cash','upi','card','split','platform')),
      payment_status TEXT DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','refunded')),
      platform_order_id TEXT, platform_commission REAL DEFAULT 0,
      bill_printed INTEGER DEFAULT 0, discount_type TEXT, notes TEXT,
      created_by TEXT REFERENCES users(id), created_at TEXT DEFAULT (datetime('now')), completed_at TEXT,
      synced INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS kot_tokens (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      token_number INTEGER NOT NULL, status TEXT DEFAULT 'pending' CHECK(status IN ('pending','preparing','ready','served')),
      printed_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS order_items (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      menu_item_id TEXT NOT NULL REFERENCES menu_items(id),
      variant_id TEXT REFERENCES menu_variants(id), kot_id TEXT REFERENCES kot_tokens(id),
      quantity INTEGER NOT NULL DEFAULT 1, unit_price REAL NOT NULL,
      tax_percent REAL NOT NULL, tax_amount REAL NOT NULL, total REAL NOT NULL,
      packing_charge REAL DEFAULT 0, kot_printed INTEGER DEFAULT 0, notes TEXT
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY, order_id TEXT NOT NULL REFERENCES orders(id),
      method TEXT NOT NULL CHECK(method IN ('cash','upi','card')),
      amount REAL NOT NULL, reference_no TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS csv_imports (
      id TEXT PRIMARY KEY, platform TEXT NOT NULL CHECK(platform IN ('zomato','swiggy')),
      filename TEXT NOT NULL, records_imported INTEGER DEFAULT 0,
      imported_by TEXT REFERENCES users(id), imported_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS settings (
      id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlets(id),
      key TEXT NOT NULL, value TEXT NOT NULL, UNIQUE(outlet_id, key)
    );
    CREATE TABLE IF NOT EXISTS sync_log (
      id TEXT PRIMARY KEY, table_name TEXT NOT NULL, last_synced TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS coupons (
      id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL,
      code TEXT NOT NULL, name TEXT,
      discount_type TEXT NOT NULL DEFAULT 'flat',
      discount_value REAL NOT NULL DEFAULT 0,
      min_order_value REAL DEFAULT 0,
      max_discount REAL,
      valid_from TEXT, valid_to TEXT,
      usage_limit INTEGER, used_count INTEGER DEFAULT 0,
      applicable_order_types TEXT DEFAULT '["dine-in","takeaway","delivery"]',
      is_active INTEGER DEFAULT 1,
      synced_at TEXT DEFAULT (datetime('now')),
      UNIQUE(outlet_id, code)
    );
    CREATE TABLE IF NOT EXISTS inventory_items (
      id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlets(id),
      name TEXT NOT NULL, unit TEXT NOT NULL DEFAULT 'kg',
      current_stock REAL DEFAULT 0, min_stock REAL DEFAULT 0,
      cost_per_unit REAL DEFAULT 0, category TEXT DEFAULT 'General',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS inventory_transactions (
      id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES inventory_items(id),
      outlet_id TEXT NOT NULL REFERENCES outlets(id),
      type TEXT NOT NULL CHECK(type IN ('stock_in','stock_out','adjustment')),
      quantity REAL NOT NULL, notes TEXT, created_by TEXT REFERENCES users(id),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS platform_sales (
      id TEXT PRIMARY KEY,
      outlet_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('swiggy','zomato')),
      date TEXT NOT NULL,
      orders INTEGER DEFAULT 0,
      gross_revenue REAL DEFAULT 0,
      commission REAL DEFAULT 0,
      packing_charges REAL DEFAULT 0,
      taxes_withheld REAL DEFAULT 0,
      net_payout REAL DEFAULT 0,
      raw_data TEXT,
      scraped_at TEXT DEFAULT (datetime('now')),
      UNIQUE(outlet_id, platform, date)
    );
    CREATE TABLE IF NOT EXISTS platform_sessions (
      id TEXT PRIMARY KEY,
      outlet_id TEXT NOT NULL,
      platform TEXT NOT NULL CHECK(platform IN ('swiggy','zomato')),
      cookies TEXT,
      last_login TEXT,
      UNIQUE(outlet_id, platform)
    );

    CREATE INDEX IF NOT EXISTS idx_orders_outlet ON orders(outlet_id);
    CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_synced ON orders(synced);
    CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);
    CREATE INDEX IF NOT EXISTS idx_menu_items_outlet ON menu_items(outlet_id);
  `);

  // Migrations for existing databases
  try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_charges REAL DEFAULT 0`); } catch {}
  try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_address TEXT`); } catch {}
  try { db.exec(`ALTER TABLE orders ADD COLUMN customer_email TEXT`); } catch {}

  // Fix CHECK constraint on order_type to include 'delivery' (old DBs only had dine_in/takeaway/zomato/swiggy)
  try {
    const col = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='orders'`).get();
    if (col && col.sql && !col.sql.includes("'delivery'")) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS orders_new (
          id TEXT PRIMARY KEY, outlet_id TEXT NOT NULL REFERENCES outlets(id),
          order_number TEXT NOT NULL, order_type TEXT NOT NULL CHECK(order_type IN ('dine_in','takeaway','delivery','zomato','swiggy')),
          table_id TEXT REFERENCES tables_config(id), customer_name TEXT, customer_phone TEXT,
          status TEXT DEFAULT 'active' CHECK(status IN ('active','preparing','ready','served','completed','cancelled')),
          total REAL NOT NULL DEFAULT 0, tax REAL DEFAULT 0, discount REAL DEFAULT 0,
          packing_charges REAL DEFAULT 0, delivery_charges REAL DEFAULT 0, delivery_address TEXT,
          payment_method TEXT CHECK(payment_method IN ('cash','upi','card','split','platform')),
          payment_status TEXT DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','refunded')),
          notes TEXT, synced INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO orders_new SELECT id, outlet_id, order_number, order_type, table_id, customer_name, customer_phone,
          status, total, tax, discount, packing_charges,
          COALESCE(delivery_charges, 0), delivery_address, payment_method, payment_status, notes, synced, created_at, updated_at
        FROM orders;
        DROP TABLE orders;
        ALTER TABLE orders_new RENAME TO orders;
        CREATE INDEX IF NOT EXISTS idx_orders_outlet ON orders(outlet_id);
        CREATE INDEX IF NOT EXISTS idx_orders_date ON orders(created_at);
        CREATE INDEX IF NOT EXISTS idx_orders_synced ON orders(synced);
      `);
      console.log('[Migration] Rebuilt orders table with delivery order_type support');
    }
  } catch (e) { console.warn('[Migration] order_type fix skipped:', e.message); }

  // Seed default admin if none exists
  const adminExists = db.prepare('SELECT id FROM users WHERE role = ?').get('admin');
  if (!adminExists) {
    const outletId = uuid();
    db.prepare('INSERT INTO outlets (id, name, address) VALUES (?, ?, ?)').run(outletId, '1BHK Kitchen', 'Electronic City, Bangalore');
    const hashedPw = bcrypt.hashSync('admin123', 10);
    db.prepare('INSERT INTO users (id, name, email, password, role, outlet_id) VALUES (?, ?, ?, ?, ?, ?)').run(
      uuid(), 'Admin', 'admin@restaurant.com', hashedPw, 'admin', outletId);
    for (let i = 1; i <= 10; i++) {
      db.prepare('INSERT INTO tables_config (id, outlet_id, table_number, capacity) VALUES (?, ?, ?, ?)').run(
        uuid(), outletId, `T${i}`, i <= 5 ? 4 : 6);
    }
    console.log('Database seeded with default admin');
  }

  return db;
}

// Safe online backup (handles WAL correctly) to a destination .db path.
function backupTo(destPath) {
  return getDb().backup(destPath);
}

module.exports = { getDb, initDb, backupTo };
