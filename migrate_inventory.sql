CREATE TABLE IF NOT EXISTS inventory_items (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '冷蔵' CHECK (location IN ('冷蔵','冷凍','常温')),
  threshold REAL,
  expires_on TEXT,
  shopping_list_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_user ON inventory_items(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_user_name ON inventory_items(user_id, name);
