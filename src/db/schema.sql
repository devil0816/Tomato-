PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  prep_time_min INTEGER NOT NULL DEFAULT 10,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (owner_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_restaurants_owner ON restaurants(owner_id);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  capacity INTEGER NOT NULL DEFAULT 2 CHECK (capacity >= 1 AND capacity <= 10),
  active_orders INTEGER NOT NULL DEFAULT 0 CHECK (active_orders >= 0 AND active_orders <= capacity),
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
  lat REAL,
  lng REAL,
  heading REAL,
  speed_kmh REAL,
  last_seen_at INTEGER,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS idx_riders_status ON riders(status, active_orders);
CREATE INDEX IF NOT EXISTS idx_riders_last_seen ON riders(last_seen_at);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  rider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
  items_json TEXT NOT NULL,
  subtotal REAL NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  delivery_fee REAL NOT NULL DEFAULT 0,
  total REAL NOT NULL,
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  dropoff_address TEXT,
  prep_time_min INTEGER NOT NULL DEFAULT 10,
  estimated_eta_sec INTEGER,
  cancel_reason TEXT,
  cancelled_by TEXT,
  assignment_version INTEGER NOT NULL DEFAULT 0,
  batch_group_id TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (customer_id) REFERENCES users(id),
  FOREIGN KEY (restaurant_id) REFERENCES restaurants(id),
  FOREIGN KEY (rider_id) REFERENCES riders(id)
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, rider_id);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_orders_rider ON orders(rider_id, status);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, created_at ASC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  distance_km REAL NOT NULL,
  score REAL NOT NULL,
  is_batched INTEGER NOT NULL DEFAULT 0,
  paired_order_id TEXT,
  batch_detour_km REAL,
  radius_km REAL NOT NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  responded_at INTEGER,
  FOREIGN KEY (order_id) REFERENCES orders(id),
  FOREIGN KEY (rider_id) REFERENCES riders(id)
);

-- Database-level concurrency guarantees:
-- At most ONE PENDING offer per order at any instant.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_pending_offer_per_order
  ON dispatch_offers(order_id) WHERE status = 'PENDING';

-- At most ONE ACCEPTED offer per order ever.
CREATE UNIQUE INDEX IF NOT EXISTS idx_one_accepted_offer_per_order
  ON dispatch_offers(order_id) WHERE status = 'ACCEPTED';

CREATE INDEX IF NOT EXISTS idx_offers_rider_status ON dispatch_offers(rider_id, status);
CREATE INDEX IF NOT EXISTS idx_offers_expiry ON dispatch_offers(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order ON dispatch_offers(order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  amount REAL NOT NULL,
  raw_payload TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_payment_events_order ON payment_events(order_id);

CREATE TABLE IF NOT EXISTS delay_classifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH')),
  summary TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE INDEX IF NOT EXISTS idx_delays_order ON delay_classifications(order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_delays_reason ON delay_classifications(reason_code);

CREATE TABLE IF NOT EXISTS support_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT,
  user_id TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  tool_calls_json TEXT NOT NULL,
  mode TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
