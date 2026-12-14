#!/usr/bin/env node
/**
 * PhotoLink — cria (ou redefine) o administrador inicial.
 *
 * A senha nunca é fixa: se não for informada, é gerada aleatoriamente e exibida
 * uma única vez no terminal. O banco recebe apenas o hash PBKDF2-SHA256.
 *
 * Uso:
 *   npm run admin:create -- --remote
 *   npm run admin:create -- --local
 *   npm run admin:create -- --remote --reset --username admin
 *   npm run admin:create -- --remote --username admin --password "senha-forte"
 */
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const WRANGLER = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const DATABASE = process.env.PHOTOLINK_DATABASE_NAME || 'photolink-db';
const DEFAULT_ITERATIONS = 100_000;
const MIN_ITERATIONS = 50_000;
const MAX_ITERATIONS = 1_000_000;

const args = process.argv.slice(2);

function hasFlag(name) {
  return args.includes(`--${name}`);
}

function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    fail(`A opção --${name} exige um valor.`);
  }
  return value;
}

function fail(message) {
  console.error(`\n✖ ${message}\n`);
  process.exit(1);
}

function usage() {
  console.log(`PhotoLink — criar administrador inicial

Uso:
  npm run admin:create -- [--local|--remote] [opções]

Opções:
  --local                Aplica no D1 local (wrangler dev)
  --remote               Aplica no D1 remoto/produção (padrão)
  --username <nome>      Nome de usuário (padrão: admin)
  --name <nome>          Nome exibido no painel (padrão: Administrador)
  --password <senha>     Senha personalizada; omitida = gerada com 144 bits
  --iterations <n>       Iterações PBKDF2 (padrão: ${DEFAULT_ITERATIONS})
  --reset                Redefine a senha se o usuário já existir
  --help                 Mostra esta ajuda

Observações:
  • A senha gerada é exibida apenas uma vez. Guarde-a em um gerenciador de senhas.
  • Em produção, autentique o Wrangler antes: wrangler login
    ou defina CLOUDFLARE_API_TOKEN.
`);
}

if (hasFlag('help') || hasFlag('h')) {
  usage();
  process.exit(0);
}

const local = hasFlag('local');
const remote = hasFlag('remote');
if (local && remote) fail('Use apenas uma opção: --local ou --remote.');
const target = local ? 'local' : 'remote';

const usernameRaw = option('username', 'admin').trim().toLowerCase();
if (!/^[a-z0-9._-]{3,32}$/.test(usernameRaw)) {
  fail('O usuário deve ter de 3 a 32 caracteres: letras minúsculas, números, ponto, hífen ou sublinhado.');
}

const displayName = option('name', 'Administrador').trim();
if (displayName.length < 2 || displayName.length > 80) {
  fail('O nome exibido deve ter entre 2 e 80 caracteres.');
}

const iterationsRaw = Number(option('iterations', String(process.env.PASSWORD_ITERATIONS || DEFAULT_ITERATIONS)));
if (!Number.isInteger(iterationsRaw) || iterationsRaw < MIN_ITERATIONS || iterationsRaw > MAX_ITERATIONS) {
  fail(`As iterações devem ser um inteiro entre ${MIN_ITERATIONS} e ${MAX_ITERATIONS}.`);
}
const iterations = iterationsRaw;

let providedPassword = null;
if (args.includes('--password')) {
  providedPassword = option('password');
  if (providedPassword.length < 12 || providedPassword.length > 200) {
    fail('A senha personalizada deve ter entre 12 e 200 caracteres.');
  }
}

const password = providedPassword || randomBytes(18).toString('base64url');
const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
const encodedHash = `pbkdf2-sha256$${iterations}$${salt.toString('base64url')}$${hash.toString('base64url')}`;

const sqlUsername = usernameRaw.replace(/'/g, "''");
const sqlName = displayName.replace(/'/g, "''");
const sqlHash = encodedHash.replace(/'/g, "''");
const id = randomUUID();
const now = Date.now();
const reset = hasFlag('reset');

const sql = reset
  ? `INSERT INTO admins (id, username, password_hash, display_name, created_at, failed_attempts, locked_until, must_change_password)
     VALUES ('${id}', '${sqlUsername}', '${sqlHash}', '${sqlName}', ${now}, 0, NULL, 0)
     ON CONFLICT(username) DO UPDATE SET
       password_hash = excluded.password_hash,
       display_name = excluded.display_name,
       failed_attempts = 0,
       locked_until = NULL,
       must_change_password = 0;
`
  : `INSERT INTO admins (id, username, password_hash, display_name, created_at, failed_attempts, locked_until, must_change_password)
     VALUES ('${id}', '${sqlUsername}', '${sqlHash}', '${sqlName}', ${now}, 0, NULL, 0);
`;

if (!existsSync(WRANGLER)) {
  fail('Wrangler não encontrado. Execute "npm install" antes de criar o administrador.');
}

const tempDir = mkdtempSync(join(tmpdir(), 'photolink-admin-'));
const sqlFile = join(tempDir, 'create-admin.sql');
writeFileSync(sqlFile, sql, { encoding: 'utf8', mode: 0o600 });

let result;
try {
  const wranglerArgs = [
    'd1',
    'execute',
    DATABASE,
    '--file',
    sqlFile,
    '--yes',
    local ? '--local' : '--remote',
  ];
  console.log(`\n→ Aplicando administrador no banco ${target} (${DATABASE})…\n`);
  result = spawnSync(process.execPath, [WRANGLER, ...wranglerArgs], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

if (result.error) fail(`Falha ao executar o Wrangler: ${result.error.message}`);
if (result.status !== 0) {
  fail(
    `Não foi possível gravar o administrador.\n` +
      `Verifique a autenticação do Wrangler, o nome do banco e as migrações aplicadas.` +
      (reset ? '' : `\nSe o usuário "${usernameRaw}" já existir, use --reset para redefinir a senha.`),
  );
}

console.log(`
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
  ADMINISTRADOR ${reset ? 'REDEFINIDO' : 'CRIADO'} — ${target.toUpperCase()}
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

  Usuário: ${usernameRaw}
  Nome:    ${displayName}
  ${providedPassword ? 'Senha:   (definida por você na linha de comando)' : `Senha:   ${password}`}

  Painel:  /admin

${providedPassword ? '' : '  ⚠ Guarde a senha agora. Ela não será exibida novamente.\n'}
  O banco armazena somente o hash PBKDF2-SHA256 (${iterations} iterações).
`);
