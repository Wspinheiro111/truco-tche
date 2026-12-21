import jpeg from 'jpeg-js';

/**
 * Foto de perfil: o servidor NUNCA guarda os bytes que o cliente mandou. Ele decodifica a imagem de verdade,
 * recorta o quadrado central, reduz para 256 × 256 e grava um JPEG novo. Isso rejeita arquivo truncado ou
 * adulterado, limita as dimensões (antes de alocar memória) e elimina EXIF e qualquer outro metadado, porque o
 * JPEG gerado aqui só contém pixels.
 */
export const AVATAR_SIZE = 256;
/** Tamanho máximo do arquivo recebido (já em bytes, depois do base64). */
export const AVATAR_MAX_INPUT_BYTES = 400 * 1024;
/** Tamanho máximo do JPEG gravado. */
export const AVATAR_MAX_OUTPUT_BYTES = 200 * 1024;
/** Lado máximo aceito na entrada: o app já reduz para 256, 1.600 cobre fotos de câmera sem reduzir. */
export const AVATAR_MAX_SIDE = 1600;
const AVATAR_MAX_PIXELS = 2_500_000;

export class AvatarImageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AvatarImageError';
  }
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** Lê o tamanho declarado no cabeçalho (marcador SOFn) sem decodificar os pixels. */
function jpegHeaderSize(buffer: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) { offset++; continue; }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { offset += 2; continue; }
    const length = buffer.readUInt16BE(offset + 2);
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) };
    if (marker === 0xda) return null; // começou a imagem sem declarar o tamanho
    offset += 2 + length;
  }
  return null;
}

/** Recorte quadrado central + redução por média de área (sem serrilhado) para AVATAR_SIZE. */
function squareResize(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const side = Math.min(width, height);
  const x0 = Math.floor((width - side) / 2);
  const y0 = Math.floor((height - side) / 2);
  const out = new Uint8Array(AVATAR_SIZE * AVATAR_SIZE * 4);
  const scale = side / AVATAR_SIZE;
  for (let y = 0; y < AVATAR_SIZE; y++) {
    const sy0 = y0 + Math.floor(y * scale);
    const sy1 = Math.max(sy0 + 1, y0 + Math.floor((y + 1) * scale));
    for (let x = 0; x < AVATAR_SIZE; x++) {
      const sx0 = x0 + Math.floor(x * scale);
      const sx1 = Math.max(sx0 + 1, x0 + Math.floor((x + 1) * scale));
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = sy0; sy < sy1 && sy < height; sy++) {
        for (let sx = sx0; sx < sx1 && sx < width; sx++) {
          const i = (sy * width + sx) * 4;
          r += rgba[i]; g += rgba[i + 1]; b += rgba[i + 2]; n++;
        }
      }
      const o = (y * AVATAR_SIZE + x) * 4;
      out[o] = Math.round(r / n); out[o + 1] = Math.round(g / n); out[o + 2] = Math.round(b / n); out[o + 3] = 255;
    }
  }
  return out;
}

/** Valida o base64 recebido e devolve o JPEG 256 × 256 limpo, ou lança AvatarImageError. */
export function processAvatarUpload(imageBase64: string): Buffer {
  if (imageBase64.length > Math.ceil(AVATAR_MAX_INPUT_BYTES * 4 / 3) + 4 || !BASE64.test(imageBase64) || imageBase64.length % 4 !== 0) {
    throw new AvatarImageError('Não foi possível ler a foto. Escolha outra imagem.');
  }
  const input = Buffer.from(imageBase64, 'base64');
  if (input.length > AVATAR_MAX_INPUT_BYTES) throw new AvatarImageError('A foto ficou grande demais. Escolha outra.');
  if (input.length < 4 || input[0] !== 0xff || input[1] !== 0xd8 || input[2] !== 0xff) {
    throw new AvatarImageError('Não foi possível ler a foto. Escolha uma imagem JPG, PNG ou WebP.');
  }
  const declared = jpegHeaderSize(input);
  if (!declared || declared.width < 16 || declared.height < 16 || declared.width > AVATAR_MAX_SIDE || declared.height > AVATAR_MAX_SIDE
    || declared.width * declared.height > AVATAR_MAX_PIXELS) {
    throw new AvatarImageError('A foto tem dimensões que não aceitamos. Use uma imagem de até 1.600 pixels de lado.');
  }
  let decoded: { width: number; height: number; data: Uint8Array };
  try {
    decoded = jpeg.decode(input, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 3, maxMemoryUsageInMB: 64, tolerantDecoding: false });
  } catch {
    throw new AvatarImageError('Não foi possível ler a foto. Ela parece estar corrompida.');
  }
  if (decoded.width !== declared.width || decoded.height !== declared.height) {
    throw new AvatarImageError('Não foi possível ler a foto. Ela parece estar corrompida.');
  }
  const pixels = squareResize(decoded.data, decoded.width, decoded.height);
  const output = jpeg.encode({ data: pixels, width: AVATAR_SIZE, height: AVATAR_SIZE }, 85).data;
  if (output.length > AVATAR_MAX_OUTPUT_BYTES) throw new AvatarImageError('A foto ficou grande demais. Escolha outra.');
  return Buffer.from(output);
}
