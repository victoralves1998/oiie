import type { Env, LinkRow } from '../types';
import { buildConsentText, consentTextHash, CONSENT_VERSION } from '../lib/consent';
import { randomId, randomToken, sha256Hex, timingSafeEqual } from '../lib/crypto';
import { readJpegDimensions, isJpeg } from '../lib/images';
import { json, ApiError, readJsonBody } from '../lib/http';
import { clientFingerprint, enforceRateLimit } from '../lib/ratelimit';
import type { RouteContext, RouteDefinition } from '../lib/router';
import { getSettings } from '../lib/settings';
import { requireString, requireTrue, assertId } from '../lib/validation';
import { logActivity } from '../lib/log';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,80}$/;
const MAX_UPLOAD_OVERHEAD = 64 * 1024;

type PublicLink = LinkRow;

async function findLink(env: Env, token: string): Promise<PublicLink | null> {
  if (!TOKEN_RE.test(token)) return null;
  return env.DB.prepare('SELECT * FROM capture_links WHERE token = ?').bind(token).first<PublicLink>();
}

function unavailable(link: PublicLink, now: number): ApiError | null {
  if (link.revoked_at !== null || link.status === 'revoked') {
    return new ApiError(410, 'link_revoked', 'Este link foi revogado pelo responsável e não aceita mais capturas.');
  }
  if (link.status === 'expired' || link.expires_at <= now) {
    return new ApiError(410, 'link_expired', 'Este link expirou. Solicite um novo link ao responsável.');
  }
  if (link.sessions_count >= link.max_sessions || link.status === 'exhausted') {
    return new ApiError(410, 'link_exhausted', 'Este link já atingiu o limite de utilizações.');
  }
  if (link.status !== 'active') {
    return new ApiError(410, 'link_unavailable', 'Este link não está disponível.');
  }
  return null;
}

function linkPayload(link: PublicLink, settings: Awaited<ReturnType<typeof getSettings>>) {
  return {
    token: link.token,
    ownerName: link.owner_name,
    purpose: link.purpose,
    maxPhotos: link.max_photos,
    intervalSeconds: link.interval_seconds,
    maxSessions: link.max_sessions,
    sessionsRemaining: Math.max(0, link.max_sessions - link.sessions_count),
    expiresAt: link.expires_at,
    createdAt: link.created_at,
    retentionDays: link.retention_days,
    maxImageBytes: settings.maxImageBytes,
    platformName: settings.platformName,
    supportEmail: settings.supportEmail,
  };
}

function bearerToken(req: Request): string {
  const header = req.headers.get('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) {
    throw new ApiError(401, 'session_required', 'Sessão de captura não autenticada.');
  }
  const token = header.slice(7).trim();
  if (token.length < 20 || token.length > 200) {
    throw new ApiError(401, 'session_required', 'Sessão de captura não autenticada.');
  }
  return token;
}

interface SessionWithLink {
  session_id: string;
  secret_hash: string;
  session_status: string;
  session_expires_at: number;
  session_photos: number;
  link_id: string;
  token: string;
  owner_name: string;
  purpose: string;
  link_status: string;
  link_expires_at: number;
  revoked_at: number | null;
  max_photos: number;
  retention_days: number;
}

async function loadSession(
  env: Env,
  sessionId: string,
  secret: string,
  opts: { allowCompleted?: boolean } = {},
): Promise<SessionWithLink> {
  const row = await env.DB.prepare(
    `SELECT s.id AS session_id, s.secret_hash, s.status AS session_status, s.expires_at AS session_expires_at,
            s.photos_count AS session_photos, s.link_id,
            l.token, l.owner_name, l.purpose, l.status AS link_status, l.expires_at AS link_expires_at,
            l.revoked_at, l.max_photos, l.retention_days
     FROM capture_sessions s JOIN capture_links l ON l.id = s.link_id
     WHERE s.id = ?`,
  )
    .bind(sessionId)
    .first<SessionWithLink>();

  if (!row) throw new ApiError(401, 'session_invalid', 'Sessão de captura inválida.');
  const providedHash = await sha256Hex(secret);
  if (!timingSafeEqual(providedHash, row.secret_hash)) {
    throw new ApiError(401, 'session_invalid', 'Sessão de captura inválida.');
  }
  const now = Date.now();
  if (row.session_status === 'completed' && opts.allowCompleted) {
    return row;
  }
  if (row.session_status !== 'active') {
    throw new ApiError(409, 'session_closed', 'Esta sessão de captura já foi encerrada.');
  }
  if (row.session_expires_at <= now) {
    throw new ApiError(410, 'session_expired', 'A sessão de captura expirou. Solicite um novo link.');
  }
  if (row.revoked_at !== null || row.link_status === 'revoked') {
    throw new ApiError(410, 'link_revoked', 'O link foi revogado pelo responsável.');
  }
  if (row.link_expires_at <= now || row.link_status === 'expired') {
    throw new ApiError(410, 'link_expired', 'O link expirou antes da conclusão da captura.');
  }
  return row;
}

async function deleteR2ObjectBestEffort(env: Env, key: string): Promise<void> {
  try {
    await env.PHOTOS.delete(key);
  } catch (error) {
    console.error('[photolink] falha ao remover objeto R2 órfão:', error instanceof Error ? error.message : 'unknown');
  }
}

// ---------------------------------------------------------------------------
// GET /api/public/config
// ---------------------------------------------------------------------------
async function publicConfig({ env }: RouteContext): Promise<Response> {
  const settings = await getSettings(env);
  return json({
    platformName: settings.platformName,
    supportEmail: settings.supportEmail,
    retentionDays: settings.retentionDays,
    privacyPath: '/privacidade',
  });
}

// ---------------------------------------------------------------------------
// GET /api/public/links/:token
// ---------------------------------------------------------------------------
async function getLink({ env, params }: RouteContext): Promise<Response> {
  const token = params.token ?? '';
  const link = await findLink(env, token);
  if (!link) {
    throw new ApiError(404, 'link_not_found', 'Link não encontrado. Verifique o endereço recebido.');
  }
  const error = unavailable(link, Date.now());
  if (error) throw error;

  const settings = await getSettings(env);

  return json({
    valid: true,
    link: linkPayload(link, settings),
    consent: {
      version: CONSENT_VERSION,
      text: buildConsentText(settings, link),
    },
    platform: {
      name: settings.platformName,
      supportEmail: settings.supportEmail,
    },
  });
}

// ---------------------------------------------------------------------------
// POST /api/public/links/:token/consent
// ---------------------------------------------------------------------------
async function acceptConsent({ req, env, params }: RouteContext): Promise<Response> {
  const token = params.token ?? '';
  const link = await findLink(env, token);
  if (!link) throw new ApiError(404, 'link_not_found', 'Link não encontrado.');
  const now = Date.now();
  const error = unavailable(link, now);
  if (error) throw error;

  const fingerprint = await clientFingerprint(req, env);
  await enforceRateLimit(env, 'consent:ip', fingerprint, 20, 600, 'Muitas tentativas. Aguarde alguns minutos.');
  await enforceRateLimit(env, 'consent:link', link.id, 60, 600, 'Este link recebeu muitas tentativas. Aguarde alguns minutos.');

  const body = await readJsonBody(req, 8 * 1024);
  requireTrue(body, 'accepted', 'É necessário aceitar o consentimento para continuar.');
  const version = requireString(body, 'consentVersion', { max: 40, label: 'Versão do consentimento' });
  if (version !== CONSENT_VERSION) {
    throw new ApiError(409, 'consent_changed', 'O texto de consentimento foi atualizado. Recarregue a página e leia novamente.');
  }

  const settings = await getSettings(env);
  const text = buildConsentText(settings, link);
  const hash = await consentTextHash(text);
  const consentId = randomToken(24);
  const expiresAt = now + 15 * 60 * 1000;
  await env.DB.prepare(
    `INSERT INTO consent_records (id, link_id, consent_version, consent_text_hash, accepted_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  )
    .bind(consentId, link.id, CONSENT_VERSION, hash, now, expiresAt)
    .run();

  return json(
    { consentId, consentVersion: CONSENT_VERSION, acceptedAt: now, expiresAt },
    201,
  );
}

// ---------------------------------------------------------------------------
// POST /api/public/links/:token/sessions
// ---------------------------------------------------------------------------
async function createCaptureSession({ req, env, params }: RouteContext): Promise<Response> {
  const token = params.token ?? '';
  const link = await findLink(env, token);
  if (!link) throw new ApiError(404, 'link_not_found', 'Link não encontrado.');
  const now = Date.now();
  const error = unavailable(link, now);
  if (error) throw error;

  const fingerprint = await clientFingerprint(req, env);
  await enforceRateLimit(env, 'session:ip', fingerprint, 15, 600, 'Muitas tentativas. Aguarde alguns minutos.');
  await enforceRateLimit(env, 'session:link', link.id, 30, 600, 'Este link recebeu muitas tentativas. Aguarde alguns minutos.');

  const body = await readJsonBody(req, 8 * 1024);
  const consentId = requireString(body, 'consentId', { min: 20, max: 100, label: 'Consentimento' });

  const consent = await env.DB.prepare(
    'SELECT id, session_id, expires_at FROM consent_records WHERE id = ? AND link_id = ?',
  )
    .bind(consentId, link.id)
    .first<{ id: string; session_id: string | null; expires_at: number }>();
  if (!consent || consent.session_id !== null || consent.expires_at <= now) {
    throw new ApiError(409, 'consent_invalid', 'Consentimento inválido ou expirado. Recarregue a página e tente novamente.');
  }

  const sessionId = randomId();
  const secret = randomToken(32);
  const secretHash = await sha256Hex(secret);
  const sessionExpiresAt = Math.min(link.expires_at, now + 60 * 60 * 1000);

  const reserve = await env.DB.prepare(
    `UPDATE capture_links
     SET sessions_count = sessions_count + 1,
         status = CASE WHEN sessions_count + 1 >= max_sessions THEN 'exhausted' ELSE status END
     WHERE id = ? AND revoked_at IS NULL AND status = 'active' AND expires_at > ? AND sessions_count < max_sessions
     RETURNING sessions_count`,
  )
    .bind(link.id, now)
    .first<{ sessions_count: number }>();

  if (!reserve) {
    throw new ApiError(410, 'link_unavailable', 'Este link não está mais disponível para novas capturas.');
  }

  try {
    await env.DB.prepare(
      `INSERT INTO capture_sessions (id, link_id, secret_hash, status, consent_id, created_at, expires_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?)`,
    )
      .bind(sessionId, link.id, secretHash, consentId, now, sessionExpiresAt)
      .run();
  } catch (err) {
    await env.DB.prepare(
      `UPDATE capture_links
       SET sessions_count = MAX(0, sessions_count - 1),
           status = CASE WHEN status = 'exhausted' AND sessions_count - 1 < max_sessions THEN 'active' ELSE status END
       WHERE id = ?`,
    )
      .bind(link.id)
      .run();
    console.error('[photolink] falha ao criar sessão:', err instanceof Error ? err.message : 'unknown');
    throw new ApiError(409, 'session_conflict', 'Não foi possível iniciar a captura. Recarregue a página e tente novamente.');
  }

  const consumed = await env.DB.prepare(
    'UPDATE consent_records SET session_id = ? WHERE id = ? AND link_id = ? AND session_id IS NULL',
  )
    .bind(sessionId, consentId, link.id)
    .run();

  if ((consumed.meta.changes ?? 0) !== 1) {
    await env.DB.prepare('DELETE FROM capture_sessions WHERE id = ?').bind(sessionId).run();
    await env.DB.prepare(
      `UPDATE capture_links
       SET sessions_count = MAX(0, sessions_count - 1),
           status = CASE WHEN status = 'exhausted' AND sessions_count - 1 < max_sessions THEN 'active' ELSE status END
       WHERE id = ?`,
    )
      .bind(link.id)
      .run();
    throw new ApiError(409, 'consent_invalid', 'Consentimento já utilizado. Recarregue a página e tente novamente.');
  }

  const settings = await getSettings(env);

  return json(
    {
      sessionId,
      sessionSecret: secret,
      maxPhotos: link.max_photos,
      intervalSeconds: link.interval_seconds,
      expiresAt: sessionExpiresAt,
      maxImageBytes: settings.maxImageBytes,
      ownerName: link.owner_name,
      purpose: link.purpose,
    },
    201,
  );
}

// ---------------------------------------------------------------------------
// POST /api/public/sessions/:id/photos
// ---------------------------------------------------------------------------
async function uploadPhoto({ req, env, params }: RouteContext): Promise<Response> {
  const sessionId = assertId(params.id, 'Sessão');
  const secret = bearerToken(req);
  const session = await loadSession(env, sessionId, secret);

  const fingerprint = await clientFingerprint(req, env);
  await enforceRateLimit(env, 'photo:session', sessionId, 30, 60, 'Muitos envios em sequência. Aguarde um instante.');
  await enforceRateLimit(env, 'photo:ip', fingerprint, 90, 60, 'Muitos envios em sequência. Aguarde um instante.');

  const settings = await getSettings(env);
  const maxBytes = Math.min(settings.maxImageBytes, 2_000_000);

  const contentType = (req.headers.get('Content-Type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'image/jpeg' && contentType !== 'image/jpg') {
    throw new ApiError(415, 'invalid_content_type', 'Envie a fotografia como image/jpeg.');
  }

  const contentLength = Number(req.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes + MAX_UPLOAD_OVERHEAD) {
    throw new ApiError(413, 'photo_too_large', `A fotografia excede o limite de ${Math.round(maxBytes / 1024)} KB.`);
  }

  const sequenceRaw = req.headers.get('X-Photo-Sequence') ?? '';
  const sequence = Number(sequenceRaw);
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > session.max_photos) {
    throw new ApiError(400, 'invalid_sequence', `A sequência deve estar entre 1 e ${session.max_photos}.`);
  }

  if (session.session_photos >= session.max_photos) {
    throw new ApiError(409, 'session_full', 'Esta sessão já recebeu o número máximo de fotografias.');
  }

  const buffer = await req.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new ApiError(413, 'photo_too_large', `A fotografia excede o limite de ${Math.round(maxBytes / 1024)} KB.`);
  }
  if (buffer.byteLength < 512) {
    throw new ApiError(422, 'photo_invalid', 'Arquivo de imagem inválido ou muito pequeno.');
  }

  const bytes = new Uint8Array(buffer);
  if (!isJpeg(bytes)) {
    throw new ApiError(422, 'photo_invalid', 'O arquivo enviado não é um JPEG válido.');
  }

  const sha256 = await sha256Hex(bytes);
  const clientHash = (req.headers.get('X-Content-SHA256') ?? '').trim().toLowerCase();
  if (clientHash && !timingSafeEqual(clientHash, sha256)) {
    throw new ApiError(422, 'integrity_mismatch', 'A verificação de integridade da imagem falhou. Tente novamente.');
  }

  const existing = await env.DB.prepare(
    'SELECT id, sequence, sha256, size_bytes, received_at, width, height FROM photographs WHERE session_id = ? AND (sequence = ? OR sha256 = ?) LIMIT 1',
  )
    .bind(sessionId, sequence, sha256)
    .first<{
      id: string;
      sequence: number;
      sha256: string;
      size_bytes: number;
      received_at: number;
      width: number | null;
      height: number | null;
    }>();

  if (existing) {
    if (existing.sequence === sequence && existing.sha256 === sha256) {
      return json({
        duplicate: true,
        photo: {
          id: existing.id,
          sequence: existing.sequence,
          sizeBytes: existing.size_bytes,
          receivedAt: existing.received_at,
          width: existing.width,
          height: existing.height,
          sha256: existing.sha256,
        },
      });
    }
    throw new ApiError(409, 'photo_duplicate', 'Esta fotografia já foi recebida ou a posição já está ocupada.');
  }

  const dimensions = readJpegDimensions(bytes);
  const photoId = randomId();
  const r2Key = `links/${session.link_id}/sessions/${sessionId}/${photoId}.jpg`;
  const receivedAt = Date.now();
  const capturedRaw = Number(req.headers.get('X-Captured-At') ?? '');
  const capturedAt =
    Number.isFinite(capturedRaw) && capturedRaw > receivedAt - 24 * 60 * 60 * 1000 && capturedRaw < receivedAt + 5 * 60 * 1000
      ? Math.floor(capturedRaw)
      : receivedAt;

  try {
    await env.PHOTOS.put(r2Key, buffer, {
      httpMetadata: { contentType: 'image/jpeg', cacheControl: 'private, no-store' },
      customMetadata: {
        sha256,
        sessionId,
        linkId: session.link_id,
        sequence: String(sequence),
      },
    });
  } catch (error) {
    console.error('[photolink] falha no upload R2:', error instanceof Error ? error.message : 'unknown');
    throw new ApiError(503, 'storage_unavailable', 'Não foi possível armazenar a fotografia agora. Tente novamente.');
  }

  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO photographs (id, session_id, link_id, r2_key, content_type, size_bytes, width, height, sha256, sequence, captured_at, received_at)
         VALUES (?, ?, ?, ?, 'image/jpeg', ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        photoId,
        sessionId,
        session.link_id,
        r2Key,
        buffer.byteLength,
        dimensions?.width ?? null,
        dimensions?.height ?? null,
        sha256,
        sequence,
        capturedAt,
        receivedAt,
      ),
      env.DB.prepare(
        'UPDATE capture_sessions SET photos_count = photos_count + 1, last_photo_at = ? WHERE id = ? RETURNING photos_count',
      ).bind(receivedAt, sessionId),
      env.DB.prepare('UPDATE capture_links SET photos_count = photos_count + 1 WHERE id = ?').bind(session.link_id),
    ]);
    const newCount =
      (results[1]?.results?.[0] as { photos_count?: number } | undefined)?.photos_count ?? session.session_photos + 1;

    return json(
      {
        duplicate: false,
        photo: {
          id: photoId,
          sequence,
          sizeBytes: buffer.byteLength,
          receivedAt,
          width: dimensions?.width ?? null,
          height: dimensions?.height ?? null,
          sha256,
        },
        photosReceived: newCount,
      },
      201,
    );
  } catch (error) {
    await deleteR2ObjectBestEffort(env, r2Key);
    console.error('[photolink] falha ao registrar fotografia:', error instanceof Error ? error.message : 'unknown');
    throw new ApiError(500, 'photo_persist_failed', 'A fotografia não pôde ser registrada. Tente novamente.');
  }
}

// ---------------------------------------------------------------------------
// POST /api/public/sessions/:id/complete
// ---------------------------------------------------------------------------
async function completeSession({ req, env, params }: RouteContext): Promise<Response> {
  const sessionId = assertId(params.id, 'Sessão');
  const secret = bearerToken(req);

  // Validação completa (segredo, expiração e link); permite resposta idempotente
  // para uma sessão já concluída.
  const session = await loadSession(env, sessionId, secret, { allowCompleted: true });
  const now = Date.now();

  if (session.session_status === 'completed') {
    return json({ completed: true, alreadyCompleted: true, photosReceived: session.session_photos, retentionDays: session.retention_days });
  }

  await env.DB.prepare("UPDATE capture_sessions SET status = 'completed', completed_at = ? WHERE id = ?")
    .bind(now, sessionId)
    .run();

  await logActivity(env, {
    actorType: 'public',
    action: 'session.completed',
    entityType: 'session',
    entityId: sessionId,
    metadata: { photos: session.session_photos, linkId: session.link_id },
  });

  return json({
    completed: true,
    alreadyCompleted: false,
    photosReceived: session.session_photos,
    retentionDays: session.retention_days,
    ownerName: session.owner_name,
  });
}

export const publicRoutes: RouteDefinition[] = [
  { method: 'GET', path: '/api/public/config', handler: publicConfig },
  { method: 'GET', path: '/api/public/links/:token', handler: getLink },
  { method: 'POST', path: '/api/public/links/:token/consent', handler: acceptConsent },
  { method: 'POST', path: '/api/public/links/:token/sessions', handler: createCaptureSession },
  { method: 'POST', path: '/api/public/sessions/:id/photos', handler: uploadPhoto },
  { method: 'POST', path: '/api/public/sessions/:id/complete', handler: completeSession },
];
