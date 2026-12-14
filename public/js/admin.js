import { api, ApiError, downloadFile, setCsrfToken } from './api.js';
import { hydrateIcons, icon } from './icons.js';

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const view = $('#view');
const toastRoot = $('#toastRoot');
const modalRoot = $('#modalRoot');
const sidebar = $('#sidebar');
const sidebarScrim = $('#sidebarScrim');

const R2_FREE_BYTES = 10 * 1024 * 1024 * 1024;
const PAGE_SIZE_LINKS = 10;
const PAGE_SIZE_SESSIONS = 10;
const EXPIRY_PRESETS = [10, 30, 60, 1440, 10080];

const state = {
  admin: null,
  sessionExpiresAt: null,
  route: { name: 'dashboard', id: null },
  settings: null,
  settingsMeta: null,
  links: { page: 1, q: '', status: 'all' },
  sessionsPage: 1,
  modal: null,
  lightbox: null,
};

/* ------------------------------------------------------------------ */
/* Utilitários                                                         */
/* ------------------------------------------------------------------ */

const ESCAPE_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPE_MAP[ch]);

const dateFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium', timeStyle: 'short' });
const shortDateFormatter = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  year: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});
const dateOnlyFormatter = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'medium' });
const weekdayFormatter = new Intl.DateTimeFormat('pt-BR', { weekday: 'short' });

function fmtDate(value) {
  if (!value) return '-';
  const date = new Date(Number(value));
  if (Number.isNaN(date.getTime())) return '-';
  return dateFormatter.format(date);
}

function fmtShortDate(value) {
  if (!value) return '-';
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? '-' : shortDateFormatter.format(date);
}

function fmtDateOnly(value) {
  if (!value) return '—';
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? '—' : dateOnlyFormatter.format(date);
}

function relativeTime(value) {
  if (!value) return '';
  const diff = Number(value) - Date.now();
  const abs = Math.abs(diff);
  const suffix = diff >= 0 ? 'em' : 'há';
  if (abs < 45_000) return diff >= 0 ? 'agora' : 'agora há pouco';
  const minutes = Math.round(abs / 60_000);
  if (minutes < 60) return `${suffix} ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${suffix} ${hours} h`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${suffix} ${days} d`;
  return fmtDateOnly(value);
}

function fmtBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let size = value;
  let index = -1;
  do {
    size /= 1024;
    index += 1;
  } while (size >= 1024 && index < units.length - 1);
  return `${size.toLocaleString('pt-BR', { maximumFractionDigits: size >= 100 ? 0 : 1 })} ${units[index]}`;
}

function fmtMinutes(minutes) {
  const value = Number(minutes) || 0;
  if (value < 60) return `${value} minuto${value === 1 ? '' : 's'}`;
  if (value < 1440) return `${Math.round(value / 60)} hora${value < 120 ? '' : 's'}`;
  if (value < 10080) return `${Math.round(value / 1440)} dia${value < 2880 ? '' : 's'}`;
  return `${Math.round(value / 1440)} dias`;
}

function statusLabel(status) {
  return (
    {
      active: 'Ativo',
      completed: 'Concluída',
      expired: 'Expirado',
      revoked: 'Revogado',
      exhausted: 'Esgotado',
      abandoned: 'Abandonada',
    }[status] || status
  );
}

function statusBadge(status) {
  return `<span class="badge badge-${esc(status)}">${esc(statusLabel(status))}</span>`;
}

function toast(message, type = 'info', timeout = 4200) {
  const element = document.createElement('div');
  element.className = `toast ${type}`;
  const iconName = type === 'success' ? 'check-circle' : type === 'error' ? 'alert-triangle' : 'info';
  element.innerHTML = `<span class="toast-icon">${icon(iconName, 18)}</span><span>${esc(message)}</span>`;
  toastRoot.appendChild(element);
  window.setTimeout(() => {
    element.style.opacity = '0';
    element.style.transform = 'translateY(8px)';
    window.setTimeout(() => element.remove(), 200);
  }, timeout);
}

function applyDynamicStyles(root = view) {
  $$('[data-percent]', root).forEach((element) => {
    const value = Math.max(0, Math.min(100, Number(element.dataset.percent) || 0));
    element.style.width = `${value}%`;
  });
  $$('[data-bar-height]', root).forEach((element) => {
    const value = Math.max(0, Math.min(100, Number(element.dataset.barHeight) || 0));
    element.style.height = `${value}%`;
  });
}

function decorateImages(root = view) {
  $$('.photo-thumb img', root).forEach((image) => {
    if (image.complete && image.naturalWidth > 0) image.classList.add('loaded');
    else image.addEventListener('load', () => image.classList.add('loaded'), { once: true });
    image.addEventListener(
      'error',
      () => {
        image.closest('.photo-thumb')?.classList.add('failed');
        image.classList.add('loaded');
      },
      { once: true },
    );
  });
}

function setHeader(title, subtitle) {
  $('#pageTitle').textContent = title;
  $('#pageSubtitle').textContent = subtitle;
}

function updateAdminUI() {
  if (!state.admin) return;
  $('#adminName').textContent = state.admin.displayName || 'Administrador';
  $('#adminUsername').textContent = state.admin.username ? `@${state.admin.username}` : '—';
  $('#adminAvatar').textContent = (state.admin.displayName || state.admin.username || 'A').trim().charAt(0).toUpperCase();
}

function showLoading(message = 'Carregando…') {
  view.innerHTML = `<div class="loading-block"><span class="spinner"></span><span>${esc(message)}</span></div>`;
}

function showViewError(message, retryAction = 'retry-route') {
  view.innerHTML = `
    <div class="card fatal-card fade-in">
      <div class="fatal-icon">${icon('alert-triangle', 26)}</div>
      <h2>Não foi possível carregar</h2>
      <p class="muted">${esc(message)}</p>
      <button class="btn btn-primary" type="button" data-action="${esc(retryAction)}">${icon('refresh-cw', 16)} Tentar novamente</button>
    </div>`;
}

/* ------------------------------------------------------------------ */
/* Modal, confirmação e lightbox                                       */
/* ------------------------------------------------------------------ */

function closeModal() {
  if (!state.modal) return;
  const { backdrop, onKey, onClose } = state.modal;
  state.modal = null;
  document.removeEventListener('keydown', onKey);
  backdrop.remove();
  if (typeof onClose === 'function') onClose();
}

function openModal(contentHtml, options = {}) {
  closeModal();
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `<div class="modal ${options.wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(options.label || 'Janela')}">${contentHtml}</div>`;
  modalRoot.appendChild(backdrop);
  hydrateIcons(backdrop);

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeModal();
    }
  };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) closeModal();
  });

  state.modal = { backdrop, onKey, onClose: options.onClose };
  const focusTarget = backdrop.querySelector('input:not([readonly]), textarea, select, button');
  window.setTimeout(() => focusTarget?.focus(), 30);
  return backdrop;
}

function confirmDialog({ title, message, confirmLabel = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      closeModal();
      resolve(value);
    };
    const modal = openModal(
      `
      <div class="modal-header">
        <div>
          <h2>${esc(title)}</h2>
          <p>${esc(message)}</p>
        </div>
        <button class="btn btn-icon" type="button" data-cancel aria-label="Fechar">${icon('x', 18)}</button>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" type="button" data-cancel>Cancelar</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" type="button" data-confirm>${esc(confirmLabel)}</button>
      </div>`,
      { onClose: () => finish(false), label: title },
    );
    modal.querySelector('[data-confirm]').addEventListener('click', () => finish(true));
    $$('[data-cancel]', modal).forEach((button) => button.addEventListener('click', () => finish(false)));
  });
}

function closeLightbox() {
  if (!state.lightbox) return;
  const { element, onKey } = state.lightbox;
  state.lightbox = null;
  document.removeEventListener('keydown', onKey);
  element.remove();
  document.body.style.overflow = '';
}

function openLightbox(photos, index, title = 'Fotografias') {
  if (!photos.length) return;
  closeLightbox();
  const element = document.createElement('div');
  element.className = 'lightbox';
  element.innerHTML = `
    <div class="lightbox-top">
      <span>${esc(title)}</span>
      <button class="btn btn-icon" type="button" data-action="lightbox-close" aria-label="Fechar">${icon('x', 20)}</button>
    </div>
    <div class="lightbox-stage">
      <button class="lightbox-nav prev" type="button" data-action="lightbox-prev" aria-label="Fotografia anterior">${icon('chevron-left', 20)}</button>
      <img id="lightboxImage" alt="Fotografia capturada">
      <button class="lightbox-nav next" type="button" data-action="lightbox-next" aria-label="Próxima fotografia">${icon('chevron-right', 20)}</button>
    </div>
    <div class="lightbox-bottom">
      <span class="muted" id="lightboxCounter"></span>
      <button class="btn btn-soft btn-sm" type="button" data-action="lightbox-download">${icon('download', 15)} Baixar esta foto</button>
    </div>`;
  document.body.appendChild(element);
  hydrateIcons(element);

  const current = Math.max(0, Math.min(index, photos.length - 1));
  const lightbox = { element, photos, index: current, title, onKey: null };

  const onKey = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeLightbox();
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      moveLightbox(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      moveLightbox(1);
    }
  };
  lightbox.onKey = onKey;
  document.addEventListener('keydown', onKey);
  element.addEventListener('click', (event) => {
    if (event.target === element) closeLightbox();
  });
  state.lightbox = lightbox;
  document.body.style.overflow = 'hidden';
  renderLightbox();
}

function moveLightbox(delta) {
  if (!state.lightbox) return;
  const total = state.lightbox.photos.length;
  state.lightbox.index = (state.lightbox.index + delta + total) % total;
  renderLightbox();
}

function renderLightbox() {
  if (!state.lightbox) return;
  const { photos, index, title } = state.lightbox;
  const photo = photos[index];
  if (!photo) return;
  const image = $('#lightboxImage');
  if (image) {
    image.src = photo.url;
    image.alt = `Fotografia ${photo.sequence ?? index + 1}`;
  }
  const counter = $('#lightboxCounter');
  if (counter) {
    counter.textContent = `${index + 1} de ${photos.length} · ${title}`;
  }
}

/* ------------------------------------------------------------------ */
/* Ações globais                                                       */
/* ------------------------------------------------------------------ */

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand('copy');
    textarea.remove();
  }
  toast('Link copiado para a área de transferência.', 'success');
}

function openExternal(url) {
  if (!/^https?:\/\//i.test(url)) return;
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function handleAction(action, element, event) {
  if (action !== 'open-photo') event.preventDefault();

  switch (action) {
    case 'close-modal':
      closeModal();
      break;
    case 'copy-text':
      await copyText(element.dataset.text || '');
      break;
    case 'open-url':
      openExternal(element.dataset.url || '');
      break;
    case 'new-link':
      await openCreateLinkModal();
      break;
    case 'view-link':
      state.sessionsPage = 1;
      location.hash = `#/links/${element.dataset.id}`;
      break;
    case 'go-links':
      location.hash = '#/links';
      break;
    case 'revoke-link':
      await revokeLink(element.dataset.id);
      break;
    case 'purge-link':
      await purgeLink(element.dataset.id);
      break;
    case 'refresh-links':
      await loadLinksList();
      break;
    case 'retry-links':
      await loadLinksList();
      break;
    case 'links-page': {
      const page = Number(element.dataset.page);
      if (page >= 1) {
        state.links.page = page;
        await loadLinksList();
      }
      break;
    }
    case 'sessions-page': {
      const page = Number(element.dataset.page);
      if (page >= 1) {
        state.sessionsPage = page;
        await renderLinkDetail(state.route.id);
      }
      break;
    }
    case 'retry-route':
      await renderRoute();
      break;
    case 'download-link-zip':
      await downloadFile(`/api/admin/links/${element.dataset.id}/zip`, 'photolink.zip');
      toast('Download do ZIP iniciado.', 'success');
      break;
    case 'download-session-zip':
      await downloadFile(`/api/admin/sessions/${element.dataset.id}/zip`, 'photolink-sessao.zip');
      toast('Download do ZIP iniciado.', 'success');
      break;
    case 'delete-session':
      await deleteSession(element.dataset.id);
      break;
    case 'delete-photo':
      await deletePhoto(element.dataset.id);
      break;
    case 'download-photo':
      await downloadFile(`/api/admin/photos/${element.dataset.id}?download=1`, 'photolink-foto.jpg');
      toast('Download da fotografia iniciado.', 'success');
      break;
    case 'open-photo': {
      const sessionId = element.dataset.session;
      const photos = $$('.photo-thumb', view)
        .filter((thumb) => thumb.dataset.session === sessionId)
        .map((thumb) => ({
          id: thumb.dataset.photoId,
          url: thumb.dataset.url,
          sequence: Number(thumb.dataset.sequence),
        }));
      openLightbox(photos, Number(element.dataset.index) || 0, element.dataset.title || 'Fotografias');
      break;
    }
    case 'lightbox-close':
      closeLightbox();
      break;
    case 'lightbox-prev':
      moveLightbox(-1);
      break;
    case 'lightbox-next':
      moveLightbox(1);
      break;
    case 'lightbox-download': {
      const photo = state.lightbox?.photos[state.lightbox.index];
      if (photo) {
        await downloadFile(`/api/admin/photos/${photo.id}?download=1`, 'photolink-foto.jpg');
        toast('Download da fotografia iniciado.', 'success');
      }
      break;
    }
    default:
      break;
  }
}

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
  if (!target) return;
  handleAction(target.dataset.action, target, event).catch((error) => {
    if (error instanceof ApiError) toast(error.message, 'error', 6000);
    else toast(error instanceof Error ? error.message : 'Ocorreu um erro.', 'error');
  });
});

/* ------------------------------------------------------------------ */
/* Ações de links / sessões / fotos                                    */
/* ------------------------------------------------------------------ */

async function revokeLink(id) {
  const confirmed = await confirmDialog({
    title: 'Revogar este link?',
    message: 'Novas capturas serão bloqueadas imediatamente. As fotografias já recebidas continuam disponíveis até o prazo de retenção.',
    confirmLabel: 'Revogar link',
    danger: true,
  });
  if (!confirmed) return;
  await api(`/api/admin/links/${id}`, { method: 'DELETE' });
  toast('Link revogado com sucesso.', 'success');
  if (state.route.name === 'detail') await renderLinkDetail(id);
  else if (state.route.name === 'links') await loadLinksList();
  else await renderDashboard();
}

async function purgeLink(id) {
  const confirmed = await confirmDialog({
    title: 'Excluir permanentemente?',
    message: 'O link, todas as sessões, os registros de consentimento e TODAS as fotografias serão apagados do banco e do armazenamento. Esta ação não pode ser desfeita.',
    confirmLabel: 'Excluir tudo',
    danger: true,
  });
  if (!confirmed) return;
  await api(`/api/admin/links/${id}?purge=1`, { method: 'DELETE' });
  toast('Link e fotografias excluídos permanentemente.', 'success');
  state.links.page = 1;
  if (location.hash === '#/links') await renderLinks();
  else location.hash = '#/links';
}

async function deleteSession(id) {
  const confirmed = await confirmDialog({
    title: 'Excluir esta sessão?',
    message: 'As fotografias desta sessão serão removidas do armazenamento privado. O comprovante de consentimento é preservado para fins de auditoria.',
    confirmLabel: 'Excluir sessão',
    danger: true,
  });
  if (!confirmed) return;
  await api(`/api/admin/sessions/${id}`, { method: 'DELETE' });
  toast('Sessão e fotografias excluídas.', 'success');
  await renderLinkDetail(state.route.id);
}

async function deletePhoto(id) {
  const confirmed = await confirmDialog({
    title: 'Excluir esta fotografia?',
    message: 'A imagem será removida permanentemente do armazenamento privado.',
    confirmLabel: 'Excluir foto',
    danger: true,
  });
  if (!confirmed) return;
  await api(`/api/admin/photos/${id}`, { method: 'DELETE' });
  toast('Fotografia excluída.', 'success');
  await renderLinkDetail(state.route.id);
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

function describeActivity(item) {
  const meta = item.metadata || {};
  const who = meta.ownerName ? `<strong>${esc(meta.ownerName)}</strong>` : '';
  switch (item.action) {
    case 'admin.login':
      return { icon: 'log-out', text: 'Login administrativo realizado.' };
    case 'admin.logout':
      return { icon: 'log-out', text: 'Sessão administrativa encerrada.' };
    case 'admin.login_failed':
      return { icon: 'alert-triangle', text: 'Tentativa de login inválida.' };
    case 'link.created':
      return { icon: 'link', text: `Novo link de captura criado para ${who || 'um responsável'}.` };
    case 'link.revoked':
      return { icon: 'ban', text: 'Link de captura revogado.' };
    case 'link.purged':
      return {
        icon: 'trash-2',
        text: `Link excluído definitivamente${meta.photos ? ` com ${esc(meta.photos)} foto(s)` : ''}.`,
      };
    case 'session.completed':
      return { icon: 'check-circle', text: `Captura concluída com ${esc(meta.photos ?? 0)} fotografia(s).` };
    case 'photo.deleted':
      return { icon: 'trash-2', text: 'Fotografia excluída da galeria.' };
    case 'photo.downloaded':
      return { icon: 'download', text: 'Fotografia baixada pelo administrador.' };
    case 'session.deleted':
      return { icon: 'trash-2', text: `Sessão excluída${meta.photos ? ` com ${esc(meta.photos)} foto(s)` : ''}.` };
    case 'session.zip_downloaded':
      return { icon: 'file-archive', text: 'ZIP de sessão baixado.' };
    case 'link.zip_downloaded':
      return { icon: 'file-archive', text: 'ZIP completo do link baixado.' };
    case 'settings.updated':
      return { icon: 'settings', text: 'Configurações da plataforma atualizadas.' };
    case 'system.cleanup': {
      const parts = [];
      if (meta.deletedPhotos) parts.push(`${meta.deletedPhotos} foto(s)`);
      if (meta.expiredLinks) parts.push(`${meta.expiredLinks} link(s) expirado(s)`);
      if (meta.deletedSessions) parts.push(`${meta.deletedSessions} sessão(ões)`);
      return {
        icon: 'refresh-cw',
        text: `Limpeza automática executada${parts.length ? `: ${parts.join(', ')}` : ''}.`,
      };
    }
    default:
      return { icon: 'activity', text: esc(item.action) };
  }
}

async function renderDashboard() {
  setHeader('Visão geral', 'Indicadores e atividades recentes');
  showLoading('Carregando indicadores…');
  try {
    const data = await api('/api/admin/dashboard');
    const t = data.totals;
    const daily = data.daily || [];
    const maxPhotos = Math.max(...daily.map((d) => Number(d.photos) || 0), 1);
    const totalWeek = daily.reduce((sum, d) => sum + (Number(d.photos) || 0), 0);
    const storagePercent = Math.min(100, (Number(t.storageBytes) / R2_FREE_BYTES) * 100);
    const activity = data.activity || [];

    const statCards = [
      {
        className: 'blue',
        label: 'Links gerados',
        value: t.totalLinks,
        sub: `${t.revokedLinks} revogado(s)`,
        iconName: 'link',
      },
      {
        className: 'green',
        label: 'Links ativos',
        value: t.activeLinks,
        sub: `${t.exhaustedLinks} esgotado(s)`,
        iconName: 'check-circle',
      },
      {
        className: 'amber',
        label: 'Links expirados',
        value: t.expiredLinks,
        sub: 'limpeza automática por hora',
        iconName: 'clock',
      },
      {
        className: 'violet',
        label: 'Sessões concluídas',
        value: t.completedSessions,
        sub: `${t.totalSessions} sessão(ões) no total`,
        iconName: 'images',
      },
      {
        className: 'cyan',
        label: 'Fotografias recebidas',
        value: t.totalPhotos,
        sub: 'armazenadas em bucket privado',
        iconName: 'camera',
      },
      {
        className: 'pink',
        label: 'Espaço utilizado',
        value: fmtBytes(t.storageBytes),
        sub: 'de 10 GB gratuitos no R2',
        iconName: 'hard-drive',
        storagePercent,
      },
    ];

    const statsHtml = statCards
      .map(
        (card) => `
        <article class="stat-card ${card.className} fade-in">
          <div class="stat-top">
            <span class="stat-label">${esc(card.label)}</span>
            <span class="stat-icon">${icon(card.iconName, 17)}</span>
          </div>
          <div class="stat-value">${esc(card.value)}</div>
          <div class="stat-sub">${esc(card.sub)}</div>
          ${card.storagePercent !== undefined ? `<div class="storage-meter"><span data-percent="${card.storagePercent}"></span></div>` : ''}
        </article>`,
      )
      .join('');

    const barsHtml = daily
      .map((day) => {
        const photos = Number(day.photos) || 0;
        const height = Math.max(0, (photos / maxPhotos) * 100);
        const weekday = weekdayFormatter.format(new Date(`${day.date}T12:00:00Z`)).replace('.', '');
        return `
          <div class="chart-col" title="${esc(day.date)}: ${photos} foto(s)">
            <div class="chart-value">${photos}</div>
            <div class="chart-bar-wrap"><div class="chart-bar ${photos === 0 ? 'zero' : ''}" data-bar-height="${height}"></div></div>
            <div class="chart-day">${esc(weekday)}</div>
          </div>`;
      })
      .join('');

    const activityHtml = activity.length
      ? activity
          .map((item) => {
            const description = describeActivity(item);
            return `
              <div class="activity-item">
                <span class="activity-icon">${icon(description.icon, 15)}</span>
                <div class="activity-body">
                  <div class="activity-text">${description.text}</div>
                  <div class="activity-time">${esc(fmtDate(item.createdAt))} · ${esc(relativeTime(item.createdAt))}</div>
                </div>
              </div>`;
          })
          .join('')
      : `<div class="empty empty-compact">${icon('activity', 24)}<p>Nenhuma atividade registrada ainda.</p></div>`;

    view.innerHTML = `
      <div class="page-head fade-in">
        <div>
          <h2>Olá, ${esc((state.admin?.displayName || 'Administrador').split(' ')[0])}.</h2>
          <p>Acompanhe links, capturas e armazenamento em tempo real.</p>
        </div>
        <div class="page-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-action="retry-route">${icon('refresh-cw', 15)} Atualizar</button>
          <button class="btn btn-primary btn-sm" type="button" data-action="new-link">${icon('plus', 16)} Gerar link</button>
        </div>
      </div>

      <div class="stats-grid">${statsHtml}</div>

      <div class="dash-grid">
        <section class="card">
          <div class="chart-wrap">
            <div class="chart-head">
              <div>
                <h3>Fotografias nos últimos 7 dias</h3>
                <p>Recebimentos por dia (UTC)</p>
              </div>
              <div class="chart-total">
                <strong>${totalWeek}</strong>
                <span>na semana</span>
              </div>
            </div>
            <div class="chart-bars">${barsHtml}</div>
          </div>
        </section>

        <section class="card overflow-hidden">
          <div class="card-header">
            <div>
              <div class="card-title">Últimas atividades</div>
              <div class="card-subtitle">Eventos administrativos e do sistema</div>
            </div>
            <span class="badge badge-blue no-dot">${activity.length}</span>
          </div>
          <div class="activity-list">${activityHtml}</div>
        </section>
      </div>

      <div class="quick-grid">
        <button class="quick-card" type="button" data-action="new-link">
          <span class="quick-icon">${icon('link', 19)}</span>
          <span><strong>Criar novo link de captura</strong><span>Defina validade, limite de fotos e retenção.</span></span>
        </button>
        <a class="quick-card" href="#/links">
          <span class="quick-icon">${icon('images', 19)}</span>
          <span><strong>Gerenciar galerias</strong><span>Veja fotos, baixe ZIPs e revogue links.</span></span>
        </a>
      </div>`;

    hydrateIcons(view);
    applyDynamicStyles(view);
  } catch (error) {
    showViewError(error instanceof Error ? error.message : 'Erro ao carregar o painel.');
  }
}

/* ------------------------------------------------------------------ */
/* Lista de links                                                      */
/* ------------------------------------------------------------------ */

async function renderLinks() {
  setHeader('Links de captura', 'Gere, acompanhe e revogue links temporários');
  view.innerHTML = `
    <div class="page-head">
      <div>
        <h2>Links de captura</h2>
        <p>Cada link permite uma captura guiada e expira automaticamente.</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-primary btn-sm" type="button" data-action="new-link">${icon('plus', 16)} Novo link</button>
      </div>
    </div>

    <div class="filter-bar">
      <div class="filter-search">
        ${icon('search', 17)}
        <input class="input" id="linkSearch" type="search" placeholder="Buscar por responsável, finalidade ou token…" maxlength="80" autocomplete="off" value="${esc(state.links.q)}">
      </div>
      <select class="select" id="linkStatus" aria-label="Filtrar por status">
        <option value="all" ${state.links.status === 'all' ? 'selected' : ''}>Todos os status</option>
        <option value="active" ${state.links.status === 'active' ? 'selected' : ''}>Ativos</option>
        <option value="expired" ${state.links.status === 'expired' ? 'selected' : ''}>Expirados</option>
        <option value="revoked" ${state.links.status === 'revoked' ? 'selected' : ''}>Revogados</option>
        <option value="exhausted" ${state.links.status === 'exhausted' ? 'selected' : ''}>Esgotados</option>
      </select>
      <button class="btn btn-ghost btn-sm" type="button" data-action="refresh-links">${icon('refresh-cw', 15)} Atualizar</button>
    </div>

    <div id="linksList"><div class="loading-block"><span class="spinner"></span><span>Carregando links…</span></div></div>`;

  hydrateIcons(view);

  const search = $('#linkSearch');
  let timer = null;
  search?.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      state.links.q = search.value.trim();
      state.links.page = 1;
      loadLinksList();
    }, 350);
  });
  $('#linkStatus')?.addEventListener('change', (event) => {
    state.links.status = event.target.value;
    state.links.page = 1;
    loadLinksList();
  });

  await loadLinksList();
}

async function loadLinksList() {
  const container = $('#linksList');
  if (!container) return;
  container.innerHTML = `<div class="loading-block"><span class="spinner"></span><span>Carregando links…</span></div>`;
  try {
    const query = new URLSearchParams({
      page: String(state.links.page),
      pageSize: String(PAGE_SIZE_LINKS),
      status: state.links.status,
    });
    if (state.links.q) query.set('q', state.links.q);
    const data = await api(`/api/admin/links?${query.toString()}`);
    if (data.page > data.totalPages) {
      state.links.page = data.totalPages;
      return loadLinksList();
    }

    if (!data.items.length) {
      container.innerHTML = `
        <div class="card empty">
          <span class="empty-icon">${icon('link', 24)}</span>
          <h3>Nenhum link encontrado</h3>
          <p>${state.links.q || state.links.status !== 'all' ? 'Ajuste a busca ou o filtro de status.' : 'Crie o primeiro link para começar a receber fotografias.'}</p>
          <button class="btn btn-primary btn-sm" type="button" data-action="new-link">${icon('plus', 16)} Gerar link</button>
        </div>`;
      hydrateIcons(container);
      return;
    }

    const rows = data.items
      .map((link) => {
        const usagePercent = Math.min(100, (link.sessionsCount / Math.max(1, link.maxSessions)) * 100);
        const canRevoke = link.status === 'active';
        return `
          <tr>
            <td class="cell-link" data-label="Link">
              <div class="cell-main">
                <strong>${esc(link.ownerName)}</strong>
                <span>/c/${esc(link.token)}</span>
              </div>
            </td>
            <td data-label="Finalidade"><div class="cell-purpose">${esc(link.purpose)}</div></td>
            <td data-label="Status">${statusBadge(link.status)}</td>
            <td data-label="Utilizações">
              <div class="usage-cell">
                <span class="usage-text">${link.sessionsCount}/${link.maxSessions}</span>
                <div class="mini-meter"><span data-percent="${usagePercent}"></span></div>
              </div>
            </td>
            <td data-label="Fotos">
              <div class="usage-cell">
                <span class="usage-text">${link.storedPhotos} / ${link.photosCount}</span>
              </div>
            </td>
            <td data-label="Expira" class="time-cell">
              ${esc(fmtDate(link.expiresAt))}
              <small>${esc(relativeTime(link.expiresAt))}</small>
            </td>
            <td class="cell-actions">
              <div class="row-actions">
                <button class="btn btn-icon" type="button" title="Ver galeria" aria-label="Ver galeria" data-action="view-link" data-id="${esc(link.id)}">${icon('eye', 16)}</button>
                <button class="btn btn-icon" type="button" title="Copiar link" aria-label="Copiar link" data-action="copy-text" data-text="${esc(link.url)}">${icon('copy', 16)}</button>
                <button class="btn btn-icon" type="button" title="Abrir link" aria-label="Abrir link" data-action="open-url" data-url="${esc(link.url)}">${icon('external-link', 16)}</button>
                ${canRevoke ? `<button class="btn btn-icon danger" type="button" title="Revogar link" aria-label="Revogar link" data-action="revoke-link" data-id="${esc(link.id)}">${icon('ban', 16)}</button>` : ''}
              </div>
            </td>
          </tr>`;
      })
      .join('');

    container.innerHTML = `
      <div class="card table-card">
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr>
                <th>Link</th>
                <th>Finalidade</th>
                <th>Status</th>
                <th>Usos</th>
                <th>Fotos</th>
                <th>Expira</th>
                <th><span class="sr-only">Ações</span></th>
              </tr>
            </thead>
            <tbody>${rows}</tbody>
          </table>
        </div>
        <div class="pagination">
          <span>${data.total} link(s) · página ${data.page} de ${data.totalPages}</span>
          <div class="pagination-buttons">
            <button class="btn btn-sm" type="button" data-action="links-page" data-page="${data.page - 1}" ${data.page <= 1 ? 'disabled' : ''}>${icon('chevron-left', 14)} Anterior</button>
            <button class="btn btn-sm" type="button" data-action="links-page" data-page="${data.page + 1}" ${data.page >= data.totalPages ? 'disabled' : ''}>Próxima ${icon('chevron-right', 14)}</button>
          </div>
        </div>
      </div>`;

    hydrateIcons(container);
    applyDynamicStyles(container);
  } catch (error) {
    container.innerHTML = `
      <div class="card empty">
        <span class="empty-icon">${icon('alert-triangle', 24)}</span>
        <h3>Erro ao carregar links</h3>
        <p>${esc(error instanceof Error ? error.message : 'Tente novamente.')}</p>
        <button class="btn btn-sm" type="button" data-action="retry-links">${icon('refresh-cw', 14)} Tentar novamente</button>
      </div>`;
    hydrateIcons(container);
  }
}

/* ------------------------------------------------------------------ */
/* Detalhe do link + galeria                                           */
/* ------------------------------------------------------------------ */

function photoThumbs(session) {
  if (!session.photos || !session.photos.length) {
    return `<div class="session-empty">Nenhuma fotografia recebida nesta sessão.</div>`;
  }
  return `<div class="photo-grid">${session.photos
    .map(
      (photo, index) => `
      <div class="photo-thumb" role="button" tabindex="0" data-action="open-photo" data-session="${esc(session.id)}" data-index="${index}" data-photo-id="${esc(photo.id)}" data-url="${esc(photo.url)}" data-sequence="${photo.sequence}" data-title="Sessão ${esc(session.id.slice(0, 8))}" aria-label="Ampliar fotografia ${photo.sequence}">
        <span class="photo-index">${photo.sequence}</span>
        <img src="${esc(photo.url)}" alt="Fotografia ${photo.sequence} de ${esc(session.ownerName)}" loading="lazy">
        <div class="photo-overlay-actions">
          <button class="btn btn-icon" type="button" title="Baixar" aria-label="Baixar fotografia" data-action="download-photo" data-id="${esc(photo.id)}">${icon('download', 14)}</button>
          <button class="btn btn-icon" type="button" title="Excluir" aria-label="Excluir fotografia" data-action="delete-photo" data-id="${esc(photo.id)}">${icon('trash-2', 14)}</button>
        </div>
      </div>`,
    )
    .join('')}</div>`;
}

async function renderLinkDetail(id) {
  setHeader('Detalhe do link', 'Sessões, consentimentos e galeria de fotografias');
  showLoading('Carregando galeria…');
  try {
    const [linkData, sessionsData] = await Promise.all([
      api(`/api/admin/links/${id}`),
      api(`/api/admin/sessions?linkId=${encodeURIComponent(id)}&page=${state.sessionsPage}&limit=${PAGE_SIZE_SESSIONS}`),
    ]);
    if (state.sessionsPage > sessionsData.totalPages) {
      state.sessionsPage = sessionsData.totalPages;
      return renderLinkDetail(id);
    }
    const link = linkData.link;
    const sessions = sessionsData.items || [];
    const canRevoke = link.status === 'active';
    const storagePercent = Math.min(100, (Number(link.storageBytes) / R2_FREE_BYTES) * 100);

    const sessionsHtml = sessions.length
      ? sessions
          .map(
            (session) => `
          <article class="session-card fade-in">
            <div class="session-head">
              <div class="session-info">
                ${statusBadge(session.status)}
                <span class="session-id">${esc(session.id.slice(0, 8))}</span>
                <span class="session-meta">
                  <span>${icon('calendar', 12)} ${esc(fmtDate(session.createdAt))}</span>
                  <span>${icon('camera', 12)} ${session.photosCount} foto(s)</span>
                </span>
              </div>
              <div class="session-actions">
                ${session.photosCount > 0 ? `<button class="btn btn-icon" type="button" title="Baixar ZIP da sessão" aria-label="Baixar ZIP da sessão" data-action="download-session-zip" data-id="${esc(session.id)}">${icon('file-archive', 16)}</button>` : ''}
                <button class="btn btn-icon danger" type="button" title="Excluir sessão" aria-label="Excluir sessão" data-action="delete-session" data-id="${esc(session.id)}">${icon('trash-2', 16)}</button>
              </div>
            </div>
            <div class="session-consent">
              ${icon('shield-check', 12)}
              ${session.consentAcceptedAt ? `Consentimento registrado em ${esc(fmtDate(session.consentAcceptedAt))}` : 'Consentimento registrado'} · retenção de ${session.retentionDays} dia(s)
            </div>
            ${photoThumbs(session)}
          </article>`,
          )
          .join('')
      : `<div class="card empty">
          <span class="empty-icon">${icon('camera', 24)}</span>
          <h3>Nenhuma captura recebida</h3>
          <p>Compartilhe o link com a pessoa responsável pela captura. As fotos aparecerão aqui automaticamente.</p>
          <button class="btn btn-soft btn-sm" type="button" data-action="copy-text" data-text="${esc(link.url)}">${icon('copy', 15)} Copiar link</button>
        </div>`;

    view.innerHTML = `
      <div class="detail-top">
        <a class="back-link" href="#/links">${icon('arrow-left', 15)} Voltar para links</a>

        <section class="card detail-hero fade-in">
          <div class="detail-hero-head">
            <div class="min-w-0">
              <div class="detail-title">
                <h2>${esc(link.ownerName)}</h2>
                ${statusBadge(link.status)}
              </div>
              <p class="detail-purpose">${esc(link.purpose)}</p>
              <div class="link-box">
                <code title="${esc(link.url)}">${esc(link.url)}</code>
                <button class="btn btn-soft btn-sm" type="button" data-action="copy-text" data-text="${esc(link.url)}">${icon('copy', 14)} Copiar</button>
                <button class="btn btn-icon" type="button" title="Abrir link" aria-label="Abrir link" data-action="open-url" data-url="${esc(link.url)}">${icon('external-link', 16)}</button>
              </div>
            </div>
            <div class="page-actions">
              ${link.storedPhotos > 0 ? `<button class="btn btn-soft btn-sm" type="button" data-action="download-link-zip" data-id="${esc(link.id)}">${icon('file-archive', 15)} ZIP completo</button>` : ''}
              ${canRevoke ? `<button class="btn btn-danger btn-sm" type="button" data-action="revoke-link" data-id="${esc(link.id)}">${icon('ban', 15)} Revogar</button>` : ''}
              <button class="btn btn-danger btn-sm" type="button" data-action="purge-link" data-id="${esc(link.id)}">${icon('trash-2', 15)} Excluir tudo</button>
            </div>
          </div>

          <div class="detail-meta">
            <div class="meta-item">
              <span class="meta-label">${icon('calendar', 11)} Criado</span>
              <span class="meta-value" title="${esc(fmtDate(link.createdAt))}">${esc(fmtShortDate(link.createdAt))}</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('clock', 11)} Expira</span>
              <span class="meta-value" title="${esc(fmtDate(link.expiresAt))}">${esc(fmtShortDate(link.expiresAt))} <small>· ${esc(relativeTime(link.expiresAt))}</small></span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('users', 11)} Utilizações</span>
              <span class="meta-value">${link.sessionsCount}/${link.maxSessions}</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('camera', 11)} Fotos</span>
              <span class="meta-value">${link.storedPhotos} recebida(s)</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('shield-check', 11)} Retenção</span>
              <span class="meta-value">${link.retentionDays} dia(s)</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('hard-drive', 11)} Espaço</span>
              <span class="meta-value">${esc(fmtBytes(link.storageBytes))}</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('timer', 11)} Captura</span>
              <span class="meta-value">${link.maxPhotos} fotos · ${link.intervalSeconds}s</span>
            </div>
            <div class="meta-item">
              <span class="meta-label">${icon('images', 11)} Sessões</span>
              <span class="meta-value">${link.storedSessions} armazenada(s)</span>
            </div>
          </div>
          <div class="storage-meter" title="Uso estimado do link"><span data-percent="${storagePercent}"></span></div>
        </section>
      </div>

      <div class="sessions-section">
        <div class="section-head">
          <h3>${icon('images', 17)} Sessões e galeria <span class="badge badge-blue no-dot">${sessionsData.total}</span></h3>
          <span class="muted text-xs">Uso do link: ${link.sessionsCount}/${link.maxSessions}</span>
        </div>
        ${sessionsHtml}
        ${
          sessionsData.totalPages > 1
            ? `<div class="pagination card">
                <span>Página ${sessionsData.page} de ${sessionsData.totalPages}</span>
                <div class="pagination-buttons">
                  <button class="btn btn-sm" type="button" data-action="sessions-page" data-page="${sessionsData.page - 1}" ${sessionsData.page <= 1 ? 'disabled' : ''}>${icon('chevron-left', 14)} Anterior</button>
                  <button class="btn btn-sm" type="button" data-action="sessions-page" data-page="${sessionsData.page + 1}" ${sessionsData.page >= sessionsData.totalPages ? 'disabled' : ''}>Próxima ${icon('chevron-right', 14)}</button>
                </div>
              </div>`
            : ''
        }
      </div>`;

    hydrateIcons(view);
    applyDynamicStyles(view);
    decorateImages(view);
  } catch (error) {
    showViewError(error instanceof Error ? error.message : 'Erro ao carregar o link.');
  }
}

/* ------------------------------------------------------------------ */
/* Configurações                                                       */
/* ------------------------------------------------------------------ */

async function loadSettings(force = false) {
  if (state.settings && !force) return state.settingsMeta;
  const data = await api('/api/admin/settings');
  state.settings = data.settings;
  state.settingsMeta = data;
  return data;
}

function ttlOptions(selected) {
  const presets = state.settingsMeta?.limits?.linkTtlMinutes?.presets || EXPIRY_PRESETS;
  const list = [...new Set([...presets, Number(selected)])].sort((a, b) => a - b);
  return list
    .map(
      (minutes) =>
        `<option value="${minutes}" ${Number(selected) === minutes ? 'selected' : ''}>${esc(fmtMinutes(minutes))}</option>`,
    )
    .join('');
}

async function openCreateLinkModal() {
  let meta;
  try {
    meta = await loadSettings();
  } catch (error) {
    toast(error instanceof Error ? error.message : 'Não foi possível carregar as configurações.', 'error');
    return;
  }
  const settings = meta.settings;
  const defaultTtl = settings.defaultLinkTtlMinutes;

  const modal = openModal(
    `
    <div class="modal-header">
      <div>
        <h2>Novo link de captura</h2>
        <p>Defina o responsável, a finalidade e as regras da captura.</p>
      </div>
      <button class="btn btn-icon" type="button" data-action="close-modal" aria-label="Fechar">${icon('x', 18)}</button>
    </div>
    <form id="createLinkForm" novalidate>
      <div class="modal-body">
        <div class="form-error" id="createLinkError" role="alert" hidden>
          ${icon('alert-triangle', 16)}<span></span>
        </div>
        <div class="field-grid">
          <div class="field span-2">
            <label for="ownerName">Responsável pelo link</label>
            <input class="input" id="ownerName" name="ownerName" type="text" required minlength="2" maxlength="80" placeholder="Ex.: Maria Oliveira — Corretora">
            <span class="hint">Aparece na página pública e no registro de consentimento.</span>
          </div>
          <div class="field span-2">
            <label for="purpose">Finalidade das fotografias</label>
            <textarea class="textarea" id="purpose" name="purpose" required minlength="3" maxlength="400" placeholder="Ex.: Registro do estado do imóvel para proposta de locação."></textarea>
            <span class="hint">Explique de forma clara para que as imagens serão usadas.</span>
          </div>
          <div class="field">
            <label for="expiresInMinutes">Validade do link</label>
            <select class="select" id="expiresInMinutes" name="expiresInMinutes">${ttlOptions(defaultTtl)}</select>
          </div>
          <div class="field">
            <label for="maxPhotos">Máximo de fotografias</label>
            <input class="input" id="maxPhotos" name="maxPhotos" type="number" min="1" max="${settings.maxPhotos}" step="1" value="${settings.maxPhotos}" required>
            <span class="hint">Limite global: ${settings.maxPhotos}.</span>
          </div>
          <div class="field">
            <label for="intervalSeconds">Intervalo entre fotos (s)</label>
            <input class="input" id="intervalSeconds" name="intervalSeconds" type="number" min="1" max="30" step="1" value="${settings.intervalSeconds}" required>
          </div>
          <div class="field">
            <label for="maxSessions">Limite de utilizações</label>
            <input class="input" id="maxSessions" name="maxSessions" type="number" min="1" max="100" step="1" value="${settings.defaultMaxSessions}" required>
            <span class="hint">1 = uso único. Cada uso inicia uma nova sessão.</span>
          </div>
          <div class="field">
            <label for="retentionDays">Retenção das fotos (dias)</label>
            <input class="input" id="retentionDays" name="retentionDays" type="number" min="1" max="${settings.retentionDays}" step="1" value="${settings.retentionDays}" required>
            <span class="hint">Máximo configurado: ${settings.retentionDays} dias.</span>
          </div>
        </div>
        <div class="modal-note">
          ${icon('shield-check', 16)}
          <span>O link usa um token aleatório de 144 bits. A captura só inicia após consentimento explícito e autorização da câmera.</span>
        </div>
      </div>
      <div class="modal-footer">
        <button class="btn btn-ghost" type="button" data-action="close-modal">Cancelar</button>
        <button class="btn btn-primary" type="submit" id="createLinkSubmit">${icon('link', 16)} Gerar link</button>
      </div>
    </form>`,
    { wide: true, label: 'Novo link de captura' },
  );

  const form = $('#createLinkForm', modal);
  const errorBox = $('#createLinkError', modal);
  const submitButton = $('#createLinkSubmit', modal);

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    errorBox.hidden = true;
    const payload = {
      ownerName: form.ownerName.value.trim(),
      purpose: form.purpose.value.trim(),
      expiresInMinutes: Number(form.expiresInMinutes.value),
      maxPhotos: Number(form.maxPhotos.value),
      intervalSeconds: Number(form.intervalSeconds.value),
      maxSessions: Number(form.maxSessions.value),
      retentionDays: Number(form.retentionDays.value),
    };
    if (payload.ownerName.length < 2) {
      errorBox.querySelector('span').textContent = 'Informe o responsável pelo link.';
      errorBox.hidden = false;
      return;
    }
    if (payload.purpose.length < 3) {
      errorBox.querySelector('span').textContent = 'Descreva a finalidade das fotografias.';
      errorBox.hidden = false;
      return;
    }
    submitButton.disabled = true;
    submitButton.innerHTML = `<span class="spinner sm"></span> Gerando…`;
    try {
      const data = await api('/api/admin/links', { method: 'POST', body: payload });
      closeModal();
      showCreatedLink(data.link);
      if (state.route.name === 'links') await loadLinksList();
      else if (state.route.name === 'dashboard') await renderDashboard();
    } catch (error) {
      errorBox.querySelector('span').textContent = error instanceof Error ? error.message : 'Não foi possível gerar o link.';
      errorBox.hidden = false;
      submitButton.disabled = false;
      submitButton.innerHTML = `${icon('link', 16)} Gerar link`;
    }
  });
}

function showCreatedLink(link) {
  const modal = openModal(
    `
    <div class="modal-body">
      <div class="success-mark">${icon('check', 28)}</div>
      <h2 class="success-title">Link pronto para envio</h2>
      <p class="success-sub">Compartilhe o endereço abaixo. Ele expira automaticamente.</p>
      <div class="copy-result">
        <input class="input" id="createdLinkUrl" type="text" readonly value="${esc(link.url)}">
        <button class="btn btn-primary" type="button" data-action="copy-text" data-text="${esc(link.url)}">${icon('copy', 16)} Copiar</button>
      </div>
      <div class="created-meta">
        <span class="badge badge-blue no-dot">${icon('clock', 12)} ${esc(relativeTime(link.expiresAt))}</span>
        <span class="badge badge-blue no-dot">${icon('camera', 12)} até ${link.maxPhotos} fotos</span>
        <span class="badge badge-blue no-dot">${icon('users', 12)} ${link.maxSessions} uso(s)</span>
        <span class="badge badge-blue no-dot">${icon('shield-check', 12)} ${link.retentionDays} dias</span>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-ghost" type="button" data-action="close-modal">Fechar</button>
      <button class="btn btn-soft" type="button" data-action="open-url" data-url="${esc(link.url)}">${icon('external-link', 15)} Abrir link</button>
    </div>`,
    { label: 'Link criado' },
  );
  const input = $('#createdLinkUrl', modal);
  input?.addEventListener('focus', () => input.select());
  input?.addEventListener('click', () => input.select());
}

async function renderSettings() {
  setHeader('Configurações', 'Padrões de captura, privacidade e identidade');
  showLoading('Carregando configurações…');
  try {
    const data = await loadSettings(true);
    const settings = data.settings;
    const limits = data.limits;
    const ttlPresets = limits.linkTtlMinutes.presets || EXPIRY_PRESETS;

    view.innerHTML = `
      <div class="page-head fade-in">
        <div>
          <h2>Configurações</h2>
          <p>Os padrões valem para novos links. Links existentes mantêm as regras com que foram criados.</p>
        </div>
      </div>

      <div class="settings-layout">
        <form class="card settings-card" id="settingsForm" novalidate>
          <div class="form-error settings-error" id="settingsError" role="alert" hidden>
            ${icon('alert-triangle', 16)}<span></span>
          </div>

          <section class="settings-section">
            <div class="settings-section-head">
              <span class="settings-icon">${icon('settings', 17)}</span>
              <div>
                <h3>Identidade da plataforma</h3>
                <p>Nome exibido na página pública e no painel.</p>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="platformName">Nome da plataforma</label>
                <input class="input" id="platformName" name="platformName" type="text" minlength="2" maxlength="60" value="${esc(settings.platformName)}" required>
              </div>
              <div class="field">
                <label for="adminDisplayName">Nome do administrador</label>
                <input class="input" id="adminDisplayName" name="adminDisplayName" type="text" minlength="2" maxlength="80" value="${esc(settings.adminDisplayName)}" required>
              </div>
              <div class="field span-2">
                <label for="supportEmail">E-mail de contato / privacidade (opcional)</label>
                <input class="input" id="supportEmail" name="supportEmail" type="email" maxlength="120" value="${esc(settings.supportEmail)}" placeholder="privacidade@seudominio.com">
                <span class="hint">Exibido na Política de Privacidade para exercício de direitos LGPD.</span>
              </div>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head">
              <span class="settings-icon">${icon('camera', 17)}</span>
              <div>
                <h3>Padrões de captura</h3>
                <p>Limites aplicados na criação de novos links.</p>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="maxPhotos">Máximo de fotografias por sessão</label>
                <input class="input" id="maxPhotos" name="maxPhotos" type="number" min="${limits.maxPhotos.min}" max="${limits.maxPhotos.max}" step="1" value="${settings.maxPhotos}" required>
                <span class="hint">Entre 1 e 10 fotos.</span>
              </div>
              <div class="field">
                <label for="intervalSeconds">Intervalo entre fotos (s)</label>
                <input class="input" id="intervalSeconds" name="intervalSeconds" type="number" min="${limits.intervalSeconds.min}" max="${limits.intervalSeconds.max}" step="1" value="${settings.intervalSeconds}" required>
              </div>
              <div class="field">
                <label for="maxImageKb">Tamanho máximo por imagem (KB)</label>
                <input class="input" id="maxImageKb" name="maxImageKb" type="number" min="${Math.round(limits.maxImageBytes.min / 1024)}" max="${Math.round(limits.maxImageBytes.max / 1024)}" step="10" value="${Math.round(settings.maxImageBytes / 1024)}" required>
                <span class="hint">A imagem é comprimida no navegador antes do envio.</span>
              </div>
              <div class="field">
                <label for="defaultMaxSessions">Limite padrão de utilizações</label>
                <input class="input" id="defaultMaxSessions" name="defaultMaxSessions" type="number" min="${limits.maxSessions.min}" max="${limits.maxSessions.max}" step="1" value="${settings.defaultMaxSessions}" required>
              </div>
              <div class="field">
                <label for="defaultLinkTtlMinutes">Validade padrão do link</label>
                <select class="select" id="defaultLinkTtlMinutes" name="defaultLinkTtlMinutes">${ttlOptions(settings.defaultLinkTtlMinutes)}</select>
                <span class="hint">Presets: ${ttlPresets.map((m) => fmtMinutes(m)).join(', ')}.</span>
              </div>
            </div>
          </section>

          <section class="settings-section">
            <div class="settings-section-head">
              <span class="settings-icon">${icon('shield-check', 17)}</span>
              <div>
                <h3>Privacidade e retenção</h3>
                <p>A limpeza automática roda a cada hora via Cron Trigger.</p>
              </div>
            </div>
            <div class="field-grid">
              <div class="field">
                <label for="retentionDays">Prazo máximo de retenção (dias)</label>
                <input class="input" id="retentionDays" name="retentionDays" type="number" min="${limits.retentionDays.min}" max="${limits.retentionDays.max}" step="1" value="${settings.retentionDays}" required>
                <span class="hint">Novos links não podem exceder este prazo. A exclusão do R2 é definitiva.</span>
              </div>
            </div>
            <div class="warning-note">
              ${icon('alert-triangle', 16)}
              <span>Reduzir a retenção não altera links já criados. Para apagar imagens imediatamente, exclua a sessão ou o link na galeria.</span>
            </div>
          </section>

          <div class="settings-actions">
            <button class="btn btn-ghost" type="button" data-action="retry-route">Descartar</button>
            <button class="btn btn-primary" type="submit" id="saveSettingsButton">${icon('check', 16)} Salvar configurações</button>
          </div>
        </form>

        <aside class="settings-side">
          <div class="card side-info-card">
            <h3>${icon('lock', 15)} Segurança da sessão</h3>
            <div class="info-row"><span>Administrador</span><strong>${esc(state.admin?.username || '—')}</strong></div>
            <div class="info-row"><span>Sessão expira</span><strong>${esc(fmtDate(state.sessionExpiresAt))}</strong></div>
            <div class="info-row"><span>Hash de senha</span><strong>PBKDF2-SHA256</strong></div>
            <div class="info-row"><span>Iterações</span><strong>${esc(data.passwordIterations)}</strong></div>
            <div class="info-row"><span>Cookie</span><strong>HttpOnly · SameSite</strong></div>
          </div>

          <div class="card side-info-card">
            <h3>${icon('fingerprint', 15)} LGPD</h3>
            <p class="muted side-note">O consentimento é registrado com data, versão do texto e hash. A plataforma não coleta geolocalização, biometria ou IP em claro.</p>
            <a class="btn btn-ghost btn-sm" href="/privacidade" target="_blank" rel="noopener">${icon('external-link', 14)} Abrir política</a>
          </div>

          <div class="card side-info-card">
            <h3>${icon('circle-help', 15)} Redefinir senha</h3>
            <p class="muted side-note">Gere uma nova senha com o comando abaixo, no seu computador:</p>
            <code class="mono code-block">npm run admin:create -- --remote --username ${esc(state.admin?.username || 'admin')}</code>
          </div>
        </aside>
      </div>`;

    hydrateIcons(view);

    const form = $('#settingsForm');
    const errorBox = $('#settingsError');
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      errorBox.hidden = true;
      const button = $('#saveSettingsButton');
      const payload = {
        platformName: form.platformName.value.trim(),
        adminDisplayName: form.adminDisplayName.value.trim(),
        supportEmail: form.supportEmail.value.trim(),
        maxPhotos: Number(form.maxPhotos.value),
        intervalSeconds: Number(form.intervalSeconds.value),
        retentionDays: Number(form.retentionDays.value),
        maxImageBytes: Number(form.maxImageKb.value) * 1024,
        defaultLinkTtlMinutes: Number(form.defaultLinkTtlMinutes.value),
        defaultMaxSessions: Number(form.defaultMaxSessions.value),
      };
      button.disabled = true;
      button.innerHTML = `<span class="spinner sm"></span> Salvando…`;
      try {
        const result = await api('/api/admin/settings', { method: 'PUT', body: payload });
        state.settings = result.settings;
        state.settingsMeta = { ...state.settingsMeta, settings: result.settings, admin: result.admin };
        state.admin = { ...state.admin, displayName: result.admin.displayName };
        updateAdminUI();
        toast('Configurações salvas com sucesso.', 'success');
        await renderSettings();
      } catch (error) {
        errorBox.querySelector('span').textContent = error instanceof Error ? error.message : 'Não foi possível salvar.';
        errorBox.hidden = false;
        button.disabled = false;
        button.innerHTML = `${icon('check', 16)} Salvar configurações`;
      }
    });
  } catch (error) {
    showViewError(error instanceof Error ? error.message : 'Erro ao carregar configurações.');
  }
}

/* ------------------------------------------------------------------ */
/* Roteamento e inicialização                                          */
/* ------------------------------------------------------------------ */

function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const parts = raw.split('/').filter(Boolean);
  const section = parts[0] || 'dashboard';
  if (section === 'dashboard') return { name: 'dashboard', id: null };
  if (section === 'settings') return { name: 'settings', id: null };
  if (section === 'links' && parts[1]) {
    let id = parts[1];
    try {
      id = decodeURIComponent(id);
    } catch {
      /* mantém */
    }
    return { name: 'detail', id };
  }
  if (section === 'links') return { name: 'links', id: null };
  return { name: 'dashboard', id: null };
}

function updateNav(route) {
  const section = route.name === 'detail' ? 'links' : route.name;
  $$('.nav-item').forEach((item) => {
    item.classList.toggle('active', item.dataset.nav === section);
  });
}

function closeSidebar() {
  sidebar.classList.remove('open');
  sidebarScrim.classList.remove('visible');
}

function openSidebar() {
  sidebar.classList.add('open');
  sidebarScrim.classList.add('visible');
}

async function renderRoute() {
  closeSidebar();
  closeLightbox();
  const route = parseRoute();
  if (route.name === 'detail' && state.route.id !== route.id) state.sessionsPage = 1;
  state.route = route;
  updateNav(route);

  if (route.name === 'dashboard') await renderDashboard();
  else if (route.name === 'links') await renderLinks();
  else if (route.name === 'detail') await renderLinkDetail(route.id);
  else if (route.name === 'settings') await renderSettings();
  window.scrollTo({ top: 0, behavior: 'auto' });
}

function bindShell() {
  $('#menuBtn').addEventListener('click', openSidebar);
  $('#sidebarClose').addEventListener('click', closeSidebar);
  sidebarScrim.addEventListener('click', closeSidebar);
  $('#newLinkTop').addEventListener('click', () => openCreateLinkModal());

  $('#logoutBtn').addEventListener('click', async () => {
    const button = $('#logoutBtn');
    button.disabled = true;
    try {
      await api('/api/admin/logout', { method: 'POST' });
    } catch {
      /* mesmo se falhar, limpa a sessão local */
    }
    setCsrfToken('');
    location.replace('/');
  });

  window.addEventListener('hashchange', renderRoute);
}

async function boot() {
  hydrateIcons();
  bindShell();
  try {
    const data = await api('/api/admin/session');
    state.admin = data.admin;
    state.sessionExpiresAt = data.expiresAt;
    setCsrfToken(data.csrfToken);
    updateAdminUI();
    if (!location.hash) location.replace('#/dashboard');
    await renderRoute();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    showViewError(error instanceof Error ? error.message : 'Não foi possível iniciar o painel.', 'retry-boot');
  }
}

document.addEventListener('click', (event) => {
  const retryBoot = event.target instanceof Element ? event.target.closest('[data-action="retry-boot"]') : null;
  if (retryBoot) {
    event.preventDefault();
    location.reload();
  }
});

boot();
