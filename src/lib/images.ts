/** Validação de imagens JPEG no servidor (sem confiar em headers do cliente). */

export function isJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  // SOI (FF D8) + marcador inicial (FF)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return false;
  // EOI (FF D9) deve estar no final (toleramos até 2 bytes de padding)
  const n = bytes.length;
  if (n >= 4 && bytes[n - 2] === 0xff && bytes[n - 1] === 0xd9) return true;
  if (n >= 5 && bytes[n - 3] === 0xff && bytes[n - 2] === 0xd9) return true;
  return false;
}

/**
 * Lê largura/altura de um JPEG percorrendo os marcadores SOF.
 * Retorna null se não conseguir interpretar com segurança.
 */
export function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (!isJpeg(bytes)) return null;
  let offset = 2;
  const length = bytes.length;
  while (offset + 4 <= length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = bytes[offset + 1] as number;
    while (marker === 0xff && offset + 2 < length) {
      offset += 1;
      marker = bytes[offset + 1] as number;
    }
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > length) break;
    const segmentLength = ((bytes[offset] as number) << 8) | (bytes[offset + 1] as number);
    if (segmentLength < 2 || offset + segmentLength > length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof) {
      if (segmentLength < 7) return null;
      const height = ((bytes[offset + 3] as number) << 8) | (bytes[offset + 4] as number);
      const width = ((bytes[offset + 5] as number) << 8) | (bytes[offset + 6] as number);
      if (width <= 0 || height <= 0 || width > 20_000 || height > 20_000) return null;
      return { width, height };
    }
    if (marker === 0xda) break; // início dos dados da imagem
    offset += segmentLength;
  }
  return null;
}

export function sanitizeFilename(value: string, fallback = 'foto'): string {
  const cleaned = value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 60);
  return cleaned || fallback;
}
