let csrfToken = sessionStorage.getItem('photolink_csrf') || '';

export class ApiError extends Error {
  constructor(message, status = 0, code = 'network_error', details = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function setCsrfToken(value) {
  csrfToken = value || '';
  if (csrfToken) sessionStorage.setItem('photolink_csrf', csrfToken);
  else sessionStorage.removeItem('photolink_csrf');
}

export function getCsrfToken() {
  return csrfToken;
}

/**
 * Cliente da API administrativa/pública. Sempre same-origin e com cookies.
 */
export async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { Accept: 'application/json', ...(options.headers || {}) };
  let body = options.body;

  if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  if (method !== 'GET' && method !== 'HEAD' && !path.endsWith('/login') && !path.startsWith('/api/public/')) {
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
  }

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      body,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('Não foi possível conectar. Verifique sua internet e tente novamente.', 0, 'network_error');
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
    const message = data?.error?.message || `Erro ${response.status}. Tente novamente.`;
    const error = new ApiError(message, response.status, data?.error?.code || 'request_failed', data?.error?.details || null);
    if (response.status === 401 && !path.endsWith('/login')) {
      setCsrfToken('');
      if (!location.pathname.startsWith('/admin')) location.assign('/');
      else location.assign('/?expired=1');
    }
    throw error;
  }

  return data;
}

function filenameFromDisposition(header, fallback) {
  if (!header) return fallback;
  const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1]);
    } catch {
      /* ignore */
    }
  }
  const plain = header.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : fallback;
}

export async function downloadFile(path, fallbackName) {
  let response;
  try {
    response = await fetch(path, { credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError('Não foi possível conectar para baixar o arquivo.', 0, 'network_error');
  }
  if (!response.ok) {
    let message = `Não foi possível baixar o arquivo (erro ${response.status}).`;
    let code = 'download_failed';
    const type = response.headers.get('Content-Type') || '';
    if (type.includes('application/json')) {
      try {
        const data = await response.json();
        message = data?.error?.message || message;
        code = data?.error?.code || code;
      } catch {
        /* ignore */
      }
    }
    if (response.status === 401) {
      location.assign('/');
    }
    throw new ApiError(message, response.status, code);
  }
  const blob = await response.blob();
  const filename = filenameFromDisposition(response.headers.get('Content-Disposition'), fallbackName);
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
}
