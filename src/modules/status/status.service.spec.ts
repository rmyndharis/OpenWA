import { BadRequestException, ConflictException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { Readable } from 'stream';
import { StatusService } from './status.service';
import { StatusController } from './status.controller';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { IWhatsAppEngine } from '../../engine/interfaces/whatsapp-engine.interface';
import { StatusStoreService } from '../status-store/status-store.service';
import { StorageService } from '../../common/storage/storage.service';
import { HookManager } from '../../core/hooks';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { SendImageStatusDto, SendVideoStatusDto, SendVoiceStatusDto } from './dto/send-media-status.dto';
import { SendPacingService } from '../message/send-pacing.service';
import { LoggerService } from '../../common/services/logger.service';
import { leastCpuMsAsync } from '../../../test/helpers/cpu-time';
import { EngineNotReadyError } from '../../common/errors/engine-not-ready.error';
import { markNeverWritten } from '../../common/errors/engine-not-sent.error';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EngineNotSupportedError } from '../../common/errors/engine-not-supported.error';
import { EngineThrottledError } from '../../common/errors/engine-throttled.error';
import { SsrfBlockedError } from '../../common/security/ssrf-guard';
import { PAGE_RELOADED_DURING_STATUS_POST } from '../../engine/adapters/wwebjs-status';
import { CONNECTION_LOST_DURING_STATUS_POST } from '../../engine/adapters/baileys-messaging';
import { runIdempotentSend } from '../message/idempotency/run-idempotent-send';
import type { SendIdempotencyService } from '../message/idempotency/send-idempotency.service';

describe('StatusService media validation and selection', () => {
  const engine = {
    postTextStatus: jest.fn().mockResolvedValue({ id: 'text-status' }),
    postImageStatus: jest.fn().mockResolvedValue({ id: 'image-status' }),
    postVideoStatus: jest.fn().mockResolvedValue({ id: 'video-status' }),
    postVoiceStatus: jest.fn().mockResolvedValue({ id: 'voice-status' }),
  };
  const engines = new EngineRegistry();
  // Both ids the tests below post from; the store-only paths ('sess') never reach the engine.
  engines.set('s1', engine as unknown as IWhatsAppEngine);
  engines.set('sess', engine as unknown as IWhatsAppEngine);
  // Asserts the store-backed read paths never resolve an engine at all.
  const requireSpy = jest.spyOn(engines, 'require');
  // Pass-through gate: continue, input unchanged. The blocking/rewriting behaviour has its own
  // tests below.
  const passThrough = (_event: string, data: unknown) => Promise.resolve({ continue: true, data });
  const hookManager = { execute: jest.fn(passThrough) };
  const store = { list: jest.fn(), listByContact: jest.fn(), getMedia: jest.fn() };
  const storageService = { openFile: jest.fn() };
  /** What StorageService.openFile resolves with: the file as a stream, and its size. */
  const opened = (bytes: Buffer) => ({ stream: Readable.from([bytes]), size: bytes.length });
  const pacing = {
    handOver: jest.fn((_: string, send: () => unknown) => send()),
    assertSendAllowed: jest.fn().mockResolvedValue(undefined),
    recordSendFailure: jest.fn(),
    recordSendSuccess: jest.fn(),
  };
  const service = new StatusService(
    engines,
    hookManager as unknown as HookManager,
    store as unknown as StatusStoreService,
    storageService as unknown as StorageService,
    pacing as unknown as SendPacingService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    hookManager.execute.mockImplementation(passThrough);
  });

  describe('pacing breaker feed', () => {
    it('records success when the engine accepts a status post', async () => {
      await service.postTextStatus('s1', 'hello', { recipients: [] });
      expect(pacing.recordSendSuccess).toHaveBeenCalledWith('s1');
      expect(pacing.recordSendFailure).not.toHaveBeenCalled();
      // Through the governor, so the minimum gap counts from this post.
      expect(pacing.handOver).toHaveBeenCalledWith('s1', expect.any(Function));
    });

    it('records a failure when the engine refuses a status post', async () => {
      engine.postTextStatus.mockRejectedValueOnce(new Error('refused'));
      await expect(service.postTextStatus('s1', 'hello', { recipients: [] })).rejects.toThrow('refused');
      expect(pacing.recordSendFailure).toHaveBeenCalledWith('s1');
      expect(pacing.recordSendSuccess).not.toHaveBeenCalled();
    });

    // The same classification picks the failures worth a log line: otherwise an engine-side failure
    // leaves only Nest's generic `[ExceptionsHandler]` line, with no session to correlate it with.
    it('logs the session and kind of a status post the engine refused', async () => {
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      try {
        engine.postImageStatus.mockRejectedValueOnce(new Error('upload failed: media entry was not created'));
        await expect(
          service.postImageStatus('s1', { base64: 'aGk=', mimetype: 'image/png' }, { recipients: [] }),
        ).rejects.toThrow('upload failed');

        expect(warn).toHaveBeenCalledWith(
          'Status post failed in the engine (image)',
          expect.objectContaining({ sessionId: 's1', error: 'Error: upload failed: media entry was not created' }),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('logs nothing for a refusal that says nothing about the account', async () => {
      const warn = jest.spyOn(LoggerService.prototype, 'warn').mockImplementation(() => undefined);
      try {
        engine.postTextStatus.mockRejectedValueOnce(new BadRequestException('bad status'));
        await expect(service.postTextStatus('s1', 'hello', { recipients: [] })).rejects.toThrow('bad status');

        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('reading statuses', () => {
    it('reads statuses from the store, not the engine', async () => {
      store.list.mockResolvedValue([{ id: 'w1' } as any]);

      const out = await service.getStatuses('sess');

      expect(out).toEqual([{ id: 'w1' }]);
      expect(store.list).toHaveBeenCalledWith('sess');
      expect(requireSpy).not.toHaveBeenCalled();
    });

    it('reads a contact statuses from the store, not the engine', async () => {
      store.listByContact.mockResolvedValue([{ id: 'w2' } as any]);

      const out = await service.getContactStatus('sess', 'contact@c.us');

      expect(out).toEqual([{ id: 'w2' }]);
      expect(store.listByContact).toHaveBeenCalledWith('sess', 'contact@c.us');
      expect(requireSpy).not.toHaveBeenCalled();
    });
  });

  describe('getStatusMedia', () => {
    it('throws NotFoundException when the store has no media for the status', async () => {
      store.getMedia.mockResolvedValue(null);

      await expect(service.getStatusMedia('sess', 'w1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('returns the opened file and its mimetype', async () => {
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.jpg', mimetype: 'image/jpeg' });
      storageService.openFile.mockResolvedValue(opened(Buffer.from('x')));

      const media = await service.getStatusMedia('sess', 'w1');

      expect(media).toMatchObject({ size: 1, mimetype: 'image/jpeg' });
      expect(Buffer.concat(await media.stream.toArray())).toEqual(Buffer.from('x'));
      expect(store.getMedia).toHaveBeenCalledWith('sess', 'w1');
      expect(storageService.openFile).toHaveBeenCalledWith('statuses/sess/x.jpg');
    });

    it('maps an ENOENT from the file open to NotFoundException (purge raced the request), not a 500', async () => {
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/gone.jpg', mimetype: 'image/jpeg' });
      const enoent = Object.assign(new Error('no such file or directory'), { code: 'ENOENT' });
      storageService.openFile.mockRejectedValue(enoent);

      await expect(service.getStatusMedia('sess', 'w1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('maps an S3 NoSuchKey (codeless, name-only) to NotFoundException like the local ENOENT', async () => {
      // The S3 backend reports a miss with a `.name` and no `.code` at all — retention/lifecycle
      // rules make the row-outlived-file race most likely exactly there.
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/gone.jpg', mimetype: 'image/jpeg' });
      const noSuchKey = Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
      storageService.openFile.mockRejectedValue(noSuchKey);

      await expect(service.getStatusMedia('sess', 'w1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('rethrows non-missing-object storage errors unchanged', async () => {
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.jpg', mimetype: 'image/jpeg' });
      storageService.openFile.mockRejectedValue(new Error('S3 unavailable'));

      await expect(service.getStatusMedia('sess', 'w1')).rejects.toThrow('S3 unavailable');
    });

    it('serves a sender-declared non-image/video mimetype as inert application/octet-stream', async () => {
      // The stored mimetype comes from the sender's message metadata — never trust it as a
      // Content-Type or the endpoint could serve active content (e.g. text/html) on the API origin.
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.bin', mimetype: 'text/html' });
      storageService.openFile.mockResolvedValue(opened(Buffer.from('<script>')));

      const media = await service.getStatusMedia('sess', 'w1');

      expect(media.mimetype).toBe('application/octet-stream');
    });

    it('serves image/svg+xml as inert octet-stream despite the image/ prefix (scriptable)', async () => {
      // SVG clears the (image|video|audio)/ family check yet is active content — a stored SVG
      // status served with its declared Content-Type is stored-XSS material on the API origin.
      // The chat-media path already excludes it; this closes the same hole for status media.
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.svg', mimetype: 'image/svg+xml' });
      storageService.openFile.mockResolvedValue(opened(Buffer.from('<svg/>')));

      const media = await service.getStatusMedia('sess', 'w1');

      expect(media.mimetype).toBe('application/octet-stream');
    });

    it.each([
      'image/svg+xml;charset=utf-8',
      'image/svg+xml ',
      'image/svg+xml ;charset=utf-8',
      'image/SVG+XML',
      'image/Svg+Xml; charset=utf-8',
      'IMAGE/svg+xml;charset=utf-8',
      ' image/svg+xml',
    ])(
      'serves the parameterized/spaced form %s as inert octet-stream too (browsers parse it as SVG)',
      async mimetype => {
        // The stored mimetype is engine-reported verbatim, so it can carry MIME parameters or
        // trailing OWS; a browser strips both and renders `image/svg+xml` — the exclusion must match
        // what the browser will see, not the exact byte string.
        store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.svg', mimetype });
        storageService.openFile.mockResolvedValue(opened(Buffer.from('<svg/>')));

        const media = await service.getStatusMedia('sess', 'w1');

        expect(media.mimetype).toBe('application/octet-stream');
      },
    );

    // A browser splits a Content-Type on commas and takes the last valid type, so a stored value
    // that is not one single type must not be echoed back.
    it.each(['image/png,text/html', 'image/svg+xml,', 'image/png, image/svg+xml'])(
      'serves the comma-joined form %s as inert octet-stream',
      async mimetype => {
        store.getMedia.mockResolvedValue({ path: 'statuses/sess/x', mimetype });
        storageService.openFile.mockResolvedValue(opened(Buffer.from('x')));

        const media = await service.getStatusMedia('sess', 'w1');

        expect(media.mimetype).toBe('application/octet-stream');
      },
    );

    it('still serves a parameterized NON-scriptable image as its essence', async () => {
      // The exclusion is scoped to SVG: a perfectly ordinary `image/jpeg` with a charset parameter
      // (or any other image/video/audio type) must not be dragged down to octet-stream by it.
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x.jpg', mimetype: 'image/jpeg;charset=ISO-8859-1' });
      storageService.openFile.mockResolvedValue(opened(Buffer.from('x')));

      const media = await service.getStatusMedia('sess', 'w1');

      expect(media.mimetype).toBe('image/jpeg');
    });

    it.each([
      ['text/HTML', 'application/octet-stream'],
      ['IMAGE/JPEG', 'image/jpeg'],
      ['audio/ogg; codecs=opus', 'audio/ogg'],
      ['image/png;x=1,text/html', 'image/png'],
    ])('serves a stored %s as %s', async (stored, served) => {
      store.getMedia.mockResolvedValue({ path: 'statuses/sess/x', mimetype: stored });
      storageService.openFile.mockResolvedValue(opened(Buffer.from('x')));

      const media = await service.getStatusMedia('sess', 'w1');

      expect(media.mimetype).toBe(served);
    });
  });

  it('prefers explicit base64 over url for image and video status media', async () => {
    const media = { url: 'https://example.com/stale', base64: 'QUJD', mimetype: 'image/png' };
    await service.postImageStatus('s1', media, { recipients: ['1@c.us'] });
    await service.postVideoStatus('s1', { ...media, mimetype: 'video/mp4' }, { recipients: ['1@c.us'] });

    expect(engine.postImageStatus).toHaveBeenCalledWith(expect.objectContaining({ data: 'QUJD' }), expect.anything());
    expect(engine.postVideoStatus).toHaveBeenCalledWith(expect.objectContaining({ data: 'QUJD' }), expect.anything());
  });

  it('refuses media that is neither an http(s) URL nor base64, including a message:sending rewrite', async () => {
    for (const media of [{ url: 'cdn/banner.jpg' }, { url: 'ftp://host/a.jpg' }, { base64: 'data:image/png,AAAA' }]) {
      await expect(service.postImageStatus('s1', media, { recipients: ['1@c.us'] })).rejects.toThrow(
        'media must be an absolute http(s) URL or base64',
      );
    }
    hookManager.execute.mockImplementationOnce((_event: string, data: unknown) => {
      const gated = data as { input: object };
      const media = { mimetype: 'image/jpeg', data: 'cdn/banner.jpg' };
      return Promise.resolve({ continue: true, data: { ...gated, input: { ...gated.input, media } } });
    });
    await expect(
      service.postImageStatus('s1', { url: 'https://example.com/banner.jpg' }, { recipients: ['1@c.us'] }),
    ).rejects.toThrow('media must be an absolute http(s) URL or base64');
    expect(engine.postImageStatus).not.toHaveBeenCalled();
  });

  it('refuses a long whitespace run in linear time, without holding the event loop', async () => {
    const cpuMs = await leastCpuMsAsync(() =>
      expect(
        service.postImageStatus('s1', { base64: ' '.repeat(200_000) + '!' }, { recipients: ['1@c.us'] }),
      ).rejects.toThrow('media must be an absolute http(s) URL or base64'),
    );
    expect(cpuMs).toBeLessThan(1000);
  });

  // Most real payloads end in padding (any file whose size is not a multiple of 3), and line-wrapped
  // or URL-safe base64 is still base64, so the shape check must keep accepting all of them.
  it.each(['QQ==', 'QUI=\n', 'QU\r\nJD', 'a-_b=='])('accepts padded, wrapped or URL-safe base64 %j', async base64 => {
    await service.postImageStatus('s1', { base64, mimetype: 'image/png' }, { recipients: ['1@c.us'] });
    expect(engine.postImageStatus).toHaveBeenCalledWith(expect.objectContaining({ data: base64 }), expect.anything());
  });

  it('refuses a character after the base64 padding', async () => {
    await expect(
      service.postImageStatus('s1', { base64: 'QQ==x', mimetype: 'image/png' }, { recipients: ['1@c.us'] }),
    ).rejects.toThrow('media must be an absolute http(s) URL or base64');
  });

  describe('voice status', () => {
    // Ogg/Opus is the only thing WhatsApp plays as a status voice note, and neither engine
    // transcodes — so the default has to be that, not a generic audio type.
    it('defaults the mimetype to Ogg/Opus when the caller omits it', async () => {
      await service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: ['1@c.us'] });

      expect(engine.postVoiceStatus).toHaveBeenCalledWith(
        expect.objectContaining({ mimetype: 'audio/ogg; codecs=opus', data: 'QUJD' }),
        expect.anything(),
      );
    });

    it('takes a caller-supplied mimetype at its word', async () => {
      await service.postVoiceStatus('s1', { base64: 'QUJD', mimetype: 'audio/mpeg' }, { recipients: ['1@c.us'] });

      expect(engine.postVoiceStatus).toHaveBeenCalledWith(
        expect.objectContaining({ mimetype: 'audio/mpeg' }),
        expect.anything(),
      );
    });

    it('rejects a body carrying neither url nor base64', async () => {
      await expect(service.postVoiceStatus('s1', {}, { recipients: ['1@c.us'] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    /**
     * `guardGatedMedia` re-checks the cap after the plugin gate, so an oversized payload is refused
     * either way. What the early check buys is that it is refused BEFORE plugins run — so the
     * assertion is that no plugin was handed 50 MiB of audio, not merely that a 413 came back.
     */
    it('refuses oversized base64 before the plugin gate sees it', async () => {
      const oversized = Buffer.alloc(51 * 1024 * 1024).toString('base64');
      hookManager.execute.mockClear();

      await expect(
        service.postVoiceStatus('s1', { base64: oversized }, { recipients: ['1@c.us'] }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);

      expect(hookManager.execute).not.toHaveBeenCalled();
    });

    /**
     * WhatsApp has nowhere to render a caption on a status voice note, so the request body carries
     * none — and the controller must not invent one. This matters on whatsapp-web.js specifically:
     * its status path forwards `caption` whenever it is defined, so a caption arriving here would be
     * sent rather than ignored.
     */
    it('forwards no caption, even when the body carries an unmodelled one', async () => {
      const controller = new StatusController(service);

      await controller.sendVoiceStatus(
        's1',
        plainToInstance(SendVoiceStatusDto, {
          audio: { base64: 'QUJD' },
          recipients: ['1@c.us'],
          caption: 'not part of the contract',
        } as object),
      );

      const [, options] = engine.postVoiceStatus.mock.calls.at(-1) as [unknown, { caption?: string }];
      expect(options.caption).toBeUndefined();
      expect(options).toMatchObject({ recipients: ['1@c.us'] });
    });
  });

  // The status adapters fetch a URL with no fallback type of their own, so a host serving a generic
  // Content-Type would leave the bytes labelled octet-stream; the route default is the only label they get.
  it('labels an untyped URL with the route default for its kind', async () => {
    const url = 'https://example.com/banner';
    await service.postImageStatus('s1', { url }, { recipients: ['1@c.us'] });
    await service.postVideoStatus('s1', { url }, { recipients: ['1@c.us'] });

    expect(engine.postImageStatus).toHaveBeenCalledWith({ mimetype: 'image/jpeg', data: url }, expect.anything());
    expect(engine.postVideoStatus).toHaveBeenCalledWith({ mimetype: 'video/mp4', data: url }, expect.anything());
  });

  it('strips a data-URI prefix before handing base64 bytes to either engine path', async () => {
    const prefixed = 'data:image/png;base64,QUJD';
    await service.postImageStatus('s1', { base64: prefixed, mimetype: 'image/png' }, { recipients: ['1@c.us'] });
    await service.postVideoStatus('s1', { base64: prefixed, mimetype: 'video/mp4' }, { recipients: ['1@c.us'] });

    expect(engine.postImageStatus).toHaveBeenCalledWith(expect.objectContaining({ data: 'QUJD' }), expect.anything());
    expect(engine.postVideoStatus).toHaveBeenCalledWith(expect.objectContaining({ data: 'QUJD' }), expect.anything());
  });

  it('rejects empty nested media at the DTO boundary', async () => {
    const imageErrors = await validate(plainToInstance(SendImageStatusDto, { image: {}, recipients: ['1@c.us'] }));
    const videoErrors = await validate(plainToInstance(SendVideoStatusDto, { video: {}, recipients: ['1@c.us'] }));
    expect(imageErrors.some(error => error.property === 'image')).toBe(true);
    expect(videoErrors.some(error => error.property === 'video')).toBe(true);
  });

  it.each([undefined, {}, { url: '', base64: '' }, { base64: 'data:image/png;base64,' }])(
    'rejects missing or empty media with 400',
    async media => {
      await expect(service.postImageStatus('s1', media, { recipients: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.postVideoStatus('s1', media, { recipients: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(engine.postImageStatus).not.toHaveBeenCalled();
      expect(engine.postVideoStatus).not.toHaveBeenCalled();
    },
  );

  it('applies the shared decoded-byte cap before engine dispatch', async () => {
    const previous = process.env.MEDIA_DOWNLOAD_MAX_BYTES;
    process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
    try {
      await expect(
        service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] }),
      ).rejects.toBeInstanceOf(PayloadTooLargeException);
      expect(engine.postImageStatus).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      else process.env.MEDIA_DOWNLOAD_MAX_BYTES = previous;
    }
  });

  // A status post publishes content from the account, so it passes the same `message:sending`
  // moderation gate as a chat send rather than going out unseen by plugins.
  describe('message:sending gate', () => {
    it('consults the gate and the pacing check for text, image, video and voice status posts', async () => {
      await service.postTextStatus('s1', 'hello', { recipients: [] });
      await service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] });
      await service.postVideoStatus('s1', { base64: 'QUJD', mimetype: 'video/mp4' }, { recipients: [] });
      await service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] });

      const types = hookManager.execute.mock.calls.map(([, data]) => (data as { type: string }).type);
      expect(types).toEqual(['status-text', 'status-image', 'status-video', 'status-voice']);
      expect(hookManager.execute.mock.calls.every(([event]) => event === 'message:sending')).toBe(true);
      expect(pacing.assertSendAllowed).toHaveBeenCalledTimes(4);
    });

    it('identifies itself as StatusService so a plugin can tell it from a chat send', async () => {
      await service.postTextStatus('s1', 'hello', { recipients: [] });

      const [, , context] = hookManager.execute.mock.calls[0] as unknown as [string, unknown, { source: string }];
      expect(context.source).toBe('StatusService');
    });

    it('blocks the post and never reaches the engine when a plugin refuses', async () => {
      hookManager.execute.mockResolvedValue({ continue: false, data: undefined });

      await expect(service.postTextStatus('s1', 'spam', { recipients: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      await expect(service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(engine.postTextStatus).not.toHaveBeenCalled();
      expect(engine.postVoiceStatus).not.toHaveBeenCalled();
    });

    it('sends the plugin-rewritten text rather than the original', async () => {
      hookManager.execute.mockResolvedValue({
        continue: true,
        data: { input: { text: 'redacted', options: { recipients: [] } } },
      });

      await service.postTextStatus('s1', 'secret', { recipients: [] });

      expect(engine.postTextStatus).toHaveBeenCalledWith('redacted', { recipients: [] });
    });

    it('sends plugin-rewritten media rather than the original, for image and video', async () => {
      hookManager.execute.mockResolvedValue({
        continue: true,
        data: { input: { media: { mimetype: 'image/png', data: 'UkVX' }, options: { recipients: [] } } },
      });

      await service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] });
      await service.postVideoStatus('s1', { base64: 'QUJD', mimetype: 'video/mp4' }, { recipients: [] });

      expect(engine.postImageStatus).toHaveBeenCalledWith({ mimetype: 'image/png', data: 'UkVX' }, { recipients: [] });
      expect(engine.postVideoStatus).toHaveBeenCalledWith({ mimetype: 'image/png', data: 'UkVX' }, { recipients: [] });
    });

    it('gives its pacing admission back when it is refused before the engine is asked', async () => {
      const settle = jest.fn();
      pacing.assertSendAllowed.mockResolvedValue(settle);

      hookManager.execute.mockResolvedValueOnce({ continue: false, data: undefined });
      await expect(service.postTextStatus('s1', 'hi', { recipients: [] })).rejects.toBeInstanceOf(BadRequestException);
      expect(settle.mock.calls).toEqual([[]]);

      hookManager.execute.mockResolvedValueOnce({
        continue: true,
        data: { input: { media: { mimetype: 'image/png', data: '../not/base64.png' }, options: { recipients: [] } } },
      });
      await expect(
        service.postImageStatus('s1', { base64: 'QQ', mimetype: 'image/png' }, { recipients: [] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(settle.mock.calls).toEqual([[], []]);
      expect(engine.postImageStatus).not.toHaveBeenCalled();
    });

    it.each([
      ['postTextStatus', () => service.postTextStatus('s1', 'hello', { recipients: [] })],
      ['postImageStatus', () => service.postImageStatus('s1', { base64: 'QUJD' }, { recipients: [] })],
      ['postVideoStatus', () => service.postVideoStatus('s1', { base64: 'QUJD' }, { recipients: [] })],
      ['postVoiceStatus', () => service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] })],
    ] as const)('hands the pacing admission of %s back once nothing proves to be posted', async (method, post) => {
      const settle = jest.fn();
      pacing.assertSendAllowed.mockResolvedValue(settle);
      await post();
      engine[method].mockRejectedValueOnce(new Error('timeout'));
      await expect(post()).rejects.toThrow('timeout');
      expect(settle).not.toHaveBeenCalled();

      for (const refused of [new EngineNotReadyError(), markNeverWritten(new Error('request-timeout'))]) {
        settle.mockClear();
        engine[method].mockRejectedValueOnce(refused);
        await expect(post()).rejects.toBe(refused);
        expect(settle.mock.calls).toEqual([[]]);
      }
    });

    // The chat path gates first and validates afterwards, so a rewritten chat payload is always
    // re-checked. The status path validates the caller's input before the gate, so the gate's
    // OUTPUT has to be re-checked explicitly or a plugin rewrite becomes a way past the byte cap.
    it('re-applies the media byte cap to a plugin rewrite', async () => {
      const previous = process.env.MEDIA_DOWNLOAD_MAX_BYTES;
      process.env.MEDIA_DOWNLOAD_MAX_BYTES = '2';
      hookManager.execute.mockResolvedValue({
        continue: true,
        data: { input: { media: { mimetype: 'image/png', data: 'QUJDREVGRw' }, options: { recipients: [] } } },
      });
      try {
        // The caller's own payload is within the cap; only the plugin's replacement exceeds it.
        await expect(
          service.postImageStatus('s1', { base64: 'QQ', mimetype: 'image/png' }, { recipients: [] }),
        ).rejects.toBeInstanceOf(PayloadTooLargeException);
        expect(engine.postImageStatus).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.MEDIA_DOWNLOAD_MAX_BYTES;
        else process.env.MEDIA_DOWNLOAD_MAX_BYTES = previous;
      }
    });

    it('strips a data-URI prefix a plugin reintroduces', async () => {
      hookManager.execute.mockResolvedValue({
        continue: true,
        data: {
          input: {
            media: { mimetype: 'image/png', data: 'data:image/png;base64,UkVX' },
            options: { recipients: [] },
          },
        },
      });

      await service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] });

      expect(engine.postImageStatus).toHaveBeenCalledWith({ mimetype: 'image/png', data: 'UkVX' }, { recipients: [] });
    });

    it.each(['   ', '\n\t  ', '===', 'data:image/png;base64,   '])(
      'rejects zero-byte base64 %j with BadRequestException without calling the engine or pacing failure breaker',
      async base64 => {
        await expect(
          service.postImageStatus('s1', { base64, mimetype: 'image/png' }, { recipients: [] }),
        ).rejects.toThrow('media must be an absolute http(s) URL or base64');
        await expect(
          service.postVideoStatus('s1', { base64, mimetype: 'video/mp4' }, { recipients: [] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.postVoiceStatus('s1', { base64 }, { recipients: [] })).rejects.toBeInstanceOf(
          BadRequestException,
        );

        expect(engine.postImageStatus).not.toHaveBeenCalled();
        expect(engine.postVideoStatus).not.toHaveBeenCalled();
        expect(engine.postVoiceStatus).not.toHaveBeenCalled();
        expect(pacing.recordSendFailure).not.toHaveBeenCalled();
        expect(pacing.recordSendSuccess).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['null media', null],
      ['undefined media', undefined],
      ['array media', ['QUJD']],
      ['empty mimetype', { mimetype: '', data: 'QUJD' }],
      ['whitespace mimetype', { mimetype: '   ', data: 'QUJD' }],
      ['empty data string', { mimetype: 'image/png', data: '' }],
      ['whitespace data string', { mimetype: 'image/png', data: '   ' }],
      ['null data', { mimetype: 'image/png', data: null }],
    ])(
      'rejects plugin rewrite producing %s with BadRequestException without tripping pacing.recordSendFailure',
      async (_label, rewrittenMedia) => {
        hookManager.execute.mockResolvedValue({
          continue: true,
          data: { input: { media: rewrittenMedia, options: { recipients: [] } } },
        });

        await expect(
          service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
          service.postVideoStatus('s1', { base64: 'QUJD', mimetype: 'video/mp4' }, { recipients: [] }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] })).rejects.toBeInstanceOf(
          BadRequestException,
        );

        expect(engine.postImageStatus).not.toHaveBeenCalled();
        expect(engine.postVideoStatus).not.toHaveBeenCalled();
        expect(engine.postVoiceStatus).not.toHaveBeenCalled();
        expect(pacing.recordSendFailure).not.toHaveBeenCalled();
        expect(pacing.recordSendSuccess).not.toHaveBeenCalled();
      },
    );
  });

  describe('send idempotency hand-over and failure classification', () => {
    const makeStore = () => {
      const events: string[] = [];
      const mocks = {
        claim: jest.fn().mockResolvedValue({ kind: 'claimed', id: 'claim-1' }),
        handOver: jest.fn().mockImplementation(() => {
          events.push('handOver');
          return Promise.resolve();
        }),
        complete: jest.fn().mockResolvedValue(undefined),
        release: jest.fn().mockResolvedValue(undefined),
        markFailed: jest.fn().mockResolvedValue(undefined),
      };
      return { events, mocks, store: mocks as unknown as SendIdempotencyService };
    };

    it('hands over the claim right before each engine status post', async () => {
      const ops: Array<[string, keyof typeof engine, () => Promise<unknown>]> = [
        ['text', 'postTextStatus', () => service.postTextStatus('s1', 'hello', { recipients: [] })],
        [
          'image',
          'postImageStatus',
          () => service.postImageStatus('s1', { base64: 'QUJD', mimetype: 'image/png' }, { recipients: [] }),
        ],
        [
          'video',
          'postVideoStatus',
          () => service.postVideoStatus('s1', { base64: 'QUJD', mimetype: 'video/mp4' }, { recipients: [] }),
        ],
        ['voice', 'postVoiceStatus', () => service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] })],
      ];

      for (const [kind, method, call] of ops) {
        const { events, mocks, store } = makeStore();
        engine[method].mockImplementationOnce(() => {
          events.push(`engine:${kind}`);
          return Promise.resolve({ statusId: `st-${kind}` });
        });

        await runIdempotentSend(store, { sessionId: 's1', key: `k-${kind}`, route: `send-${kind}`, body: {} }, call);

        expect(events).toEqual(['handOver', `engine:${kind}`]);
        expect(mocks.complete).toHaveBeenCalledWith('claim-1', { statusId: `st-${kind}` });
      }
    });

    it('does not call the engine when handOver refuses a stale claim, and releases the key', async () => {
      const { mocks, store } = makeStore();
      mocks.handOver.mockRejectedValueOnce(new ConflictException({ code: 'IDEMPOTENCY_KEY_IN_PROGRESS' }));

      await expect(
        runIdempotentSend(store, { sessionId: 's1', key: 'k-stale', route: 'send-text', body: {} }, () =>
          service.postTextStatus('s1', 'hello', { recipients: [] }),
        ),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(engine.postTextStatus).not.toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledWith('claim-1');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });

    it.each([
      ['wwebjs reload 409', PAGE_RELOADED_DURING_STATUS_POST],
      ['baileys connection lost 409', CONNECTION_LOST_DURING_STATUS_POST],
    ])('keeps the key failed when the engine throws %s after hand-over', async (_label, message) => {
      const { mocks, store } = makeStore();
      engine.postTextStatus.mockRejectedValueOnce(new EngineNotReadyError(message));

      await expect(
        runIdempotentSend(store, { sessionId: 's1', key: 'k-409', route: 'send-text', body: {} }, () =>
          service.postTextStatus('s1', 'hello', { recipients: [] }),
        ),
      ).rejects.toBeInstanceOf(EngineNotReadyError);

      expect(mocks.markFailed).toHaveBeenCalledWith('claim-1');
      expect(mocks.release).not.toHaveBeenCalled();
    });

    it('frees the key on SSRF-blocked 400 and EngineNotSupportedError 501', async () => {
      const ssrf = makeStore();
      engine.postImageStatus.mockRejectedValueOnce(new SsrfBlockedError('Blocked internal address: 169.254.169.254'));
      await expect(
        runIdempotentSend(ssrf.store, { sessionId: 's1', key: 'k-ssrf', route: 'send-image', body: {} }, () =>
          service.postImageStatus('s1', { url: 'http://169.254.169.254/latest' }, { recipients: [] }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(ssrf.mocks.release).toHaveBeenCalledWith('claim-1');
      expect(ssrf.mocks.markFailed).not.toHaveBeenCalled();

      const unsupported = makeStore();
      engine.postVoiceStatus.mockRejectedValueOnce(new EngineNotSupportedError('postVoiceStatus'));
      await expect(
        runIdempotentSend(unsupported.store, { sessionId: 's1', key: 'k-501', route: 'send-voice', body: {} }, () =>
          service.postVoiceStatus('s1', { base64: 'QUJD' }, { recipients: [] }),
        ),
      ).rejects.toBeInstanceOf(EngineNotSupportedError);
      expect(unsupported.mocks.release).toHaveBeenCalledWith('claim-1');
      expect(unsupported.mocks.markFailed).not.toHaveBeenCalled();
    });

    it('frees the key on EngineNotSentError and EngineThrottledError', async () => {
      for (const err of [new EngineNotSentError('socket closed before write'), new EngineThrottledError('429')]) {
        const { mocks, store } = makeStore();
        engine.postTextStatus.mockRejectedValueOnce(err);
        await expect(
          runIdempotentSend(store, { sessionId: 's1', key: 'k-free', route: 'send-text', body: {} }, () =>
            service.postTextStatus('s1', 'hello', { recipients: [] }),
          ),
        ).rejects.toBe(err);
        expect(mocks.release).toHaveBeenCalledWith('claim-1');
        expect(mocks.markFailed).not.toHaveBeenCalled();
      }
    });

    it('frees the key when pacing throws a transient database error before hand-over', async () => {
      const { mocks, store } = makeStore();
      const dbErr = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      pacing.assertSendAllowed.mockRejectedValueOnce(dbErr);

      await expect(
        runIdempotentSend(store, { sessionId: 's1', key: 'k-db-err', route: 'send-text', body: {} }, () =>
          service.postTextStatus('s1', 'hello', { recipients: [] }),
        ),
      ).rejects.toBe(dbErr);

      expect(engine.postTextStatus).not.toHaveBeenCalled();
      expect(mocks.handOver).not.toHaveBeenCalled();
      expect(mocks.release).toHaveBeenCalledWith('claim-1');
      expect(mocks.markFailed).not.toHaveBeenCalled();
    });
  });
});
