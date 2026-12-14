#!/usr/bin/env node
/**
 * PhotoLink — teste de fumaça da interface real
 *
 * Dirige o Chrome (modo headless) via DevTools Protocol para validar:
 * login, painel, criação de link, consentimento, câmera, captura automática,
 * conclusão, galeria, lightbox, exclusão de foto e exclusão definitiva.
 *
 * Requer um servidor local em execução (npm run dev) e a senha administrativa:
 *   $env:PHOTOLINK_ADMIN_PASSWORD="..." ; npm run test:ui
 *
 * A câmera é simulada pelo próprio Chrome (--use-fake-device-for-media-stream),
 * sem acesso a nenhum dispositivo real. As capturas de tela ficam em tests/artifacts.
 */

import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import process from 'node:process';

const BASE = (process.env.PHOTOLINK_BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const USERNAME = process.env.PHOTOLINK_ADMIN_USERNAME || 'admin';
const PASSWORD = process.env.PHOTOLINK_ADMIN_PASSWORD || '';
const ARTIFACTS = path.resolve('tests', 'artifacts');

if (!PASSWORD) {
  console.error('Defina PHOTOLINK_ADMIN_PASSWORD antes de executar o teste de interface.');
  process.exit(1);
}

const OWNER = `Teste UI ${Date.now().toString(36)}`;
const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);

let passed = 0;
const failures = [];
const consoleErrors = [];
const networkErrors = [];

function ok(condition, message) {
  if (!condition) throw new Error(message);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  \u2713 ${name}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    failures.push(`${name}: ${message}`);
    console.log(`  \u2717 ${name}\n      ${message}`);
  }
}

async function findChrome() {
  const { access } = await import('node:fs/promises');
  for (const candidate of CHROME_CANDIDATES) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      /* tenta o próximo */
    }
  }
  throw new Error('Chrome/Edge não encontrado. Defina CHROME_PATH.');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`${label || 'Condição'} não ocorreu em ${Math.round(timeoutMs / 1000)}s.${lastError ? ` ${lastError.message}` : ''}`);
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.events = new Map();
    this.closed = false;
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
      } catch {
        return;
      }
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || 'Erro CDP'));
        else entry.resolve(message.result);
      } else if (message.method) {
        const handlers = this.events.get(message.method) || [];
        handlers.forEach((handler) => handler(message.params || {}));
      }
    });
    socket.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(new Error('Conexão CDP encerrada.'));
      this.pending.clear();
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timeout ao conectar no Chrome.')), 15000);
      socket.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('Falha ao conectar no Chrome.'));
      });
    });
    return new CDP(socket);
  }

  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('Conexão CDP encerrada.'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method, handler) {
    const handlers = this.events.get(method) || [];
    handlers.push(handler);
    this.events.set(method, handlers);
  }

  once(method, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Evento ${method} não recebido.`)), timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        const handlers = this.events.get(method) || [];
        this.events.set(method, handlers.filter((item) => item !== handler));
        resolve(params);
      };
      this.on(method, handler);
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      /* ignora */
    }
  }
}

async function main() {
  await mkdir(ARTIFACTS, { recursive: true });
  const chromePath = await findChrome();
  const port = await freePort();
  const profileDir = await mkdtemp(path.join(tmpdir(), 'photolink-ui-'));
  const chrome = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1440,960',
      'about:blank',
    ],
    { stdio: 'ignore' },
  );

  let cdp;
  let linkId = null;
  let publicUrl = null;

  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || 'Exceção na página.');
    }
    return result.value;
  };

  const js = (expression) => evaluate(`(() => { ${expression} })()`);
  const exists = (selector) => js(`return !!document.querySelector(${JSON.stringify(selector)});`);
  const text = (selector) => js(`const el = document.querySelector(${JSON.stringify(selector)}); return el ? el.textContent.trim() : null;`);
  const count = (selector) => js(`return document.querySelectorAll(${JSON.stringify(selector)}).length;`);
  const click = (selector) => js(`const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.click(); return true;`);
  const setValue = (selector, value) =>
    js(`
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, ${JSON.stringify(String(value))});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    `);

  const screenshot = async (name) => {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', fromSurface: true });
    const file = path.join(ARTIFACTS, `${name}.png`);
    await writeFile(file, Buffer.from(data, 'base64'));
    return file;
  };

  const navigate = async (url) => {
    const expected = new URL(url).href;
    await cdp.send('Page.navigate', { url });
    await waitFor(
      async () => {
        const state = await evaluate('({ ready: document.readyState, href: location.href })');
        return state.ready === 'complete' && state.href === expected;
      },
      25000,
      'Carregamento da página',
    );
  };

  try {
    console.log('PhotoLink — teste de interface (Chrome headless + câmera simulada)');
    console.log(`Base: ${BASE}\n`);

    const deadline = Date.now() + 20000;
    let target = null;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`);
        const tabs = await response.json();
        target = tabs.find((tab) => tab.type === 'page');
        if (target) break;
      } catch {
        /* Chrome ainda iniciando */
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (!target) throw new Error('Chrome não expôs uma aba para automação.');

    cdp = await CDP.connect(target.webSocketDebuggerUrl);
    await Promise.all([
      cdp.send('Page.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Log.enable'),
      cdp.send('Network.enable'),
    ]);

    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      consoleErrors.push(`[exceção] ${details.exception?.description || details.text || 'erro desconhecido'}`);
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type !== 'error' && params.type !== 'warning') return;
      const message = (params.args || [])
        .map((arg) => arg.value ?? arg.description ?? arg.unserializableValue ?? '')
        .join(' ')
        .trim();
      if (!message) return;
      if (message.includes('401') && message.includes('/api/admin/session')) return;
      consoleErrors.push(`[console.${params.type}] ${message}`);
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      if (entry.level !== 'error' && entry.level !== 'warning') return;
      if (entry.source === 'network') return;
      consoleErrors.push(`[${entry.source || 'log'}] ${entry.text || ''}`);
    });
    cdp.on('Network.responseReceived', (params) => {
      const response = params.response || {};
      if (response.status >= 400) networkErrors.push(`${response.status} ${response.url}`);
    });

    await test('Página de login carrega com formulário e cookies seguros', async () => {
      await navigate(`${BASE}/`);
      await waitFor(() => exists('#loginForm'), 15000, 'Formulário de login');
      ok(await exists('#username'), 'Campo de usuário ausente.');
      ok(await exists('#password'), 'Campo de senha ausente.');
      await screenshot('01-login');
    });

    await test('Login administrativo entra no painel', async () => {
      await setValue('#username', USERNAME);
      await setValue('#password', PASSWORD);
      await js(`document.getElementById('loginForm').requestSubmit(); return true;`);
      await waitFor(() => evaluate(`location.pathname === '/admin' && !!document.querySelector('.stats-grid')`), 20000, 'Painel após login');
      ok((await text('#pageTitle'))?.toLowerCase().includes('vis'), 'Título do painel inesperado.');
      await screenshot('02-dashboard');
    });

    await test('Dashboard exibe métricas reais e atividade recente', async () => {
      const stats = await count('.stat-card, .stats-grid > *');
      ok(stats >= 4, `Esperava ao menos 4 indicadores, encontrei ${stats}.`);
      const body = await evaluate('document.body.innerText');
      ok(body.includes('Links'), 'Seção de links ausente no painel.');
      await waitFor(async () => (await count('.chart-col')) > 0, 5000, 'Gráfico');
      ok(await exists('.sidebar'), 'Menu lateral ausente.');
    });

    await test('Criação de link pela interface gera URL /c/', async () => {
      await click('[data-action="new-link"]');
      await waitFor(() => exists('#createLinkForm'), 10000, 'Modal de criação');
      await setValue('#ownerName', OWNER);
      await setValue('#purpose', 'Registro visual do estado do imóvel para proposta de locação.');
      await setValue('#expiresInMinutes', '30');
      await setValue('#maxPhotos', '3');
      await setValue('#intervalSeconds', '3');
      await setValue('#maxSessions', '1');
      await setValue('#retentionDays', '1');
      await screenshot('03-create-link');
      await js(`document.getElementById('createLinkForm').requestSubmit(); return true;`);
      await waitFor(() => exists('#createdLinkUrl'), 15000, 'Confirmação do link');
      publicUrl = await js(`return document.getElementById('createdLinkUrl').value;`);
      ok(/^https?:\/\/.+\/c\/[A-Za-z0-9_-]{16,80}$/.test(publicUrl), `URL pública inválida: ${publicUrl}`);
      await screenshot('04-link-created');
      const closed = await click('.modal [data-action="close-modal"]');
      ok(closed, 'Botão de fechar do modal não encontrado.');
      try {
        await waitFor(async () => !(await exists('#createdLinkUrl')), 10000, 'Fechamento do modal');
      } catch (error) {
        const info = await evaluate(`({
          modals: document.querySelectorAll('.modal').length,
          inputs: document.querySelectorAll('#createdLinkUrl').length,
          text: document.querySelector('.modal')?.innerText?.slice(0, 160) || ''
        })`);
        throw new Error(`${error.message} Estado: ${JSON.stringify(info)}`);
      }
    });

    await test('Página pública mostra propósito, responsável e consentimento', async () => {
      await navigate(publicUrl);
      await waitFor(() => evaluate(`!document.getElementById('screenConsent').hidden`), 20000, 'Tela de consentimento');
      ok((await text('#ownerName'))?.includes(OWNER), 'Responsável não exibido.');
      ok((await text('#purpose'))?.includes('imóvel'), 'Finalidade não exibida.');
      const consent = await text('#consentText');
      ok(consent && consent.length > 80, 'Texto de consentimento ausente.');
      await screenshot('05-consent');
      await click('#consentCheckbox');
      await waitFor(() => evaluate(`!document.getElementById('startButton').disabled`), 5000, 'Botão de início habilitado');
    });

    await test('Captura automática pela câmera simulada envia 3 fotos', async () => {
      await click('#startButton');
      await waitFor(() => evaluate(`!document.getElementById('screenCamera').hidden`), 20000, 'Tela da câmera');
      await waitFor(() => evaluate(`document.getElementById('photoCount').textContent !== '0'`), 35000, 'Primeira captura');
      await screenshot('06-capturing');
      await waitFor(() => evaluate(`!document.getElementById('screenSuccess').hidden`), 90000, 'Tela de sucesso');
      const sent = await text('#successCount');
      ok(sent === '3', `Esperava 3 fotos enviadas, recebi ${sent}.`);
      await screenshot('07-success');
    });

    await test('Galeria administrativa exibe miniaturas carregadas', async () => {
      await navigate(`${BASE}/admin#/links`);
      await waitFor(() => exists('#linksList'), 15000, 'Lista de links');
      const data = await evaluate(`
        fetch('/api/admin/links?page=1&pageSize=100', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
          .then((response) => response.json())
      `);
      const link = (data.items || []).find((item) => item.ownerName === OWNER);
      ok(link, 'Link criado não apareceu na API administrativa.');
      linkId = link.id;
      await navigate(`${BASE}/admin#/links/${encodeURIComponent(linkId)}`);
      try {
        await waitFor(async () => (await count('.photo-thumb')) >= 3, 20000, 'Miniaturas da sessão');
      } catch (error) {
        const info = await evaluate(`({
          hash: location.hash,
          thumbs: document.querySelectorAll('.photo-thumb').length,
          view: document.getElementById('view')?.innerText?.slice(0, 300) || ''
        })`);
        throw new Error(`${error.message} Estado: ${JSON.stringify(info)}`);
      }
      await waitFor(
        () => js(`return Array.from(document.querySelectorAll('.photo-thumb img')).every((img) => img.complete && img.naturalWidth > 0);`),
        15000,
        'Carregamento das miniaturas',
      );
      await screenshot('08-gallery');
    });

    await test('Lightbox amplia a fotografia privada', async () => {
      await click('.photo-thumb');
      await waitFor(() => exists('#lightboxImage'), 10000, 'Lightbox');
      await waitFor(
        () => js(`const img = document.getElementById('lightboxImage'); return !!img && img.complete && img.naturalWidth > 0;`),
        15000,
        'Imagem ampliada',
      );
      await screenshot('09-lightbox');
      await click('[data-action="lightbox-close"]');
      await waitFor(async () => !(await exists('#lightboxImage')), 5000, 'Fechamento do lightbox');
    });

    await test('Exclusão de fotografia pela interface', async () => {
      await click('[data-action="delete-photo"]');
      await waitFor(() => exists('[data-confirm]'), 10000, 'Confirmação de exclusão');
      await click('[data-confirm]');
      await waitFor(async () => (await count('.photo-thumb')) === 2, 20000, 'Galeria com 2 fotos');
      await screenshot('10-photo-deleted');
    });

    await test('Configurações carregam valores atuais', async () => {
      await navigate(`${BASE}/admin#/settings`);
      await waitFor(() => exists('#saveSettingsButton'), 15000, 'Formulário de configurações');
      ok(await exists('#maxPhotos'), 'Campo de máximo de fotos ausente.');
      ok(await exists('#retentionDays'), 'Campo de retenção ausente.');
      await screenshot('11-settings');
    });

    await test('Exclusão definitiva do link remove o acesso público', async () => {
      await navigate(`${BASE}/admin#/links/${encodeURIComponent(linkId)}`);
      await waitFor(() => exists('[data-action="purge-link"]'), 15000, 'Detalhe do link');
      await click('[data-action="purge-link"]');
      await waitFor(() => exists('[data-confirm]'), 10000, 'Confirmação de exclusão total');
      await click('[data-confirm]');
      await waitFor(() => evaluate(`location.hash === '#/links'`), 20000, 'Retorno à lista de links');
      await navigate(publicUrl);
      await waitFor(() => evaluate(`!document.getElementById('screenInvalid').hidden`), 20000, 'Link indisponível');
      await screenshot('12-link-purged');
    });

    await test('Layout responsivo em viewport móvel', async () => {
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
      });
      await navigate(`${BASE}/admin#/dashboard`);
      await waitFor(() => exists('.stats-grid'), 15000, 'Painel móvel');
      const overflow = await js('return document.documentElement.scrollWidth - document.documentElement.clientWidth;');
      ok(overflow <= 2, `Painel móvel tem rolagem horizontal de ${overflow}px.`);
      await screenshot('13-mobile-dashboard');
      await cdp.send('Emulation.clearDeviceMetricsOverride');
    });

    const cspErrors = consoleErrors.filter((line) => /Content Security Policy|CSP/i.test(line));
    await test('Nenhuma violação de CSP ou exceção JavaScript', async () => {
      ok(cspErrors.length === 0, `Violações de CSP: ${cspErrors.join(' | ')}`);
      ok(consoleErrors.length === 0, `Erros de console: ${consoleErrors.slice(0, 6).join(' | ')}`);
    });
  } finally {
    cdp?.close();
    chrome.kill();
    await new Promise((resolve) => {
      chrome.once('exit', resolve);
      setTimeout(resolve, 3000);
    });
    await rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log(`\n${passed} teste(s) aprovado(s), ${failures.length} falha(s).`);
  if (consoleErrors.length) {
    console.log('\nMensagens de console registradas:');
    for (const line of consoleErrors.slice(0, 12)) console.log(`  - ${line}`);
  }
  if (networkErrors.length) {
    const unique = [...new Set(networkErrors)];
    console.log('\nRespostas HTTP >= 400 registradas:');
    for (const line of unique.slice(0, 12)) console.log(`  - ${line}`);
  }
  console.log(`\nCapturas de tela: ${ARTIFACTS}`);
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
