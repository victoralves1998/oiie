import { ApiError } from './http';

// Remove caracteres de controle (exceto quebra de linha quando permitido) e normaliza espaços.
export function cleanText(value: string, allowNewlines = false): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9) {
      out += ' ';
    } else if (code === 10 || code === 13) {
      if (allowNewlines) out += '\n';
    } else if (code >= 32 && code !== 127) {
      out += ch;
    }
  }
  out = out.replace(/[ \t]{2,}/g, ' ');
  if (allowNewlines) {
    out = out
      .split('\n')
      .map((line) => line.trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n');
  }
  return out.trim();
}

export function requireString(
  input: Record<string, unknown>,
  field: string,
  opts: { min?: number; max: number; label: string; allowNewlines?: boolean },
): string {
  const raw = input[field];
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'validation_error', `${opts.label} é obrigatório.`, { field });
  }
  const value = cleanText(raw, opts.allowNewlines === true);
  const min = opts.min ?? 1;
  if (value.length < min) {
    throw new ApiError(400, 'validation_error', `${opts.label} deve ter ao menos ${min} caractere(s).`, { field });
  }
  if (value.length > opts.max) {
    throw new ApiError(400, 'validation_error', `${opts.label} deve ter no máximo ${opts.max} caracteres.`, { field });
  }
  return value;
}

export function optionalString(
  input: Record<string, unknown>,
  field: string,
  opts: { max: number; label: string; allowNewlines?: boolean },
): string {
  const raw = input[field];
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    throw new ApiError(400, 'validation_error', `${opts.label} deve ser texto.`, { field });
  }
  const value = cleanText(raw, opts.allowNewlines === true);
  if (value.length > opts.max) {
    throw new ApiError(400, 'validation_error', `${opts.label} deve ter no máximo ${opts.max} caracteres.`, { field });
  }
  return value;
}

export function requireInt(
  input: Record<string, unknown>,
  field: string,
  opts: { min: number; max: number; label: string },
): number {
  const raw = input[field];
  if (typeof raw !== 'number' || !Number.isInteger(raw)) {
    throw new ApiError(400, 'validation_error', `${opts.label} deve ser um número inteiro.`, { field });
  }
  if (raw < opts.min || raw > opts.max) {
    throw new ApiError(400, 'validation_error', `${opts.label} deve estar entre ${opts.min} e ${opts.max}.`, { field });
  }
  return raw;
}

export function optionalInt(
  input: Record<string, unknown>,
  field: string,
  fallback: number,
  opts: { min: number; max: number; label: string },
): number {
  if (input[field] === undefined || input[field] === null) return fallback;
  return requireInt(input, field, opts);
}

export function requireTrue(input: Record<string, unknown>, field: string, message: string): void {
  if (input[field] !== true) {
    throw new ApiError(400, 'validation_error', message, { field });
  }
}

const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]+\.[^\s@<>]{2,}$/;

export function optionalEmail(input: Record<string, unknown>, field: string, label: string, max = 120): string {
  const value = optionalString(input, field, { max, label });
  if (!value) return '';
  if (!EMAIL_RE.test(value)) {
    throw new ApiError(400, 'validation_error', `${label} inválido.`, { field });
  }
  return value;
}

export function parseQueryInt(value: string | null, fallback: number, min: number, max: number): number {
  if (value === null) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

const ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

export function isValidId(value: string | undefined | null): value is string {
  return typeof value === 'string' && ID_RE.test(value);
}

export function assertId(value: string | undefined | null, label = 'Identificador'): string {
  if (!isValidId(value)) {
    throw new ApiError(400, 'invalid_id', `${label} inválido.`);
  }
  return value;
}
