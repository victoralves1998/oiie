#!/usr/bin/env node
/**
 * PhotoLink — implantação em produção (Cloudflare Workers + D1 + R2).
 *
 * O script:
 *  1. Confere autenticação e configuração.
 *  2. Cria/reaproveita o banco D1 e o bucket R2.
 *  3. Aplica as migrações remotas.
 *  4. Configura SESSION_SECRET (se ainda não existir).
 *  5. Publica o Worker.
 *  6. Cria o administrador inicial com senha aleatória, caso não exista.
 *
 * Uso:
 *   npm run deploy
 *   npm run deploy -- --no-admin
 *   npm run deploy -- --rotate-secret
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyMigrations,
  assertWrangler,
  blue,
  bold,
  checkAuth,
  countAdmins,
  deployUrlFromOutput,
  dim,
  ensureBucket,
  ensureDatabase,
  green,
  listSecrets,
  nodeVersionOk,
  putWorkerSecret,
  readSecretForDeploy,
  red,
  ROOT,
  runWrangler,
  WORKER_NAME,
  yellow,
} from './lib.mjs';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`PhotoLink — deploy de produção

  npm run deploy                    Cria recursos, migra, publica e cria admin se necessário
  npm run deploy -- --no-admin      Publica sem criar administrador
  npm run deploy -- --rotate-secret Rotaciona SESSION_SECRET (encerra sessões ativas)

Variáveis de ambiente opcionais:
  CLOUDFLARE_API_TOKEN   Token com permissões de Workers, D1, R2 e Secrets
  SESSION_SECRET         Segredo com 32+ caracteres (padrão: .dev.vars)
  D1_LOCATION            wnam | enam | weur | eeur | apac | oc
  D1_JURISDICTION        eu | us | fedramp
  R2_LOCATION            wnam | enam | weur | eeur | apac | oc
`);
  process.exit(0);
}

const skipAdmin = args.includes('--no-admin');
const rotateSecret = args.includes('--rotate-secret');

nodeVersionOk();
assertWrangler();

console.log(`\n${bold(blue('PhotoLink — implantação em produção'))}\n`);
console.log(dim('Verificando autenticação do Wrangler…'));
checkAuth();

ensureDatabase();
ensureBucket();

const secret = readSecretForDeploy();
const secrets = listSecrets();
const hasSecret = secrets.some((item) => (item?.name || item?.key) === 'SESSION_SECRET');
if (!hasSecret || rotateSecret) {
  putWorkerSecret('SESSION_SECRET', secret);
} else {
  console.log(`\n${bold('Segredos')}`);
  console.log(dim('  • SESSION_SECRET já configurado (use --rotate-secret para trocar).'));
}

applyMigrations(true);

console.log(`\n${bold('Publicando Worker')}`);
const deployed = runWrangler(['deploy'], { timeout: 20 * 60 * 1000 });
if (deployed.stdout) process.stdout.write(deployed.stdout);
if (deployed.stderr) process.stderr.write(deployed.stderr);
if (!deployed.ok) {
  console.error(`\n${red('✖')} O deploy falhou. Revise a saída acima e tente novamente.\n`);
  process.exit(1);
}

const url = deployUrlFromOutput(deployed.output);

if (url) {
  console.log(`\n${bold('Verificando a implantação')}`);
  let healthy = false;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const response = await fetch(`${url}/api/public/config`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
      const contentType = response.headers.get('content-type') || '';
      if (response.status === 200 && contentType.includes('application/json')) {
        const config = await response.json();
        console.log(green(`  ✓ API pública respondendo (${config?.platformName || WORKER_NAME}).`));
        healthy = true;
        break;
      }
      console.log(dim(`  • Tentativa ${attempt}: HTTP ${response.status}; aguardando propagação…`));
    } catch (error) {
      console.log(dim(`  • Tentativa ${attempt}: ${error?.name || 'sem resposta'}; aguardando…`));
    }
    if (attempt < 4) await delay(2500);
  }

  try {
    const root = await fetch(`${url}/`, { signal: AbortSignal.timeout(12_000) });
    const csp = root.headers.get('content-security-policy') || '';
    if (root.status === 200 && csp.includes("default-src 'self'")) {
      console.log(green('  ✓ Página inicial e cabeçalhos de segurança ativos.'));
    } else {
      console.log(yellow(`  ⚠ Página inicial respondeu HTTP ${root.status}, mas a CSP esperada não foi confirmada.`));
    }
  } catch {
    console.log(yellow('  ⚠ Não foi possível validar a página inicial agora.'));
  }

  if (!healthy) {
    console.log(yellow('  ⚠ A verificação automática não confirmou a API. O deploy pode levar alguns segundos.'));
  }
} else {
  console.log(yellow('\n⚠ URL do Worker não encontrada na saída do deploy.'));
}

if (!skipAdmin) {
  console.log(`\n${bold('Administrador de produção')}`);
  const admins = countAdmins(true);
  if (admins === null) {
    console.log(
      yellow('  ⚠ Não foi possível consultar o banco remoto.') +
        '\n  Crie o administrador manualmente: npm run admin:create -- --remote',
    );
  } else if (admins > 0) {
    console.log(dim('  • Já existe administrador. Para redefinir a senha:'));
    console.log('    npm run admin:create -- --remote --reset');
  } else {
    const createAdmin = join(ROOT, 'scripts', 'create-admin.mjs');
    const result = spawnSync(process.execPath, [createAdmin, '--remote'], {
      cwd: ROOT,
      stdio: 'inherit',
      env: { ...process.env, WRANGLER_HIDE_BANNER: 'true' },
    });
    if (result.status !== 0) {
      console.log(
        yellow('\n⚠ O administrador não foi criado automaticamente.') +
          '\n  Execute: npm run admin:create -- --remote\n',
      );
    }
  }
}

console.log(`
${bold(green('Implantação concluída.'))}

  ${url ? `Aplicação:  ${blue(url)}` : 'Consulte a URL acima na saída do Wrangler.'}
  ${url ? `Painel:     ${blue(`${url}/admin`)}` : ''}

  ${bold('Próximos passos')}
  • Acesse o painel e faça login com as credenciais exibidas.
  • Crie um link, abra a URL pública /c/<token> em um celular e teste a câmera.
  • Verifique o R2: o uso gratuito exige método de pagamento cadastrado,
    mesmo sem cobrança dentro dos limites.
  • O cron roda a cada hora (expiração, abandono e retenção LGPD).
  • Consulte o README.md para limites do plano gratuito e solução de problemas.
`);
