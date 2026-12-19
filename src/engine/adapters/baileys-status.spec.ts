import { crc32 } from 'zlib';
import { BadRequestException } from '@nestjs/common';
import type { WASocket } from '@whiskeysockets/baileys';
import { BaileysStatus, type BaileysStatusHost } from './baileys-status';
import { IMAGE_MAX_INPUT_PIXELS } from './baileys-messaging';
import { provesNothingSent } from '../../common/errors/engine-not-sent.error';

const PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function pngWithDeclaredDimensions(width: number, height: number): Buffer {
  const buf = Buffer.from(PNG_BYTES);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeUInt32BE(crc32(buf.subarray(12, 29)) >>> 0, 29);
  return buf;
}

describe('BaileysStatus image validation', () => {
  it('rejects an oversized pixel-count PNG in postImageStatus with 400 and provesNothingSent before sending', async () => {
    const sendMessage = jest.fn();
    const socket = { sendMessage } as unknown as WASocket;
    const host = {
      sessionProxyUrl: () => undefined,
      ensureReady: () => undefined,
      getSocket: () => socket,
      getSocketOrNull: () => socket,
      toEngineJid: (jid: string) => jid,
      normalizedSelfJid: () => '628999@s.whatsapp.net',
      toUnixSeconds: () => 1700000000,
      rememberOwnSend: jest.fn(),
    } as unknown as BaileysStatusHost;
    const status = new BaileysStatus(host);
    const oversizedPng = pngWithDeclaredDimensions(8000, 7000);
    expect(8000 * 7000).toBeGreaterThan(IMAGE_MAX_INPUT_PIXELS);

    const error: unknown = await status
      .postImageStatus({ data: oversizedPng, mimetype: 'image/png' }, { recipients: ['628111@s.whatsapp.net'] })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as Error).message).toMatch(/pixel limit/i);
    expect(provesNothingSent(error)).toBe(true);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
