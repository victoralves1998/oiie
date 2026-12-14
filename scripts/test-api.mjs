#!/usr/bin/env node
/**
 * PhotoLink — testes de integração da API.
 *
 * Pré-requisitos:
 *   1. npm run setup
 *   2. npm run dev
 *   3. Informar a senha do administrador local:
 *        PowerShell: $env:PHOTOLINK_ADMIN_PASSWORD="senha"; npm test
 *        Bash:       PHOTOLINK_ADMIN_PASSWORD="senha" npm test
 *
 * Uso:
 *   npm test
 *   npm test -- --base-url http://127.0.0.1:8787 --username admin
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
}

const baseUrl = option('base-url', process.env.PHOTOLINK_BASE_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const baseOrigin = new URL(baseUrl).origin;
const username = option('username', process.env.PHOTOLINK_ADMIN_USERNAME || 'admin');
const password = process.env.PHOTOLINK_ADMIN_PASSWORD || process.env.ADMIN_PASSWORD || '';

if (!password) {
  console.error(`
Uso: defina a senha do administrador local.

  PowerShell:  $env:PHOTOLINK_ADMIN_PASSWORD="sua-senha"; npm test
  Bash:        PHOTOLINK_ADMIN_PASSWORD="sua-senha" npm test

Opcional: PHOTOLINK_ADMIN_USERNAME (padrão: admin)
`);
  process.exit(2);
}

const fixturePath = fileURLToPath(new URL('../tests/fixtures/sample.jpg', import.meta.url));
const basePhoto = readFileSync(fixturePath);
if (basePhoto.length < 512) {
  console.error('A imagem de teste precisa ter pelo menos 512 bytes.');
  process.exit(2);
}

function addJpegComment(jpeg, text) {
  const soi = jpeg.subarray(0, 2);
  const rest = jpeg.subarray(2);
  const payload = Buffer.from(text.repeat(4), 'utf8');
  const segment = Buffer.alloc(4 + payload.length);
  segment[0] = 0xff;
  segment[1] = 0xfe;
  segment.writeUInt16BE(2 + payload.length, 2);
  payload.copy(segment, 4);
  return Buffer.concat([soi, segment, rest]);
}

const photoOne = basePhoto;
const photoTwo = addJpegComment(basePhoto, 'PhotoLink integração A');
const photoThree = addJpegComment(basePhoto, 'PhotoLink integração B');
const photoVariant = addJpegComment(basePhoto, 'PhotoLink variação');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, text) => (color ? `\x1b[${code}m${text}\x1b[0m` : text);
const green = (text) => paint('92', text);
const red = (text) => paint('91', text);
const dim = (text) => paint('2', text);

let cookie = '';
let csrf = '';
let passed = 0;
let failed = 0;
const failures = [];
const createdLinkIds = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertStatus(response, expected, label) {
  if (Array.isArray(expected) ? !expected.includes(response.status) : response.status !== expected) {
    const detail = response.json?.error?.message || response.text?.slice(0, 300) || '';
    throw new Error(`${label}: esperava HTTP ${expected}, recebeu ${response.status}. ${detail}`);
  }
}

async function request(method, path, options = {}) {
  const headers = { Accept: 'application/json', ...(options.headers || {}) };
  let body = options.body;

  if (body !== undefined && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    if (!headers['Content-Type'] && !headers['content-type']) {
      headers['Content-Type'] = 'application/json';
    }
    body = JSON.stringify(body);
  }

  if (options.auth !== false && cookie) headers.Cookie = cookie;

  const isAdmin = options.admin === true;
  if (isAdmin && method !== 'GET' && method !== 'HEAD') {
    headers.Origin = baseOrigin;
    if (options.csrf !== false && csrf) headers['X-CSRF-Token'] = csrf;
  }
  if (options.origin) headers.Origin = options.origin;

  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });

  if (options.storeCookie) {
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    for (const value of setCookies) {
      const pair = String(value).split(';')[0];
      if (pair.startsWith('photolink_session=')) cookie = pair;
    }
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buffer.toString('utf8'));
  } catch {
    json = null;
  }
  return {
    response,
    status: response.status,
    headers: response.headers,
    buffer,
    json,
    text: buffer.toString('utf8'),
  };
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`${green('  ✓')} ${name}`);
  } catch (error) {
    failed += 1;
    failures.push({ name, error });
    console.log(`${red('  ✗')} ${name}`);
    console.log(dim(`      ${error.message}`));
  }
}

async function createLink(overrides = {}) {
  const response = await request('POST', '/api/admin/links', {
    admin: true,
    body: {
      ownerName: 'Teste Automatizado',
      purpose: 'Validação automatizada do fluxo de captura e armazenamento privado.',
      expiresInMinutes: 10,
      maxPhotos: 3,
      intervalSeconds: 1,
      maxSessions: 1,
      retentionDays: 1,
      ...overrides,
    },
  });
  assertStatus(response, 201, 'Criar link');
  assert(response.json?.link?.id, 'Link sem id.');
  createdLinkIds.push(response.json.link.id);
  return response.json.link;
}

async function publicConsent(link) {
  return request('POST', `/api/public/links/${link.token}/consent`, {
    auth: false,
    body: { accepted: true, consentVersion: '2026.12-v1' },
  });
}

async function createSession(link, consentId) {
  return request('POST', `/api/public/links/${link.token}/sessions`, {
    auth: false,
    body: { consentId },
  });
}

async function uploadPhoto(session, sequence, bytes, overrides = {}) {
  const headers = {
    Authorization: `Bearer ${overrides.secret || session.sessionSecret}`,
    'Content-Type': overrides.contentType || 'image/jpeg',
    'X-Photo-Sequence': String(sequence),
    'X-Captured-At': String(Date.now()),
  };
  if (overrides.hash !== false) headers['X-Content-SHA256'] = overrides.sha256 || sha256(bytes);
  return request('POST', `/api/public/sessions/${session.sessionId}/photos`, {
    auth: false,
    headers,
    body: bytes,
  });
}

console.log(`\nPhotoLink — testes de integração\n${dim(`Base: ${baseUrl}\n`)}`);

/* ------------------------------------------------------------------ */
/* Serviços públicos e páginas                                        */
/* ------------------------------------------------------------------ */

await test('GET /api/public/config responde com configuração pública', async () => {
  const response = await request('GET', '/api/public/config', { auth: false });
  assertStatus(response, 200, 'Config');
  assert(typeof response.json?.platformName === 'string', 'platformName ausente.');
  assert(response.json.privacyPath === '/privacidade', 'privacyPath inesperado.');
});

await test('Link inexistente retorna 404 sem revelar detalhes internos', async () => {
  const response = await request('GET', '/api/public/links/AAAAAAAAAAAAAAAAAAAAAAAA', { auth: false });
  assertStatus(response, 404, 'Link inexistente');
  assert(response.json?.error?.code === 'link_not_found', 'Código de erro inesperado.');
});

await test('Páginas HTML usam CSP estrita e links de captura liberam a câmera', async () => {
  const home = await request('GET', '/', { auth: false });
  assertStatus(home, 200, 'Página inicial');
  const csp = home.headers.get('content-security-policy') || '';
  assert(csp.includes("default-src 'self'"), 'CSP ausente.');
  assert(csp.includes("script-src 'self'"), 'Script-src inesperado.');
  assert(!csp.includes('unsafe-inline'), 'CSP permite unsafe-inline.');

  const capture = await request('GET', '/c/AAAAAAAAAAAAAAAAAAAAAAAA', { auth: false });
  assertStatus(capture, 200, 'Página de captura');
  const permissions = capture.headers.get('permissions-policy') || '';
  assert(permissions.includes('camera=(self)'), 'Permissão de câmera ausente na página /c/.');

  const privacy = await request('GET', '/privacidade', { auth: false });
  assertStatus(privacy, 200, 'Política de privacidade');

  const missing = await request('GET', '/rota-inexistente', { auth: false });
  assertStatus(missing, 404, 'Página inexistente');
});

await test('API administrativa exige autenticação', async () => {
  const response = await request('GET', '/api/admin/dashboard', { auth: false });
  assertStatus(response, 401, 'Dashboard sem sessão');
  assert(response.json?.error?.code === 'unauthorized', 'Código de autenticação inesperado.');
});

await test('Origem cruzada é rejeitada no login administrativo', async () => {
  const response = await request('POST', '/api/admin/login', {
    auth: false,
    origin: 'https://origem-maliciosa.example',
    body: { username, password },
  });
  assertStatus(response, 403, 'Origem cruzada');
  assert(response.json?.error?.code === 'origin_rejected', 'Código de origem inesperado.');
});

await test('Credenciais inválidas retornam 401', async () => {
  const response = await request('POST', '/api/admin/login', {
    auth: false,
    body: { username: '__inexistente__', password: 'senha-incorreta-123' },
  });
  assertStatus(response, 401, 'Login inválido');
  assert(response.json?.error?.code === 'invalid_credentials', 'Código de login inesperado.');
});

let loginOk = false;
await test('Login administrativo válido cria cookie e token CSRF', async () => {
  const response = await request('POST', '/api/admin/login', {
    auth: false,
    storeCookie: true,
    body: { username, password },
  });
  assertStatus(response, 200, 'Login');
  assert(response.json?.csrfToken && response.json.csrfToken.length >= 20, 'CSRF ausente.');
  const setCookie = response.response.headers.get('set-cookie') || '';
  assert(/HttpOnly/i.test(setCookie), 'Cookie sem HttpOnly.');
  assert(/SameSite=Strict/i.test(setCookie), 'Cookie sem SameSite=Strict.');
  csrf = response.json.csrfToken;
  loginOk = true;
});

if (!loginOk) {
  console.error(red('\nNão foi possível autenticar. Verifique a senha e se o servidor local está rodando.\n'));
  process.exit(1);
}

await test('GET /api/admin/session confirma a sessão e o CSRF', async () => {
  const response = await request('GET', '/api/admin/session', { admin: true });
  assertStatus(response, 200, 'Sessão');
  assert(response.json?.csrfToken === csrf, 'CSRF da sessão difere do login.');
  assert(response.json?.admin?.username === username.toLowerCase(), 'Usuário inesperado.');
});

await test('Dashboard retorna métricas reais', async () => {
  const response = await request('GET', '/api/admin/dashboard', { admin: true });
  assertStatus(response, 200, 'Dashboard');
  assert(Array.isArray(response.json?.daily) && response.json.daily.length === 7, 'Série diária inválida.');
  assert(Array.isArray(response.json?.activity), 'Atividade ausente.');
  assert(typeof response.json?.totals?.totalPhotos === 'number', 'Total de fotos ausente.');
});

/* ------------------------------------------------------------------ */
/* Links e segurança                                                  */
/* ------------------------------------------------------------------ */

await test('Criação de link sem CSRF é bloqueada', async () => {
  const response = await request('POST', '/api/admin/links', {
    admin: true,
    csrf: false,
    body: {
      ownerName: 'Teste Sem CSRF',
      purpose: 'Não deve ser criado sem o token CSRF.',
    },
  });
  assertStatus(response, 403, 'Link sem CSRF');
  assert(response.json?.error?.code === 'csrf_invalid', 'Código CSRF inesperado.');
});

await test('Validação de payload rejeita finalidade curta', async () => {
  const response = await request('POST', '/api/admin/links', {
    admin: true,
    body: { ownerName: 'Teste', purpose: 'ab' },
  });
  assertStatus(response, 400, 'Payload inválido');
  assert(response.json?.error?.code === 'validation_error', 'Código de validação inesperado.');
});

const link = await createLink();

await test('Link criado contém token e URL pública /c/', async () => {
  assert(link.token && /^[A-Za-z0-9_-]{16,80}$/.test(link.token), 'Token inválido.');
  assert(link.url.endsWith(`/c/${link.token}`), 'URL pública inválida.');
  assert(link.maxPhotos === 3 && link.intervalSeconds === 1, 'Configurações do link divergentes.');
});

await test('GET público do link retorna propósito, consentimento e limites', async () => {
  const response = await request('GET', `/api/public/links/${link.token}`, { auth: false });
  assertStatus(response, 200, 'Link público');
  assert(response.json?.valid === true, 'Link não marcado como válido.');
  assert(response.json?.link?.ownerName, 'Responsável ausente.');
  assert(response.json?.link?.purpose, 'Finalidade ausente.');
  assert(response.json?.consent?.text.includes('LGPD'), 'Texto de consentimento sem LGPD.');
  assert(response.json?.consent?.version === '2026.12-v1', 'Versão de consentimento inesperada.');
});

await test('Consentimento exige aceite explícito', async () => {
  const response = await request('POST', `/api/public/links/${link.token}/consent`, {
    auth: false,
    body: { accepted: false, consentVersion: '2026.12-v1' },
  });
  assertStatus(response, 400, 'Consentimento sem aceite');
});

await test('Consentimento válido é registrado e retorna consentId', async () => {
  const response = await publicConsent(link);
  assertStatus(response, 201, 'Consentimento');
  assert(response.json?.consentId, 'consentId ausente.');
  link.consentId = response.json.consentId;
});

let session = null;
await test('Sessão é criada com segredo e limites do link', async () => {
  const response = await createSession(link, link.consentId);
  assertStatus(response, 201, 'Criar sessão');
  assert(response.json?.sessionId && response.json?.sessionSecret, 'Sessão incompleta.');
  assert(response.json.maxPhotos === 3 && response.json.intervalSeconds === 1, 'Limites divergentes.');
  session = { ...response.json, sessionId: response.json.sessionId, sessionSecret: response.json.sessionSecret };
});

await test('Link de uso único aparece como esgotado após consumir a sessão', async () => {
  const response = await request('GET', `/api/public/links/${link.token}`, { auth: false });
  assertStatus(response, 410, 'Link esgotado');
  assert(response.json?.error?.code === 'link_exhausted', 'Código de esgotamento inesperado.');
});

/* ------------------------------------------------------------------ */
/* Uploads e integridade                                              */
/* ------------------------------------------------------------------ */

await test('Upload sem segredo de sessão retorna 401', async () => {
  const response = await uploadPhoto(session, 1, photoOne, { secret: 'segredo-invalido-de-teste-123456' });
  assertStatus(response, 401, 'Upload sem segredo');
});

await test('Upload com tipo não JPEG retorna 415', async () => {
  const response = await uploadPhoto(session, 1, photoOne, { contentType: 'text/plain' });
  assertStatus(response, 415, 'Tipo inválido');
});

await test('Upload com hash divergente retorna 422', async () => {
  const response = await uploadPhoto(session, 1, photoOne, { sha256: '0'.repeat(64) });
  assertStatus(response, 422, 'Hash divergente');
  assert(response.json?.error?.code === 'integrity_mismatch', 'Código de integridade inesperado.');
});

await test('Upload de sequência fora do limite retorna 400', async () => {
  const response = await uploadPhoto(session, 9, photoOne);
  assertStatus(response, 400, 'Sequência inválida');
});

let firstPhoto = null;
await test('Primeira fotografia é armazenada com metadados', async () => {
  const response = await uploadPhoto(session, 1, photoOne);
  assertStatus(response, 201, 'Upload 1');
  assert(response.json?.photo?.id, 'ID da foto ausente.');
  assert(response.json.photo.sha256 === sha256(photoOne), 'SHA-256 armazenado divergente.');
  assert(response.json.photo.sizeBytes === photoOne.length, 'Tamanho armazenado divergente.');
  assert(response.json.photo.width === 32 && response.json.photo.height === 32, 'Dimensões inesperadas.');
  assert(response.json.photosReceived === 1, 'Contador da sessão inesperado.');
  firstPhoto = response.json.photo;
});

await test('Reenvio idempotente da mesma foto retorna duplicate', async () => {
  const response = await uploadPhoto(session, 1, photoOne);
  assertStatus(response, 200, 'Reenvio idempotente');
  assert(response.json?.duplicate === true, 'Resposta não marcada como duplicada.');
  assert(response.json?.photo?.id === firstPhoto.id, 'ID da foto mudou no reenvio.');
});

await test('Mesma sequência com bytes diferentes retorna 409', async () => {
  const response = await uploadPhoto(session, 1, photoVariant);
  assertStatus(response, 409, 'Conflito de sequência');
  assert(response.json?.error?.code === 'photo_duplicate', 'Código de conflito inesperado.');
});

await test('Segunda e terceira fotos são aceitas', async () => {
  const second = await uploadPhoto(session, 2, photoTwo);
  assertStatus(second, 201, 'Upload 2');
  const third = await uploadPhoto(session, 3, photoThree);
  assertStatus(third, 201, 'Upload 3');
  assert(third.json?.photosReceived === 3, 'Contador final inesperado.');
});

await test('Sessão cheia rejeita novas fotografias', async () => {
  const response = await uploadPhoto(session, 2, photoThree);
  assertStatus(response, 409, 'Sessão cheia');
  assert(response.json?.error?.code === 'session_full', 'Código de sessão cheia inesperado.');
});

await test('Conclusão da sessão é idempotente', async () => {
  const auth = { Authorization: `Bearer ${session.sessionSecret}` };
  const first = await request('POST', `/api/public/sessions/${session.sessionId}/complete`, {
    auth: false,
    headers: auth,
    body: {},
  });
  assertStatus(first, 200, 'Concluir sessão');
  assert(first.json?.completed === true && first.json.photosReceived === 3, 'Resumo de conclusão inválido.');

  const again = await request('POST', `/api/public/sessions/${session.sessionId}/complete`, {
    auth: false,
    headers: auth,
    body: {},
  });
  assertStatus(again, 200, 'Concluir novamente');
  assert(again.json?.alreadyCompleted === true, 'Idempotência não confirmada.');
});

/* ------------------------------------------------------------------ */
/* Galeria administrativa                                             */
/* ------------------------------------------------------------------ */

let photoIds = [];
await test('Detalhe do link expõe sessões, fotos e consentimentos', async () => {
  const response = await request('GET', `/api/admin/links/${link.id}`, { admin: true });
  assertStatus(response, 200, 'Detalhe do link');
  assert(response.json?.link?.storedPhotos === 3, 'Contagem de fotos divergente.');
  assert(response.json.link.storedSessions === 1, 'Contagem de sessões divergente.');
  assert(response.json.link.consentRecords >= 1, 'Registro de consentimento ausente.');
});

await test('Lista de sessões inclui miniaturas e consentimento', async () => {
  const response = await request('GET', `/api/admin/sessions?linkId=${encodeURIComponent(link.id)}`, { admin: true });
  assertStatus(response, 200, 'Lista de sessões');
  assert(response.json?.items?.length === 1, 'Sessão não encontrada.');
  const item = response.json.items[0];
  assert(item.photos?.length === 3, 'Fotos aninhadas ausentes.');
  assert(item.consentAcceptedAt > 0, 'Data de consentimento ausente.');
  photoIds = item.photos.map((photo) => photo.id);
});

await test('Detalhe da sessão contém consentimento e três fotos', async () => {
  const response = await request('GET', `/api/admin/sessions/${session.sessionId}`, { admin: true });
  assertStatus(response, 200, 'Detalhe da sessão');
  assert(response.json?.photos?.length === 3, 'Fotos ausentes.');
  assert(response.json?.consent?.version === '2026.12-v1', 'Versão de consentimento ausente.');
  assert(response.json?.session?.status === 'completed', 'Status da sessão inesperado.');
});

await test('Download individual entrega JPEG privado com cabeçalhos corretos', async () => {
  const inline = await request('GET', `/api/admin/photos/${photoIds[0]}`, { admin: true });
  assertStatus(inline, 200, 'Download inline');
  assert(inline.headers.get('content-type') === 'image/jpeg', 'Content-Type incorreto.');
  assert(inline.buffer.equals(photoOne), 'Bytes da fotografia divergentes.');
  assert(inline.headers.get('cache-control')?.includes('no-store'), 'Cache do download inseguro.');

  const attachment = await request('GET', `/api/admin/photos/${photoIds[0]}?download=1`, { admin: true });
  assertStatus(attachment, 200, 'Download attachment');
  assert((attachment.headers.get('content-disposition') || '').startsWith('attachment;'), 'Disposição incorreta.');
});

await test('ZIP da sessão e do link são gerados', async () => {
  const sessionZip = await request('GET', `/api/admin/sessions/${session.sessionId}/zip`, { admin: true });
  assertStatus(sessionZip, 200, 'ZIP da sessão');
  assert(sessionZip.headers.get('content-type') === 'application/zip', 'Content-Type do ZIP incorreto.');
  assert(sessionZip.buffer.subarray(0, 2).toString('utf8') === 'PK', 'Assinatura ZIP inválida.');

  const linkZip = await request('GET', `/api/admin/links/${link.id}/zip`, { admin: true });
  assertStatus(linkZip, 200, 'ZIP do link');
  assert(linkZip.buffer.subarray(0, 2).toString('utf8') === 'PK', 'Assinatura ZIP do link inválida.');
});

await test('Configurações são lidas, validadas e atualizadas', async () => {
  const current = await request('GET', '/api/admin/settings', { admin: true });
  assertStatus(current, 200, 'Configurações');
  const original = current.json.settings;

  const invalid = await request('PUT', '/api/admin/settings', {
    admin: true,
    body: { ...original, intervalSeconds: 0 },
  });
  assertStatus(invalid, 400, 'Configuração inválida');

  const updated = await request('PUT', '/api/admin/settings', {
    admin: true,
    body: { ...original, platformName: 'PhotoLink Teste', supportEmail: 'privacidade@example.com' },
  });
  assertStatus(updated, 200, 'Atualizar configurações');
  assert(updated.json?.settings?.platformName === 'PhotoLink Teste', 'Configuração não persistida.');

  const restored = await request('PUT', '/api/admin/settings', { admin: true, body: original });
  assertStatus(restored, 200, 'Restaurar configurações');
  assert(restored.json?.settings?.platformName === original.platformName, 'Configuração original não restaurada.');
});

await test('Exclusão de foto exige CSRF', async () => {
  const response = await request('DELETE', `/api/admin/photos/${photoIds[2]}`, {
    admin: true,
    csrf: false,
  });
  assertStatus(response, 403, 'Excluir foto sem CSRF');
});

await test('Exclusão individual remove registro e objeto privado', async () => {
  const response = await request('DELETE', `/api/admin/photos/${photoIds[2]}`, { admin: true });
  assertStatus(response, 200, 'Excluir foto');
  assert(response.json?.deleted === true, 'Exclusão não confirmada.');

  const detail = await request('GET', `/api/admin/sessions/${session.sessionId}`, { admin: true });
  assertStatus(detail, 200, 'Sessão após exclusão');
  assert(detail.json?.photos?.length === 2, 'Foto ainda listada.');

  const gone = await request('GET', `/api/admin/photos/${photoIds[2]}`, { admin: true });
  assertStatus(gone, 404, 'Foto excluída');
});

await test('Exclusão da sessão remove fotos e permite purgar o link', async () => {
  const deleted = await request('DELETE', `/api/admin/sessions/${session.sessionId}`, { admin: true });
  assertStatus(deleted, 200, 'Excluir sessão');
  assert(deleted.json?.deletedPhotos === 2, 'Quantidade de fotos excluídas inesperada.');

  const missing = await request('GET', `/api/admin/sessions/${session.sessionId}`, { admin: true });
  assertStatus(missing, 404, 'Sessão excluída');

  const zip = await request('GET', `/api/admin/links/${link.id}/zip`, { admin: true });
  assertStatus(zip, 404, 'ZIP sem fotos');

  const purged = await request('DELETE', `/api/admin/links/${link.id}?purge=1`, { admin: true });
  assertStatus(purged, 200, 'Purgar link');
  assert(purged.json?.purged === true, 'Purga não confirmada.');

  const after = await request('GET', `/api/admin/links/${link.id}`, { admin: true });
  assertStatus(after, 404, 'Link purgado');
});

/* ------------------------------------------------------------------ */
/* Revogação, consentimento de uso único e LGPD                       */
/* ------------------------------------------------------------------ */

await test('Revogação bloqueia imediatamente o link público', async () => {
  const revokedLink = await createLink({ ownerName: 'Teste de Revogação' });
  const publicBefore = await request('GET', `/api/public/links/${revokedLink.token}`, { auth: false });
  assertStatus(publicBefore, 200, 'Link antes da revogação');

  const revoked = await request('DELETE', `/api/admin/links/${revokedLink.id}`, { admin: true });
  assertStatus(revoked, 200, 'Revogar link');

  const publicAfter = await request('GET', `/api/public/links/${revokedLink.token}`, { auth: false });
  assertStatus(publicAfter, 410, 'Link revogado');
  assert(publicAfter.json?.error?.code === 'link_revoked', 'Código de revogação inesperado.');

  const purged = await request('DELETE', `/api/admin/links/${revokedLink.id}?purge=1`, { admin: true });
  assertStatus(purged, 200, 'Purgar link revogado');
  const gone = await request('GET', `/api/public/links/${revokedLink.token}`, { auth: false });
  assertStatus(gone, 404, 'Link purgado');
});

await test('Consentimento é de uso único e versão divergente é rejeitada', async () => {
  const multi = await createLink({
    ownerName: 'Teste Consentimento',
    maxSessions: 2,
    maxPhotos: 1,
  });

  const wrongVersion = await request('POST', `/api/public/links/${multi.token}/consent`, {
    auth: false,
    body: { accepted: true, consentVersion: '2099-01' },
  });
  assertStatus(wrongVersion, 409, 'Versão de consentimento');
  assert(wrongVersion.json?.error?.code === 'consent_changed', 'Código de versão inesperado.');

  const consent = await publicConsent(multi);
  assertStatus(consent, 201, 'Consentimento múltiplo');
  const created = await createSession(multi, consent.json.consentId);
  assertStatus(created, 201, 'Sessão múltipla');

  const replay = await createSession(multi, consent.json.consentId);
  assertStatus(replay, 409, 'Reuso de consentimento');
  assert(replay.json?.error?.code === 'consent_invalid', 'Código de reuso inesperado.');

  const purged = await request('DELETE', `/api/admin/links/${multi.id}?purge=1`, { admin: true });
  assertStatus(purged, 200, 'Purgar link de consentimento');
});

/* ------------------------------------------------------------------ */
/* Rate limiting e encerramento                                       */
/* ------------------------------------------------------------------ */

await test('Proteção contra força bruta ativa rate limit de login', async () => {
  let sawRateLimit = false;
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    const response = await request('POST', '/api/admin/login', {
      auth: false,
      body: { username: 'forca-bruta-probe', password: `errada-${attempt}-abcdef` },
    });
    if (response.status === 429 && response.json?.error?.code === 'rate_limited') {
      sawRateLimit = true;
      break;
    }
    assertStatus(response, 401, `Tentativa ${attempt}`);
  }
  assert(sawRateLimit, 'Rate limit de login não foi acionado.');
});

// Limpeza de links que possam ter sobrado de falhas anteriores.
for (const id of [...new Set(createdLinkIds)]) {
  await request('DELETE', `/api/admin/links/${id}?purge=1`, { admin: true }).catch(() => {});
}

await test('Logout revoga a sessão administrativa', async () => {
  const logout = await request('POST', '/api/admin/logout', { admin: true, body: {} });
  assertStatus(logout, 200, 'Logout');
  cookie = '';
  const sessionAfter = await request('GET', '/api/admin/session', { auth: false });
  assertStatus(sessionAfter, 401, 'Sessão após logout');
});

// Limpeza de links que possam ter sobrado de falhas anteriores.
for (const id of [...new Set(createdLinkIds)]) {
  await request('DELETE', `/api/admin/links/${id}?purge=1`, { admin: true, csrf: false }).catch(() => {});
}

console.log(`\n${passed} teste(s) aprovado(s), ${failed} falha(s).\n`);
if (failed > 0) {
  console.log(red('Falhas:'));
  for (const failure of failures) console.log(`  • ${failure.name}: ${failure.error.message}`);
  process.exit(1);
}
console.log(green('Todos os testes de integração passaram.'));
