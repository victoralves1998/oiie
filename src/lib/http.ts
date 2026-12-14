export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const securityHeaders = (opts: {
  html?: boolean;
  camera?: boolean;
  https?: boolean;
} = {}): Record<string, string> => {
  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': opts.camera
      ? 'camera=(self), microphone=(), geolocation=(), payment=()'
      : 'camera=(), microphone=(), geolocation=(), payment=()',
  };

  if (opts.html) {
    headers['Content-Security-Policy'] = [
      "default-src 'self'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "object-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' blob: data:",
      "media-src 'self' blob:",
      "connect-src 'self'",
      "font-src 'self'",
      "manifest-src 'self'",
      "worker-src 'none'",
    ].join('; ');
  }

  if (opts.https) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }

  return headers;
};

export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) merged.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

export function apiErrorResponse(error: ApiError): Response {
  return json(
    {
      error: {
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    },
    error.status,
  );
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) return apiErrorResponse(error);
  console.error('[photolink] unhandled error:', error instanceof Error ? error.message : 'unknown');
  return json(
    {
      error: {
        code: 'internal_error',
        message: 'Ocorreu um erro interno. Tente novamente em instantes.',
      },
    },
    500,
  );
}

export function methodNotAllowed(): ApiError {
  return new ApiError(405, 'method_not_allowed', 'Método não permitido para este recurso.');
}

export async function readJsonBody(req: Request, maxBytes = 32 * 1024): Promise<Record<string, unknown>> {
  const contentType = req.headers.get('Content-Type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    throw new ApiError(415, 'unsupported_media_type', 'Envie o corpo como application/json.');
  }
  const length = Number(req.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(length) && length > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'Corpo da requisição muito grande.');
  }
  const text = await req.text();
  if (text.length > maxBytes) {
    throw new ApiError(413, 'payload_too_large', 'Corpo da requisição muito grande.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'invalid_json', 'JSON inválido.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ApiError(400, 'invalid_body', 'O corpo da requisição deve ser um objeto JSON.');
  }
  return parsed as Record<string, unknown>;
}

export function assertSameOrigin(req: Request, url: URL): void {
  const origin = req.headers.get('Origin');
  if (!origin) return;
  if (origin === 'null') {
    throw new ApiError(403, 'origin_rejected', 'Origem da requisição não permitida.');
  }
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    throw new ApiError(403, 'origin_rejected', 'Origem da requisição não permitida.');
  }
  if (originHost !== url.host) {
    throw new ApiError(403, 'origin_rejected', 'Origem da requisição não permitida.');
  }
}
