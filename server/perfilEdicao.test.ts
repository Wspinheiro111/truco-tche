import jpeg from 'jpeg-js';
import { describe, expect, it } from 'vitest';
import { classifyStorageKey } from './_core/storageProxy';
import { AVATAR_SIZE, AvatarImageError, processAvatarUpload } from './avatarImage';
import { BRAZIL_UFS, avatarUrlOf, normalizeBrazilPhone } from './localAuth';

/** JPEG de verdade, com um degradê, nas dimensões pedidas. */
export function makeJpeg(width: number, height: number, quality = 90): Buffer {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      data[i] = (x * 255) / width; data[i + 1] = (y * 255) / height; data[i + 2] = 120; data[i + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data, width, height }, quality).data);
}

/** Insere um segmento APP1 (EXIF) logo depois do SOI. */
export function withExif(buffer: Buffer, text = 'Exif\0\0GPS-LAT-30.03-LON-51.23-CAMERA-X'): Buffer {
  const payload = Buffer.from(text, 'latin1');
  const segment = Buffer.concat([Buffer.from([0xff, 0xe1, (payload.length + 2) >> 8, (payload.length + 2) & 0xff]), payload]);
  return Buffer.concat([buffer.subarray(0, 2), segment, buffer.subarray(2)]);
}

describe('foto de perfil: imagem processada no servidor', () => {
  it('decodifica, recorta o quadrado, reduz para 256x256 e recodifica', () => {
    const out = processAvatarUpload(makeJpeg(800, 600).toString('base64'));
    const decoded = jpeg.decode(out, { useTArray: true });
    expect([decoded.width, decoded.height]).toEqual([AVATAR_SIZE, AVATAR_SIZE]);
    expect(out.length).toBeLessThan(200 * 1024);
    expect(out[0]).toBe(0xff);
    expect(out[1]).toBe(0xd8);
  });

  it('remove EXIF e qualquer metadado: o arquivo gravado nunca contém o que veio no original', () => {
    const original = withExif(makeJpeg(400, 400));
    expect(original.includes(Buffer.from('GPS-LAT'))).toBe(true);
    const out = processAvatarUpload(original.toString('base64'));
    expect(out.includes(Buffer.from('GPS-LAT'))).toBe(false);
    expect(out.includes(Buffer.from('Exif'))).toBe(false);
  });

  it('o recorte é o do centro (não deforma a foto)', () => {
    // faixa vermelha à esquerda e à direita, centro azul: o quadrado central é todo azul
    const w = 600, h = 300;
    const data = Buffer.alloc(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const center = x >= 150 && x < 450;
      data[i] = center ? 0 : 255; data[i + 1] = 0; data[i + 2] = center ? 255 : 0; data[i + 3] = 255;
    }
    const out = jpeg.decode(processAvatarUpload(Buffer.from(jpeg.encode({ data, width: w, height: h }, 95).data).toString('base64')), { useTArray: true });
    const mid = ((AVATAR_SIZE / 2) * AVATAR_SIZE + 4) * 4; // perto da borda esquerda do quadrado
    expect(out.data[mid + 2]).toBeGreaterThan(200); // azul
    expect(out.data[mid]).toBeLessThan(60); // sem vermelho
  });

  const recusa = (base64: string) => {
    try { processAvatarUpload(base64); } catch (error) { return error; }
    return null;
  };

  it('recusa o que não é JPEG decodificável', () => {
    const good = makeJpeg(300, 300);
    const cases: Record<string, string> = {
      'SVG com script': Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'.repeat(4)).toString('base64'),
      'PNG': Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200)]).toString('base64'),
      'JPEG truncado': good.subarray(0, Math.floor(good.length / 2)).toString('base64'),
      'só os marcadores de início e fim (o "JPEG" falso da rodada 1)': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]).toString('base64'),
      'JPEG com o meio corrompido': Buffer.concat([good.subarray(0, 300), Buffer.alloc(400, 0x55), good.subarray(700)]).toString('base64'),
      'base64 inválido': '!!!' + good.toString('base64'),
      'base64 sem preenchimento': good.toString('base64').replace(/=+$/, '') + 'A',
      'vazio': '',
    };
    for (const [name, base64] of Object.entries(cases)) {
      const error = recusa(base64);
      expect(error, name).toBeInstanceOf(AvatarImageError);
    }
  });

  it('recusa dimensões grandes ANTES de alocar memória (cabeçalho declara 20000 x 20000)', () => {
    const big = Buffer.from(makeJpeg(64, 64));
    // SOF0 está na imagem: troca altura e largura declaradas
    const sof = big.indexOf(Buffer.from([0xff, 0xc0]));
    big.writeUInt16BE(20000, sof + 5);
    big.writeUInt16BE(20000, sof + 7);
    expect(recusa(big.toString('base64'))).toBeInstanceOf(AvatarImageError);
  });

  it('recusa arquivo acima do limite de bytes e imagem pequena demais', () => {
    expect(recusa(Buffer.concat([makeJpeg(300, 300), Buffer.alloc(500 * 1024)]).toString('base64'))).toBeInstanceOf(AvatarImageError);
    expect(recusa(makeJpeg(8, 8).toString('base64'))).toBeInstanceOf(AvatarImageError);
  });
});

describe('foto de perfil: rota do armazenamento', () => {
  it('só as chaves avatars/<id>-<16 hex>.jpg são de foto de perfil; o resto segue negado', () => {
    expect(classifyStorageKey('avatars/12-0123456789abcdef.jpg')).toBe('profile_avatar');
    for (const ruim of ['avatars/12-0123.jpg', 'avatars/x-0123456789abcdef.jpg', 'avatars/12-0123456789abcdef.png',
      'avatars/../certificates/a.pdf', 'avatars/12-0123456789abcdef.jpg/x', 'other/12-0123456789abcdef.jpg']) {
      expect(classifyStorageKey(ruim)).toBe('denied');
    }
    // regressão das demais rotas
    expect(classifyStorageKey('sponsors/abcdef123456.png')).toBe('public');
    expect(classifyStorageKey('certificates/tournament-7-champion.pdf')).toBe('champion_certificate');
  });

  it('monta o endereço da foto ou devolve null', () => {
    expect(avatarUrlOf({ avatarKey: null })).toBeNull();
    expect(avatarUrlOf({ avatarKey: 'avatars/1-0123456789abcdef.jpg' })).toBe('/manus-storage/avatars/1-0123456789abcdef.jpg');
  });
});

describe('telefone e estado', () => {
  it('normaliza celular e fixo com DDD; recusa o que não é telefone brasileiro', () => {
    expect(normalizeBrazilPhone('53999990000')).toBe('(53) 99999-0000');
    expect(normalizeBrazilPhone('(53) 99999-0000')).toBe('(53) 99999-0000');
    expect(normalizeBrazilPhone('+55 53 99999-0000')).toBe('(53) 99999-0000');
    expect(normalizeBrazilPhone('5333330000')).toBe('(53) 3333-0000');
    for (const ruim of ['', '99999-0000', '0999990000', '10999990000', '53899990000', '5399999000', 'abc', '5399999000011']) {
      expect(normalizeBrazilPhone(ruim), ruim).toBeNull();
    }
  });
  it('são as 27 unidades da federação', () => {
    expect(new Set(BRAZIL_UFS).size).toBe(27);
    expect(BRAZIL_UFS).toContain('DF');
    expect(BRAZIL_UFS).not.toContain('XX' as never);
  });
});
