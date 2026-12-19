import { createHash } from 'node:crypto';
import type { WAMessage, WASocket } from '@whiskeysockets/baileys';
import { BaileysEvents, type BaileysEventsHost } from './baileys-events';
import { ConcurrencyLimiter } from '../../common/utils/concurrency-limiter';
import { createLogger } from '../../common/services/logger.service';

type Stream = AsyncIterable<Buffer> & { destroy: jest.Mock };

function makeStream(chunks: Buffer[]): Stream {
  return {
    // eslint-disable-next-line @typescript-eslint/require-await
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
    destroy: jest.fn(),
  };
}

function sha256(buf: Buffer): Buffer {
  return createHash('sha256').update(buf).digest();
}

describe('BaileysEvents keyless newsletter/channel plaintext media download', () => {
  const saved = {
    MEDIA_DOWNLOAD_ENABLED: process.env.MEDIA_DOWNLOAD_ENABLED,
    MEDIA_DOWNLOAD_MAX_BYTES: process.env.MEDIA_DOWNLOAD_MAX_BYTES,
    MEDIA_DOWNLOAD_TIMEOUT_MS: process.env.MEDIA_DOWNLOAD_TIMEOUT_MS,
  };

  let downloadMediaMessage: jest.Mock;
  let getHttpStream: jest.Mock;
  let warns: string[];

  function build(dispatcher?: object) {
    warns = [];
    downloadMediaMessage = jest.fn();
    getHttpStream = jest.fn();
    const events = new BaileysEvents({
      getSocket: () => ({ updateMediaMessage: jest.fn() }) as unknown as WASocket,
      getSocketOrNull: () => null,
      logger: { ...createLogger('BaileysChannelMediaSpec'), warn: (m: string) => warns.push(m) },
      loadLib: () =>
        Promise.resolve({
          normalizeMessageContent: (c: unknown) => c,
          extractMessageContent: (c: unknown) => c,
          getContentType: (c: Record<string, unknown> | undefined) => Object.keys(c ?? {})[0],
          isJidNewsletter: (jid?: string | null) => Boolean(jid?.endsWith('@newsletter')),
          isWhatsAppMediaHost: (host: string) => {
            const lower = host.toLowerCase();
            return lower !== 'a.whatsapp.net' && lower.endsWith('.whatsapp.net');
          },
          getUrlFromDirectPath: (directPath: string, host = 'mmg.whatsapp.net') => {
            if (!directPath.startsWith('/') || directPath.startsWith('//')) {
              throw new Error('Invalid media directPath');
            }
            return `https://${host}${directPath}`;
          },
          getHttpStream,
          downloadMediaMessage,
        }),
      getFetchDispatcher: () => dispatcher,
      toNeutralJid: (jid: string) => jid,
      normalizedSelfJid: () => '6280000000000@s.whatsapp.net',
      connectedAt: 0,
      inboundLimiter: new ConcurrencyLimiter(1),
      recordKeyLidMappings: () => undefined,
      recordMessage: () => undefined,
      recordMessageEdit: () => undefined,
      putStoredMessage: () => undefined,
      getOnMessage: () => undefined,
      getOnMessageCreate: () => undefined,
      getOnMessageRevoked: () => undefined,
      getOnMessageEdited: () => undefined,
      getOnMessageReaction: () => undefined,
      getOnMessageAck: () => undefined,
      getOnMessageReceipt: () => undefined,
      getOnGroupEvent: () => undefined,
      getOnCall: () => undefined,
      getOnPresenceUpdate: () => undefined,
      getOnCallOutcome: () => undefined,
    } as unknown as BaileysEventsHost);
    return { events };
  }

  function channelImageMsg(over: Record<string, unknown> = {}, remoteJid = '120363000000000001@newsletter'): WAMessage {
    return {
      key: { id: 'CH-1', remoteJid, fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        imageMessage: {
          mimetype: 'image/jpeg',
          url: 'https://mmg.whatsapp.net/o1/v/t24/f2/m234/channel.jpg',
          directPath: '/o1/v/t24/f2/m234/channel.jpg',
          fileLength: 11,
          ...over,
        },
      },
    };
  }

  beforeEach(() => {
    process.env.MEDIA_DOWNLOAD_ENABLED = 'true';
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('downloads and verifies keyless @newsletter media using getFetchDispatcher and AbortSignal', async () => {
    const payload = Buffer.from('hello-image');
    const dispatcher = { dispatch: jest.fn() };
    const { events } = build(dispatcher);
    getHttpStream.mockResolvedValue(makeStream([Buffer.from('hello-'), Buffer.from('image')]));

    const incoming = await events.mapMessage(
      channelImageMsg({ fileSha256: sha256(payload), fileLength: payload.length }),
      'imageMessage',
    );

    expect(downloadMediaMessage).not.toHaveBeenCalled();
    expect(getHttpStream).toHaveBeenCalledWith(
      'https://mmg.whatsapp.net/o1/v/t24/f2/m234/channel.jpg',
      expect.objectContaining({
        dispatcher,
        signal: expect.any(AbortSignal) as AbortSignal,
        isAllowedRedirect: expect.any(Function) as (url: URL) => boolean,
      }),
    );
    expect(incoming.media).toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      data: payload.toString('base64'),
    });
  });

  it('supports keyless @newsletter documentWithCaptionMessage and directPath-only nodes', async () => {
    const payload = Buffer.from('pdf-bytes');
    const { events } = build();
    getHttpStream.mockResolvedValue(makeStream([payload]));

    const msg = {
      key: { id: 'CH-DOC', remoteJid: '120363000000000001@newsletter', fromMe: false },
      messageTimestamp: 1_700_000_000,
      message: {
        documentWithCaptionMessage: {
          message: {
            documentMessage: {
              mimetype: 'application/pdf',
              fileName: 'bulletin.pdf',
              directPath: '/o1/v/t24/f2/m234/bulletin.pdf',
              fileLength: payload.length,
              fileSha256: sha256(payload),
            },
          },
        },
      },
    } as unknown as WAMessage;

    const incoming = await events.mapMessage(msg, 'documentWithCaptionMessage');

    expect(downloadMediaMessage).not.toHaveBeenCalled();
    expect(getHttpStream).toHaveBeenCalledWith(
      'https://mmg.whatsapp.net/o1/v/t24/f2/m234/bulletin.pdf',
      expect.objectContaining({ signal: expect.any(AbortSignal) as AbortSignal }),
    );
    expect(incoming.media).toEqual({
      mimetype: 'application/pdf',
      filename: 'bulletin.pdf',
      data: payload.toString('base64'),
    });
  });

  it.each(['15550001111@s.whatsapp.net', '120363000000000001@g.us'])(
    'never uses plaintext download for non-newsletter JID %s even when mediaKey is missing',
    async remoteJid => {
      const payload = Buffer.from('should-not-plaintext');
      const { events } = build();
      downloadMediaMessage.mockRejectedValue(new Error('Cannot derive from empty media key'));

      const incoming = await events.mapMessage(
        channelImageMsg({ fileSha256: sha256(payload) }, remoteJid),
        'imageMessage',
      );

      expect(getHttpStream).not.toHaveBeenCalled();
      expect(downloadMediaMessage).toHaveBeenCalledTimes(1);
      expect(incoming.media).toMatchObject({ omitted: true, sizeBytes: 11 });
    },
  );

  it('uses standard downloadMediaMessage when @newsletter message has a non-empty mediaKey', async () => {
    const encryptedOut = Buffer.from('decrypted-bytes');
    const { events } = build();
    downloadMediaMessage.mockResolvedValue(makeStream([encryptedOut]));

    const incoming = await events.mapMessage(
      channelImageMsg({
        mediaKey: Buffer.alloc(32, 9),
        fileSha256: sha256(Buffer.from('other')),
        fileLength: encryptedOut.length,
      }),
      'imageMessage',
    );

    expect(getHttpStream).not.toHaveBeenCalled();
    expect(downloadMediaMessage).toHaveBeenCalledTimes(1);
    expect(incoming.media).toMatchObject({ data: encryptedOut.toString('base64') });
  });

  it('treats an empty Buffer mediaKey on @newsletter as keyless', async () => {
    const payload = Buffer.from('empty-key-bytes');
    const { events } = build();
    getHttpStream.mockResolvedValue(makeStream([payload]));

    const incoming = await events.mapMessage(
      channelImageMsg({
        mediaKey: Buffer.alloc(0),
        fileSha256: sha256(payload),
        fileLength: payload.length,
      }),
      'imageMessage',
    );

    expect(getHttpStream).toHaveBeenCalledTimes(1);
    expect(downloadMediaMessage).not.toHaveBeenCalled();
    expect(incoming.media).toMatchObject({ data: payload.toString('base64') });
  });

  it.each([
    ['non-WhatsApp host URL', { url: 'https://evil.example/payload.jpg', directPath: undefined }],
    ['HTTP URL', { url: 'http://mmg.whatsapp.net/payload.jpg', directPath: undefined }],
    ['embedded credentials', { url: 'https://user:pass@mmg.whatsapp.net/payload.jpg', directPath: undefined }],
    [
      'placeholder a.whatsapp.net without directPath',
      { url: 'https://a.whatsapp.net/payload.jpg', directPath: undefined },
    ],
    ['protocol-relative directPath', { url: undefined, directPath: '//evil.example/payload.jpg' }],
    ['missing url and directPath', { url: undefined, directPath: undefined }],
  ])('refuses %s before fetching body', async (_label, patch) => {
    const payload = Buffer.from('hello');
    const { events } = build();

    const incoming = await events.mapMessage(
      channelImageMsg({ fileSha256: sha256(payload), ...patch }),
      'imageMessage',
    );

    expect(getHttpStream).not.toHaveBeenCalled();
    expect(incoming.media).toMatchObject({ omitted: true });
    expect(warns[0]).toContain('Inbound media download failed');
  });

  it('allows redirects only to HTTPS WhatsApp media hosts and blocks private IPs / external hosts', async () => {
    const payload = Buffer.from('redirect-test');
    const { events } = build();
    let capturedIsAllowedRedirect: ((url: URL) => boolean) | undefined;
    getHttpStream.mockImplementation((_url: string, opts: { isAllowedRedirect?: (url: URL) => boolean }) => {
      capturedIsAllowedRedirect = opts.isAllowedRedirect;
      return Promise.resolve(makeStream([payload]));
    });

    await events.mapMessage(
      channelImageMsg({ fileSha256: sha256(payload), fileLength: payload.length }),
      'imageMessage',
    );

    expect(capturedIsAllowedRedirect).toBeDefined();
    expect(capturedIsAllowedRedirect!(new URL('https://media-sin6-1.cdn.whatsapp.net/o1/v/next'))).toBe(true);
    expect(capturedIsAllowedRedirect!(new URL('https://mmg.whatsapp.net/o1/v/other'))).toBe(true);
    expect(capturedIsAllowedRedirect!(new URL('https://evil.example/payload'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('http://mmg.whatsapp.net/payload'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('https://127.0.0.1/payload'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('https://169.254.169.254/latest/meta-data'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('https://mmg.whatsapp.net:8443/payload'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('https://user:pass@mmg.whatsapp.net/payload'))).toBe(false);
    expect(capturedIsAllowedRedirect!(new URL('https://a.whatsapp.net/payload'))).toBe(false);
  });

  it('stops stream and returns overflow omitted marker when plaintext exceeds maxBytes', async () => {
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '10';
    const { events } = build();
    const stream = makeStream([Buffer.alloc(6), Buffer.alloc(6), Buffer.alloc(6)]);
    getHttpStream.mockResolvedValue(stream);

    const incoming = await events.mapMessage(
      channelImageMsg({ fileSha256: Buffer.alloc(32, 1), fileLength: 5 }),
      'imageMessage',
    );

    expect(stream.destroy).toHaveBeenCalled();
    expect(incoming.media).toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      omitted: true,
      sizeBytes: 12,
    });
    expect(warns[0]).toContain('MEDIA_DOWNLOAD_MAX_BYTES');
  });

  it.each([
    ['missing fileSha256', undefined],
    ['short fileSha256', Buffer.alloc(16, 1)],
    ['mismatched fileSha256', sha256(Buffer.from('different-bytes'))],
  ])('rejects unverified plaintext when %s', async (_label, fileSha256) => {
    const payload = Buffer.from('tampered-plaintext');
    const { events } = build();
    getHttpStream.mockResolvedValue(makeStream([payload]));

    const incoming = await events.mapMessage(
      channelImageMsg({ fileSha256, fileLength: payload.length }),
      'imageMessage',
    );

    if (!fileSha256 || fileSha256.length !== 32) {
      expect(getHttpStream).not.toHaveBeenCalled();
    }
    expect(incoming.media).toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      omitted: true,
      sizeBytes: payload.length,
    });
    expect(warns[0]).toContain('Inbound media download failed');
  });

  it('aborts and cancels stream cleanly on timeout', async () => {
    jest.useFakeTimers();
    process.env.MEDIA_DOWNLOAD_TIMEOUT_MS = '50';
    const { events } = build();
    let seenSignal: AbortSignal | undefined;
    const stream: Stream = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.alloc(4);
        await new Promise<never>(() => undefined);
      },
      destroy: jest.fn(),
    };
    getHttpStream.mockImplementation((_url: string, opts: { signal?: AbortSignal }) => {
      seenSignal = opts.signal;
      return Promise.resolve(stream);
    });

    const pending = events.mapMessage(
      channelImageMsg({ fileSha256: Buffer.alloc(32, 2), fileLength: 1024 }),
      'imageMessage',
    );
    await jest.advanceTimersByTimeAsync(50);
    const incoming = await pending;

    expect(seenSignal?.aborted).toBe(true);
    expect(stream.destroy).toHaveBeenCalled();
    expect(incoming.media).toEqual({
      mimetype: 'image/jpeg',
      filename: undefined,
      omitted: true,
      sizeBytes: 1024,
    });
    expect(warns[0]).toContain('MEDIA_DOWNLOAD_TIMEOUT_MS');
  });
});
