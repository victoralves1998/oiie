import type { AppSettings, Env } from '../types';

export const DEFAULT_SETTINGS: AppSettings = {
  platformName: 'PhotoLink',
  adminDisplayName: 'Administrador',
  supportEmail: '',
  maxPhotos: 10,
  intervalSeconds: 3,
  retentionDays: 30,
  maxImageBytes: 800_000,
  defaultLinkTtlMinutes: 60,
  defaultMaxSessions: 1,
};

export const SETTING_KEYS: Record<keyof AppSettings, string> = {
  platformName: 'platform_name',
  adminDisplayName: 'admin_display_name',
  supportEmail: 'support_email',
  maxPhotos: 'max_photos',
  intervalSeconds: 'interval_seconds',
  retentionDays: 'retention_days',
  maxImageBytes: 'max_image_bytes',
  defaultLinkTtlMinutes: 'default_link_ttl_minutes',
  defaultMaxSessions: 'default_max_sessions',
};

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.round(value), min), max);
}

export async function getSettings(env: Env): Promise<AppSettings> {
  const result = await env.DB.prepare('SELECT key, value FROM application_settings').all<{ key: string; value: string }>();
  const map = new Map<string, string>();
  for (const row of result.results ?? []) map.set(row.key, row.value);

  const num = (key: string, fallback: number): number => {
    const raw = map.get(key);
    if (raw === undefined) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : fallback;
  };

  return {
    platformName: (map.get('platform_name') ?? DEFAULT_SETTINGS.platformName).slice(0, 60) || DEFAULT_SETTINGS.platformName,
    adminDisplayName: (map.get('admin_display_name') ?? DEFAULT_SETTINGS.adminDisplayName).slice(0, 80) || DEFAULT_SETTINGS.adminDisplayName,
    supportEmail: (map.get('support_email') ?? '').slice(0, 120),
    maxPhotos: clamp(num('max_photos', DEFAULT_SETTINGS.maxPhotos), 1, 10, DEFAULT_SETTINGS.maxPhotos),
    intervalSeconds: clamp(num('interval_seconds', DEFAULT_SETTINGS.intervalSeconds), 1, 30, DEFAULT_SETTINGS.intervalSeconds),
    retentionDays: clamp(num('retention_days', DEFAULT_SETTINGS.retentionDays), 1, 365, DEFAULT_SETTINGS.retentionDays),
    maxImageBytes: clamp(num('max_image_bytes', DEFAULT_SETTINGS.maxImageBytes), 100_000, 2_000_000, DEFAULT_SETTINGS.maxImageBytes),
    defaultLinkTtlMinutes: clamp(num('default_link_ttl_minutes', DEFAULT_SETTINGS.defaultLinkTtlMinutes), 5, 10_080, DEFAULT_SETTINGS.defaultLinkTtlMinutes),
    defaultMaxSessions: clamp(num('default_max_sessions', DEFAULT_SETTINGS.defaultMaxSessions), 1, 100, DEFAULT_SETTINGS.defaultMaxSessions),
  };
}

export async function setSettings(env: Env, settings: AppSettings, adminId: string): Promise<void> {
  const now = Date.now();
  const entries: Array<[string, string]> = [
    [SETTING_KEYS.platformName, settings.platformName],
    [SETTING_KEYS.adminDisplayName, settings.adminDisplayName],
    [SETTING_KEYS.supportEmail, settings.supportEmail],
    [SETTING_KEYS.maxPhotos, String(settings.maxPhotos)],
    [SETTING_KEYS.intervalSeconds, String(settings.intervalSeconds)],
    [SETTING_KEYS.retentionDays, String(settings.retentionDays)],
    [SETTING_KEYS.maxImageBytes, String(settings.maxImageBytes)],
    [SETTING_KEYS.defaultLinkTtlMinutes, String(settings.defaultLinkTtlMinutes)],
    [SETTING_KEYS.defaultMaxSessions, String(settings.defaultMaxSessions)],
  ];
  const statements = entries.map(([key, value]) =>
    env.DB.prepare(
      `INSERT INTO application_settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).bind(key, value, now, adminId),
  );
  statements.push(
    env.DB.prepare('UPDATE admins SET display_name = ? WHERE id = ?').bind(settings.adminDisplayName, adminId),
  );
  await env.DB.batch(statements);
}

export function serializeSettings(settings: AppSettings): Record<string, unknown> {
  return { ...settings };
}
