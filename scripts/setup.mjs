#!/usr/bin/env node
/**
 * PhotoLink — preparação do ambiente local.
 *
 * 1. Verifica Node/Wrangler.
 * 2. Gera SESSION_SECRET aleatório em .dev.vars.
 * 3. Aplica as migrações no D1 local.
 * 4. Cria o administrador local com senha aleatória (se ainda não existir).
 *
 * Uso: npm run setup
 * Para produção: npm run deploy
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  applyMigrations,
  assertWrangler,
  blue,
  bold,
  countAdmins,
  dim,
  ensureDevSecret,
  green,
  nodeVersionOk,
  ROOT,
  yellow,
} from './lib.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`PhotoLink — setup local

  npm run setup            Gera segredo, migra o D1 local e cria o administrador local
  npm run dev              Sobe o Worker em http://127.0.0.1:8787
  npm run deploy           Publica em produção (Cloudflare)

  Para redefinir a senha local:
  npm run admin:create -- --local --reset
`);
  process.exit(0);
}

if (args.includes('--remote')) {
  console.log(yellow('\nO setup local não altera a produção. Use "npm run deploy" para publicar.\n'));
}

nodeVersionOk();
assertWrangler();

console.log(`\n${bold(blue('PhotoLink — preparação local'))}\n`);

ensureDevSecret();

if (!existsSync(join(ROOT, 'wrangler.jsonc'))) {
  console.error('wrangler.jsonc não encontrado na raiz do projeto.');
  process.exit(1);
}

applyMigrations(false);

console.log(`\n${bold('Administrador local')}`);
const admins = countAdmins(false);
if (admins === null) {
  console.log(
    yellow('  ⚠ Não foi possível consultar a tabela admins.') +
      '\n  Execute manualmente: npm run admin:create -- --local',
  );
} else if (admins > 0) {
  console.log(dim('  • Já existe administrador local. Para redefinir a senha:'));
  console.log('    npm run admin:create -- --local --reset');
} else {
  const createAdmin = join(ROOT, 'scripts', 'create-admin.mjs');
  const result = spawnSync(process.execPath, [createAdmin, '--local'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
  });
  if (result.status !== 0) {
    console.error(
      yellow('\n⚠ O administrador local não foi criado automaticamente.') +
        '\n  Execute: npm run admin:create -- --local\n',
    );
  }
}

console.log(`
${bold(green('Ambiente local pronto.'))}

  Inicie o servidor:   ${blue('npm run dev')}
  Painel:              ${blue('http://127.0.0.1:8787/admin')}
  Página pública:      ${blue('http://127.0.0.1:8787/')}

  Observações:
  • O D1 local fica em .wrangler/state (não versionado).
  • O R2 local é simulado pelo Wrangler; nenhum dado sai da máquina.
  • .dev.vars guarda o SESSION_SECRET local e não deve ser versionado.
  • Para produção, autentique o Wrangler e rode ${blue('npm run deploy')}.
`);
