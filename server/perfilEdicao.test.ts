import { describe, expect, it } from 'vitest';
import { classifyStorageKey } from './_core/storageProxy';
import { avatarUrlOf, isJpeg, AVATAR_MAX_BYTES } from './localAuth';

describe('foto de perfil', () => {
  it('a rota do armazenamento serve só avatars/<id>-<16 hex>.jpg', () => {
    expect(classifyStorageKey('avatars/12-0123456789abcdef.jpg')).toBe('public');
    for (const ruim of ['avatars/12-0123.jpg', 'avatars/x-0123456789abcdef.jpg', 'avatars/12-0123456789abcdef.png',
      'avatars/../certificates/a.pdf', 'avatars/12-0123456789abcdef.jpg/x', 'other/12-0123456789abcdef.jpg']) {
      expect(classifyStorageKey(ruim)).toBe('denied');
    }
  });
  it('só aceita JPEG de verdade', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
    expect(isJpeg(jpeg)).toBe(true);
    expect(isJpeg(Buffer.from('<svg onload=alert(1)></svg>'))).toBe(false);
    expect(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]))).toBe(false); // truncado
    expect(AVATAR_MAX_BYTES).toBeGreaterThan(0);
  });
  it('monta o endereço da foto ou devolve null', () => {
    expect(avatarUrlOf({ avatarKey: null })).toBeNull();
    expect(avatarUrlOf({ avatarKey: 'avatars/1-0123456789abcdef.jpg' })).toBe('/manus-storage/avatars/1-0123456789abcdef.jpg');
  });
});
