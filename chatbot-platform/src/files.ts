import crypto from 'node:crypto';

/** Detecta el tipo real por la firma del archivo (no confiar en la extensión ni en lo que declare quien lo envía). */
export function sniffMime(b: Buffer): string {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length > 12 && b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  if (b.length > 5 && b.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  return 'application/octet-stream';
}

/**
 * Tipo de una nota de voz por sus bytes. Lo que declara la red no siempre sirve: Instagram y Messenger las entregan como
 * video/mp4 y otras sin tipo, y así no se transcribían. Si no se reconoce, queda el declarado (sin parámetros).
 */
export function audioMime(b: Buffer, declared: string): string {
  const ascii = (from: number, to: number) => b.subarray(from, to).toString('latin1');
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(4, 8) === 'ftyp') return 'audio/mp4';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return 'audio/wav';
  if (ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  // AAC (ADTS) y MP3 empiezan igual; los dos bits de «capa» en cero son de AAC.
  if (b.length > 1 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (b.length > 1 && b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return declared.split(';')[0].trim();
}

/**
 * Una foto con cabecera válida pero cortada (subida interrumpida) no es una foto completa.
 * PNG termina en el bloque IEND, JPEG tiene el marcador de fin FFD9 y WEBP declara su tamaño en la cabecera.
 */
export function completeImage(b: Buffer, mime: string): boolean {
  if (mime === 'image/png') return b.length > 20 && b.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'));
  if (mime === 'image/jpeg') return b.lastIndexOf(Buffer.from([0xff, 0xd9])) > 2;
  if (mime === 'image/webp') return b.length >= 12 && b.readUInt32LE(4) === b.length - 8;
  return false;
}

/** Un PDF completo termina con su marca %%EOF (suele estar en los últimos bytes). Otros formatos no se pueden comprobar. */
export function completeFile(b: Buffer, mime: string): boolean {
  if (mime.startsWith('image/')) return completeImage(b, mime);
  if (mime === 'application/pdf') return b.subarray(Math.max(0, b.length - 1024)).includes('%%EOF');
  return true;
}

export function sha256Hex(b: Buffer): string {
  return crypto.createHash('sha256').update(b).digest('hex');
}
