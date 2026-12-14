export interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  ASSETS: Fetcher;
  SESSION_SECRET: string;
  ENVIRONMENT?: string;
  PASSWORD_ITERATIONS?: string;
}

export interface AdminRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  last_login_at: number | null;
  failed_attempts: number;
  locked_until: number | null;
  must_change_password: number;
}

export interface AdminAuth {
  sessionId: string;
  adminId: string;
  username: string;
  displayName: string;
  csrfToken: string;
  expiresAt: number;
}

export interface LinkRow {
  id: string;
  token: string;
  created_by: string;
  owner_name: string;
  purpose: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
  status: string;
  max_photos: number;
  interval_seconds: number;
  max_sessions: number;
  sessions_count: number;
  photos_count: number;
  retention_days: number;
}

export interface SessionRow {
  id: string;
  link_id: string;
  secret_hash: string;
  status: string;
  consent_id: string | null;
  created_at: number;
  expires_at: number;
  completed_at: number | null;
  photos_count: number;
  last_photo_at: number | null;
}

export interface PhotoRow {
  id: string;
  session_id: string;
  link_id: string;
  r2_key: string;
  content_type: string;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  sequence: number;
  captured_at: number | null;
  received_at: number;
}

export interface AppSettings {
  platformName: string;
  adminDisplayName: string;
  supportEmail: string;
  maxPhotos: number;
  intervalSeconds: number;
  retentionDays: number;
  maxImageBytes: number;
  defaultLinkTtlMinutes: number;
  defaultMaxSessions: number;
}

export interface CleanupSummary {
  expiredLinks: number;
  abandonedSessions: number;
  deletedPhotos: number;
  deletedSessions: number;
  deletedConsents: number;
  deletedAdminSessions: number;
  deletedRateLimits: number;
  deletedLogs: number;
}
