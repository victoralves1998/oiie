import type { Env } from '../types';
import { hmacSha256Hex, sha256Hex } from './crypto';
import { ApiError } from './http';

export interface RateLimitResult {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfterSeconds: number;
}

/**
 * Rate limiting por janela fixa armazenado no D1.
 * A chave contém apenas escopo + identificador (idealmente hash) + bucket da janela.
 */
export async function hitRateLimit(
  env: Env,
  scope: string,
  identifier: string,
  limit: number,
  windowSeconds: number,
): Promise<RateLimitResult> {
  if (limit <= 0) return { allowed: true, count: 0, limit, retryAfterSeconds: 0 };
  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const bucket = Math.floor(now / windowMs);
  const key = `${scope}:${identifier}:${bucket}`;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count) VALUES (?, ?, 1)
     ON CONFLICT(key) DO UPDATE SET count = count + 1
     RETURNING count`,
  )
    .bind(key, now)
    .first<{ count: number }>();
  const count = row?.count ?? 1;
  const retryAfterSeconds = Math.max(1, Math.ceil(((bucket + 1) * windowMs - now) / 1000));
  return { allowed: count <= limit, count, limit, retryAfterSeconds };
}

export async function enforceRateLimit(
  env: Env,
  scope: string,
  identifier: string,
  limit: number,
  windowSeconds: number,
  message = 'Muitas requisições. Aguarde alguns instantes e tente novamente.',
): Promise<RateLimitResult> {
  const result = await hitRateLimit(env, scope, identifier, limit, windowSeconds);
  if (!result.allowed) {
    throw new ApiError(429, 'rate_limited', message, { retryAfterSeconds: result.retryAfterSeconds });
  }
  return result;
}

/** Hash pseudonimizado do IP (nunca armazenamos o IP em claro). */
export async function clientFingerprint(req: Request, env: Env): Promise<string> {
  const ip = req.headers.get('CF-Connecting-IP') ?? '';
  if (!ip) return 'noip';
  const secret = env.SESSION_SECRET;
  if (!secret) throw new ApiError(500, 'server_misconfigured', 'Servidor não configurado corretamente.');
  return (await hmacSha256Hex(secret, `ip:${ip}`)).slice(0, 32);
}

export function requireSecret(env: Env): string {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.length < 32 || secret.includes('substitua')) {
    throw new ApiError(
      500,
      'server_misconfigured',
      'SESSION_SECRET não configurado. Defina um segredo aleatório com pelo menos 32 caracteres.',
    );
  }
  return secret;
}

export async function hashIdentifier(value: string): Promise<string> {
  return sha256Hex(value);
}
