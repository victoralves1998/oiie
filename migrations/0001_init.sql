-- PhotoLink — schema inicial
-- Todos os timestamps são inteiros em milissegundos desde a época Unix (UTC).

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- Administradores
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admins (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER,
  must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1))
);

-- ---------------------------------------------------------------------------
-- Sessões administrativas (id = SHA-256 do token do cookie)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_sessions (
  id TEXT PRIMARY KEY,
  admin_id TEXT NOT NULL,
  csrf_token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  revoked_at INTEGER,
  FOREIGN KEY (admin_id) REFERENCES admins(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_admin_sessions_admin ON admin_sessions(admin_id);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at);

-- ---------------------------------------------------------------------------
-- Links de captura
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capture_links (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  purpose TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'expired', 'revoked', 'exhausted')),
  max_photos INTEGER NOT NULL CHECK (max_photos BETWEEN 1 AND 10),
  interval_seconds INTEGER NOT NULL CHECK (interval_seconds BETWEEN 1 AND 60),
  max_sessions INTEGER NOT NULL CHECK (max_sessions BETWEEN 1 AND 100),
  sessions_count INTEGER NOT NULL DEFAULT 0,
  photos_count INTEGER NOT NULL DEFAULT 0,
  retention_days INTEGER NOT NULL CHECK (retention_days BETWEEN 1 AND 365),
  FOREIGN KEY (created_by) REFERENCES admins(id)
);

CREATE INDEX IF NOT EXISTS idx_links_status_expires ON capture_links(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_links_created ON capture_links(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_links_token ON capture_links(token);

-- ---------------------------------------------------------------------------
-- Sessões de captura
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS capture_sessions (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL,
  secret_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'abandoned')),
  consent_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  completed_at INTEGER,
  photos_count INTEGER NOT NULL DEFAULT 0,
  last_photo_at INTEGER,
  FOREIGN KEY (link_id) REFERENCES capture_links(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_link ON capture_sessions(link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON capture_sessions(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_created ON capture_sessions(created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_consent ON capture_sessions(consent_id) WHERE consent_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Registros de consentimento (LGPD)
-- O comprovante é mantido mesmo após a exclusão da sessão (session_id -> NULL).
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consent_records (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL,
  session_id TEXT,
  consent_version TEXT NOT NULL,
  consent_text_hash TEXT NOT NULL,
  accepted_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (link_id) REFERENCES capture_links(id) ON DELETE CASCADE,
  FOREIGN KEY (session_id) REFERENCES capture_sessions(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_consent_link ON consent_records(link_id);
CREATE INDEX IF NOT EXISTS idx_consent_session ON consent_records(session_id);
CREATE INDEX IF NOT EXISTS idx_consent_expires ON consent_records(expires_at);

-- ---------------------------------------------------------------------------
-- Fotografias (metadados; bytes ficam no R2 privado)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS photographs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  content_type TEXT NOT NULL DEFAULT 'image/jpeg',
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 10),
  captured_at INTEGER,
  received_at INTEGER NOT NULL,
  FOREIGN KEY (session_id) REFERENCES capture_sessions(id) ON DELETE CASCADE,
  FOREIGN KEY (link_id) REFERENCES capture_links(id) ON DELETE CASCADE,
  UNIQUE (session_id, sequence),
  UNIQUE (session_id, sha256)
);

CREATE INDEX IF NOT EXISTS idx_photos_link ON photographs(link_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_photos_session ON photographs(session_id, sequence);
CREATE INDEX IF NOT EXISTS idx_photos_received ON photographs(received_at);

-- ---------------------------------------------------------------------------
-- Logs de atividade (sem imagens, senhas ou dados pessoais desnecessários)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS activity_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  actor_type TEXT NOT NULL CHECK (actor_type IN ('admin', 'public', 'system')),
  actor_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT,
  entity_id TEXT,
  metadata TEXT
);

CREATE INDEX IF NOT EXISTS idx_logs_created ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_action ON activity_logs(action);

-- ---------------------------------------------------------------------------
-- Configurações da aplicação (chave/valor)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS application_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

INSERT OR IGNORE INTO application_settings (key, value, updated_at) VALUES
  ('platform_name', 'PhotoLink', 0),
  ('admin_display_name', 'Administrador', 0),
  ('support_email', '', 0),
  ('max_photos', '10', 0),
  ('interval_seconds', '3', 0),
  ('retention_days', '30', 0),
  ('max_image_bytes', '800000', 0),
  ('default_link_ttl_minutes', '60', 0),
  ('default_max_sessions', '1', 0);

-- ---------------------------------------------------------------------------
-- Rate limiting (janelas fixas; chaves contêm apenas hashes, nunca IP puro)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rate_window ON rate_limits(window_start);
