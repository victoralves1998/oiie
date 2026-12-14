import type { AdminAuth, AdminRow, AppSettings, Env, LinkRow } from '../types';
import {
  assertCsrf,
  buildSessionCookie,
  createAdminSession,
  getAdminAuth,
  isSecureRequest,
  revokeAdminSession,
  SESSION_TTL_MS,
} from '../lib/auth';
import {
  DEFAULT_PASSWORD_ITERATIONS,
  parsePositiveInt,
  randomId,
  randomToken,
  sha256Hex,
  verifyPassword,
} from '../lib/crypto';
import { ApiError, assertSameOrigin, json, methodNotAllowed, readJsonBody } from '../lib/http';
import { sanitizeFilename } from '../lib/images';
import { logActivity } from '../lib/log';
import { clientFingerprint, hitRateLimit, requireSecret } from '../lib/ratelimit';
import type { RouteContext } from '../lib/router';
import { findRoute } from '../lib/router';
import { getSettings, serializeSettings, setSettings } from '../lib/settings';
import {
  assertId,
  optionalEmail,
  optionalInt,
  parseQueryInt,
  requireInt,
  requireString,
} from '../lib/validation';
import { createZip, type ZipEntry } from '../lib/zip';

// Hash fictício usado para equalizar o tempo de resposta quando o usuário não existe.
const DUMMY_HASH =
  'pbkdf2-sha256$100000$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const DEFAULT_JSON_LIMIT = 32 * 1024;
const ZIP_MAX_BYTES = 60_000_000;
const ZIP_MAX_PHOTOS = 300;
const EXPIRY_PRESETS = [10, 30, 60, 1440, 10080];

interface AdminRouteContext extends RouteContext {
  auth: AdminAuth;
}

type AdminHandler = (ctx: AdminRouteContext) => Promise<Response>;

interface AdminRoute {
  method: string;
  path: string;
  handler: AdminHandler;
  public?: boolean;
}

interface SessionListRow {
  id: string;
  link_id: string;
  status: string;
  created_at: number;
  expires_at: number;
  completed_at: number | null;
  photos_count: number;
  last_photo_at: number | null;
  consent_id: string | null;
  link_token: string;
  owner_name: string;
  purpose: string;
  max_photos: number;
  retention_days: number;
  stored_photos: number;
  cover_photo_id: string | null;
  consent_accepted_at: number | null;
}

interface PhotoListRow {
  id: string;
  session_id: string;
  link_id: string;
  sequence: number;
  size_bytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  captured_at: number | null;
  received_at: number;
  created_at?: number;
}

function clientError(status: number, code: string, message: string): ApiError {
  return new ApiError(status, code, message);
}

function safeJsonParse(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function effectiveStatus(link: Pick<LinkRow, 'status' | 'expires_at' | 'revoked_at' | 'sessions_count' | 'max_sessions'>, now: number): string {
  if (link.revoked_at !== null) return 'revoked';
  if (link.status === 'expired' || link.expires_at <= now) return 'expired';
  if (link.sessions_count >= link.max_sessions) return 'exhausted';
  return 'active';
}

function serializeLink(
  row: LinkRow & {
    stored_sessions?: number;
    completed_sessions?: number;
    stored_photos?: number;
    storage_bytes?: number;
    consent_records?: number;
  },
  origin: string,
  now: number,
): Record<string, unknown> {
  return {
    id: row.id,
    token: row.token,
    url: `${origin}/c/${row.token}`,
    ownerName: row.owner_name,
    purpose: row.purpose,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    status: effectiveStatus(row, now),
    maxPhotos: row.max_photos,
    intervalSeconds: row.interval_seconds,
    maxSessions: row.max_sessions,
    sessionsCount: row.sessions_count,
    photosCount: row.photos_count,
    retentionDays: row.retention_days,
    ...(row.stored_sessions !== undefined ? { storedSessions: row.stored_sessions } : {}),
    ...(row.completed_sessions !== undefined ? { completedSessions: row.completed_sessions } : {}),
    ...(row.stored_photos !== undefined ? { storedPhotos: row.stored_photos } : {}),
    ...(row.storage_bytes !== undefined ? { storageBytes: row.storage_bytes } : {}),
    ...(row.consent_records !== undefined ? { consentRecords: row.consent_records } : {}),
  };
}

function serializeSession(row: SessionListRow): Record<string, unknown> {
  return {
    id: row.id,
    linkId: row.link_id,
    linkToken: row.link_token,
    ownerName: row.owner_name,
    purpose: row.purpose,
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    completedAt: row.completed_at,
    photosCount: row.stored_photos,
    coverPhotoId: row.cover_photo_id,
    lastPhotoAt: row.last_photo_at,
    maxPhotos: row.max_photos,
    retentionDays: row.retention_days,
    consentAcceptedAt: row.consent_accepted_at ?? null,
  };
}

function serializePhoto(photo: PhotoListRow): Record<string, unknown> {
  return {
    id: photo.id,
    sequence: photo.sequence,
    sizeBytes: photo.size_bytes,
    width: photo.width,
    height: photo.height,
    sha256: photo.sha256,
    capturedAt: photo.captured_at,
    receivedAt: photo.received_at,
    url: `/api/admin/photos/${photo.id}`,
    downloadUrl: `/api/admin/photos/${photo.id}?download=1`,
  };
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

async function deleteR2Keys(env: Env, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    if (chunk.length > 0) await env.PHOTOS.delete(chunk);
  }
}

function zipResponse(zip: Uint8Array, filename: string): Response {
  const headers = new Headers({
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${sanitizeFilename(filename, 'photolink.zip')}"`,
    'Content-Length': String(zip.byteLength),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  return new Response(zip.buffer as ArrayBuffer, { status: 200, headers });
}

async function generateLinkToken(env: Env): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const token = randomToken(18); // 24 caracteres base64url (144 bits)
    const exists = await env.DB.prepare('SELECT 1 AS x FROM capture_links WHERE token = ?').bind(token).first();
    if (!exists) return token;
  }
  throw new ApiError(500, 'token_generation_failed', 'Não foi possível gerar um identificador único. Tente novamente.');
}

// ---------------------------------------------------------------------------
// Autenticação
// ---------------------------------------------------------------------------

async function login({ req, env, url }: AdminRouteContext): Promise<Response> {
  requireSecret(env);
  const body = await readJsonBody(req, 4 * 1024);
  const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!username || !password || username.length > 64 || password.length > 200) {
    throw clientError(401, 'invalid_credentials', 'Usuário ou senha inválidos.');
  }

  const fingerprint = await clientFingerprint(req, env);
  const userHash = await sha256Hex(username);
  const ipLimit = await hitRateLimit(env, 'login:ip', fingerprint, 30, 900);
  if (!ipLimit.allowed) {
    throw new ApiError(429, 'rate_limited', 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.', {
      retryAfterSeconds: ipLimit.retryAfterSeconds,
    });
  }
  const userLimit = await hitRateLimit(env, 'login:user', userHash, 10, 900);
  if (!userLimit.allowed) {
    throw new ApiError(429, 'rate_limited', 'Muitas tentativas de login. Aguarde alguns minutos e tente novamente.', {
      retryAfterSeconds: userLimit.retryAfterSeconds,
    });
  }

  const now = Date.now();
  const admin = await env.DB.prepare(
    `SELECT id, username, display_name, password_hash, last_login_at, failed_attempts, locked_until, must_change_password
     FROM admins WHERE username = ?`,
  )
    .bind(username)
    .first<AdminRow>();

  if (admin?.locked_until && admin.locked_until > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((admin.locked_until - now) / 1000));
    throw new ApiError(429, 'account_locked', 'Conta temporariamente bloqueada por tentativas inválidas. Aguarde alguns minutos.', {
      retryAfterSeconds,
    });
  }

  let valid = false;
  if (admin) {
    valid = await verifyPassword(password, admin.password_hash);
  } else {
    // Executa uma verificação fictícia para reduzir diferenças de tempo.
    await verifyPassword(password, DUMMY_HASH);
  }

  if (!admin || !valid) {
    if (admin) {
      const lockUntil = admin.failed_attempts + 1 >= 5 ? now + 15 * 60 * 1000 : null;
      await env.DB.prepare(
        `UPDATE admins
         SET failed_attempts = failed_attempts + 1,
             locked_until = CASE WHEN failed_attempts + 1 >= 5 THEN ? ELSE locked_until END
         WHERE id = ?`,
      )
        .bind(lockUntil ?? now, admin.id)
        .run();
    }
    await logActivity(env, {
      actorType: 'admin',
      actorId: admin?.id ?? null,
      action: 'admin.login_failed',
      entityType: 'admin',
      entityId: admin?.id ?? null,
      metadata: { reason: 'invalid_credentials' },
    });
    throw clientError(401, 'invalid_credentials', 'Usuário ou senha inválidos.');
  }

  await env.DB.prepare(
    'UPDATE admins SET failed_attempts = 0, locked_until = NULL, last_login_at = ? WHERE id = ?',
  )
    .bind(now, admin.id)
    .run();

  // Remove sessões antigas do mesmo administrador antes de abrir uma nova.
  await env.DB.prepare('DELETE FROM admin_sessions WHERE admin_id = ? AND (expires_at <= ? OR revoked_at IS NOT NULL)')
    .bind(admin.id, now)
    .run();

  const session = await createAdminSession(env, admin.id);
  const cookie = buildSessionCookie(session.token, SESSION_TTL_MS / 1000, isSecureRequest(url));

  await logActivity(env, {
    actorType: 'admin',
    actorId: admin.id,
    action: 'admin.login',
    entityType: 'admin',
    entityId: admin.id,
  });

  return json(
    {
      admin: { id: admin.id, username: admin.username, displayName: admin.display_name },
      csrfToken: session.csrfToken,
      expiresAt: session.expiresAt,
    },
    200,
    { 'Set-Cookie': cookie },
  );
}

async function logout({ req, env, url, auth }: AdminRouteContext): Promise<Response> {
  await revokeAdminSession(env, auth.sessionId);
  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'admin.logout',
    entityType: 'admin',
    entityId: auth.adminId,
  });
  const cookie = buildSessionCookie('', 0, isSecureRequest(url));
  return json({ ok: true }, 200, { 'Set-Cookie': cookie });
}

async function currentSession({ auth }: AdminRouteContext): Promise<Response> {
  return json({
    admin: { id: auth.adminId, username: auth.username, displayName: auth.displayName },
    csrfToken: auth.csrfToken,
    expiresAt: auth.expiresAt,
  });
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

async function dashboard({ env }: AdminRouteContext): Promise<Response> {
  const now = Date.now();
  const todayUtc = new Date(now);
  const startOfToday = Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate());
  const startDay = startOfToday - 6 * 24 * 60 * 60 * 1000;

  const [totalsResult, dailyResult, logsResult] = await env.DB.batch([
    env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM capture_links) AS total_links,
        (SELECT COUNT(*) FROM capture_links WHERE revoked_at IS NULL AND status = 'active' AND expires_at > ? AND sessions_count < max_sessions) AS active_links,
        (SELECT COUNT(*) FROM capture_links WHERE status = 'expired' OR (revoked_at IS NULL AND status = 'active' AND expires_at <= ?)) AS expired_links,
        (SELECT COUNT(*) FROM capture_links WHERE revoked_at IS NOT NULL) AS revoked_links,
        (SELECT COUNT(*) FROM capture_links WHERE revoked_at IS NULL AND status = 'active' AND expires_at > ? AND sessions_count >= max_sessions) AS exhausted_links,
        (SELECT COUNT(*) FROM capture_sessions WHERE status = 'completed') AS completed_sessions,
        (SELECT COUNT(*) FROM capture_sessions) AS total_sessions,
        (SELECT COUNT(*) FROM photographs) AS total_photos,
        (SELECT COALESCE(SUM(size_bytes), 0) FROM photographs) AS storage_bytes`,
    ).bind(now, now, now),
    env.DB.prepare(
      `SELECT strftime('%Y-%m-%d', received_at / 1000, 'unixepoch') AS day,
              COUNT(*) AS photos,
              COALESCE(SUM(size_bytes), 0) AS bytes
       FROM photographs WHERE received_at >= ? GROUP BY day ORDER BY day`,
    ).bind(startDay),
    env.DB.prepare(
      `SELECT id, created_at, actor_type, action, entity_type, entity_id, metadata
       FROM activity_logs ORDER BY created_at DESC, id DESC LIMIT 12`,
    ),
  ]);

  const totals = (totalsResult?.results?.[0] as Record<string, number> | undefined) ?? {};
  const dailyRows = (dailyResult?.results ?? []) as Array<{ day: string; photos: number; bytes: number }>;
  const byDay = new Map(dailyRows.map((r) => [r.day, r]));

  const daily: Array<{ date: string; photos: number; bytes: number }> = [];
  for (let i = 0; i < 7; i += 1) {
    const date = new Date(startDay + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const row = byDay.get(date);
    daily.push({ date, photos: row?.photos ?? 0, bytes: row?.bytes ?? 0 });
  }

  const activity = ((logsResult?.results ?? []) as Array<{
    id: number;
    created_at: number;
    actor_type: string;
    action: string;
    entity_type: string | null;
    entity_id: string | null;
    metadata: string | null;
  }>).map((row) => ({
    id: row.id,
    createdAt: row.created_at,
    actorType: row.actor_type,
    action: row.action,
    entityType: row.entity_type,
    entityId: row.entity_id,
    metadata: safeJsonParse(row.metadata),
  }));

  return json({
    totals: {
      totalLinks: Number(totals.total_links ?? 0),
      activeLinks: Number(totals.active_links ?? 0),
      expiredLinks: Number(totals.expired_links ?? 0),
      revokedLinks: Number(totals.revoked_links ?? 0),
      exhaustedLinks: Number(totals.exhausted_links ?? 0),
      completedSessions: Number(totals.completed_sessions ?? 0),
      totalSessions: Number(totals.total_sessions ?? 0),
      totalPhotos: Number(totals.total_photos ?? 0),
      storageBytes: Number(totals.storage_bytes ?? 0),
    },
    daily,
    activity,
  });
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

async function listLinks({ env, url }: AdminRouteContext): Promise<Response> {
  const now = Date.now();
  const page = parseQueryInt(url.searchParams.get('page'), 1, 1, 100_000);
  const pageSize = parseQueryInt(url.searchParams.get('pageSize'), 10, 1, 50);
  const status = url.searchParams.get('status') ?? 'all';
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 80);

  const where: string[] = [];
  const whereParams: Array<string | number> = [];

  if (status === 'active') {
    where.push("l.revoked_at IS NULL AND l.status = 'active' AND l.expires_at > ? AND l.sessions_count < l.max_sessions");
    whereParams.push(now);
  } else if (status === 'expired') {
    where.push("(l.status = 'expired' OR (l.revoked_at IS NULL AND l.status = 'active' AND l.expires_at <= ?))");
    whereParams.push(now);
  } else if (status === 'revoked') {
    where.push('l.revoked_at IS NOT NULL');
  } else if (status === 'exhausted') {
    where.push("l.revoked_at IS NULL AND l.status = 'active' AND l.expires_at > ? AND l.sessions_count >= l.max_sessions");
    whereParams.push(now);
  }

  if (q) {
    const like = `%${escapeLike(q)}%`;
    where.push("(l.token LIKE ? ESCAPE '\\' OR l.owner_name LIKE ? ESCAPE '\\' OR l.purpose LIKE ? ESCAPE '\\')");
    whereParams.push(like, like, like);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
  const countStmt = env.DB.prepare(`SELECT COUNT(*) AS total FROM capture_links l ${whereSql}`).bind(...whereParams);
  const listStmt = env.DB.prepare(
    `SELECT l.*,
            CASE
              WHEN l.revoked_at IS NOT NULL THEN 'revoked'
              WHEN l.status = 'expired' OR l.expires_at <= ? THEN 'expired'
              WHEN l.sessions_count >= l.max_sessions THEN 'exhausted'
              ELSE 'active'
            END AS effective_status,
            (SELECT COUNT(*) FROM capture_sessions s WHERE s.link_id = l.id) AS stored_sessions,
            (SELECT COUNT(*) FROM photographs p WHERE p.link_id = l.id) AS stored_photos,
            (SELECT COALESCE(SUM(p.size_bytes), 0) FROM photographs p WHERE p.link_id = l.id) AS storage_bytes
     FROM capture_links l
     ${whereSql}
     ORDER BY l.created_at DESC
     LIMIT ? OFFSET ?`,
  ).bind(now, ...whereParams, pageSize, (page - 1) * pageSize);

  const [countResult, listResult] = await env.DB.batch([countStmt, listStmt]);
  const total = Number((countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  const rows = (listResult?.results ?? []) as Array<
    LinkRow & { stored_sessions: number; stored_photos: number; storage_bytes: number }
  >;

  return json({
    items: rows.map((row) => serializeLink(row, url.origin, now)),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
    status,
  });
}

async function getLink({ env, url, params }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Link');
  const row = await env.DB.prepare(
    `SELECT l.*,
            (SELECT COUNT(*) FROM capture_sessions s WHERE s.link_id = l.id) AS stored_sessions,
            (SELECT COUNT(*) FROM capture_sessions s WHERE s.link_id = l.id AND s.status = 'completed') AS completed_sessions,
            (SELECT COUNT(*) FROM photographs p WHERE p.link_id = l.id) AS stored_photos,
            (SELECT COALESCE(SUM(p.size_bytes), 0) FROM photographs p WHERE p.link_id = l.id) AS storage_bytes,
            (SELECT COUNT(*) FROM consent_records c WHERE c.link_id = l.id) AS consent_records
     FROM capture_links l WHERE l.id = ?`,
  )
    .bind(id)
    .first<
      LinkRow & {
        stored_sessions: number;
        completed_sessions: number;
        stored_photos: number;
        storage_bytes: number;
        consent_records: number;
      }
    >();
  if (!row) throw clientError(404, 'link_not_found', 'Link não encontrado.');
  return json({ link: serializeLink(row, url.origin, Date.now()) });
}

async function createLink({ req, env, url, auth }: AdminRouteContext): Promise<Response> {
  const body = await readJsonBody(req, DEFAULT_JSON_LIMIT);
  const settings = await getSettings(env);
  const now = Date.now();

  const ownerName = requireString(body, 'ownerName', { min: 2, max: 80, label: 'Responsável' });
  const purpose = requireString(body, 'purpose', { min: 3, max: 400, label: 'Finalidade', allowNewlines: true });
  const expiresInMinutes = optionalInt(body, 'expiresInMinutes', settings.defaultLinkTtlMinutes, {
    min: 5,
    max: 10_080,
    label: 'Validade',
  });
  const maxPhotos = optionalInt(body, 'maxPhotos', settings.maxPhotos, {
    min: 1,
    max: settings.maxPhotos,
    label: 'Quantidade máxima de fotografias',
  });
  const intervalSeconds = optionalInt(body, 'intervalSeconds', settings.intervalSeconds, {
    min: 1,
    max: 30,
    label: 'Intervalo entre fotos',
  });
  const maxSessions = optionalInt(body, 'maxSessions', settings.defaultMaxSessions, {
    min: 1,
    max: 100,
    label: 'Limite de utilizações',
  });
  const retentionDays = optionalInt(body, 'retentionDays', settings.retentionDays, {
    min: 1,
    max: settings.retentionDays,
    label: 'Prazo de retenção',
  });

  const token = await generateLinkToken(env);
  const id = randomId();
  const expiresAt = now + expiresInMinutes * 60 * 1000;

  await env.DB.prepare(
    `INSERT INTO capture_links
       (id, token, created_by, owner_name, purpose, created_at, expires_at, status, max_photos, interval_seconds, max_sessions, retention_days)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
  )
    .bind(id, token, auth.adminId, ownerName, purpose, now, expiresAt, maxPhotos, intervalSeconds, maxSessions, retentionDays)
    .run();

  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'link.created',
    entityType: 'link',
    entityId: id,
    metadata: { ownerName, maxPhotos, expiresAt, maxSessions, retentionDays },
  });

  const row = await env.DB.prepare('SELECT * FROM capture_links WHERE id = ?').bind(id).first<LinkRow>();
  if (!row) throw new ApiError(500, 'link_create_failed', 'Não foi possível criar o link.');

  return json({ link: serializeLink(row, url.origin, now) }, 201);
}

async function deleteLink({ env, url, params, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Link');
  const purge = url.searchParams.get('purge') === '1' || url.searchParams.get('purge') === 'true';
  const row = await env.DB.prepare('SELECT id, token, status, revoked_at FROM capture_links WHERE id = ?')
    .bind(id)
    .first<{ id: string; token: string; status: string; revoked_at: number | null }>();
  if (!row) throw clientError(404, 'link_not_found', 'Link não encontrado.');

  const now = Date.now();

  if (!purge) {
    if (row.revoked_at === null) {
      await env.DB.prepare("UPDATE capture_links SET status = 'revoked', revoked_at = ? WHERE id = ?").bind(now, id).run();
      await logActivity(env, {
        actorType: 'admin',
        actorId: auth.adminId,
        action: 'link.revoked',
        entityType: 'link',
        entityId: id,
      });
    }
    return json({ revoked: true, id });
  }

  const photoRows = await env.DB.prepare('SELECT r2_key FROM photographs WHERE link_id = ?').bind(id).all<{ r2_key: string }>();
  const keys = (photoRows.results ?? []).map((r) => r.r2_key);
  try {
    await deleteR2Keys(env, keys);
  } catch (error) {
    console.error('[photolink] falha ao excluir objetos R2 do link:', error instanceof Error ? error.message : 'unknown');
    throw new ApiError(502, 'storage_delete_failed', 'Não foi possível excluir os arquivos do armazenamento. Tente novamente.');
  }

  const sessionCount = await env.DB.prepare('SELECT COUNT(*) AS total FROM capture_sessions WHERE link_id = ?')
    .bind(id)
    .first<{ total: number }>();

  await env.DB.batch([
    env.DB.prepare('DELETE FROM photographs WHERE link_id = ?').bind(id),
    env.DB.prepare('UPDATE consent_records SET session_id = NULL WHERE link_id = ?').bind(id),
    env.DB.prepare('DELETE FROM capture_sessions WHERE link_id = ?').bind(id),
    env.DB.prepare('DELETE FROM consent_records WHERE link_id = ?').bind(id),
    env.DB.prepare('DELETE FROM capture_links WHERE id = ?').bind(id),
  ]);

  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'link.purged',
    entityType: 'link',
    entityId: id,
    metadata: { photos: keys.length, sessions: Number(sessionCount?.total ?? 0) },
  });

  return json({ purged: true, id, deletedPhotos: keys.length });
}

async function downloadLinkZip({ env, url, params, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Link');
  const link = await env.DB.prepare('SELECT id, token, owner_name FROM capture_links WHERE id = ?')
    .bind(id)
    .first<{ id: string; token: string; owner_name: string }>();
  if (!link) throw clientError(404, 'link_not_found', 'Link não encontrado.');

  const stats = await env.DB.prepare('SELECT COUNT(*) AS total, COALESCE(SUM(size_bytes), 0) AS bytes FROM photographs WHERE link_id = ?')
    .bind(id)
    .first<{ total: number; bytes: number }>();
  const total = Number(stats?.total ?? 0);
  if (total === 0) throw clientError(404, 'no_photos', 'Este link ainda não possui fotografias.');
  if (total > ZIP_MAX_PHOTOS || Number(stats?.bytes ?? 0) > ZIP_MAX_BYTES) {
    throw new ApiError(
      413,
      'zip_too_large',
      'O conjunto é grande demais para um único ZIP dentro dos limites do plano gratuito. Baixe as sessões individualmente.',
    );
  }

  const photos = await env.DB.prepare(
    `SELECT p.id, p.session_id, p.r2_key, p.sequence, p.received_at, s.created_at AS session_created_at
     FROM photographs p JOIN capture_sessions s ON s.id = p.session_id
     WHERE p.link_id = ? ORDER BY s.created_at ASC, p.sequence ASC`,
  )
    .bind(id)
    .all<PhotoListRow & { r2_key: string; session_created_at: number }>();

  const entries: ZipEntry[] = [];
  for (const photo of photos.results ?? []) {
    const object = await env.PHOTOS.get(photo.r2_key);
    if (!object) continue;
    entries.push({
      name: `sessao-${photo.session_id.slice(0, 8)}/foto-${String(photo.sequence).padStart(2, '0')}.jpg`,
      data: new Uint8Array(await object.arrayBuffer()),
      modifiedAt: photo.received_at,
    });
  }
  if (entries.length === 0) throw clientError(404, 'no_photos', 'Nenhuma fotografia disponível para download.');

  const zip = createZip(entries);
  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'link.zip_downloaded',
    entityType: 'link',
    entityId: id,
    metadata: { photos: entries.length },
  });
  return zipResponse(zip, `photolink_${link.token.slice(0, 8)}.zip`);
}

// ---------------------------------------------------------------------------
// Sessões e galeria
// ---------------------------------------------------------------------------

async function listSessions({ env, url }: AdminRouteContext): Promise<Response> {
  const page = parseQueryInt(url.searchParams.get('page'), 1, 1, 100_000);
  const pageSize = parseQueryInt(url.searchParams.get('limit'), 10, 1, 50);
  const linkId = url.searchParams.get('linkId');
  const status = url.searchParams.get('status') ?? 'all';

  const where: string[] = [];
  const whereParams: Array<string | number> = [];

  if (linkId) {
    assertId(linkId, 'Link');
    where.push('s.link_id = ?');
    whereParams.push(linkId);
  }
  if (status === 'active' || status === 'completed' || status === 'abandoned') {
    where.push('s.status = ?');
    whereParams.push(status);
  }
  const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const countStmt = env.DB.prepare(`SELECT COUNT(*) AS total FROM capture_sessions s ${whereSql}`).bind(...whereParams);
  const listStmt = env.DB.prepare(
    `SELECT s.id, s.link_id, s.status, s.created_at, s.expires_at, s.completed_at, s.photos_count, s.last_photo_at, s.consent_id,
            l.token AS link_token, l.owner_name, l.purpose, l.max_photos, l.retention_days,
            (SELECT COUNT(*) FROM photographs p WHERE p.session_id = s.id) AS stored_photos,
            (SELECT p.id FROM photographs p WHERE p.session_id = s.id ORDER BY p.sequence ASC LIMIT 1) AS cover_photo_id,
            (SELECT c.accepted_at FROM consent_records c WHERE c.id = s.consent_id) AS consent_accepted_at
     FROM capture_sessions s JOIN capture_links l ON l.id = s.link_id
     ${whereSql}
     ORDER BY s.created_at DESC
     LIMIT ? OFFSET ?`,
  ).bind(...whereParams, pageSize, (page - 1) * pageSize);

  const [countResult, listResult] = await env.DB.batch([countStmt, listStmt]);
  const total = Number((countResult?.results?.[0] as { total?: number } | undefined)?.total ?? 0);
  const rows = (listResult?.results ?? []) as SessionListRow[];

  const photosBySession = new Map<string, ReturnType<typeof serializePhoto>[]>();
  if (rows.length > 0) {
    const placeholders = rows.map(() => '?').join(',');
    const photosResult = await env.DB.prepare(
      `SELECT id, session_id, link_id, sequence, size_bytes, width, height, sha256, captured_at, received_at
       FROM photographs WHERE session_id IN (${placeholders}) ORDER BY sequence ASC`,
    )
      .bind(...rows.map((r) => r.id))
      .all<PhotoListRow>();
    for (const photo of photosResult.results ?? []) {
      const list = photosBySession.get(photo.session_id) ?? [];
      list.push(serializePhoto(photo));
      photosBySession.set(photo.session_id, list);
    }
  }

  return json({
    items: rows.map((row) => ({ ...serializeSession(row), photos: photosBySession.get(row.id) ?? [] })),
    page,
    pageSize,
    total,
    totalPages: Math.max(1, Math.ceil(total / pageSize)),
  });
}

async function getSession({ env, params }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Sessão');
  const row = await env.DB.prepare(
    `SELECT s.id, s.link_id, s.status, s.created_at, s.expires_at, s.completed_at, s.photos_count, s.last_photo_at, s.consent_id,
            l.token AS link_token, l.owner_name, l.purpose, l.max_photos, l.retention_days,
            (SELECT COUNT(*) FROM photographs p WHERE p.session_id = s.id) AS stored_photos,
            (SELECT p.id FROM photographs p WHERE p.session_id = s.id ORDER BY p.sequence ASC LIMIT 1) AS cover_photo_id
     FROM capture_sessions s JOIN capture_links l ON l.id = s.link_id
     WHERE s.id = ?`,
  )
    .bind(id)
    .first<SessionListRow>();
  if (!row) throw clientError(404, 'session_not_found', 'Sessão não encontrada.');

  const photosResult = await env.DB.prepare(
    `SELECT id, session_id, link_id, sequence, size_bytes, width, height, sha256, captured_at, received_at
     FROM photographs WHERE session_id = ? ORDER BY sequence ASC`,
  )
    .bind(id)
    .all<PhotoListRow>();

  const photos = (photosResult.results ?? []).map(serializePhoto);

  const consent = row.consent_id
    ? await env.DB.prepare(
        'SELECT id, accepted_at, consent_version, consent_text_hash FROM consent_records WHERE id = ? AND link_id = ?',
      )
        .bind(row.consent_id, row.link_id)
        .first<{ id: string; accepted_at: number; consent_version: string; consent_text_hash: string }>()
    : null;

  return json({
    session: serializeSession(row),
    consent: consent
      ? {
          acceptedAt: consent.accepted_at,
          version: consent.consent_version,
          textHash: consent.consent_text_hash,
        }
      : null,
    photos,
  });
}

async function getPhoto({ env, params, url, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Fotografia');
  const photo = await env.DB.prepare(
    `SELECT p.id, p.link_id, p.r2_key, p.sequence, p.sha256, p.content_type, l.token AS link_token
     FROM photographs p JOIN capture_links l ON l.id = p.link_id WHERE p.id = ?`,
  )
    .bind(id)
    .first<{ id: string; link_id: string; r2_key: string; sequence: number; sha256: string; content_type: string; link_token: string }>();
  if (!photo) throw clientError(404, 'photo_not_found', 'Fotografia não encontrada.');

  const object = await env.PHOTOS.get(photo.r2_key);
  if (!object) throw clientError(404, 'photo_not_found', 'Arquivo da fotografia não encontrado no armazenamento.');

  const download = url.searchParams.get('download') === '1';
  const filename = `photolink_${photo.link_token.slice(0, 6)}_${String(photo.sequence).padStart(2, '0')}.jpg`;
  const headers = new Headers({
    'Content-Type': 'image/jpeg',
    'Content-Length': String(object.size),
    'Cache-Control': 'private, no-store, max-age=0',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${filename}"`,
    'X-Content-Type-Options': 'nosniff',
    'ETag': `"${photo.sha256}"`,
    'Accept-Ranges': 'none',
  });

  // Log apenas downloads explícitos, para não poluir o histórico com miniaturas.
  if (download) {
    await logActivity(env, {
      actorType: 'admin',
      actorId: auth.adminId,
      action: 'photo.downloaded',
      entityType: 'photo',
      entityId: photo.id,
      metadata: { linkId: photo.link_id, sequence: photo.sequence },
    });
  }

  return new Response(object.body, { status: 200, headers });
}

async function deletePhoto({ env, params, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Fotografia');
  const photo = await env.DB.prepare('SELECT id, session_id, link_id, r2_key, sequence FROM photographs WHERE id = ?')
    .bind(id)
    .first<{ id: string; session_id: string; link_id: string; r2_key: string; sequence: number }>();
  if (!photo) throw clientError(404, 'photo_not_found', 'Fotografia não encontrada.');

  try {
    await env.PHOTOS.delete(photo.r2_key);
  } catch (error) {
    console.error('[photolink] falha ao excluir objeto R2:', error instanceof Error ? error.message : 'unknown');
    throw new ApiError(502, 'storage_delete_failed', 'Não foi possível excluir o arquivo do armazenamento. Tente novamente.');
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM photographs WHERE id = ?').bind(id),
    env.DB.prepare('UPDATE capture_sessions SET photos_count = MAX(0, photos_count - 1) WHERE id = ?').bind(photo.session_id),
    env.DB.prepare('UPDATE capture_links SET photos_count = MAX(0, photos_count - 1) WHERE id = ?').bind(photo.link_id),
  ]);

  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'photo.deleted',
    entityType: 'photo',
    entityId: id,
    metadata: { linkId: photo.link_id, sessionId: photo.session_id, sequence: photo.sequence },
  });

  return json({ deleted: true, id });
}

async function deleteSession({ env, params, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Sessão');
  const session = await env.DB.prepare('SELECT id, link_id FROM capture_sessions WHERE id = ?')
    .bind(id)
    .first<{ id: string; link_id: string }>();
  if (!session) throw clientError(404, 'session_not_found', 'Sessão não encontrada.');

  const photoRows = await env.DB.prepare('SELECT id, r2_key FROM photographs WHERE session_id = ?').bind(id).all<{ id: string; r2_key: string }>();
  const keys = (photoRows.results ?? []).map((r) => r.r2_key);

  try {
    await deleteR2Keys(env, keys);
  } catch (error) {
    console.error('[photolink] falha ao excluir objetos R2 da sessão:', error instanceof Error ? error.message : 'unknown');
    throw new ApiError(502, 'storage_delete_failed', 'Não foi possível excluir os arquivos do armazenamento. Tente novamente.');
  }

  await env.DB.batch([
    env.DB.prepare('DELETE FROM photographs WHERE session_id = ?').bind(id),
    env.DB.prepare('UPDATE consent_records SET session_id = NULL WHERE session_id = ?').bind(id),
    env.DB.prepare('DELETE FROM capture_sessions WHERE id = ?').bind(id),
    env.DB.prepare('UPDATE capture_links SET photos_count = MAX(0, photos_count - ?) WHERE id = ?').bind(keys.length, session.link_id),
  ]);

  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'session.deleted',
    entityType: 'session',
    entityId: id,
    metadata: { linkId: session.link_id, photos: keys.length },
  });

  return json({ deleted: true, id, deletedPhotos: keys.length });
}

async function downloadSessionZip({ env, params, auth }: AdminRouteContext): Promise<Response> {
  const id = assertId(params.id, 'Sessão');
  const session = await env.DB.prepare(
    `SELECT s.id, l.token AS link_token FROM capture_sessions s JOIN capture_links l ON l.id = s.link_id WHERE s.id = ?`,
  )
    .bind(id)
    .first<{ id: string; link_token: string }>();
  if (!session) throw clientError(404, 'session_not_found', 'Sessão não encontrada.');

  const photoRows = await env.DB.prepare(
    'SELECT r2_key, sequence, received_at FROM photographs WHERE session_id = ? ORDER BY sequence ASC',
  )
    .bind(id)
    .all<{ r2_key: string; sequence: number; received_at: number }>();
  const photos = photoRows.results ?? [];
  if (photos.length === 0) throw clientError(404, 'no_photos', 'Esta sessão não possui fotografias.');

  const entries: ZipEntry[] = [];
  let totalBytes = 0;
  for (const photo of photos) {
    const object = await env.PHOTOS.get(photo.r2_key);
    if (!object) continue;
    const data = new Uint8Array(await object.arrayBuffer());
    totalBytes += data.length;
    if (totalBytes > 90_000_000) {
      throw new ApiError(413, 'zip_too_large', 'As fotografias excedem o limite de memória para geração do ZIP.');
    }
    entries.push({
      name: `fotos/foto-${String(photo.sequence).padStart(2, '0')}.jpg`,
      data,
      modifiedAt: photo.received_at,
    });
  }
  if (entries.length === 0) throw clientError(404, 'no_photos', 'Nenhuma fotografia disponível para download.');

  const zip = createZip(entries);
  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'session.zip_downloaded',
    entityType: 'session',
    entityId: id,
    metadata: { photos: entries.length },
  });
  return zipResponse(zip, `photolink_${session.link_token.slice(0, 6)}_${id.slice(0, 8)}.zip`);
}

// ---------------------------------------------------------------------------
// Configurações
// ---------------------------------------------------------------------------

async function getSettingsHandler({ env, auth }: AdminRouteContext): Promise<Response> {
  const settings = await getSettings(env);
  return json({
    settings: serializeSettings(settings),
    admin: { id: auth.adminId, username: auth.username, displayName: auth.displayName },
    limits: {
      maxPhotos: { min: 1, max: 10 },
      intervalSeconds: { min: 1, max: 30 },
      retentionDays: { min: 1, max: 365 },
      maxImageBytes: { min: 100_000, max: 2_000_000 },
      linkTtlMinutes: { min: 5, max: 10_080, presets: EXPIRY_PRESETS },
      maxSessions: { min: 1, max: 100 },
    },
    passwordIterations: parsePositiveInt(env.PASSWORD_ITERATIONS, DEFAULT_PASSWORD_ITERATIONS),
  });
}

async function updateSettings({ req, env, auth }: AdminRouteContext): Promise<Response> {
  const body = await readJsonBody(req, DEFAULT_JSON_LIMIT);
  const settings: AppSettings = {
    platformName: requireString(body, 'platformName', { min: 2, max: 60, label: 'Nome da plataforma' }),
    adminDisplayName: requireString(body, 'adminDisplayName', { min: 2, max: 80, label: 'Nome do administrador' }),
    supportEmail: optionalEmail(body, 'supportEmail', 'E-mail de contato', 120),
    maxPhotos: requireInt(body, 'maxPhotos', { min: 1, max: 10, label: 'Quantidade máxima de fotos' }),
    intervalSeconds: requireInt(body, 'intervalSeconds', { min: 1, max: 30, label: 'Intervalo de captura' }),
    retentionDays: requireInt(body, 'retentionDays', { min: 1, max: 365, label: 'Prazo de retenção' }),
    maxImageBytes: requireInt(body, 'maxImageBytes', { min: 100_000, max: 2_000_000, label: 'Tamanho máximo da imagem' }),
    defaultLinkTtlMinutes: requireInt(body, 'defaultLinkTtlMinutes', { min: 5, max: 10_080, label: 'Validade padrão dos links' }),
    defaultMaxSessions: requireInt(body, 'defaultMaxSessions', { min: 1, max: 100, label: 'Limite padrão de utilizações' }),
  };

  await setSettings(env, settings, auth.adminId);
  await logActivity(env, {
    actorType: 'admin',
    actorId: auth.adminId,
    action: 'settings.updated',
    entityType: 'settings',
    entityId: 'application',
    metadata: {
      platformName: settings.platformName,
      maxPhotos: settings.maxPhotos,
      intervalSeconds: settings.intervalSeconds,
      retentionDays: settings.retentionDays,
      maxImageBytes: settings.maxImageBytes,
      defaultLinkTtlMinutes: settings.defaultLinkTtlMinutes,
      defaultMaxSessions: settings.defaultMaxSessions,
    },
  });

  return json({
    settings: serializeSettings(settings),
    admin: { id: auth.adminId, username: auth.username, displayName: settings.adminDisplayName },
  });
}

// ---------------------------------------------------------------------------
// Roteamento administrativo
// ---------------------------------------------------------------------------

const adminRoutes: AdminRoute[] = [
  { method: 'POST', path: '/api/admin/login', handler: login, public: true },
  { method: 'POST', path: '/api/admin/logout', handler: logout },
  { method: 'GET', path: '/api/admin/session', handler: currentSession },
  { method: 'GET', path: '/api/admin/dashboard', handler: dashboard },
  { method: 'GET', path: '/api/admin/links', handler: listLinks },
  { method: 'POST', path: '/api/admin/links', handler: createLink },
  { method: 'GET', path: '/api/admin/links/:id', handler: getLink },
  { method: 'GET', path: '/api/admin/links/:id/zip', handler: downloadLinkZip },
  { method: 'DELETE', path: '/api/admin/links/:id', handler: deleteLink },
  { method: 'GET', path: '/api/admin/sessions', handler: listSessions },
  { method: 'GET', path: '/api/admin/sessions/:id', handler: getSession },
  { method: 'GET', path: '/api/admin/sessions/:id/zip', handler: downloadSessionZip },
  { method: 'DELETE', path: '/api/admin/sessions/:id', handler: deleteSession },
  { method: 'GET', path: '/api/admin/photos/:id', handler: getPhoto },
  { method: 'DELETE', path: '/api/admin/photos/:id', handler: deletePhoto },
  { method: 'GET', path: '/api/admin/settings', handler: getSettingsHandler },
  { method: 'PUT', path: '/api/admin/settings', handler: updateSettings },
];

export async function handleAdmin(req: Request, env: Env, url: URL): Promise<Response> {
  requireSecret(env);
  const match = findRoute<AdminRouteContext>(adminRoutes, req.method, url.pathname);
  if (!match) throw new ApiError(404, 'not_found', 'Endpoint administrativo não encontrado.');
  if ('methodMismatch' in match) throw methodNotAllowed();

  const { params } = match;
  const route = match.route as AdminRoute;
  let auth: AdminAuth | null = null;

  if (route.public) {
    assertSameOrigin(req, url);
  } else {
    auth = await getAdminAuth(req, env);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      assertSameOrigin(req, url);
      assertCsrf(req, auth);
    }
  }

  return route.handler({ req, env, url, params, auth: auth as AdminAuth });
}
