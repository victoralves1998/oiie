import type { CleanupSummary, Env } from './types';
import { purgeExpiredAdminSessions } from './lib/auth';
import { logActivity } from './lib/log';

const DAY_MS = 24 * 60 * 60 * 1000;
const PHOTO_BATCH = 100;
const MAX_BATCHES = 8;

interface ExpiredPhoto {
  id: string;
  session_id: string;
  link_id: string;
  r2_key: string;
}

async function deleteR2Keys(env: Env, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    if (chunk.length > 0) await env.PHOTOS.delete(chunk);
  }
}

/**
 * Limpeza periódica acionada por Cron Trigger (a cada hora).
 * Processa em lotes pequenos para respeitar os limites do plano gratuito.
 */
export async function runCleanup(env: Env): Promise<CleanupSummary> {
  const now = Date.now();
  const summary: CleanupSummary = {
    expiredLinks: 0,
    abandonedSessions: 0,
    deletedPhotos: 0,
    deletedSessions: 0,
    deletedConsents: 0,
    deletedAdminSessions: 0,
    deletedRateLimits: 0,
    deletedLogs: 0,
  };

  const expired = await env.DB.prepare(
    "UPDATE capture_links SET status = 'expired' WHERE status = 'active' AND revoked_at IS NULL AND expires_at <= ?",
  )
    .bind(now)
    .run();
  summary.expiredLinks = expired.meta.changes ?? 0;

  const abandoned = await env.DB.prepare(
    "UPDATE capture_sessions SET status = 'abandoned' WHERE status = 'active' AND expires_at <= ?",
  )
    .bind(now)
    .run();
  summary.abandonedSessions = abandoned.meta.changes ?? 0;

  // Exclui fotografias cujo prazo de retenção do link venceu.
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const rows = await env.DB.prepare(
      `SELECT p.id, p.session_id, p.link_id, p.r2_key
       FROM photographs p JOIN capture_links l ON l.id = p.link_id
       WHERE p.received_at < (? - (l.retention_days * ${DAY_MS}))
       ORDER BY p.received_at ASC
       LIMIT ${PHOTO_BATCH}`,
    )
      .bind(now)
      .all<ExpiredPhoto>();

    const photos = rows.results ?? [];
    if (photos.length === 0) break;

    try {
      await deleteR2Keys(env, photos.map((p) => p.r2_key));
    } catch (error) {
      console.error('[photolink] cron: falha ao excluir objetos R2:', error instanceof Error ? error.message : 'unknown');
      break; // tenta novamente na próxima execução
    }

    const sessionIds = [...new Set(photos.map((p) => p.session_id))];
    const linkIds = [...new Set(photos.map((p) => p.link_id))];
    const photoPlaceholders = photos.map(() => '?').join(',');
    const sessionPlaceholders = sessionIds.map(() => '?').join(',');
    const linkPlaceholders = linkIds.map(() => '?').join(',');

    const statements = [
      env.DB.prepare(`DELETE FROM photographs WHERE id IN (${photoPlaceholders})`).bind(...photos.map((p) => p.id)),
      env.DB.prepare(
        `UPDATE capture_sessions
         SET photos_count = (SELECT COUNT(*) FROM photographs p WHERE p.session_id = capture_sessions.id)
         WHERE id IN (${sessionPlaceholders})`,
      ).bind(...sessionIds),
      env.DB.prepare(
        `UPDATE capture_links
         SET photos_count = (SELECT COUNT(*) FROM photographs p WHERE p.link_id = capture_links.id)
         WHERE id IN (${linkPlaceholders})`,
      ).bind(...linkIds),
    ];
    await env.DB.batch(statements);
    summary.deletedPhotos += photos.length;
  }

  // Sessões antigas sem fotos (concluídas/abandonadas) deixam de ser úteis.
  const oldSessions = await env.DB.prepare(
    `DELETE FROM capture_sessions
     WHERE status IN ('completed', 'abandoned') AND photos_count = 0 AND created_at < ?`,
  )
    .bind(now - 7 * DAY_MS)
    .run();
  summary.deletedSessions = oldSessions.meta.changes ?? 0;

  // Comprovantes de consentimento expirados há mais de 180 dias.
  const oldConsents = await env.DB.prepare('DELETE FROM consent_records WHERE expires_at < ?')
    .bind(now - 180 * DAY_MS)
    .run();
  summary.deletedConsents = oldConsents.meta.changes ?? 0;

  summary.deletedAdminSessions = await purgeExpiredAdminSessions(env);

  const oldRateLimits = await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ?')
    .bind(now - DAY_MS)
    .run();
  summary.deletedRateLimits = oldRateLimits.meta.changes ?? 0;

  const oldLogs = await env.DB.prepare('DELETE FROM activity_logs WHERE created_at < ?')
    .bind(now - 180 * DAY_MS)
    .run();
  summary.deletedLogs = oldLogs.meta.changes ?? 0;

  const changed =
    summary.expiredLinks +
    summary.abandonedSessions +
    summary.deletedPhotos +
    summary.deletedSessions +
    summary.deletedConsents +
    summary.deletedAdminSessions +
    summary.deletedRateLimits +
    summary.deletedLogs;

  if (changed > 0) {
    await logActivity(env, {
      actorType: 'system',
      action: 'system.cleanup',
      entityType: 'system',
      entityId: 'cron',
      metadata: { ...summary },
    });
  }

  return summary;
}
