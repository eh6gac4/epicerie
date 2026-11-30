CREATE TABLE IF NOT EXISTS lists (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  share_code TEXT UNIQUE NOT NULL,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS list_members (
  list_id TEXT NOT NULL,
  tg_user_id INTEGER NOT NULL,
  joined_at INTEGER NOT NULL,
  archived_at INTEGER,
  PRIMARY KEY (list_id, tg_user_id),
  FOREIGN KEY (list_id) REFERENCES lists(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  list_id TEXT NOT NULL,
  name TEXT NOT NULL,
  checked INTEGER NOT NULL DEFAULT 0,
  auto_order INTEGER NOT NULL DEFAULT 0,
  added_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  category TEXT NOT NULL DEFAULT 'その他',
  quantity TEXT,
  unit TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (list_id) REFERENCES lists(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS favorites (
  id TEXT PRIMARY KEY,
  tg_user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'その他',
  created_at INTEGER NOT NULL,
  UNIQUE(tg_user_id, name)
);

CREATE INDEX IF NOT EXISTS idx_items_list ON items(list_id);
CREATE INDEX IF NOT EXISTS idx_members_user ON list_members(tg_user_id);
CREATE INDEX IF NOT EXISTS idx_lists_code ON lists(share_code);
CREATE INDEX IF NOT EXISTS idx_favorites_user ON favorites(tg_user_id);

CREATE TABLE IF NOT EXISTS item_attachments (
  id TEXT PRIMARY KEY,
  item_id TEXT NOT NULL,
  file_name TEXT NOT NULL,
  file_type TEXT NOT NULL,
  file_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (item_id) REFERENCES items(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_item_attachments_item ON item_attachments(item_id);

CREATE TABLE IF NOT EXISTS user_logs (
  id TEXT PRIMARY KEY,
  tg_user_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  list_id TEXT,
  item_id TEXT,
  details TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_user_logs_user ON user_logs(tg_user_id);
CREATE INDEX IF NOT EXISTS idx_user_logs_list ON user_logs(list_id);
CREATE TABLE IF NOT EXISTS agent_accounts (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  login_id TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission IN ('read', 'items:write')),
  list_ids TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_agent_accounts_user ON agent_accounts(user_id);
CREATE TABLE IF NOT EXISTS agent_login_attempts (
  bucket TEXT PRIMARY KEY,
  attempts INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_attempts_window ON agent_login_attempts(window_start);

CREATE TABLE IF NOT EXISTS shared_telegram_users (
  tg_user_id INTEGER PRIMARY KEY CHECK (tg_user_id > 0)
);
CREATE TABLE IF NOT EXISTS data_migrations (
  name TEXT PRIMARY KEY,
  applied_at INTEGER NOT NULL
);
-- Separate membership marker: existing password accounts remain agents by default.
CREATE TABLE IF NOT EXISTS family_accounts (
  account_id TEXT PRIMARY KEY,
  FOREIGN KEY (account_id) REFERENCES agent_accounts(id) ON DELETE CASCADE
);
-- Credentials belong to individual family accounts, never the shared data user.
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  FOREIGN KEY (account_id) REFERENCES family_accounts(account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_passkeys_account ON passkeys(account_id);
CREATE TABLE IF NOT EXISTS passkey_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  ceremony TEXT NOT NULL CHECK (ceremony IN ('register', 'login')),
  account_id TEXT,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (account_id) REFERENCES family_accounts(account_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_passkey_challenges_expiry ON passkey_challenges(expires_at);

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
