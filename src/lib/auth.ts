import type { AdminAuth, AdminRow, Env } from '../types';
import { randomToken, sha256Hex, timingSafeEqual } from './crypto';
import { ApiError } from './http';
import { requireSecret } from './ratelimit';

export const SESSION_COOKIE = 'photolink_session';
export const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 horas (expiração absoluta)
export const SESSION_IDLE_MS = 2 * 60 * 60 * 1000; // 2 horas de inatividade
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export function getCookie(req: Request, name: string): string | null {
  const header = req.headers.get('Cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (key === name) return part.slice(index + 1).trim();
  }
  return null;
}

export function buildSessionCookie(token: string, maxAgeSeconds: number, secure: boolean): string {
  const attrs = [
    `${SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function isSecureRequest(url: URL): boolean {
  return url.protocol === 'https:';
}

export async function createAdminSession(
  env: Env,
  adminId: string,
): Promise<{ token: string; csrfToken: string; expiresAt: number }> {
  requireSecret(env);
  const now = Date.now();
  const token = randomToken(32);
  const sessionId = await sha256Hex(token);
  const csrfToken = randomToken(24);
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO admin_sessions (id, admin_id, csrf_token, created_at, expires_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(sessionId, adminId, csrfToken, now, expiresAt, now)
    .run();
  return { token, csrfToken, expiresAt };
}

export async function getAdminAuth(req: Request, env: Env): Promise<AdminAuth> {
  requireSecret(env);
  const token = getCookie(req, SESSION_COOKIE);
  if (!token || token.length < 20 || token.length > 200) {
    throw new ApiError(401, 'unauthorized', 'Autenticação administrativa necessária.');
  }
  const sessionId = await sha256Hex(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.csrf_token, s.expires_at, s.last_seen_at, s.revoked_at,
            a.id AS admin_id, a.username, a.display_name
     FROM admin_sessions s
     JOIN admins a ON a.id = s.admin_id
     WHERE s.id = ?`,
  )
    .bind(sessionId)
    .first<{
      session_id: string;
      csrf_token: string;
      expires_at: number;
      last_seen_at: number;
      revoked_at: number | null;
      admin_id: string;
      username: string;
      display_name: string;
    }>();

  if (!row) throw new ApiError(401, 'unauthorized', 'Sessão inválida ou expirada.');
  if (row.revoked_at !== null || row.expires_at <= now || row.last_seen_at + SESSION_IDLE_MS <= now) {
    throw new ApiError(401, 'session_expired', 'Sessão expirada. Faça login novamente.');
  }

  if (now - row.last_seen_at > TOUCH_INTERVAL_MS) {
    await env.DB.prepare('UPDATE admin_sessions SET last_seen_at = ? WHERE id = ?').bind(now, sessionId).run();
  }

  return {
    sessionId,
    adminId: row.admin_id,
    username: row.username,
    displayName: row.display_name,
    csrfToken: row.csrf_token,
    expiresAt: row.expires_at,
  };
}

/** Valida o token CSRF (double-submit com valor aleatório guardado no servidor). */
export function assertCsrf(req: Request, auth: AdminAuth): void {
  const provided = req.headers.get('X-CSRF-Token') ?? '';
  if (!provided || !timingSafeEqual(provided, auth.csrfToken)) {
    throw new ApiError(403, 'csrf_invalid', 'Token CSRF ausente ou inválido. Recarregue a página e tente novamente.');
  }
}

export async function revokeAdminSession(env: Env, sessionId: string): Promise<void> {
  await env.DB.prepare('UPDATE admin_sessions SET revoked_at = ? WHERE id = ?').bind(Date.now(), sessionId).run();
}

export function newAdminRowDefaults(): Pick<AdminRow, 'failed_attempts' | 'locked_until' | 'must_change_password'> {
  return { failed_attempts: 0, locked_until: null, must_change_password: 0 };
}

export async function purgeExpiredAdminSessions(env: Env): Promise<number> {
  const now = Date.now();
  const result = await env.DB.prepare(
    'DELETE FROM admin_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)',
  )
    .bind(now - 24 * 60 * 60 * 1000, now - 24 * 60 * 60 * 1000)
    .run();
  return result.meta.changes ?? 0;
}
