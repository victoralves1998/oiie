# PhotoLink

Plataforma de **links temporários para captura segura de fotografias** pelo navegador, com armazenamento privado e um painel administrativo completo. O responsável gera um link, escolhe finalidade, validade, limite de fotos e retenção; a pessoa convidada abre o link no celular ou computador, lê e aceita o consentimento LGPD e tem as fotos capturadas automaticamente pela câmera.

Construído **exclusivamente** com Cloudflare Workers + TypeScript, D1 (SQLite), R2 e Static Assets. Não há PHP, MySQL, XAMPP, servidor dedicado, dependências de runtime ou serviços pagos ativados automaticamente.

---

## Sumário

1. [Visão geral](#visão-geral)
2. [Funcionalidades](#funcionalidades)
3. [Arquitetura](#arquitetura)
4. [Estrutura do projeto](#estrutura-do-projeto)
5. [Requisitos](#requisitos)
6. [Instalação local](#instalação-local)
7. [Primeiro administrador](#primeiro-administrador)
8. [Testes automatizados](#testes-automatizados)
9. [Publicação em produção — 11 passos](#publicação-em-produção--11-passos)
10. [Limites do plano gratuito](#limites-do-plano-gratuito)
11. [Segurança](#segurança)
12. [LGPD e retenção](#lgpd-e-retenção)
13. [API](#api)
14. [Modelo de dados](#modelo-de-dados)
15. [Variáveis e segredos](#variáveis-e-segredos)
16. [Cron Trigger](#cron-trigger)
17. [Solução de problemas](#solução-de-problemas)
18. [Checklist de produção](#checklist-de-produção)

---

## Visão geral

O fluxo público foi desenhado para ser curto, explícito e seguro:

```text
Administrador cria o link
        │
        ▼
Pessoa abre /c/<token>
        │
        ├── valida token, validade, revogação e usos
        ├── vê responsável + finalidade + limites
        ├── lê o texto de consentimento LGPD
        └── marca o aceite
                │
                ▼
        permissão de câmera do navegador
                │
                ▼
        captura automática (sem botão de disparo)
                │
                ▼
        envio individual + verificação de integridade
                │
                ▼
        R2 privado + metadados no D1
                │
                ▼
        galeria administrativa, download e exclusão
```

Decisões importantes:

- A permissão da câmera é solicitada **antes** de consumir o consentimento. Se a pessoa negar a câmera, o consentimento não é queimado e a sessão não é criada.
- O segredo da sessão de captura fica apenas em memória no navegador; o banco guarda somente o hash SHA-256.
- O link de uso único é consumido no início da sessão. Se a câmera falhar depois, a pessoa precisará de um novo link.
- Nenhuma fotografia é pública. O R2 não tem domínio público; downloads passam por endpoints autenticados.
- O painel e a página de captura são separados por sessão, cabeçalhos e permissões distintos.

---

## Funcionalidades

### Painel administrativo

- Login com usuário/senha, proteção contra força bruta e bloqueio temporário.
- Sessão com expiração absoluta de 8 h e inatividade de 2 h.
- Dashboard com:
  - links gerados, ativos, expirados, revogados e esgotados;
  - sessões concluídas e total de sessões;
  - fotografias recebidas e espaço usado no R2;
  - gráfico dos últimos 7 dias;
  - atividades recentes.
- Criação de links com:
  - nome do responsável e finalidade;
  - validade: 10 min, 30 min, 1 h, 24 h ou 7 dias;
  - máximo de 1 a 10 fotos;
  - intervalo entre capturas;
  - limite de utilizações (1 a 100);
  - retenção de 1 a 365 dias.
- Copiar link, abrir link, revogar e excluir definitivamente.
- Galeria por sessão com miniaturas, lightbox, metadados, download individual e ZIP.
- Exclusão de fotos, sessões e links (com remoção dos objetos no R2).
- Configurações da plataforma, identidade do administrador, limites padrão e retenção.
- Interface escura responsiva com Lucide SVG embutidos (sem CDN).

### Captura pública

- Validação do link antes de mostrar qualquer tela.
- Exibição de responsável, finalidade, quantidade de fotos, intervalo, retenção e aviso de privacidade.
- Consentimento LGPD explícito, com versão e hash do texto.
- Câmera via `getUserMedia`:
  - Android, iPhone, desktop e webcam;
  - câmera frontal/traseira;
  - seleção de dispositivo quando houver mais de uma;
  - pré-visualização e troca de câmera;
  - encerramento seguro ao sair ou trocar de aplicativo.
- Captura automática em intervalo configurado, com contagem regressiva e progresso.
- Compressão JPEG adaptativa no canvas, com limite de tamanho.
- Envio individual com:
  - sequência;
  - hash SHA-256;
  - verificação de tipo e dimensões no servidor;
  - retry com backoff;
  - tratamento de `429` com `retryAfterSeconds`;
  - idempotência para reenvio da mesma foto.
- Tela de sucesso com quantidade enviada e prazo de retenção.

### Operação

- Migrações D1 versionadas.
- Cron horário para expiração, abandono, retenção e limpeza.
- Logs de atividade sem imagens, senhas ou IP em claro.
- Scripts de setup, criação de administrador, deploy e testes.
- Documentação em português.

---

## Arquitetura

```text
┌──────────────────────────── Cloudflare ────────────────────────────┐
│                                                                    │
│  Workers (TypeScript)                                              │
│  ├── /                     login                                   │
│  ├── /admin                painel SPA (hash routing)               │
│  ├── /c/<token>            captura pública                         │
│  ├── /api/public/*         validação, consentimento, sessão, fotos │
│  ├── /api/admin/*          autenticado + CSRF                      │
│  └── Cron 0 * * * *        limpeza e retenção                      │
│                                                                    │
│  Static Assets  ── HTML/CSS/JS sem build, CSP estrita              │
│  D1             ── links, sessões, fotos, consentimentos, logs     │
│  R2 (privado)   ── bytes JPEG; sem acesso público                  │
│                                                                    │
└────────────────────────────────────────────────────────────────────┘
```

- **Zero dependências de runtime.** O Worker usa APIs nativas de `fetch`, `crypto.subtle` e bindings da Cloudflare.
- **Sem framework no frontend.** HTML semântico, CSS próprio e JavaScript moderno em módulos independentes.
- **CSP sem `unsafe-inline`.** Scripts e estilos são arquivos externos. Barras de progresso são dimensionadas via `element.style` em JavaScript, o que não viola a CSP.
- **Tudo passa pelo Worker.** `run_worker_first: true` garante cabeçalhos de segurança e roteamento consistentes.

---

## Estrutura do projeto

```text
.
├── migrations/
│   └── 0001_init.sql              Schema completo + configurações padrão
├── public/
│   ├── index.html                 Login
│   ├── admin.html                 Painel SPA
│   ├── capture.html               Captura pública
│   ├── privacidade.html           Política de privacidade / LGPD
│   ├── 404.html                   Página não encontrada
│   ├── css/                       base, login, admin, captura
│   └── js/                        login, admin, captura, api, ícones
├── scripts/
│   ├── lib.mjs                    Utilidades compartilhadas
│   ├── setup.mjs                  Setup local
│   ├── create-admin.mjs           Administrador inicial (senha aleatória)
│   ├── deploy.mjs                 Deploy de produção
│   ├── test-api.mjs               Testes de integração HTTP
│   ├── test-cron.mjs              Teste do Cron Trigger
│   └── ui-test.mjs                Teste real de interface via Chrome/CDP
├── src/
│   ├── index.ts                   Roteamento do Worker + cabeçalhos
│   ├── cron.ts                    Limpeza periódica
│   ├── types.ts                   Tipos compartilhados
│   ├── lib/                       http, crypto, auth, settings, imagens, ZIP…
│   └── routes/                    public.ts e admin.ts
├── tests/fixtures/sample.jpg      JPEG real mínimo para testes
├── .dev.vars.example              Modelo de segredos locais
├── package.json
├── tsconfig.json
└── wrangler.jsonc
```

---

## Requisitos

- **Node.js 20+** (testado com Node 26).
- **npm**.
- Conta Cloudflare com **Workers**, **D1** e **R2** para produção.
- Chrome/Edge para o teste opcional de interface.

O R2 exige **método de pagamento cadastrado** na conta Cloudflare, mesmo que o uso permaneça dentro do limite gratuito. Isso é uma exigência da Cloudflare, não do PhotoLink. Alternativas caso não queira cadastrar cartão:

- executar apenas localmente (R2 simulado pelo Wrangler);
- trocar o binding R2 por outro armazenamento privado compatível;
- implantar em outra plataforma, desde que o Worker e os bindings sejam adaptados.

---

## Instalação local

```bash
npm install
npm run setup
npm run dev
```

O `setup`:

1. valida Node e Wrangler;
2. gera `SESSION_SECRET` aleatório em `.dev.vars` (se ainda não existir);
3. aplica as migrações no D1 local;
4. cria o administrador local com senha aleatória **se ainda não houver nenhum**.

Acesse:

- Login: `http://127.0.0.1:8787/`
- Painel: `http://127.0.0.1:8787/admin`
- Política: `http://127.0.0.1:8787/privacidade`

> O D1 local fica em `.wrangler/state` e o R2 local é simulado pelo Wrangler. Nenhum dado sai da máquina.

### Redefinir a senha local

```bash
npm run admin:create -- --local --reset
```

A nova senha é exibida **uma única vez** no terminal. O banco recebe apenas o hash PBKDF2-SHA256.

---

## Primeiro administrador

Não existe usuário ou senha fixa no código.

```bash
# local
npm run admin:create -- --local

# produção
npm run admin:create -- --remote

# redefinir
npm run admin:create -- --remote --reset --username admin

# senha personalizada (mínimo 12 caracteres)
npm run admin:create -- --remote --username admin --password "sua-senha-forte"
```

O comando aceita `--name`, `--iterations`, `--local`, `--remote`, `--reset` e `--help`.

**Guarde a senha gerada em um gerenciador de senhas.** Ela não é armazenada em texto puro nem exibida novamente.

---

## Testes automatizados

O projeto inclui três suítes independentes.

### 1. Integração HTTP

Com o servidor local ativo:

```powershell
$env:PHOTOLINK_ADMIN_PASSWORD="senha-do-admin-local"
npm test
```

Cobre 40 verificações, incluindo:

- cabeçalhos de segurança e CSP;
- autenticação, CSRF, origem cruzada e força bruta;
- criação e validação de links;
- consentimento, sessão e link de uso único;
- uploads, integridade, duplicidade, limites e R2;
- galeria, lightbox, downloads e ZIP;
- configurações, exclusão de foto/sessão/link;
- revogação e encerramento de sessão.

### 2. Cron Trigger

```powershell
$env:PHOTOLINK_ADMIN_PASSWORD="senha-do-admin-local"
npm run test:cron
```

O teste envia uma foto real, envelhece registros no D1, dispara o handler agendado e confirma:

- expiração de links;
- abandono de sessões;
- exclusão de fotos vencidas no D1 **e no R2**;
- recálculo de contadores;
- limpeza de consentimentos, sessões administrativas, rate limits e logs antigos;
- registro do resumo em `activity_logs`.

### 3. Interface real

```powershell
$env:PHOTOLINK_ADMIN_PASSWORD="senha-do-admin-local"
npm run test:ui
```

Dirige o Chrome em modo headless via DevTools Protocol, com **câmera simulada**:

- login e dashboard;
- criação de link pela interface;
- página pública, aceite de consentimento;
- captura automática de 3 fotos;
- galeria, lightbox e exclusão;
- configurações;
- exclusão definitiva e bloqueio do link;
- layout móvel e ausência de violações de CSP.

As capturas de tela ficam em `tests/artifacts/` (não versionado).

> O teste de interface usa `--use-fake-device-for-media-stream`; não acessa a câmera real.

---

## Publicação em produção — 11 passos

> Todos os comandos devem ser executados na raiz do projeto.

### 1. Crie a conta e ative o R2

1. Acesse <https://dash.cloudflare.com>.
2. Crie/entre na conta.
3. Abra **R2 Object Storage** e ative o serviço.
4. Cadastre o método de pagamento exigido pela Cloudflare (o uso pode continuar gratuito).

### 2. Instale e autentique o Wrangler

```bash
npm install
npx wrangler login
```

Para CI/CD, use um token com permissões de **Workers Scripts**, **D1**, **R2** e **Secrets**:

```bash
$env:CLOUDFLARE_API_TOKEN="seu-token"
```

### 3. Revise o `wrangler.jsonc`

O arquivo já contém:

- Worker `photolink`;
- D1 `photolink-db`;
- R2 `photolink-photos`;
- assets em `./public`;
- cron `0 * * * *`;
- `run_worker_first: true`.

O `database_id` contém um marcador (`SUBSTITUA_PELO_DATABASE_ID`) e será preenchido automaticamente no deploy. Se preferir, crie o banco manualmente:

```bash
npx wrangler d1 create photolink-db
```

e cole o `database_id` retornado.

### 4. Defina o segredo de produção

O deploy gera e envia automaticamente um `SESSION_SECRET` seguro se ainda não existir. Para definir manualmente:

```bash
npx wrangler secret put SESSION_SECRET
```

Use um valor aleatório com **32+ caracteres**. Para rotacionar depois:

```bash
npm run deploy -- --rotate-secret
```

A rotação encerra todas as sessões administrativas ativas.

### 5. Aplique as migrações remotas

O deploy já faz isso, mas você pode executar antes:

```bash
npx wrangler d1 migrations apply photolink-db --remote
```

### 6. Publique

```bash
npm run deploy
```

O script:

1. valida autenticação;
2. cria/reaproveita D1 e R2;
3. aplica migrações;
4. configura `SESSION_SECRET`;
5. publica o Worker;
6. verifica `/api/public/config` e os cabeçalhos de segurança;
7. cria o administrador inicial com senha aleatória, se não existir.

Opções:

```bash
npm run deploy -- --no-admin       # não cria administrador
npm run deploy -- --rotate-secret  # rotaciona o segredo
```

### 7. Guarde as credenciais iniciais

Ao final, o terminal exibe **uma única vez**:

- usuário;
- nome exibido;
- senha aleatória;
- URL do painel.

Guarde a senha imediatamente. Se perder:

```bash
npm run admin:create -- --remote --reset
```

### 8. Teste o fluxo público em um celular

1. Entre em `https://<seu-worker>.workers.dev/admin`.
2. Crie um link de teste com 2 fotos e validade de 10 minutos.
3. Abra a URL `/c/<token>` no celular.
4. Aceite o consentimento e permita a câmera.
5. Confirme que as fotos aparecem na galeria.
6. Teste download individual, ZIP, revogação e exclusão.

> A câmera exige HTTPS ou `localhost`. Em `workers.dev` o HTTPS é automático.

### 9. Configure um domínio personalizado (opcional)

No painel Cloudflare:

1. **Workers & Pages** → `photolink` → **Settings** → **Domains & Routes**.
2. Adicione um domínio ou subdomínio.
3. Aguarde a emissão do certificado.

O cookie de sessão passa a usar `Secure` automaticamente em HTTPS.

### 10. Ajuste as configurações

No painel, em **Configurações**:

- nome da plataforma;
- nome exibido do administrador;
- e-mail de suporte (opcional);
- máximo de fotos por sessão (1 a 10);
- intervalo entre fotos;
- tamanho máximo por imagem;
- validade padrão do link;
- limite padrão de utilizações;
- retenção máxima.

Links existentes mantêm as regras com que foram criados.

### 11. Monitore e valide o cron

1. Abra **Workers & Pages** → `photolink` → **Logs**.
2. Confirme execuções horárias e mensagens `cron concluído`.
3. Em **Settings** → **Trigger Events**, confira o cron `0 * * * *`.
4. Verifique em **D1** e **R2** que fotos vencidas são removidas.
5. Ative alertas de uso no painel Cloudflare.

Pronto. A aplicação está publicada.

---

## Limites do plano gratuito

Os valores abaixo refletem os limites públicos usuais e podem mudar. Confirme no painel Cloudflare antes de dimensionar.

| Recurso | Limite gratuito | Impacto no PhotoLink |
|---|---|---|
| Workers | ~100.000 requisições/dia | Cada foto gera 1 upload; galeria e painel também contam. |
| Workers CPU | ~10 ms por invocação | PBKDF2 com 100.000 iterações pode se aproximar do limite em login. Use `PASSWORD_ITERATIONS=50000` se necessário (afeta apenas novos hashes). |
| D1 | ~5 GB e cotas diárias de leitura/escrita | Metadados são pequenos; imagens não ficam no D1. |
| R2 | ~10 GB, 1M Class A/mês, 10M Class B/mês, egress gratuito | Fotos privadas; ZIP e downloads contam Class B. |
| Cron Triggers | Disponível no plano gratuito | 1 execução por hora. |
| Static Assets | Gratuito | HTML/CSS/JS servidos pela borda. |

**Atenção ao R2:** é necessário cadastrar um método de pagamento, mesmo sem cobrança dentro da franquia. Se isso não for possível, o projeto continua funcional localmente, mas não poderá usar R2 remoto.

**Atenção ao CPU de 10 ms:** o login usa PBKDF2-SHA256. Em contas gratuitas com CPU limitada, reduza as iterações para `50000` via `PASSWORD_ITERATIONS` **antes** de criar o administrador, ou use o plano pago. Hashes existentes continuam válidos porque a contagem de iterações fica embutida no hash.

**ZIP:** para evitar estouro de memória, o ZIP de um link é limitado a 300 fotos / 60 MB; o ZIP por sessão é limitado a 90 MB. Acima disso, baixe as fotos individualmente.

---

## Segurança

### Autenticação

- Senha com **PBKDF2-SHA256**, salt aleatório de 16 bytes e 100.000 iterações padrão.
- Hash no formato `pbkdf2-sha256$iterações$salt$hash`.
- Comparação em tempo constante.
- Verificação fictícia para usuários inexistentes, reduzindo diferença de tempo.
- Bloqueio após 5 tentativas inválidas por 15 minutos.
- Rate limit por IP pseudonimizado e por usuário.

### Sessão administrativa

- Token de 32 bytes aleatórios.
- Banco guarda apenas SHA-256 do token.
- Cookie `HttpOnly`, `SameSite=Strict`, `Path=/` e `Secure` em HTTPS.
- Expiração absoluta de 8 h.
- Inatividade de 2 h.
- CSRF com token aleatório por sessão, exigido em `POST`, `PUT` e `DELETE`.
- Verificação de `Origin` contra o host da requisição.
- Logout revoga a sessão no servidor.

### Captura pública

- Token de link com 144 bits.
- Segredo de sessão com 256 bits, mantido apenas em memória.
- Banco guarda apenas SHA-256 do segredo.
- Consentimento de uso único, com validade de 15 minutos.
- Sessão vinculada ao link e à expiração do link.
- Upload autenticado por `Authorization: Bearer`.
- Sequência, tamanho, tipo, magic bytes JPEG, EOI e dimensões validados no servidor.
- Hash SHA-256 opcional enviado pelo cliente e conferido no servidor.
- Reenvio idempotente e conflitos explícitos.
- Rate limit por sessão, IP e link.

### Dados e infraestrutura

- R2 privado, sem domínio público ou URL assinada exposta.
- Downloads somente por endpoints administrativos autenticados.
- `Cache-Control: no-store` em respostas sensíveis.
- Consultas D1 sempre parametrizadas.
- Escapes de HTML no frontend e CSP estrita.
- IPs nunca armazenados em claro: apenas HMAC-SHA256 com `SESSION_SECRET`.
- Logs não contêm senhas, tokens, imagens ou IP puro.
- Segredos apenas em `.dev.vars` (local) ou Worker Secrets (produção).
- `.dev.vars`, `.wrangler/`, artefatos e `node_modules/` não são versionados.

### Cabeçalhos

- `Content-Security-Policy` sem `unsafe-inline`.
- `X-Content-Type-Options: nosniff`.
- `X-Frame-Options: DENY` e `frame-ancestors 'none'`.
- `Referrer-Policy: no-referrer`.
- `Permissions-Policy` bloqueando câmera fora da captura.
- `Strict-Transport-Security` em HTTPS.
- `Cross-Origin-Resource-Policy` e `Cross-Origin-Opener-Policy`.

---

## LGPD e retenção

- O consentimento é registrado com:
  - versão do texto;
  - hash SHA-256 do texto exibido;
  - data/hora do aceite;
  - vínculo com link e sessão;
  - prazo de expiração do comprovante.
- O texto inclui finalidade, responsável, limites, retenção e direitos do titular.
- A política de privacidade fica em `/privacidade`.
- A retenção é configurada por link e limitada pelo máximo global.
- O cron remove fotos cujo prazo venceu, tanto do D1 quanto do R2.
- O administrador pode excluir fotos, sessões ou o link inteiro a qualquer momento.
- A exclusão do link remove sessões, fotos e consentimentos associados.
- A exclusão de uma sessão preserva o comprovante de consentimento, desvinculando o `session_id`, para fins de auditoria.
- Comprovantes de consentimento são removidos após 180 dias do vencimento.
- Logs de atividade são removidos após 180 dias.

> O PhotoLink não coleta geolocalização, biometria, IP em claro nem dados sensíveis além das imagens enviadas voluntariamente.

---

## API

Todas as respostas são JSON, exceto downloads de imagem e ZIP.

### Públicas

| Método | Rota | Descrição |
|---|---|---|
| `GET` | `/api/public/config` | Nome da plataforma, retenção, suporte e caminho da política. |
| `GET` | `/api/public/links/:token` | Valida o link e retorna responsável, finalidade, limites e texto de consentimento. |
| `POST` | `/api/public/links/:token/consent` | Registra o aceite e retorna `consentId` de uso único (15 min). |
| `POST` | `/api/public/links/:token/sessions` | Consome o consentimento e cria a sessão com segredo. |
| `POST` | `/api/public/sessions/:id/photos` | Envia uma foto JPEG com `Authorization: Bearer`. |
| `POST` | `/api/public/sessions/:id/complete` | Encerra a sessão de forma idempotente. |

Cabeçalhos do upload:

```http
Authorization: Bearer <sessionSecret>
Content-Type: image/jpeg
X-Photo-Sequence: 1
X-Captured-At: 1760000000000
X-Content-SHA256: <hex opcional>
```

### Administrativas

Exigem cookie de sessão. Métodos de escrita também exigem `X-CSRF-Token`.

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/api/admin/login` | Login e criação da sessão. |
| `POST` | `/api/admin/logout` | Revoga a sessão. |
| `GET` | `/api/admin/session` | Confirma a sessão e renova o CSRF. |
| `GET` | `/api/admin/dashboard` | Métricas, gráfico e atividades. |
| `GET` | `/api/admin/links` | Lista links com filtros e paginação. |
| `POST` | `/api/admin/links` | Cria link. |
| `GET` | `/api/admin/links/:id` | Detalhe do link. |
| `DELETE` | `/api/admin/links/:id` | Revoga o link. |
| `DELETE` | `/api/admin/links/:id?purge=1` | Exclui link, sessões, fotos e consentimentos. |
| `GET` | `/api/admin/links/:id/zip` | ZIP de todas as fotos do link. |
| `GET` | `/api/admin/sessions` | Lista sessões e miniaturas. |
| `GET` | `/api/admin/sessions/:id` | Detalhe da sessão. |
| `GET` | `/api/admin/sessions/:id/zip` | ZIP da sessão. |
| `DELETE` | `/api/admin/sessions/:id` | Exclui sessão e fotos. |
| `GET` | `/api/admin/photos/:id` | Miniatura/imagem privada (`?download=1` força anexo). |
| `DELETE` | `/api/admin/photos/:id` | Exclui foto e objeto no R2. |
| `GET` | `/api/admin/settings` | Configurações e limites. |
| `PUT` | `/api/admin/settings` | Atualiza configurações. |

Erros seguem o formato:

```json
{
  "error": {
    "code": "rate_limited",
    "message": "Muitas requisições. Aguarde alguns instantes.",
    "details": { "retryAfterSeconds": 42 }
  }
}
```

---

## Modelo de dados

| Tabela | Conteúdo |
|---|---|
| `admins` | Usuários administrativos, hash de senha, bloqueio e último login. |
| `admin_sessions` | Sessões administrativas (hash do token, CSRF, expiração). |
| `capture_links` | Links, token, responsável, finalidade, limites, status e retenção. |
| `capture_sessions` | Sessões de captura, hash do segredo, consentimento e contadores. |
| `photographs` | Metadados das fotos, chave R2, hash, dimensões e sequência. |
| `consent_records` | Comprovantes LGPD com versão, hash do texto e datas. |
| `activity_logs` | Auditoria sem dados sensíveis. |
| `application_settings` | Configurações chave/valor. |
| `rate_limits` | Janelas fixas de rate limiting por chave pseudonimizada. |

Timestamps são inteiros em milissegundos desde a época Unix (UTC).

---

## Variáveis e segredos

### Desenvolvimento (`.dev.vars`)

```ini
SESSION_SECRET=<32+ caracteres aleatórios>
ENVIRONMENT=development
# PASSWORD_ITERATIONS=100000
```

Gere com `npm run setup` ou copie `.dev.vars.example`.

### Produção (Worker Secrets)

| Nome | Obrigatório | Descrição |
|---|---|---|
| `SESSION_SECRET` | Sim | Assinatura HMAC de fingerprints e validação de configuração. |
| `PASSWORD_ITERATIONS` | Não | Iterações para **novos** hashes. Padrão 100000. |

Bindings em `wrangler.jsonc`:

- `DB` → D1 `photolink-db`
- `PHOTOS` → R2 `photolink-photos`
- `ASSETS` → `./public`

Nunca coloque segredos no frontend, no `wrangler.jsonc` ou em variáveis `vars` versionadas.

---

## Cron Trigger

```jsonc
"triggers": {
  "crons": ["0 * * * *"]
}
```

A cada hora o Worker:

1. marca links vencidos como `expired`;
2. marca sessões ativas vencidas como `abandoned`;
3. exclui fotos cujo prazo de retenção venceu (lotes de 100, até 8 lotes);
4. remove os objetos correspondentes do R2;
5. recalcula `photos_count` de sessões e links;
6. remove sessões concluídas/abandonadas sem fotos com mais de 7 dias;
7. remove consentimentos vencidos há mais de 180 dias;
8. remove sessões administrativas expiradas/revogadas;
9. remove rate limits com mais de 1 dia;
10. remove logs com mais de 180 dias;
11. registra o resumo em `activity_logs` quando algo mudou.

Teste local:

```bash
curl http://127.0.0.1:8787/cdn-cgi/local/scheduled
```

Log esperado:

```text
[photolink] cron concluído: {"expiredLinks":1,"deletedPhotos":3,...}
```

---

## Solução de problemas

### “Wrangler não está autenticado”

```bash
npx wrangler login
# ou
$env:CLOUDFLARE_API_TOKEN="token-com-permissoes"
```

### “SESSION_SECRET não configurado”

Local:

```bash
npm run setup
```

Produção:

```bash
npx wrangler secret put SESSION_SECRET
```

### Login bloqueado

Após 5 tentativas inválidas, a conta fica bloqueada por 15 minutos. Aguarde ou redefina:

```bash
npm run admin:create -- --local --reset
npm run admin:create -- --remote --reset
```

### Câmera não abre

- Use HTTPS ou `localhost`.
- Verifique a permissão do navegador para o site.
- No iPhone, use Safari ou Chrome atualizado.
- Feche outros aplicativos que estejam usando a câmera.
- O PhotoLink não tenta acessar a câmera por outro meio se a permissão for negada.

### Erro ao criar R2

A Cloudflare exige método de pagamento para ativar o R2. Ative em **R2 → Plan** e tente novamente.

### Deploy falha por CPU no login

Reduza as iterações para novos hashes:

```bash
$env:PASSWORD_ITERATIONS="50000"
npm run admin:create -- --remote --reset
```

Hashes antigos continuam funcionando.

### ZIP retorna 413

O conjunto excede o limite de memória. Baixe por sessão ou individualmente.

### Cron não aparece nos logs

- Confirme o cron em **Settings → Trigger Events**.
- Verifique se o deploy mais recente incluiu `triggers.crons`.
- Em produção, o cron só executa no Worker publicado (não no `wrangler dev`).

### Migração remota falha

```bash
npx wrangler d1 migrations apply photolink-db --remote
```

Confirme que o `database_id` em `wrangler.jsonc` corresponde ao banco remoto.

### Página 404 em rota válida

Rotas de página são explícitas: `/`, `/admin`, `/c/<token>`, `/privacidade`. Arquivos estáticos usam o caminho real.

---

## Checklist de produção

- [ ] R2 ativado e com método de pagamento.
- [ ] `wrangler login` ou `CLOUDFLARE_API_TOKEN` configurado.
- [ ] `wrangler.jsonc` com `database_id` correto.
- [ ] Migrações remotas aplicadas.
- [ ] `SESSION_SECRET` definido com 32+ caracteres aleatórios.
- [ ] Deploy concluído e `/api/public/config` respondendo.
- [ ] Cabeçalhos de segurança e CSP confirmados.
- [ ] Administrador inicial criado e senha guardada.
- [ ] Fluxo público testado em celular real.
- [ ] Consentimento, câmera, 10 fotos, galeria e ZIP testados.
- [ ] Revogação, exclusão de foto/sessão/link testadas.
- [ ] Cron horário ativo e logs monitorados.
- [ ] Retenção e configurações revisadas.
- [ ] Domínio personalizado (opcional) com HTTPS.
- [ ] Alertas de uso do plano gratuito configurados.

---

## Licença e créditos

Código do projeto PhotoLink. Ícones no estilo [Lucide](https://lucide.dev) (licença ISC), embutidos como SVG, sem dependência de CDN.
