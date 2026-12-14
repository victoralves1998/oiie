/**
 * Utilidades compartilhadas pelos scripts de instalação/deploy do PhotoLink.
 * Sem dependências externas além do Wrangler já instalado em node_modules.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

export const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
export const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
export const CONFIG_PATH = join(ROOT, 'wrangler.jsonc');
export const DEV_VARS_PATH = join(ROOT, '.dev.vars');
export const DATABASE_NAME = process.env.PHOTOLINK_DATABASE_NAME || 'photolink-db';
export const BUCKET_NAME = process.env.PHOTOLINK_BUCKET_NAME || 'photolink-photos';
export const WORKER_NAME = process.env.PHOTOLINK_WORKER_NAME || 'photolink';
export const PLACEHOLDER_ID = 'SUBSTITUA_PELO_DATABASE_ID';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (useColor ? `\x1b[${code}m${text}\x1b[0m` : text);

export const bold = (text) => paint('1', text);
export const blue = (text) => paint('94', text);
export const green = (text) => paint('92', text);
export const yellow = (text) => paint('93', text);
export const red = (text) => paint('91', text);
export const dim = (text) => paint('2', text);

export function stripAnsi(value) {
  return String(value || '').replace(/\x1b\[[0-9;]*m/g, '');
}

export function fail(message, code = 1) {
  console.error(`\n${red('✖')} ${message}\n`);
  process.exit(code);
}

export function assertWrangler() {
  if (!existsSync(WRANGLER)) {
    fail('Wrangler não encontrado. Execute "npm install" antes de continuar.');
  }
}

export function nodeVersionOk() {
  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isInteger(major) || major < 20) {
    fail(`Node.js 20 ou superior é necessário (versão atual: ${process.versions.node}).`);
  }
}

/**
 * Executa o Wrangler diretamente pelo binário do projeto (sem npx/shell).
 */
export function runWrangler(args, options = {}) {
  const result = spawnSync(process.execPath, [WRANGLER, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    input: options.input,
    env: {
      ...process.env,
      WRANGLER_HIDE_BANNER: 'true',
      ...(options.env || {}),
    },
    timeout: options.timeout || 15 * 60 * 1000,
  });
  const stdout = stripAnsi(result.stdout || '');
  const stderr = stripAnsi(result.stderr || '');
  const output = `${stdout}${stderr}`;
  if (options.print) {
    if (stdout) process.stdout.write(stdout);
    if (stderr) process.stderr.write(stderr);
  }
  return {
    status: result.status,
    error: result.error,
    stdout,
    stderr,
    output,
    ok: !result.error && result.status === 0,
  };
}

export function runWranglerOrFail(args, options = {}) {
  const result = runWrangler(args, options);
  if (!result.ok) {
    const detail = result.error?.message || result.output.trim() || 'erro desconhecido';
    fail(`Comando do Wrangler falhou:\n  wrangler ${args.join(' ')}\n\n${detail}`);
  }
  return result;
}

export function checkAuth() {
  const result = runWrangler(['whoami', '--json']);
  if (!result.ok || !result.stdout.trim()) {
    const hasToken = Boolean(process.env.CLOUDFLARE_API_TOKEN);
    fail(
      'Wrangler não está autenticado.\n' +
        (hasToken
          ? 'O CLOUDFLARE_API_TOKEN foi definido, mas a autenticação falhou. Verifique as permissões do token (Workers, D1, R2 e Secrets).'
          : 'Execute "npx wrangler login" ou defina CLOUDFLARE_API_TOKEN (com permissões para Workers, D1, R2 e Secrets).'),
    );
  }
  try {
    const data = JSON.parse(result.stdout);
    const email = data?.email || data?.user?.email || data?.account?.name;
    if (email) console.log(dim(`  Conta Wrangler: ${email}`));
  } catch {
    // O whoami pode variar entre versões; a autenticação já foi confirmada.
  }
}

export function readDevVars() {
  if (!existsSync(DEV_VARS_PATH)) return {};
  const content = readFileSync(DEV_VARS_PATH, 'utf8');
  const values = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) values[key] = value;
  }
  return values;
}

export function generateSecret(bytes = 48) {
  return randomBytes(bytes).toString('base64url');
}

/**
 * Garante SESSION_SECRET no .dev.vars. Retorna o segredo efetivo.
 */
export function ensureDevSecret() {
  const values = readDevVars();
  let secret = process.env.SESSION_SECRET || values.SESSION_SECRET || '';
  const usable = secret.length >= 32 && !secret.toLowerCase().includes('substitua');
  if (usable) return secret;

  secret = generateSecret();
  const block = [
    '# PhotoLink — segredos locais (NÃO versionar)',
    '# Gerado automaticamente. Use um valor diferente em produção.',
    `SESSION_SECRET=${secret}`,
    'ENVIRONMENT=development',
    '',
  ].join('\n');

  if (!existsSync(DEV_VARS_PATH)) {
    writeFileSync(DEV_VARS_PATH, block, { encoding: 'utf8', mode: 0o600 });
  } else {
    const current = readFileSync(DEV_VARS_PATH, 'utf8');
    const updated = /^SESSION_SECRET=.*$/m.test(current)
      ? current.replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${secret}`)
      : `${current.replace(/\s*$/, '')}\n\nSESSION_SECRET=${secret}\n`;
    writeFileSync(DEV_VARS_PATH, updated, { encoding: 'utf8', mode: 0o600 });
  }
  console.log(green('  ✓ .dev.vars criado/atualizado com SESSION_SECRET aleatório.'));
  return secret;
}

export function readSecretForDeploy() {
  if (process.env.SESSION_SECRET) {
    if (process.env.SESSION_SECRET.length < 32) {
      fail('SESSION_SECRET no ambiente tem menos de 32 caracteres.');
    }
    return process.env.SESSION_SECRET;
  }
  const values = readDevVars();
  const secret = values.SESSION_SECRET || '';
  if (secret.length >= 32 && !secret.toLowerCase().includes('substitua')) return secret;
  return ensureDevSecret();
}

export function configHasPlaceholder() {
  const content = readFileSync(CONFIG_PATH, 'utf8');
  return content.includes(PLACEHOLDER_ID);
}

export function patchDatabaseId(databaseId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(databaseId)) {
    fail(`ID de banco D1 inválido retornado pelo Wrangler: ${databaseId}`);
  }
  const content = readFileSync(CONFIG_PATH, 'utf8');
  const updated = content.replace(/"database_id"\s*:\s*"[^"]*"/, `"database_id": "${databaseId}"`);
  if (updated === content && !content.includes(databaseId)) {
    fail('Não foi possível atualizar database_id em wrangler.jsonc.');
  }
  if (updated !== content) {
    writeFileSync(CONFIG_PATH, updated, 'utf8');
    console.log(green(`  ✓ wrangler.jsonc atualizado com database_id ${databaseId}`));
  }
  return databaseId;
}

function normalizeD1List(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (Array.isArray(parsed?.result)) return parsed.result;
    if (Array.isArray(parsed?.d1_databases)) return parsed.d1_databases;
    if (Array.isArray(parsed?.databases)) return parsed.databases;
  } catch {
    // cai no retorno vazio
  }
  return [];
}

export function findDatabaseId() {
  const result = runWrangler(['d1', 'list', '--json']);
  if (!result.ok) return null;
  const databases = normalizeD1List(result.stdout);
  const found = databases.find((db) => (db.name || db.database_name) === DATABASE_NAME);
  if (!found) return null;
  return found.uuid || found.id || found.database_id || null;
}

export function ensureDatabase() {
  console.log(`\n${bold('Banco D1')}`);
  let id = findDatabaseId();
  if (id) {
    console.log(green(`  ✓ Banco "${DATABASE_NAME}" já existe (${id}).`));
  } else {
    console.log(dim(`  Criando banco "${DATABASE_NAME}"…`));
    const createArgs = ['d1', 'create', DATABASE_NAME];
    if (process.env.D1_LOCATION) createArgs.push('--location', process.env.D1_LOCATION);
    if (process.env.D1_JURISDICTION) createArgs.push('--jurisdiction', process.env.D1_JURISDICTION);
    const created = runWrangler(createArgs);
    if (!created.ok) {
      if (/already exists/i.test(created.output)) {
        id = findDatabaseId();
        if (!id) {
          fail('O banco já existe, mas não foi possível descobrir o database_id. Rode "npx wrangler d1 list --json".');
        }
      } else {
        fail(`Não foi possível criar o banco D1.\n${created.output.trim()}`);
      }
    } else {
      const match = created.output.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      if (!match) {
        id = findDatabaseId();
      } else {
        id = match[0];
      }
      if (!id) fail('O banco foi criado, mas o database_id não foi encontrado na saída do Wrangler.');
      console.log(green(`  ✓ Banco criado (${id}).`));
    }
  }

  if (configHasPlaceholder()) patchDatabaseId(id);
  else {
    const content = readFileSync(CONFIG_PATH, 'utf8');
    const current = content.match(/"database_id"\s*:\s*"([^"]+)"/)?.[1];
    if (current && current !== id) {
      console.log(yellow(`  ⚠ wrangler.jsonc aponta para ${current}; mantendo o valor existente.`));
      console.log(dim('    Se quiser trocar, edite database_id manualmente.'));
    } else {
      console.log(dim('  • wrangler.jsonc já aponta para este banco.'));
    }
  }
  return id;
}

export function ensureBucket() {
  console.log(`\n${bold('Bucket R2')}`);
  const list = runWrangler(['r2', 'bucket', 'list']);
  const exists = list.ok && new RegExp(`(^|\\s)${BUCKET_NAME}(\\s|$)`, 'm').test(list.output);
  if (exists) {
    console.log(green(`  ✓ Bucket "${BUCKET_NAME}" já existe.`));
    return;
  }
  console.log(dim(`  Criando bucket "${BUCKET_NAME}"…`));
  const createArgs = ['r2', 'bucket', 'create', BUCKET_NAME];
  if (process.env.R2_LOCATION) createArgs.push('--location', process.env.R2_LOCATION);
  const created = runWrangler(createArgs);
  if (created.ok || /already exists/i.test(created.output)) {
    console.log(green(`  ✓ Bucket "${BUCKET_NAME}" disponível.`));
    return;
  }
  fail(
    `Não foi possível criar/verificar o bucket R2.\n${created.output.trim()}\n\n` +
      'O R2 exige um método de pagamento cadastrado na conta Cloudflare, mesmo dentro do limite gratuito.\n' +
      'Ative o R2 no painel Cloudflare (R2 > Plan) e tente novamente.',
  );
}

export function listSecrets() {
  const result = runWrangler(['secret', 'list', '--format', 'json']);
  if (!result.ok) return [];
  try {
    const parsed = JSON.parse(result.stdout);
    return Array.isArray(parsed) ? parsed : Array.isArray(parsed?.result) ? parsed.result : [];
  } catch {
    return [];
  }
}

export function putWorkerSecret(name, value) {
  console.log(dim(`  Enviando segredo ${name}…`));
  const result = runWrangler(['secret', 'put', name], { input: `${value}\n` });
  if (!result.ok) {
    fail(
      `Não foi possível definir o segredo ${name}.\n${result.output.trim()}\n\n` +
        `Defina manualmente com: npx wrangler secret put ${name}`,
    );
  }
  console.log(green(`  ✓ Segredo ${name} configurado.`));
}

export function applyMigrations(remote) {
  console.log(`\n${bold(`Migrações D1 (${remote ? 'remoto' : 'local'})`)}`);
  const result = runWrangler(
    ['d1', 'migrations', 'apply', DATABASE_NAME, remote ? '--remote' : '--local', '--force'],
    { print: true },
  );
  if (!result.ok) fail('Falha ao aplicar as migrações do banco D1.');
}

export function deployUrlFromOutput(output) {
  const matches = [...String(output).matchAll(/https:\/\/[a-z0-9.-]+\.workers\.dev/gi)];
  return matches.length > 0 ? matches[matches.length - 1][0] : null;
}

export function countAdmins(remote) {
  const result = runWrangler([
    'd1',
    'execute',
    DATABASE_NAME,
    remote ? '--remote' : '--local',
    '--json',
    '--yes',
    '--command',
    'SELECT COUNT(*) AS total FROM admins;',
  ]);
  if (!result.ok) return null;
  try {
    const parsed = JSON.parse(result.stdout);
    const rows = Array.isArray(parsed)
      ? parsed[0]?.results
      : parsed?.results || parsed?.result?.[0]?.results;
    const total = Array.isArray(rows) ? rows[0]?.total : undefined;
    return Number.isFinite(Number(total)) ? Number(total) : null;
  } catch {
    return null;
  }
}
