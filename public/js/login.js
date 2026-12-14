import { api, ApiError, setCsrfToken } from './api.js';
import { hydrateIcons } from './icons.js';

hydrateIcons();

const form = document.getElementById('loginForm');
const alertBox = document.getElementById('loginAlert');
const alertText = document.getElementById('loginAlertText');
const button = document.getElementById('loginButton');
const buttonText = document.getElementById('loginButtonText');
const username = document.getElementById('username');
const password = document.getElementById('password');

function showError(message) {
  alertText.textContent = message;
  alertBox.hidden = false;
}

function hideError() {
  alertBox.hidden = true;
}

const params = new URLSearchParams(location.search);
if (params.get('expired') === '1') {
  showError('Sua sessão expirou. Entre novamente para continuar.');
}

// Se já existe uma sessão válida, vai direto ao painel.
fetch('/api/admin/session', { credentials: 'same-origin', cache: 'no-store' })
  .then((response) => {
    if (response.ok) location.replace('/admin');
  })
  .catch(() => {
    /* sem conexão: mantém a tela de login */
  });

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  hideError();

  const user = username.value.trim();
  const pass = password.value;
  if (!user || !pass) {
    showError('Informe usuário e senha.');
    return;
  }

  button.disabled = true;
  buttonText.textContent = 'Verificando…';
  button.querySelector('.icon')?.classList.add('spin');

  try {
    const data = await api('/api/admin/login', {
      method: 'POST',
      body: { username: user, password: pass },
    });
    setCsrfToken(data.csrfToken);
    location.replace('/admin');
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) {
      const retry = error.details?.retryAfterSeconds;
      const minutes = retry ? Math.max(1, Math.ceil(retry / 60)) : null;
      showError(minutes ? `${error.message} (aprox. ${minutes} min)` : error.message);
    } else {
      showError(error instanceof Error ? error.message : 'Não foi possível entrar. Tente novamente.');
    }
    password.value = '';
    password.focus();
  } finally {
    button.disabled = false;
    buttonText.textContent = 'Entrar no painel';
    button.querySelector('.icon')?.classList.remove('spin');
  }
});
