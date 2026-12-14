import { hydrateIcons } from './icons.js';

function setPlatformName(name) {
  if (!name) return;
  document.querySelectorAll('[data-platform-name]').forEach((element) => {
    element.textContent = name;
  });
  document.title = `${name} — Política de Privacidade`;
}

function setSupportEmail(email) {
  const link = document.querySelector('[data-support-email]');
  const fallback = document.querySelector('[data-support-fallback]');
  if (!link || !email) return;
  link.textContent = email;
  link.href = `mailto:${email}`;
  link.hidden = false;
  if (fallback) fallback.hidden = true;
}

async function loadConfig() {
  try {
    const response = await fetch('/api/public/config', {
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (!response.ok) return;
    const data = await response.json();
    setPlatformName(data?.platformName);
    setSupportEmail(data?.supportEmail);
  } catch {
    // A política permanece legível mesmo sem a configuração dinâmica.
  }
}

hydrateIcons();
const year = document.getElementById('footerYear');
if (year) year.textContent = String(new Date().getFullYear());
void loadConfig();
