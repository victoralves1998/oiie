/**
 * PhotoLink — fluxo público de captura.
 *
 * Etapas: validação do link → consentimento LGPD → permissão da câmera →
 * criação da sessão autenticada → captura automática → upload seguro.
 *
 * Nenhum dado do link é colocado no HTML pelo servidor: todo o conteúdo
 * dinâmico é aplicado com textContent para evitar XSS.
 */
import { hydrateIcons, icon } from './icons.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{16,80}$/;
const UPLOAD_ATTEMPTS = 3;
const MAX_SERVER_IMAGE_BYTES = 2_000_000;

class CaptureError extends Error {
  constructor(code, status, message, details = null) {
    super(message);
    this.name = 'CaptureError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const state = {
  token: '',
  linkData: null,
  consentId: null,
  session: null,
  stream: null,
  devices: [],
  currentDeviceId: null,
  mirrored: false,
  maxPhotos: 10,
  intervalSeconds: 10,
  maxImageBytes: 1_200_000,
  retentionDays: 3,
  photos: 0,
  pending: null,
  running: false,
  paused: false,
  suspended: false,
  completing: false,
  completed: false,
  startBusy: false,
  loopToken: 0,
  thumbs: new Map(),
  thumbUrls: [],
  wakeLock: null,
  retryAction: null,
  stopping: false,
};

const $ = (id) => document.getElementById(id);

const el = {
  screens: () => document.querySelectorAll('.capture-screen'),
  screenLoading: $('screenLoading'),
  screenInvalid: $('screenInvalid'),
  invalidTitle: $('invalidTitle'),
  invalidMessage: $('invalidMessage'),
  screenConsent: $('screenConsent'),
  ownerName: $('ownerName'),
  purpose: $('purpose'),
  factPhotos: $('factPhotos'),
  factValidity: $('factValidity'),
  factInterval: $('factInterval'),
  factRetention: $('factRetention'),
  consentText: $('consentText'),
  consentCheckbox: $('consentCheckbox'),
  consentError: $('consentError'),
  consentErrorText: $('consentErrorText'),
  startButton: $('startButton'),
  startButtonText: $('startButtonText'),
  platformNameFooter: $('platformNameFooter'),
  screenCamera: $('screenCamera'),
  video: $('camera'),
  captureStatus: $('captureStatus'),
  captureSub: $('captureSub'),
  photoCount: $('photoCount'),
  photoMax: $('photoMax'),
  flash: $('flash'),
  countdown: $('countdown'),
  countdownNumber: $('countdownNumber'),
  frameHint: $('frameHint'),
  progressBar: $('progressBar'),
  progressText: $('progressText'),
  progressPercent: $('progressPercent'),
  uploadAlert: $('uploadAlert'),
  uploadAlertMessage: $('uploadAlertMessage'),
  retryUploadButton: $('retryUploadButton'),
  finishAnywayButton: $('finishAnywayButton'),
  thumbs: $('thumbs'),
  thumbsHint: $('thumbsHint'),
  cameraSelect: $('cameraSelect'),
  stopButton: $('stopButton'),
  screenSuccess: $('screenSuccess'),
  successTitle: $('successTitle'),
  successMessage: $('successMessage'),
  successCount: $('successCount'),
  successRetention: $('successRetention'),
  successPrivacy: $('successPrivacy'),
  screenError: $('screenError'),
  errorIcon: $('errorIcon'),
  errorTitle: $('errorTitle'),
  errorMessage: $('errorMessage'),
  errorCalloutText: $('errorCalloutText'),
  errorRetryButton: $('errorRetryButton'),
  errorRetryText: $('errorRetryText'),
  stopDialog: $('stopDialog'),
  stopCancelButton: $('stopCancelButton'),
  stopConfirmButton: $('stopConfirmButton'),
  footerYear: $('footerYear'),
};

function showScreen(target) {
  el.screens().forEach((screen) => {
    screen.hidden = screen !== target;
  });
  if (target !== el.screenCamera) {
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function setStatus(text) {
  el.captureStatus.textContent = text;
}

function setSub(text) {
  el.captureSub.textContent = text;
}

function clamp(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatRetention(days) {
  const value = Number(days);
  if (!Number.isFinite(value) || value <= 0) return '—';
  return value === 1 ? '1 dia' : `${Math.round(value)} dias`;
}

function formatValidity(expiresAt) {
  const remaining = Number(expiresAt) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) return 'Link expirado';
  const minutes = Math.max(1, Math.floor(remaining / 60_000));
  if (minutes < 60) return `Válido por ${minutes} min`;
  const hours = Math.round(remaining / 3_600_000);
  if (hours < 48) return `Válido por ${hours} h`;
  return `Válido por ${Math.round(remaining / 86_400_000)} dias`;
}

function formatWait(seconds) {
  const value = Math.ceil(Number(seconds));
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 60) return `${value} s`;
  return `${Math.ceil(value / 60)} min`;
}

async function requestJson(method, path, body, extraHeaders) {
  const headers = { Accept: 'application/json', ...(extraHeaders || {}) };
  let payload;
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body: payload,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new CaptureError(
      'network_error',
      0,
      'Não foi possível conectar. Verifique sua internet e tente novamente.',
    );
  }

  const contentType = response.headers.get('Content-Type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    throw new CaptureError(
      data?.error?.code || 'request_failed',
      response.status,
      data?.error?.message || `Não foi possível concluir a operação (erro ${response.status}).`,
      data?.error?.details || null,
    );
  }
  return data;
}

const LINK_UNAVAILABLE_CODES = new Set([
  'link_not_found',
  'link_revoked',
  'link_expired',
  'link_exhausted',
  'link_unavailable',
]);

const SESSION_FATAL_CODES = new Set([
  'session_invalid',
  'session_required',
  'session_closed',
  'session_expired',
  ...LINK_UNAVAILABLE_CODES,
]);

function isLinkUnavailable(error) {
  return error instanceof CaptureError && LINK_UNAVAILABLE_CODES.has(error.code);
}

function isSessionFatal(error) {
  return error instanceof CaptureError && SESSION_FATAL_CODES.has(error.code);
}

function isRetryable(error) {
  if (!(error instanceof CaptureError)) return false;
  if (error.status === 0 || error.status >= 500 || error.status === 429) return true;
  return error.code === 'network_error';
}

/* ------------------------------------------------------------------ */
/* Erros e estados fatais                                             */
/* ------------------------------------------------------------------ */

function invalidTitleFor(code) {
  switch (code) {
    case 'link_not_found':
      return 'Link não encontrado';
    case 'link_revoked':
      return 'Link revogado';
    case 'link_expired':
      return 'Link expirado';
    case 'link_exhausted':
      return 'Link já utilizado';
    case 'link_unavailable':
      return 'Link indisponível';
    default:
      return 'Link indisponível';
  }
}

function showInvalid(error) {
  interruptLoop();
  state.pending = null;
  stopCamera();
  el.invalidTitle.textContent = invalidTitleFor(error?.code);
  el.invalidMessage.textContent =
    error?.message || 'Este link não está mais disponível. Solicite um novo link ao responsável.';
  showScreen(el.screenInvalid);
}

function showErrorScreen({ title, message, callout, iconName = 'alert-triangle', retryLabel = 'Tentar novamente', onRetry }) {
  interruptLoop();
  el.errorTitle.textContent = title;
  el.errorMessage.textContent = message;
  el.errorCalloutText.textContent = callout;
  el.errorIcon.innerHTML = icon(iconName, 30);
  el.errorRetryText.textContent = retryLabel;
  state.retryAction = onRetry || null;
  el.errorRetryButton.hidden = !onRetry;
  showScreen(el.screenError);
}

function cameraError(code, message, details = null) {
  return new CaptureError(code, 0, message, details);
}

function mapCameraError(error) {
  const name = error?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return cameraError('camera_denied', 'O acesso à câmera não foi autorizado.', {
      title: 'Permissão de câmera negada',
      callout:
        'Sem a autorização do navegador nenhuma fotografia pode ser capturada. Toque no ícone de câmera/bloqueio na barra de endereço e permita o acesso. No iPhone: Ajustes > Safari > Câmera. Depois tente novamente.',
    });
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return cameraError('camera_not_found', 'Nenhuma câmera compatível foi encontrada neste dispositivo.', {
      title: 'Câmera não encontrada',
      callout: 'Conecte ou ative uma câmera e tente novamente. Em computadores, verifique se a webcam está habilitada.',
    });
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return cameraError('camera_busy', 'A câmera não pôde ser iniciada porque parece estar em uso.', {
      title: 'Câmera em uso',
      callout: 'Feche outros aplicativos ou abas que estejam usando a câmera e tente novamente.',
    });
  }
  return cameraError('camera_failed', 'Não foi possível iniciar a câmera neste navegador.', {
    title: 'Não foi possível ativar a câmera',
    callout:
      'Use um navegador atualizado com acesso HTTPS. Se estiver em um navegador integrado (por exemplo, dentro de um aplicativo), abra o link no navegador principal.',
  });
}

function showCameraError(error) {
  stopCamera();
  const mapped = error instanceof CaptureError && error.code.startsWith('camera_') ? error : mapCameraError(error);
  const details = mapped.details || {};
  showErrorScreen({
    title: details.title || 'Não foi possível ativar a câmera',
    message: mapped.message,
    callout:
      details.callout ||
      'A câmera só é ativada após a sua autorização. Nenhuma imagem é coletada sem a sua permissão.',
    iconName: 'camera-off',
    retryLabel: 'Autorizar câmera novamente',
    onRetry: () => beginCameraFlow(),
  });
}

function handleSessionFatal(error) {
  if (state.completed) return;
  state.pending = null;
  interruptLoop();
  stopCamera();
  const titles = {
    session_invalid: 'Sessão de captura inválida',
    session_required: 'Sessão de captura inválida',
    session_closed: 'Sessão já encerrada',
    session_expired: 'Sessão expirada',
    link_revoked: 'Link revogado',
    link_expired: 'Link expirado',
    link_exhausted: 'Link já utilizado',
    link_unavailable: 'Link indisponível',
  };
  showErrorScreen({
    title: titles[error.code] || 'Captura interrompida',
    message: error.message,
    callout:
      'As fotografias já enviadas permanecem salvas e acessíveis ao responsável. Se o link ainda estiver válido, recarregue a página para iniciar uma nova sessão.',
    iconName: 'link-off',
    retryLabel: 'Recarregar página',
    onRetry: () => location.reload(),
  });
}

/* ------------------------------------------------------------------ */
/* Link e consentimento                                               */
/* ------------------------------------------------------------------ */

function applyLink(data) {
  state.linkData = data;
  state.maxPhotos = clamp(data?.link?.maxPhotos, 1, 10, 10);
  state.intervalSeconds = clamp(data?.link?.intervalSeconds, 1, 60, 10);
  state.maxImageBytes = clamp(
    data?.link?.maxImageBytes,
    64 * 1024,
    MAX_SERVER_IMAGE_BYTES,
    1_200_000,
  );
  state.retentionDays = clamp(data?.link?.retentionDays, 1, 365, 30);

  const platformName = data?.platform?.name || data?.link?.platformName || 'PhotoLink';
  document.title = `${platformName} — Captura de fotografias`;
  const brandName = document.querySelector('.capture-top .brand-name');
  if (brandName) brandName.textContent = platformName;
  el.platformNameFooter.textContent = platformName;
  const footerBrand = document.querySelector('.footer-platform');
  if (footerBrand) footerBrand.textContent = platformName;

  el.ownerName.textContent = data?.link?.ownerName || 'o responsável';
  el.purpose.textContent = data?.link?.purpose || 'Finalidade não informada.';
  el.factPhotos.textContent = `Até ${state.maxPhotos} fotos`;
  el.factValidity.textContent = formatValidity(data?.link?.expiresAt);
  el.factInterval.textContent = `1 foto a cada ${state.intervalSeconds} s`;
  el.factRetention.textContent = `${formatRetention(state.retentionDays)} de retenção`;
  el.consentText.textContent =
    data?.consent?.text ||
    'Ao continuar, você autoriza a captura e o envio das fotografias ao responsável por este link.';
  el.photoMax.textContent = String(state.maxPhotos);
  el.consentCheckbox.checked = false;
  hideConsentError();
  syncStartButton();

  if (data?.link?.expiresAt) {
    el.factValidity.title = new Date(data.link.expiresAt).toLocaleString('pt-BR');
  }
}

function syncStartButton() {
  el.startButton.disabled = state.startBusy || !el.consentCheckbox.checked;
}

function setStartLabel(text) {
  el.startButtonText.textContent = text;
}

function showConsentError(message) {
  el.consentErrorText.textContent = message;
  el.consentError.hidden = false;
}

function hideConsentError() {
  el.consentError.hidden = true;
  el.consentErrorText.textContent = '';
}

async function loadLink() {
  showScreen(el.screenLoading);
  try {
    const data = await requestJson(
      'GET',
      `/api/public/links/${encodeURIComponent(state.token)}`,
    );
    applyLink(data);
    showScreen(el.screenConsent);
  } catch (error) {
    if (isLinkUnavailable(error)) {
      showInvalid(error);
      return;
    }
    showErrorScreen({
      title: 'Não foi possível carregar o link',
      message:
        error instanceof CaptureError
          ? error.message
          : 'Ocorreu uma falha ao verificar o link. Verifique sua conexão.',
      callout:
        'Nenhuma fotografia é coletada sem que o link seja validado. Confirme a conexão e tente novamente.',
      iconName: 'wifi-off',
      retryLabel: 'Tentar novamente',
      onRetry: () => loadLink(),
    });
  }
}

async function onStartClick() {
  if (state.startBusy || !el.consentCheckbox.checked || !state.linkData) return;
  state.startBusy = true;
  hideConsentError();
  syncStartButton();
  setStartLabel('Registrando consentimento…');

  try {
    const result = await requestJson(
      'POST',
      `/api/public/links/${encodeURIComponent(state.token)}/consent`,
      {
        accepted: true,
        consentVersion: state.linkData?.consent?.version,
      },
    );
    state.consentId = result?.consentId || null;
    if (!state.consentId) {
      throw new CaptureError(
        'consent_failed',
        0,
        'Não foi possível registrar o consentimento. Recarregue a página e tente novamente.',
      );
    }
    setStartLabel('Ativando câmera…');
    await beginCameraFlow();
  } catch (error) {
    if (isLinkUnavailable(error)) {
      showInvalid(error);
      return;
    }
    let message =
      error instanceof CaptureError
        ? error.message
        : 'Não foi possível registrar o consentimento. Tente novamente.';
    const retryAfter = Number(error?.details?.retryAfterSeconds);
    if (error?.code === 'rate_limited' && Number.isFinite(retryAfter) && retryAfter > 0) {
      message = `${message} Tente novamente em ${formatWait(retryAfter)}.`;
    }
    showConsentError(message);
    setStartLabel('Aceitar e ativar a câmera');
  } finally {
    state.startBusy = false;
    setStartLabel('Aceitar e ativar a câmera');
    syncStartButton();
  }
}

/* ------------------------------------------------------------------ */
/* Câmera e sessão                                                    */
/* ------------------------------------------------------------------ */

async function requestStream(deviceId) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw cameraError('camera_unsupported', 'Este navegador não oferece acesso à câmera nesta página.', {
      title: 'Câmera não disponível',
      callout:
        'O acesso à câmera exige conexão HTTPS e um navegador atualizado. Em navegadores integrados de aplicativos, abra o link no Chrome, Safari, Edge ou Firefox.',
    });
  }

  const attempts = deviceId
    ? [
        { video: { deviceId: { exact: deviceId }, width: { ideal: 1600 }, height: { ideal: 1200 } } },
        { video: { deviceId: { ideal: deviceId } } },
        { video: { facingMode: { ideal: 'environment' } } },
        { video: true },
      ]
    : [
        {
          video: {
            facingMode: { ideal: state.mirrored ? 'user' : 'environment' },
            width: { ideal: 1600 },
            height: { ideal: 1200 },
          },
        },
        { video: true },
      ];

  let lastError = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: false, ...constraints });
    } catch (error) {
      lastError = error;
      const name = error?.name || '';
      if (
        name === 'NotAllowedError' ||
        name === 'SecurityError' ||
        name === 'PermissionDeniedError' ||
        name === 'NotReadableError'
      ) {
        break;
      }
    }
  }
  throw mapCameraError(lastError);
}

function waitForVideoMetadata(video) {
  if (video.readyState >= 1 && video.videoWidth > 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      video.removeEventListener('loadedmetadata', done);
      video.removeEventListener('error', done);
      resolve();
    };
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('error', done, { once: true });
    setTimeout(done, 4000);
  });
}

function onTrackEnded() {
  if (state.stopping || state.completing || state.completed) return;
  showCameraError(
    cameraError('camera_ended', 'A câmera foi interrompida pelo navegador ou pelo sistema.', {
      title: 'A câmera foi interrompida',
      callout:
        'Isso pode acontecer ao trocar de aplicativo, bloquear a tela ou remover a permissão. Toque em tentar novamente para retomar a captura.',
    }),
  );
}

async function startCamera(deviceId) {
  stopStream();
  const stream = await requestStream(deviceId);
  state.stream = stream;
  const track = stream.getVideoTracks()[0];
  if (!track) {
    stopStream();
    throw cameraError('camera_not_found', 'Nenhuma câmera de vídeo foi encontrada.', {
      title: 'Câmera não encontrada',
      callout: 'Conecte uma câmera e tente novamente.',
    });
  }

  const settings = track.getSettings ? track.getSettings() : {};
  state.currentDeviceId = settings.deviceId || deviceId || null;
  state.mirrored = settings.facingMode ? settings.facingMode === 'user' : state.mirrored;
  track.onended = onTrackEnded;

  el.video.srcObject = stream;
  el.video.muted = true;
  el.video.playsInline = true;
  el.video.classList.toggle('mirrored', state.mirrored);
  await waitForVideoMetadata(el.video);
  try {
    await el.video.play();
  } catch {
    // O atributo autoplay/playsinline normalmente resolve; a captura ainda
    // funciona assim que o navegador tiver um quadro disponível.
  }
  await refreshDevices();
}

function stopStream() {
  state.stopping = true;
  if (state.stream) {
    for (const track of state.stream.getTracks()) {
      track.onended = null;
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
  }
  state.stream = null;
  if (el.video.srcObject) {
    try {
      el.video.pause();
    } catch {
      /* ignore */
    }
    el.video.srcObject = null;
  }
  state.stopping = false;
}

function stopCamera() {
  interruptLoop();
  state.running = false;
  stopStream();
  hideCountdown();
  releaseWakeLock();
}

async function refreshDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  let devices;
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  state.devices = devices.filter((device) => device.kind === 'videoinput');
  const wrap = document.querySelector('.camera-select-wrap');
  if (!wrap) return;
  if (state.devices.length <= 1) {
    wrap.hidden = true;
    return;
  }
  wrap.hidden = false;
  el.cameraSelect.hidden = false;
  el.cameraSelect.replaceChildren();
  state.devices.forEach((device, index) => {
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label || `Câmera ${index + 1}`;
    if (device.deviceId === state.currentDeviceId) option.selected = true;
    el.cameraSelect.appendChild(option);
  });
}

async function createSession() {
  setStatus('Preparando sessão segura…');
  setSub('Validando o consentimento com a plataforma');
  const data = await requestJson(
    'POST',
    `/api/public/links/${encodeURIComponent(state.token)}/sessions`,
    { consentId: state.consentId },
  );
  if (!data?.sessionId || !data?.sessionSecret) {
    throw new CaptureError(
      'session_failed',
      0,
      'A sessão de captura não pôde ser iniciada. Recarregue a página e tente novamente.',
    );
  }
  state.session = data;
  state.consentId = null;
  state.maxPhotos = clamp(data.maxPhotos, 1, 10, state.maxPhotos);
  state.intervalSeconds = clamp(data.intervalSeconds, 1, 60, state.intervalSeconds);
  state.maxImageBytes = clamp(
    data.maxImageBytes,
    64 * 1024,
    MAX_SERVER_IMAGE_BYTES,
    state.maxImageBytes,
  );
  el.photoMax.textContent = String(state.maxPhotos);
  updateProgress();
}

function handleSessionCreationError(error) {
  if (isLinkUnavailable(error)) {
    showInvalid(error);
    return;
  }
  if (error?.code === 'consent_invalid' || error?.code === 'consent_changed') {
    state.consentId = null;
    showErrorScreen({
      title: 'Consentimento expirado',
      message: error.message,
      callout:
        'Por segurança, o consentimento tem validade curta. Recarregue a página, leia novamente e autorize a captura.',
      iconName: 'fingerprint',
      retryLabel: 'Recarregar página',
      onRetry: () => location.reload(),
    });
    return;
  }
  const retryAfter = Number(error?.details?.retryAfterSeconds);
  const waitHint =
    error?.code === 'rate_limited' && Number.isFinite(retryAfter) && retryAfter > 0
      ? ` Aguarde ${formatWait(retryAfter)} antes de tentar novamente.`
      : '';
  showErrorScreen({
    title: error?.code === 'rate_limited' ? 'Muitas tentativas' : 'Não foi possível iniciar a sessão',
    message: `${error.message}${waitHint}`,
    callout:
      'A câmera foi desligada e nenhuma fotografia foi enviada nesta tentativa. Você pode tentar novamente com segurança.',
    iconName: 'camera-off',
    retryLabel: 'Tentar novamente',
    onRetry: () => beginCameraFlow(),
  });
}

async function beginCameraFlow() {
  if (state.completed || state.completing) return;
  showScreen(el.screenCamera);
  hideUploadAlert();
  setStatus('Ativando câmera…');
  setSub('Autorize o acesso quando o navegador solicitar');
  updateProgress();

  try {
    await startCamera();
  } catch (error) {
    showCameraError(error);
    return;
  }

  requestWakeLock();

  if (!state.session) {
    try {
      await createSession();
    } catch (error) {
      stopCamera();
      handleSessionCreationError(error);
      return;
    }
  }

  setStatus('Captura automática ativa');
  setSub('Mantenha o dispositivo firme. A primeira foto começa em instantes.');
  startLoop();
}

/* ------------------------------------------------------------------ */
/* Captura e upload                                                   */
/* ------------------------------------------------------------------ */

function isLoopActive(token) {
  return (
    state.running &&
    !state.paused &&
    !state.suspended &&
    !state.completed &&
    !state.completing &&
    !state.pending &&
    token === state.loopToken
  );
}

function interruptLoop() {
  state.loopToken += 1;
  hideCountdown();
}

function startLoop() {
  if (!state.session || state.completed || state.completing || state.paused || state.suspended) return;
  if (state.pending) return;
  if (state.photos >= state.maxPhotos) {
    void completeSession('auto');
    return;
  }
  state.running = true;
  const token = ++state.loopToken;
  void runLoop(token);
}

async function waitForNextShot(token) {
  const first = state.photos === 0;
  const total = first ? 3 : Math.max(1, state.intervalSeconds);
  setStatus(first ? 'Preparando a primeira fotografia' : 'Captura automática ativa');

  for (let remaining = total; remaining > 3; remaining -= 1) {
    if (!isLoopActive(token)) return false;
    setSub(`Próxima fotografia em ${remaining} s`);
    await sleep(1000);
  }

  for (let seconds = 3; seconds >= 1; seconds -= 1) {
    if (!isLoopActive(token)) {
      hideCountdown();
      return false;
    }
    setSub(seconds === 3 ? 'Prepare-se…' : 'Mantenha o enquadramento');
    showCountdown(seconds);
    await sleep(1000);
  }
  hideCountdown();
  return isLoopActive(token);
}

async function runLoop(token) {
  try {
    while (isLoopActive(token)) {
      if (state.photos >= state.maxPhotos) {
        await completeSession('auto');
        return;
      }
      const ready = await waitForNextShot(token);
      if (!ready) return;
      await captureAndUpload(token);
    }
  } catch (error) {
    if (state.completed || state.completing) return;
    if (isSessionFatal(error)) {
      handleSessionFatal(error);
      return;
    }
    showCameraError(error);
  }
}

function showCountdown(value) {
  el.countdownNumber.textContent = String(value);
  el.countdown.hidden = false;
}

function hideCountdown() {
  el.countdown.hidden = true;
}

function triggerFlash() {
  el.flash.classList.remove('active');
  // Força o reinício da animação.
  void el.flash.offsetWidth;
  el.flash.classList.add('active');
}

function drawFrame() {
  const width = el.video.videoWidth;
  const height = el.video.videoHeight;
  if (!width || !height) {
    throw cameraError('camera_not_ready', 'A câmera ainda não está pronta. Aguarde um instante e tente novamente.', {
      title: 'Câmera inicializando',
      callout: 'Aguarde a pré-visualização aparecer antes de capturar.',
    });
  }

  const maxDimension = 1600;
  const scale = Math.min(1, maxDimension / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext('2d');
  if (!context) {
    throw cameraError('camera_failed', 'Não foi possível processar a imagem neste dispositivo.');
  }
  if (state.mirrored) {
    context.translate(canvas.width, 0);
    context.scale(-1, 1);
  }
  context.drawImage(el.video, 0, 0, canvas.width, canvas.height);
  return canvas;
}

function canvasToBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(cameraError('camera_failed', 'Não foi possível comprimir a fotografia.'));
      },
      'image/jpeg',
      quality,
    );
  });
}

async function captureBlob() {
  let canvas = drawFrame();
  const target = Math.min(state.maxImageBytes || 1_200_000, MAX_SERVER_IMAGE_BYTES);
  let quality = 0.82;
  let blob = await canvasToBlob(canvas, quality);
  let attempts = 0;

  while (blob.size > target && attempts < 8) {
    attempts += 1;
    if (quality > 0.56) {
      quality = Math.max(0.55, quality - 0.09);
    } else {
      const ratio = Math.max(0.4, Math.min(0.9, Math.sqrt(target / blob.size) * 0.92));
      const next = document.createElement('canvas');
      next.width = Math.max(480, Math.round(canvas.width * ratio));
      next.height = Math.max(360, Math.round(canvas.height * ratio));
      const context = next.getContext('2d');
      if (!context) break;
      context.drawImage(canvas, 0, 0, next.width, next.height);
      canvas = next;
      quality = 0.74;
    }
    blob = await canvasToBlob(canvas, quality);
  }

  if (blob.size > target) {
    // Última redução agressiva para garantir o limite do servidor.
    const ratio = Math.max(0.3, Math.min(0.8, Math.sqrt(target / blob.size) * 0.8));
    const next = document.createElement('canvas');
    next.width = Math.max(400, Math.round(canvas.width * ratio));
    next.height = Math.max(300, Math.round(canvas.height * ratio));
    const context = next.getContext('2d');
    if (context) {
      context.drawImage(canvas, 0, 0, next.width, next.height);
      blob = await canvasToBlob(next, 0.62);
    }
  }

  if (blob.size < 512) {
    throw cameraError('photo_invalid', 'A imagem gerada ficou inválida. Posicione a câmera e tente novamente.');
  }
  return blob;
}

async function sha256Blob(blob) {
  if (!globalThis.crypto?.subtle) return '';
  try {
    const buffer = await blob.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(digest))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return '';
  }
}

function updateProgress() {
  const total = Math.max(1, state.maxPhotos);
  const percent = Math.min(100, Math.round((state.photos / total) * 100));
  el.photoCount.textContent = String(state.photos);
  el.photoMax.textContent = String(total);
  el.progressBar.style.width = `${percent}%`;
  el.progressPercent.textContent = `${percent}%`;
  el.progressText.textContent = state.completing
    ? 'Finalizando sessão…'
    : `${state.photos} de ${total} fotografias`;
  el.thumbsHint.textContent =
    state.photos > 0 ? `${state.photos} enviada(s)` : 'As miniaturas aparecem aqui';
}

function addThumb(pending) {
  const empty = el.thumbs.querySelector('.thumbs-empty');
  if (empty) empty.remove();

  const wrapper = document.createElement('div');
  wrapper.className = 'thumb';
  wrapper.dataset.sequence = String(pending.sequence);

  const image = document.createElement('img');
  image.alt = `Fotografia ${pending.sequence}`;
  const url = URL.createObjectURL(pending.blob);
  state.thumbUrls.push(url);
  image.src = url;

  const sequence = document.createElement('span');
  sequence.className = 'thumb-seq';
  sequence.textContent = String(pending.sequence);

  const status = document.createElement('span');
  status.className = 'thumb-state';
  status.innerHTML = '<span class="spinner sm"></span>';

  wrapper.append(image, sequence, status);
  el.thumbs.appendChild(wrapper);
  state.thumbs.set(pending.sequence, { wrapper, status });
  el.frameHint.classList.add('hide');
  return wrapper;
}

function markThumb(sequence, mode) {
  const entry = state.thumbs.get(sequence);
  if (!entry) return;
  entry.wrapper.classList.remove('success', 'error');
  entry.wrapper.classList.add(mode);
  if (mode === 'success') {
    entry.status.innerHTML = icon('check', 16);
  } else if (mode === 'error') {
    entry.status.innerHTML = icon('alert-triangle', 16);
  } else {
    entry.status.innerHTML = '<span class="spinner sm"></span>';
  }
}

async function postPhoto(pending) {
  const headers = {
    Authorization: `Bearer ${state.session.sessionSecret}`,
    'Content-Type': 'image/jpeg',
    'X-Photo-Sequence': String(pending.sequence),
    'X-Captured-At': String(pending.capturedAt),
  };
  if (pending.sha256) headers['X-Content-SHA256'] = pending.sha256;

  let response;
  try {
    response = await fetch(
      `/api/public/sessions/${encodeURIComponent(state.session.sessionId)}/photos`,
      {
        method: 'POST',
        headers,
        body: pending.blob,
        credentials: 'same-origin',
        cache: 'no-store',
      },
    );
  } catch {
    throw new CaptureError(
      'network_error',
      0,
      'A fotografia não pôde ser enviada. Verifique sua conexão.',
    );
  }

  const contentType = response.headers.get('Content-Type') || '';
  let data = null;
  if (contentType.includes('application/json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    throw new CaptureError(
      data?.error?.code || 'upload_failed',
      response.status,
      data?.error?.message || `O envio falhou (erro ${response.status}).`,
      data?.error?.details || null,
    );
  }
  return data;
}

async function postPhotoWithRetry(pending) {
  let lastError = null;
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt += 1) {
    try {
      return await postPhoto(pending);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === UPLOAD_ATTEMPTS) break;
      const retryAfter = Number(error?.details?.retryAfterSeconds);
      if (Number.isFinite(retryAfter) && retryAfter > 6) break;
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.max(700, retryAfter * 1000)
        : 700 * attempt;
      setStatus(`Reenviando fotografia (${attempt + 1}/${UPLOAD_ATTEMPTS})…`);
      setSub('A conexão oscilou. Tentando novamente com segurança');
      await sleep(waitMs);
    }
  }
  throw lastError;
}

function showUploadFailure(error) {
  let message = error?.message || 'Verifique sua conexão e tente novamente.';
  const retryAfter = Number(error?.details?.retryAfterSeconds);
  if (error?.code === 'rate_limited' && Number.isFinite(retryAfter) && retryAfter > 0) {
    message = `Muitos envios em sequência. Aguarde ${formatWait(retryAfter)} e tente novamente.`;
  }
  el.uploadAlertMessage.textContent = message;
  el.uploadAlert.hidden = false;
  setStatus('Envio pausado');
  setSub('Resolva o envio da fotografia para continuar');
}

function hideUploadAlert() {
  el.uploadAlert.hidden = true;
  el.uploadAlertMessage.textContent = '';
}

async function uploadPending() {
  const pending = state.pending;
  if (!pending) return true;
  hideUploadAlert();
  setStatus('Enviando fotografia…');
  setSub(`Fotografia ${pending.sequence} de ${state.maxPhotos} • conexão segura`);

  try {
    const data = await postPhotoWithRetry(pending);
    markThumb(pending.sequence, 'success');
    const received = Number(data?.photosReceived);
    state.photos = Number.isFinite(received) && received > 0
      ? Math.max(state.photos + 1, received)
      : state.photos + 1;
    state.pending = null;
    updateProgress();
    if (state.photos >= state.maxPhotos) {
      setStatus('Todas as fotografias enviadas');
      setSub('Finalizando a sessão com segurança');
    } else {
      setStatus('Fotografia enviada');
      setSub('A próxima captura será automática');
    }
    return true;
  } catch (error) {
    if (isSessionFatal(error)) {
      handleSessionFatal(error);
      return false;
    }
    if (error?.code === 'session_full') {
      markThumb(pending.sequence, 'error');
      state.photos = Math.max(state.photos, state.maxPhotos);
      state.pending = null;
      updateProgress();
      await completeSession('auto');
      return false;
    }
    markThumb(pending.sequence, 'error');
    showUploadFailure(error);
    return false;
  }
}

async function captureAndUpload(token) {
  const sequence = state.photos + 1;
  setStatus('Capturando fotografia…');
  setSub('Mantenha o dispositivo firme');

  const blob = await captureBlob();
  if (!isLoopActive(token)) return;

  triggerFlash();
  const sha256 = await sha256Blob(blob);
  if (!isLoopActive(token)) return;

  const pending = { sequence, blob, sha256, capturedAt: Date.now() };
  addThumb(pending);
  state.pending = pending;

  const success = await uploadPending();
  if (!success) return;

  if (state.photos < state.maxPhotos) {
    setStatus('Captura automática ativa');
    setSub('Mantenha o enquadramento');
  }
}

/* ------------------------------------------------------------------ */
/* Encerramento                                                       */
/* ------------------------------------------------------------------ */

async function completeSession(source) {
  if (!state.session || state.completing || state.completed) return;
  state.completing = true;
  state.running = false;
  interruptLoop();
  hideStopDialog();
  hideUploadAlert();
  updateProgress();
  setStatus('Finalizando sessão…');
  setSub('Confirmando o recebimento das fotografias');

  try {
    const result = await requestJson(
      'POST',
      `/api/public/sessions/${encodeURIComponent(state.session.sessionId)}/complete`,
      {},
      { Authorization: `Bearer ${state.session.sessionSecret}` },
    );
    finishSuccess(result || {});
  } catch (error) {
    if (isSessionFatal(error)) {
      if (state.photos > 0) {
        finishSuccess({
          photosReceived: state.photos,
          retentionDays: state.retentionDays,
          warning: true,
        });
      } else {
        state.completing = false;
        updateProgress();
        handleSessionFatal(error);
        return;
      }
    } else if (state.photos > 0) {
      finishSuccess({
        photosReceived: state.photos,
        retentionDays: state.retentionDays,
        warning: true,
      });
    } else {
      state.completing = false;
      updateProgress();
      showErrorScreen({
        title: 'Não foi possível encerrar a sessão',
        message:
          error instanceof CaptureError
            ? error.message
            : 'A conexão falhou ao encerrar a sessão. Tente novamente.',
        callout:
          'Nenhuma fotografia foi enviada. A sessão expira automaticamente em pouco tempo, mas você pode tentar encerrar novamente.',
        iconName: 'wifi-off',
        retryLabel: 'Tentar novamente',
        onRetry: () => completeSession(source || 'retry'),
      });
      stopCamera();
      return;
    }
  }

  state.completing = false;
  stopCamera();
  releaseWakeLock();
}

function finishSuccess(result) {
  state.completed = true;
  state.completing = false;
  state.running = false;
  state.pending = null;
  interruptLoop();
  hideStopDialog();
  hideUploadAlert();
  stopCamera();
  releaseWakeLock();

  const count = Number(result?.photosReceived ?? state.photos) || 0;
  const days = result?.retentionDays ?? state.retentionDays;
  el.successCount.textContent = String(count);
  el.successRetention.textContent = formatRetention(days);

  if (count === 0) {
    el.successTitle.textContent = 'Sessão encerrada';
    el.successMessage.textContent =
      'Nenhuma fotografia foi enviada. A sessão foi encerrada com segurança.';
    el.successPrivacy.textContent =
      'Você pode fechar esta página. Nenhuma imagem permanece armazenada desta captura.';
  } else if (result?.warning) {
    el.successTitle.textContent = 'Fotografias enviadas!';
    el.successMessage.textContent =
      'As fotografias foram recebidas com segurança. Não foi possível confirmar o encerramento da sessão agora, mas o responsável já pode acessar as imagens enviadas.';
    el.successPrivacy.textContent =
      'Você pode fechar esta página. O acesso às fotografias é restrito ao responsável e a administradores autorizados.';
  } else {
    el.successTitle.textContent = 'Fotografias enviadas!';
    el.successMessage.textContent = state.linkData?.link?.ownerName
      ? `As fotografias foram recebidas com segurança por ${state.linkData.link.ownerName}.`
      : 'As fotografias foram recebidas com segurança pelo responsável.';
    el.successPrivacy.textContent =
      'Você pode fechar esta página. O acesso às fotografias é restrito ao responsável e a administradores autorizados.';
  }

  updateProgress();
  showScreen(el.screenSuccess);
}

/* ------------------------------------------------------------------ */
/* Diálogo de encerramento                                            */
/* ------------------------------------------------------------------ */

function openStopDialog() {
  if (state.completing || state.completed) return;
  if (state.pending) {
    setStatus('Enviando a última fotografia…');
    setSub('Aguarde o envio terminar para encerrar a sessão');
    return;
  }
  if (!state.session) {
    // Antes da sessão existir, encerrar apenas libera a câmera e volta ao consentimento.
    stopCamera();
    hideUploadAlert();
    showScreen(el.screenConsent);
    el.consentCheckbox.checked = false;
    syncStartButton();
    setStartLabel('Aceitar e ativar a câmera');
    return;
  }
  if (state.running) {
    state.paused = true;
    interruptLoop();
    setStatus('Captura pausada');
    setSub('Você pode continuar ou encerrar a sessão');
  }
  el.stopDialog.hidden = false;
  el.stopCancelButton.focus();
}

function hideStopDialog() {
  el.stopDialog.hidden = true;
}

function cancelStopDialog() {
  hideStopDialog();
  if (state.completed || state.completing || !state.session) return;
  state.paused = false;
  setStatus('Captura automática ativa');
  setSub('Mantenha o enquadramento');
  if (document.visibilityState === 'visible') startLoop();
}

async function confirmStopDialog() {
  hideStopDialog();
  if (!state.session) return;
  state.paused = false;
  await completeSession('manual');
}

/* ------------------------------------------------------------------ */
/* Wake Lock                                                          */
/* ------------------------------------------------------------------ */

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    state.wakeLock = await navigator.wakeLock.request('screen');
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    try {
      state.wakeLock.release();
    } catch {
      /* ignore */
    }
    state.wakeLock = null;
  }
}

/* ------------------------------------------------------------------ */
/* Eventos                                                            */
/* ------------------------------------------------------------------ */

function bindEvents() {
  el.consentCheckbox.addEventListener('change', () => {
    hideConsentError();
    syncStartButton();
  });

  el.startButton.addEventListener('click', () => {
    void onStartClick();
  });

  el.errorRetryButton.addEventListener('click', async () => {
    const action = state.retryAction;
    if (!action) return;
    el.errorRetryButton.disabled = true;
    try {
      await action();
    } finally {
      el.errorRetryButton.disabled = false;
    }
  });

  el.retryUploadButton.addEventListener('click', async () => {
    if (!state.pending) {
      hideUploadAlert();
      if (!state.completed && !state.completing) startLoop();
      return;
    }
    el.retryUploadButton.disabled = true;
    el.finishAnywayButton.disabled = true;
    try {
      const success = await uploadPending();
      if (success) {
        hideUploadAlert();
        if (!state.completed && !state.completing) startLoop();
      }
    } finally {
      el.retryUploadButton.disabled = false;
      el.finishAnywayButton.disabled = false;
    }
  });

  el.finishAnywayButton.addEventListener('click', () => {
    hideUploadAlert();
    void completeSession('partial');
  });

  el.stopButton.addEventListener('click', openStopDialog);
  el.stopCancelButton.addEventListener('click', cancelStopDialog);
  el.stopConfirmButton.addEventListener('click', () => {
    void confirmStopDialog();
  });
  el.stopDialog.addEventListener('click', (event) => {
    if (event.target === el.stopDialog) cancelStopDialog();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !el.stopDialog.hidden) {
      event.preventDefault();
      cancelStopDialog();
    }
  });

  el.cameraSelect.addEventListener('change', async () => {
    const deviceId = el.cameraSelect.value;
    if (!deviceId) return;
    const wasRunning = state.running && !state.paused && !state.suspended;
    interruptLoop();
    state.running = false;
    el.cameraSelect.disabled = true;
    setStatus('Trocando de câmera…');
    setSub('Aguarde enquanto reabrimos o vídeo');
    try {
      await startCamera(deviceId);
      if (wasRunning && state.session && !state.completed) startLoop();
      else {
        setStatus('Câmera pronta');
        setSub('Mantenha o enquadramento');
      }
    } catch (error) {
      showCameraError(error);
    } finally {
      el.cameraSelect.disabled = false;
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (state.running) {
        state.suspended = true;
        interruptLoop();
        setStatus('Captura pausada');
        setSub('A captura continua quando você voltar a esta página');
      }
      return;
    }

    if (state.suspended) {
      state.suspended = false;
      requestWakeLock();
      if (state.session && !state.completed && !state.completing && !state.paused && el.stopDialog.hidden) {
        setStatus('Captura automática ativa');
        setSub('Retomando a captura');
        startLoop();
      }
    }
  });

  window.addEventListener('pagehide', (event) => {
    stopCamera();
    releaseWakeLock();
    if (!event.persisted) {
      for (const url of state.thumbUrls) URL.revokeObjectURL(url);
      state.thumbUrls = [];
    }
  });

  window.addEventListener('pageshow', (event) => {
    if (event.persisted && state.session && !state.completed && !state.completing) {
      state.suspended = false;
      showCameraError(
        cameraError('camera_ended', 'A câmera foi desligada enquanto a página estava em segundo plano.', {
          title: 'Retome a câmera',
          callout:
            'Por segurança, o navegador desliga a câmera quando a página fica inativa. Toque em tentar novamente para continuar de onde parou.',
        }),
      );
    }
  });

  window.addEventListener('beforeunload', (event) => {
    if (state.pending && !state.completed) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
}

function setupStaticContent() {
  if (el.footerYear) el.footerYear.textContent = String(new Date().getFullYear());
  el.thumbs.innerHTML = '';
  const empty = document.createElement('div');
  empty.className = 'thumbs-empty';
  empty.innerHTML = icon('images', 17);
  el.thumbs.appendChild(empty);
  updateProgress();
}

function init() {
  hydrateIcons();
  setupStaticContent();
  bindEvents();

  const parts = location.pathname.split('/').filter(Boolean);
  const token = parts[0] === 'c' && parts[1] ? decodeURIComponent(parts[1]) : '';
  if (!TOKEN_RE.test(token)) {
    showInvalid(
      new CaptureError(
        'link_not_found',
        404,
        'Endereço incompleto. Confira o link recebido ou solicite um novo ao responsável.',
      ),
    );
    return;
  }
  state.token = token;
  void loadLink();
}

init();
