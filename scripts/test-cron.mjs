#!/usr/bin/env node
/**
 * PhotoLink — teste do Cron Trigger
 *
 * Cria uma fotografia real pelo fluxo público, envelhece registros no D1 local,
 * dispara o handler agendado e confirma: expiração de links, abandono de sessões,
 * exclusão de fotos vencidas (D1 + R2), limpeza de consentimentos, sessões
 * administrativas, rate limits e logs antigos.
 *
 * Requer: servidor local ativo (npm run dev) e PHOTOLINK_ADMIN_PASSWORD definido.
 *   $env:PHOTOLINK_ADMIN_PASSWORD="..." ; npm run test:cron
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { tmpdir } from 'node:os';

const BASE = (process.env.PHOTOLINK_BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const USERNAME = process.env.PHOTOLINK_ADMIN_USERNAME || 'admin';
const PASSWORD = process.env.PHOTOLINK_ADMIN_PASSWORD || '';
const WRANGLER = path.resolve('node_modules', 'wrangler', 'bin', 'wrangler.js');
const FIXTURE = readFileSync(path.resolve('tests', 'fixtures', 'sample.jpg'));
const DAY = 24 * 60 * 60 * 1000;
const suffix = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;

if (!PASSWORD) {
  console.error('Defina PHOTOLINK_ADMIN_PASSWORD antes de executar o teste de cron.');
  process.exit(1);
}

let passed = 0;
const failures = [];
let cookie = '';
let csrf = '';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  ✗ ${name}\n      ${message}`);
  }
}

async function request(method, pathname, { body, admin = false, headers = {} } = {}) {
  const isJson = body !== undefined;
  const response = await fetch(`${BASE}${pathname}`, {
    method,
    headers: {
      Accept: 'application/json',
      ...(isJson ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...(admin && method !== 'GET' ? { Origin: BASE, 'X-CSRF-Token': csrf } : {}),
      ...headers,
    },
    body: isJson ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const value of setCookies) {
    const pair = String(value).split(';')[0];
    if (pair.startsWith('photolink_session=')) cookie = pair;
  }
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* resposta não JSON */
  }
  return { status: response.status, json, text };
}

function d1(sql) {
  const result = spawnSync(process.execPath, [WRANGLER, 'd1', 'execute', 'photolink-db', '--local', '--json', '--command', sql, '--yes'], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`D1 falhou: ${(result.stderr || result.stdout || '').trim().slice(0, 500)}`);
  }
  const parsed = JSON.parse(result.stdout);
  return parsed.flatMap((item) => item.results || []);
}

function sqlValue(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

async function main() {
  console.log('PhotoLink — teste do Cron Trigger');
  console.log(`Base: ${BASE}\n`);

  const now = Date.now();
  const ids = {
    expiredLink: `cron-exp-${suffix}`,
    activeLink: `cron-act-${suffix}`,
    abandonedSession: `cron-aband-${suffix}`,
    oldSession: `cron-old-sess-${suffix}`,
    oldConsent: `cron-old-consent-${suffix}`,
    oldAdminSession: `cron-admin-sess-${suffix}`,
    oldRateKey: `cron-rate-${suffix}`,
  };
  let adminId = '';
  let linkId = '';
  let photoId = '';
  let photoKey = '';

  try {
    await test('Login e criação de link de retenção', async () => {
      const login = await request('POST', '/api/admin/login', { body: { username: USERNAME, password: PASSWORD } });
      assert(login.status === 200, `Login falhou: HTTP ${login.status}.`);
      csrf = login.json.csrfToken;
      assert(csrf, 'Token CSRF ausente.');
      adminId = d1('SELECT id FROM admins LIMIT 1;')[0]?.id;
      assert(adminId, 'Administrador não encontrado no D1.');

      const created = await request('POST', '/api/admin/links', {
        admin: true,
        body: {
          ownerName: 'Teste Cron',
          purpose: 'Validação automatizada da limpeza periódica de fotografias e registros.',
          expiresInMinutes: 30,
          maxPhotos: 1,
          intervalSeconds: 1,
          maxSessions: 1,
          retentionDays: 1,
        },
      });
      assert(created.status === 201, `Criação do link falhou: HTTP ${created.status}.`);
      linkId = created.json.link.id;
      assert(linkId, 'Link sem id.');
    });

    await test('Fotografia real é enviada e concluída pelo fluxo público', async () => {
      const token = d1(`SELECT token FROM capture_links WHERE id = ${sqlValue(linkId)};`)[0]?.token;
      assert(token, 'Token do link não encontrado.');
      const consent = await request('POST', `/api/public/links/${token}/consent`, {
        body: { accepted: true, consentVersion: '2026.12-v1' },
      });
      assert(consent.status === 201, `Consentimento falhou: HTTP ${consent.status}.`);
      const session = await request('POST', `/api/public/links/${token}/sessions`, { body: { consentId: consent.json.consentId } });
      assert(session.status === 201, `Sessão falhou: HTTP ${session.status}.`);

      const binary = await fetch(`${BASE}/api/public/sessions/${session.json.sessionId}/photos`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.json.sessionSecret}`,
          'Content-Type': 'image/jpeg',
          'X-Photo-Sequence': '1',
          'X-Captured-At': String(now),
        },
        body: FIXTURE,
      });
      if (binary.status !== 201) {
        throw new Error(`Upload falhou: HTTP ${binary.status} ${(await binary.text().catch(() => '')).slice(0, 300)}`);
      }

      const complete = await request('POST', `/api/public/sessions/${session.json.sessionId}/complete`, {
        headers: { Authorization: `Bearer ${session.json.sessionSecret}` },
        body: {},
      });
      assert(complete.status === 200, `Conclusão falhou: HTTP ${complete.status}.`);

      const row = d1(`SELECT id, r2_key FROM photographs WHERE session_id = ${sqlValue(session.json.sessionId)};`)[0];
      assert(row?.id && row?.r2_key, 'Metadados da fotografia ausentes no D1.');
      photoId = row.id;
      photoKey = row.r2_key;
    });

    await test('Objeto R2 existe antes da limpeza', async () => {
      const target = path.join(tmpdir(), `photolink-cron-${suffix}.jpg`);
      const result = spawnSync(process.execPath, [WRANGLER, 'r2', 'object', 'get', `photolink-photos/${photoKey}`, '--local', '--file', target], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      });
      rmSync(target, { force: true });
      assert(result.status === 0, `Objeto R2 não encontrado antes do cron: ${(result.stderr || '').slice(0, 300)}`);
    });

    await test('Registros antigos são preparados no D1', async () => {
      const expiredAt = now - 60_000;
      const future = now + 60 * 60 * 1000;
      d1(`
        UPDATE photographs SET received_at = ${now - 3 * DAY} WHERE id = ${sqlValue(photoId)};
        INSERT INTO capture_links (id, token, created_by, owner_name, purpose, created_at, expires_at, status, max_photos, interval_seconds, max_sessions, sessions_count, photos_count, retention_days)
          VALUES (${sqlValue(ids.expiredLink)}, ${sqlValue(`tok${suffix}exp`)}, ${sqlValue(adminId)}, 'Cron link expirado', 'Link criado para validar a expiração automática.', ${now - 2 * DAY}, ${expiredAt}, 'active', 1, 1, 1, 0, 0, 1);
        INSERT INTO capture_links (id, token, created_by, owner_name, purpose, created_at, expires_at, status, max_photos, interval_seconds, max_sessions, sessions_count, photos_count, retention_days)
          VALUES (${sqlValue(ids.activeLink)}, ${sqlValue(`tok${suffix}act`)}, ${sqlValue(adminId)}, 'Cron link ativo', 'Link criado para validar sessões abandonadas.', ${now - 9 * DAY}, ${future}, 'active', 1, 1, 2, 0, 0, 1);
        INSERT INTO capture_sessions (id, link_id, secret_hash, status, created_at, expires_at, photos_count)
          VALUES (${sqlValue(ids.abandonedSession)}, ${sqlValue(ids.activeLink)}, 'hash', 'active', ${now - 2 * DAY}, ${expiredAt}, 0);
        INSERT INTO capture_sessions (id, link_id, secret_hash, status, created_at, expires_at, completed_at, photos_count)
          VALUES (${sqlValue(ids.oldSession)}, ${sqlValue(ids.activeLink)}, 'hash', 'completed', ${now - 8 * DAY}, ${now - 8 * DAY}, ${now - 8 * DAY}, 0);
        INSERT INTO consent_records (id, link_id, session_id, consent_version, consent_text_hash, accepted_at, expires_at)
          VALUES (${sqlValue(ids.oldConsent)}, ${sqlValue(ids.activeLink)}, NULL, '2026.12-v1', 'hash', ${now - 200 * DAY}, ${now - 181 * DAY});
        INSERT INTO admin_sessions (id, admin_id, csrf_token, created_at, expires_at, last_seen_at)
          VALUES (${sqlValue(ids.oldAdminSession)}, ${sqlValue(adminId)}, 'csrf', ${now - 10 * DAY}, ${now - DAY}, ${now - 10 * DAY});
        INSERT INTO rate_limits (key, window_start, count) VALUES (${sqlValue(ids.oldRateKey)}, ${now - 2 * DAY}, 1);
        INSERT INTO activity_logs (created_at, actor_type, action, entity_type, entity_id)
          VALUES (${now - 181 * DAY}, 'system', 'cron.old_log', 'system', ${sqlValue(`old-${suffix}`)});
      `);
      const counts = d1(`
        SELECT (SELECT COUNT(*) FROM capture_links WHERE id = ${sqlValue(ids.expiredLink)}) AS expiredLink,
               (SELECT COUNT(*) FROM capture_sessions WHERE id = ${sqlValue(ids.oldSession)}) AS oldSession,
               (SELECT COUNT(*) FROM consent_records WHERE id = ${sqlValue(ids.oldConsent)}) AS oldConsent,
               (SELECT COUNT(*) FROM admin_sessions WHERE id = ${sqlValue(ids.oldAdminSession)}) AS oldAdmin,
               (SELECT COUNT(*) FROM rate_limits WHERE key = ${sqlValue(ids.oldRateKey)}) AS oldRate,
               (SELECT COUNT(*) FROM activity_logs WHERE action = 'cron.old_log' AND entity_id = ${sqlValue(`old-${suffix}`)}) AS oldLog;
      `)[0];
      assert(Object.values(counts).every((value) => value === 1), `Preparação incompleta: ${JSON.stringify(counts)}`);
    });

    await test('Cron é disparado e devolve sucesso', async () => {
      const response = await fetch(`${BASE}/cdn-cgi/local/scheduled`);
      assert(response.status === 200, `Disparo do cron falhou: HTTP ${response.status}.`);
    });

    await test('Link expirado e sessão abandonada são atualizados', async () => {
      const rows = d1(`
        SELECT (SELECT status FROM capture_links WHERE id = ${sqlValue(ids.expiredLink)}) AS linkStatus,
               (SELECT status FROM capture_sessions WHERE id = ${sqlValue(ids.abandonedSession)}) AS sessionStatus;
      `)[0];
      assert(rows.linkStatus === 'expired', `Status do link: ${rows.linkStatus}.`);
      assert(rows.sessionStatus === 'abandoned', `Status da sessão: ${rows.sessionStatus}.`);
    });

    await test('Fotografia vencida sai do D1 e os contadores são recalculados', async () => {
      const rows = d1(`
        SELECT (SELECT COUNT(*) FROM photographs WHERE id = ${sqlValue(photoId)}) AS photo,
               (SELECT COUNT(*) FROM photographs WHERE link_id = ${sqlValue(linkId)}) AS linkPhotos,
               (SELECT photos_count FROM capture_links WHERE id = ${sqlValue(linkId)}) AS linkCount,
               (SELECT COALESCE(SUM(photos_count), 0) FROM capture_sessions WHERE link_id = ${sqlValue(linkId)}) AS sessionCount;
      `)[0];
      assert(rows.photo === 0 && rows.linkPhotos === 0, `Fotografia ainda presente: ${JSON.stringify(rows)}.`);
      assert(rows.linkCount === 0 && rows.sessionCount === 0, `Contadores não zerados: ${JSON.stringify(rows)}.`);
    });

    await test('Objeto privado é removido do R2', async () => {
      const target = path.join(tmpdir(), `photolink-cron-after-${suffix}.jpg`);
      const result = spawnSync(process.execPath, [WRANGLER, 'r2', 'object', 'get', `photolink-photos/${photoKey}`, '--local', '--file', target], {
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
      });
      rmSync(target, { force: true });
      assert(result.status !== 0, 'O objeto R2 ainda existe após o cron.');
    });

    await test('Sessões, consentimentos, rate limits e logs antigos são removidos', async () => {
      const rows = d1(`
        SELECT (SELECT COUNT(*) FROM capture_sessions WHERE id = ${sqlValue(ids.oldSession)}) AS oldSession,
               (SELECT COUNT(*) FROM consent_records WHERE id = ${sqlValue(ids.oldConsent)}) AS oldConsent,
               (SELECT COUNT(*) FROM admin_sessions WHERE id = ${sqlValue(ids.oldAdminSession)}) AS oldAdmin,
               (SELECT COUNT(*) FROM rate_limits WHERE key = ${sqlValue(ids.oldRateKey)}) AS oldRate,
               (SELECT COUNT(*) FROM activity_logs WHERE action = 'cron.old_log' AND entity_id = ${sqlValue(`old-${suffix}`)}) AS oldLog;
      `)[0];
      assert(Object.values(rows).every((value) => value === 0), `Registros antigos permaneceram: ${JSON.stringify(rows)}.`);
    });

    await test('Resumo da limpeza é registrado nos logs do sistema', async () => {
      const row = d1(`
        SELECT metadata FROM activity_logs
        WHERE action = 'system.cleanup' AND entity_id = 'cron'
        ORDER BY id DESC LIMIT 1;
      `)[0];
      assert(row?.metadata, 'Log de limpeza ausente.');
      const summary = JSON.parse(row.metadata);
      assert(summary.expiredLinks >= 1, `Links expirados no resumo: ${summary.expiredLinks}.`);
      assert(summary.abandonedSessions >= 1, `Sessões abandonadas no resumo: ${summary.abandonedSessions}.`);
      assert(summary.deletedPhotos >= 1, `Fotos excluídas no resumo: ${summary.deletedPhotos}.`);
      assert(summary.deletedConsents >= 1, `Consentimentos excluídos no resumo: ${summary.deletedConsents}.`);
      assert(summary.deletedAdminSessions >= 1, `Sessões admin excluídas no resumo: ${summary.deletedAdminSessions}.`);
      assert(summary.deletedRateLimits >= 1, `Rate limits excluídos no resumo: ${summary.deletedRateLimits}.`);
      assert(summary.deletedLogs >= 1, `Logs excluídos no resumo: ${summary.deletedLogs}.`);
      assert(summary.deletedSessions >= 1, `Sessões antigas excluídas no resumo: ${summary.deletedSessions}.`);
      console.log(`      Resumo: ${JSON.stringify(summary)}`);
    });
  } finally {
    // Remove os dados de teste; o link real é purgado e os fixtures vão por cascade.
    try {
      if (linkId) await request('DELETE', `/api/admin/links/${encodeURIComponent(linkId)}?purge=1`, { admin: true });
    } catch {
      /* melhor esforço */
    }
    try {
      d1(`
        DELETE FROM capture_links WHERE id IN (${sqlValue(ids.expiredLink)}, ${sqlValue(ids.activeLink)});
        DELETE FROM admin_sessions WHERE id = ${sqlValue(ids.oldAdminSession)};
        DELETE FROM rate_limits WHERE key = ${sqlValue(ids.oldRateKey)};
      `);
    } catch {
      /* melhor esforço */
    }
  }

  console.log(`\n${passed} teste(s) aprovado(s), ${failures.length} falha(s).`);
  if (failures.length) {
    console.log('\nFalhas:');
    for (const line of failures) console.log(`  • ${line}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exitCode = 1;
});
