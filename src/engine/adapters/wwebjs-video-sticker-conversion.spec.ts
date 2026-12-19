import { EventEmitter } from 'events';
import { BadRequestException } from '@nestjs/common';
import * as wwebjs from 'whatsapp-web.js';
import { WhatsAppWebJsAdapter } from './whatsapp-web-js.adapter';
import { EngineStatus } from '../interfaces/whatsapp-engine.interface';
import { EngineNotSentError } from '../../common/errors/engine-not-sent.error';
import { EnginePageError } from '../../common/errors/engine-page.error';
import { markEngineSendFailure } from '../../common/errors/engine-send-failure';
import { sendFailureProvesNothingSent } from '../../modules/message/idempotency/send-idempotency.interceptor';
import { countsTowardSendBreaker, sentNothing } from '../../modules/message/send-pacing.service';
import * as ffmpegModule from '../../modules/media/ffmpeg';
import { FfmpegConversionError, FfmpegSpawnError } from '../../modules/media/ffmpeg';
import * as loadRemoteMediaModule from '../../common/media/load-remote-media';

const { Client } = wwebjs as unknown as {
  Client: { prototype: { sendMessage: (...args: unknown[]) => Promise<unknown> } };
};

/**
 * Video stickers on whatsapp-web.js convert through the bounded OpenWA ffmpeg helper into image/webp
 * before Client.sendMessage is called, so whatsapp-web.js never invokes its unbounded fluent-ffmpeg
 * path. Input rejections become 400 and host faults / queue saturation become 503; both prove nothing
 * was sent and never count toward the send breaker.
 */
describe('bounded video sticker conversion on whatsapp-web.js', () => {
  const PHONE = '628123456789@c.us';
  const WEBP_BYTES = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ');

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const found = (id: string): { _serialized: string } => ({ _serialized: id });
  const video = (mimetype = 'video/mp4'): { data: string; mimetype: string; filename?: string } => ({
    data: Buffer.from('fake-mp4-bytes').toString('base64'),
    mimetype,
    filename: 'clip.mp4',
  });

  const build = (sendMessage: jest.Mock, getNumberId: jest.Mock = jest.fn().mockResolvedValue(found(PHONE))) => {
    const adapter = new WhatsAppWebJsAdapter({ sessionId: 's', sessionDataPath: './data/sessions', puppeteer: {} });
    (adapter as unknown as { status: EngineStatus }).status = EngineStatus.READY;
    (adapter as unknown as { client: unknown }).client = { getNumberId, sendMessage };
    return adapter;
  };

  const failureOf = (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => 'sent',
      (error: unknown) => error,
    );

  it('converts a video sticker through the bounded converter and sends image/webp to whatsapp-web.js', async () => {
    const convertSpy = jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockResolvedValue(WEBP_BYTES);
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ id: { _serialized: 'true_628123456789@c.us_VID1' }, timestamp: 10 });

    await expect(build(sendMessage).sendStickerMessage(PHONE, video())).resolves.toEqual({
      id: 'true_628123456789@c.us_VID1',
      timestamp: 10,
    });

    expect(convertSpy).toHaveBeenCalledTimes(1);
    expect(convertSpy).toHaveBeenCalledWith(Buffer.from('fake-mp4-bytes'));
    expect(sendMessage).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({
        mimetype: 'image/webp',
        data: WEBP_BYTES.toString('base64'),
        filename: 'clip.mp4',
      }),
      { sendMediaAsSticker: true },
    );
  });

  it('handles parameterized video MIME types such as video/mp4; codecs=avc1 and data URIs', async () => {
    const convertSpy = jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockResolvedValue(WEBP_BYTES);
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ id: { _serialized: 'true_628123456789@c.us_VID2' }, timestamp: 11 });

    await build(sendMessage).sendStickerMessage(PHONE, {
      mimetype: 'video/mp4; codecs=avc1',
      data: `data:video/mp4; codecs=avc1;base64,${Buffer.from('h264-clip').toString('base64')}`,
      filename: 'param.mp4',
    });

    expect(convertSpy).toHaveBeenCalledTimes(1);
    expect(convertSpy).toHaveBeenCalledWith(Buffer.from('h264-clip'));
    expect(sendMessage).toHaveBeenCalledWith(
      PHONE,
      expect.objectContaining({
        mimetype: 'image/webp',
        data: WEBP_BYTES.toString('base64'),
        filename: 'param.mp4',
      }),
      { sendMediaAsSticker: true },
    );
  });

  it.each([
    ['image/png', 'image/png'],
    ['image/webp', 'image/webp'],
    ['image/png; charset=binary', 'image/png'],
  ])('bypasses video conversion for non-video sticker %s', async (mimetype, expectedMime) => {
    const convertSpy = jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker');
    const sendMessage = jest
      .fn()
      .mockResolvedValue({ id: { _serialized: 'true_628123456789@c.us_IMG1' }, timestamp: 12 });

    await build(sendMessage).sendStickerMessage(PHONE, {
      data: Buffer.from('RIFF').toString('base64'),
      mimetype,
    });

    expect(convertSpy).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(PHONE, expect.objectContaining({ mimetype: expectedMime }), {
      sendMediaAsSticker: true,
    });
  });

  describe('bounded converter failure classification', () => {
    const BOUNDED_INPUT_REFUSED: Array<[string, Error]> = [
      [
        'an input ffmpeg cannot decode',
        new FfmpegConversionError('ffmpeg exited with code 1', 'in.bin: Invalid data found when processing input'),
      ],
      ['a truncated input', new FfmpegConversionError('ffmpeg exited with code 183', 'in.bin: moov atom not found')],
      ['a conversion timeout', new FfmpegConversionError('Conversion timed out after 60000ms')],
      [
        'output above the size cap',
        new FfmpegConversionError('Converted media is 52428801 bytes, above the 52428800 byte limit'),
      ],
      [
        'an audio-only video container (ffmpeg 7+)',
        new FfmpegConversionError(
          'ffmpeg exited with code 234',
          '[out#0/webp @ 0x1] Output file does not contain any stream\nError opening output file out.webp.\nError opening output files: Invalid argument',
        ),
      ],
      [
        'an audio-only video container (ffmpeg 6)',
        new FfmpegConversionError(
          'ffmpeg exited with code 1',
          'Output file #0 does not contain any stream\nError opening output file out.webp.',
        ),
      ],
    ];

    const BOUNDED_HOST_CANNOT_RUN: Array<[string, Error]> = [
      ['a missing or unstartable binary', new FfmpegSpawnError('Could not run ffmpeg: spawn ffmpeg ENOENT')],
      ['a build without libwebp', new FfmpegConversionError('ffmpeg exited with code 1', "Unknown encoder 'libwebp'")],
      [
        'a build without the webp muxer',
        new FfmpegConversionError('ffmpeg exited with code 1', "Unknown output format 'webp'"),
      ],
      [
        'an output ffmpeg cannot open',
        new FfmpegConversionError('ffmpeg exited with code 254', 'Error opening output file out.webp.'),
      ],
      ['a process killed by signal', new FfmpegConversionError('ffmpeg exited with code null')],
      ['a saturated conversion queue', new Error('ConcurrencyLimiter queue full')],
    ];

    describe.each([
      ['refused', BOUNDED_INPUT_REFUSED, BadRequestException, 400],
      ['unusable', BOUNDED_HOST_CANNOT_RUN, EngineNotSentError, 503],
    ] as const)('bounded ffmpeg %s', (_kind, cases, expected, status) => {
      it.each(cases)(
        'answers %i for %s before sendMessage, proving nothing was sent and skipping the breaker',
        async (_case, thrown) => {
          jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockRejectedValue(thrown);
          const sendMessage = jest.fn();

          const error = (await failureOf(build(sendMessage).sendStickerMessage(PHONE, video()))) as {
            getStatus(): number;
          };

          expect(sendMessage).not.toHaveBeenCalled();
          expect(error).toBeInstanceOf(expected);
          expect(error.getStatus()).toBe(status);
          expect(sentNothing(error)).toBe(true);
          expect(countsTowardSendBreaker(error)).toBe(false);
          expect(sendFailureProvesNothingSent(markEngineSendFailure(error))).toBe(true);
        },
      );
    });

    it('keeps host spawn details out of the caller error and records them in the log', async () => {
      jest
        .spyOn(ffmpegModule, 'convertVideoToWebpSticker')
        .mockRejectedValue(new FfmpegSpawnError('Could not run ffmpeg: spawn ffmpeg ENOENT'));
      const adapter = build(jest.fn());
      const warn = jest
        .spyOn((adapter as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined);

      const error = (await failureOf(adapter.sendStickerMessage(PHONE, video()))) as Error;

      expect(error).toBeInstanceOf(EngineNotSentError);
      expect(error.message).not.toContain('ENOENT');
      expect(warn).toHaveBeenCalledWith(
        'ffmpeg could not convert a video sticker on this host',
        expect.objectContaining({ reason: 'Could not run ffmpeg: spawn ffmpeg ENOENT' }),
      );
    });
  });

  describe('passes a send error of whatsapp-web.js through as the engine error it is', () => {
    it.each([
      ['a plain engine error', new Error('boom')],
      ['an error of the page', new Error('Evaluation failed: TypeError: x is not a function')],
      ['a message that only mentions ffmpeg', new Error('the engine said ffmpeg exited with code 1')],
    ])('leaves %s alone', async (_case, thrown) => {
      jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockResolvedValue(WEBP_BYTES);
      const error = await failureOf(build(jest.fn().mockRejectedValue(thrown)).sendStickerMessage(PHONE, video()));

      expect(error).toBe(thrown);
      expect(countsTowardSendBreaker(error)).toBe(true);
      expect(sentNothing(error)).toBe(false);
    });

    it('still reads an error the page threw as the page error it is', async () => {
      jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockResolvedValue(WEBP_BYTES);
      const thrown = new Error('page threw ' + JSON.stringify({ name: 'TypeError', message: 'x is not a function' }));

      const error = await failureOf(build(jest.fn().mockRejectedValue(thrown)).sendStickerMessage(PHONE, video()));

      expect(error).toBeInstanceOf(EnginePageError);
      expect(countsTowardSendBreaker(error)).toBe(true);
    });
  });

  describe('hands whatsapp-web.js only an image sticker', () => {
    const CASES: Array<[string, { data: string; mimetype: string }, string | undefined]> = [
      ['image/png', { data: Buffer.from('bytes').toString('base64'), mimetype: 'image/png' }, undefined],
      ['image/webp', { data: Buffer.from('bytes').toString('base64'), mimetype: 'image/webp' }, undefined],
      ['IMAGE/GIF', { data: Buffer.from('bytes').toString('base64'), mimetype: 'IMAGE/GIF' }, undefined],
      [
        'image/png; charset=binary',
        { data: Buffer.from('bytes').toString('base64'), mimetype: 'image/png; charset=binary' },
        undefined,
      ],
      ['video/mp4', { data: Buffer.from('bytes').toString('base64'), mimetype: 'video/mp4' }, undefined],
      ['VIDEO/MP4', { data: Buffer.from('bytes').toString('base64'), mimetype: 'VIDEO/MP4' }, undefined],
      [
        'video/mp4; codecs=avc1',
        { data: Buffer.from('bytes').toString('base64'), mimetype: 'video/mp4; codecs=avc1' },
        undefined,
      ],
      ['video/webm', { data: Buffer.from('bytes').toString('base64'), mimetype: 'video/webm' }, undefined],
      ['video/quicktime', { data: Buffer.from('bytes').toString('base64'), mimetype: 'video/quicktime' }, undefined],
      [
        'remote URL returning video/mp4',
        { data: 'https://files.example.com/clip.mp4', mimetype: 'application/octet-stream' },
        'video/mp4',
      ],
    ];

    it.each(CASES)('%s', async (_label, media, fetchedMimetype) => {
      if (fetchedMimetype) {
        jest
          .spyOn(loadRemoteMediaModule, 'loadRemoteMediaBuffer')
          .mockResolvedValue({ data: Buffer.from('bytes'), mimetype: fetchedMimetype });
      }
      jest.spyOn(ffmpegModule, 'convertVideoToWebpSticker').mockResolvedValue(WEBP_BYTES);
      const sendMessage = jest
        .fn()
        .mockResolvedValue({ id: { _serialized: 'true_628123456789@c.us_GUARD' }, timestamp: 13 });

      await build(sendMessage).sendStickerMessage(PHONE, media);

      const handed = (sendMessage.mock.calls as Array<[string, { mimetype: string }]>)[0][1].mimetype;
      // Util.formatToWebpSticker (whatsapp-web.js) tests `includes('image')` first and only enters its
      // fluent-ffmpeg branch when `!includes('image') && includes('video')`.
      expect(handed.includes('image')).toBe(true);
    });
  });

  describe('on the real send path with no ffmpeg binary on the host', () => {
    it('answers 503 before Client.sendMessage or the page is called', async () => {
      const savedPath = process.env.FFMPEG_PATH;
      process.env.FFMPEG_PATH = '/nonexistent-fc/ffmpeg';
      try {
        const pupPage = Object.assign(new EventEmitter(), { evaluate: jest.fn() });
        const library = { pupPage };
        const sendMessage = jest.fn((to: string, content: unknown, options: unknown) =>
          Client.prototype.sendMessage.call(library, to, content, options),
        );

        const error = await failureOf(build(sendMessage).sendStickerMessage(PHONE, video()));

        expect(error).toBeInstanceOf(EngineNotSentError);
        expect(sendMessage).not.toHaveBeenCalled();
        expect(pupPage.evaluate).not.toHaveBeenCalled();
        expect(sentNothing(error)).toBe(true);
        expect(countsTowardSendBreaker(error)).toBe(false);
      } finally {
        if (savedPath === undefined) delete process.env.FFMPEG_PATH;
        else process.env.FFMPEG_PATH = savedPath;
      }
    });
  });
});
