import type { Env } from '../types';

export interface ActivityInput {
  actorType: 'admin' | 'public' | 'system';
  actorId?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  metadata?: Record<string, unknown> | null;
}

/**
 * Registra atividade administrativa/sistêmica. Nunca incluir imagens, senhas,
 * tokens completos ou dados pessoais desnecessários em metadata.
 */
export async function logActivity(env: Env, input: ActivityInput): Promise<void> {
  try {
    let metadata: string | null = null;
    if (input.metadata) {
      const raw = JSON.stringify(input.metadata);
      metadata = raw.length > 2000 ? raw.slice(0, 2000) : raw;
    }
    await env.DB.prepare(
      `INSERT INTO activity_logs (created_at, actor_type, actor_id, action, entity_type, entity_id, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        Date.now(),
        input.actorType,
        input.actorId ?? null,
        input.action,
        input.entityType ?? null,
        input.entityId ?? null,
        metadata,
      )
      .run();
  } catch (error) {
    console.error('[photolink] falha ao registrar atividade:', error instanceof Error ? error.message : 'unknown');
  }
}
