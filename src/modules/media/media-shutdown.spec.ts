import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';

jest.mock('node:child_process', () => {
  const actual = jest.requireActual<typeof import('node:child_process')>('node:child_process');
  return { ...actual, spawn: jest.fn(actual.spawn) };
});
import files from 'node:fs/promises';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { MediaConversionService } from './media-conversion.service';
import * as ffmpeg from './ffmpeg';
import * as remoteMedia from '../../common/media/load-remote-media';
import { EngineRegistry } from '../../engine/engine-registry.service';
import { Session } from '../session/entities/session.entity';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
};
const tick = () => new Promise<void>(done => setImmediate(done));

describe('media conversion shutdown', () => {
  const input = Buffer.from('tiny');
  let service: MediaConversionService;
  let run: jest.SpyInstance;
  let probe: jest.SpyInstance;

  beforeEach(() => {
    probe = jest.spyOn(ffmpeg, 'probeFfmpeg').mockResolvedValue(true);
    run = jest.spyOn(ffmpeg, 'runFfmpeg').mockResolvedValue(input);
    jest.spyOn(ffmpeg, 'killRunningConversions').mockImplementation(() => undefined);
    const config = {
      get: (key: string, fallback: unknown) =>
        key === 'mediaConversion.enabled' ? true : key === 'mediaConversion.concurrency' ? 1 : fallback,
    };
    service = new MediaConversionService(config as ConfigService, new EngineRegistry(), {
      findOne: jest.fn().mockResolvedValue(null),
    } as unknown as Repository<Session>);
  });
  afterEach(() => jest.restoreAllMocks());

  for (const method of ['convertToVoice', 'convertToVideo'] as const) {
    it(`${method} rejects parked work without invoking another runner`, async () => {
      const active = deferred<Buffer>();
      run.mockImplementationOnce(() => active.promise);
      const first = service[method]('session', { base64: input.toString('base64') });
      const second = service[method]('session', { base64: input.toString('base64') });
      const rejected = second.catch(error => error as { status: number });
      await tick();
      expect(run).toHaveBeenCalledTimes(1);
      service.onApplicationShutdown();
      expect(await rejected).toMatchObject({ status: 503 });
      active.resolve(input);
      await first;
      expect(run).toHaveBeenCalledTimes(1);
      await expect(service[method]('session', { base64: input.toString('base64') })).rejects.toMatchObject({
        status: 503,
      });
    });

    it(`${method} refuses an input that finishes loading after shutdown`, async () => {
      const loaded = deferred<{ data: Buffer; mimetype: string }>();
      const load = jest.spyOn(remoteMedia, 'loadRemoteMediaBuffer').mockReturnValue(loaded.promise);
      const pending = service[method]('session', { url: 'https://media.invalid/tiny.wav' });
      const rejected = pending.catch(error => error as { status: number });
      await tick();
      expect(load).toHaveBeenCalledTimes(1);
      service.onApplicationShutdown();
      loaded.resolve({ data: input, mimetype: 'audio/wav' });
      expect(await rejected).toMatchObject({ status: 503 });
      expect(run).not.toHaveBeenCalled();
    });

    it(`${method} refuses a successful availability probe that settles after shutdown`, async () => {
      const ready = deferred<boolean>();
      probe.mockReturnValue(ready.promise);
      const pending = service[method]('session', { base64: input.toString('base64') });
      const rejected = pending.catch(error => error as { status: number });
      service.onApplicationShutdown();
      ready.resolve(true);
      expect(await rejected).toMatchObject({ status: 503 });
      expect(run).not.toHaveBeenCalled();
    });
  }

  it('reports unavailable when the probe succeeds after shutdown', async () => {
    const ready = deferred<boolean>();
    probe.mockReturnValue(ready.promise);
    const pending = service.isAvailable();
    service.onApplicationShutdown();
    ready.resolve(true);
    expect(await pending).toBe(false);
    expect(await service.isAvailable()).toBe(false);
    expect(probe).toHaveBeenCalledTimes(1);
  });
});

describe('conversion process cancellation', () => {
  afterEach(() => {
    ffmpeg.resetFfmpegLimiters();
    jest.restoreAllMocks();
  });

  it('checks cancellation after input preparation and before spawning', async () => {
    const cancellation = new AbortController();
    const write = files.writeFile;
    jest.spyOn(files, 'writeFile').mockImplementation(async (...args) => {
      await write(...args);
      cancellation.abort();
    });
    const spawn = jest.spyOn(childProcess, 'spawn').mockImplementation(() => {
      throw new Error('A cancelled conversion must not spawn');
    });
    await expect(
      ffmpeg.runFfmpeg(Buffer.from('tiny'), 'bin', 'raw', [], {
        signal: cancellation.signal,
        ffmpegPath: 'unused',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('closes videoStickerLimiter during killRunningConversions so parked sticker jobs reject without spawning', async () => {
    const prevConc = process.env.MEDIA_CONVERSION_CONCURRENCY;
    process.env.MEDIA_CONVERSION_CONCURRENCY = '1';
    const spawned: Array<
      EventEmitter & { pid: number; kill: jest.Mock; stderr: { on: jest.Mock; destroy: jest.Mock } }
    > = [];
    let notifySpawned!: () => void;
    const spawnedOnce = new Promise<void>(resolve => (notifySpawned = resolve));
    const spawnMock = jest.mocked(childProcess.spawn);
    spawnMock.mockImplementation(() => {
      const emitter = new EventEmitter();
      const child = Object.assign(emitter, {
        pid: 424242,
        kill: jest.fn(),
        stderr: { on: jest.fn(), destroy: jest.fn() },
      });
      spawned.push(child);
      notifySpawned();
      return child as never;
    });
    const killSpy = jest.spyOn(process, 'kill').mockImplementation((() => true) as never);
    try {
      const first = ffmpeg.convertVideoToWebpSticker(Buffer.from('v1'), {
        ffmpegPath: 'ffmpeg',
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
      });
      await spawnedOnce;
      expect(spawned).toHaveLength(1);

      const parkedDecode = jest.fn();
      const parked = ffmpeg.runWithVideoStickerLimiter(async () => {
        parkedDecode();
        return ffmpeg.convertVideoToWebpSticker(Buffer.from('v2'), {
          ffmpegPath: 'ffmpeg',
          timeoutMs: 10_000,
          maxOutputBytes: 1024,
        });
      });
      const parkedErr = parked.catch(error => error as Error);

      ffmpeg.killRunningConversions();
      expect(await parkedErr).toMatchObject({ message: 'ConcurrencyLimiter closed' });
      // Parked job rejected before decoding/allocating or spawning a second child process.
      expect(parkedDecode).not.toHaveBeenCalled();
      expect(spawned).toHaveLength(1);

      // Simulate active child closing after kill.
      spawned[0].emit('close', null);
      await expect(first).rejects.toBeInstanceOf(ffmpeg.FfmpegConversionError);
      expect(spawned).toHaveLength(1);

      // Post-shutdown arrivals must stay sealed instead of lazily creating a fresh open limiter.
      await expect(ffmpeg.runWithVideoStickerLimiter(() => Promise.resolve('should-not-run'))).rejects.toMatchObject({
        message: 'ConcurrencyLimiter closed',
      });
      await expect(
        ffmpeg.convertVideoToWebpSticker(Buffer.from('v3'), {
          ffmpegPath: 'ffmpeg',
          timeoutMs: 10_000,
          maxOutputBytes: 1024,
        }),
      ).rejects.toMatchObject({ message: 'ConcurrencyLimiter closed' });
      expect(spawned).toHaveLength(1);
    } finally {
      ffmpeg.resetFfmpegLimiters();
      spawnMock.mockReset();
      killSpy.mockRestore();
      if (prevConc === undefined) delete process.env.MEDIA_CONVERSION_CONCURRENCY;
      else process.env.MEDIA_CONVERSION_CONCURRENCY = prevConc;
    }
  });

  it('falls back to child.kill(SIGKILL) when process-group kill throws on non-POSIX platforms', async () => {
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid: 515151,
      kill: jest.fn(),
      stderr: { on: jest.fn(), destroy: jest.fn() },
    });
    let notifySpawned!: () => void;
    const spawnedOnce = new Promise<void>(resolve => (notifySpawned = resolve));
    const spawnMock = jest.mocked(childProcess.spawn);
    spawnMock.mockImplementation(() => {
      notifySpawned();
      return child as never;
    });
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    });

    try {
      const pending = ffmpeg.runFfmpeg(Buffer.from('tiny'), 'bin', 'raw', [], {
        ffmpegPath: 'ffmpeg',
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
      });
      await spawnedOnce;

      ffmpeg.killRunningConversions();
      expect(killSpy).toHaveBeenCalledWith(-515151, 'SIGKILL');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);

      // killRunningConversions settles execute() immediately without waiting for a late 'close' event.
      await expect(pending).rejects.toBeInstanceOf(ffmpeg.FfmpegConversionError);

      // Sealed state prevents any new runFfmpeg spawn during shutdown.
      await expect(
        ffmpeg.runFfmpeg(Buffer.from('after-shutdown'), 'bin', 'raw', [], {
          ffmpegPath: 'ffmpeg',
          timeoutMs: 10_000,
          maxOutputBytes: 1024,
        }),
      ).rejects.toBeInstanceOf(ffmpeg.FfmpegConversionError);
      expect(spawnMock).toHaveBeenCalledTimes(1);
    } finally {
      ffmpeg.resetFfmpegLimiters();
      spawnMock.mockReset();
      killSpy.mockRestore();
    }
  });

  it('aborts an in-flight runFfmpeg child immediately when options.signal aborts', async () => {
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid: 616161,
      kill: jest.fn(),
      stderr: { on: jest.fn(), destroy: jest.fn() },
    });
    let notifySpawned!: () => void;
    const spawnedOnce = new Promise<void>(resolve => (notifySpawned = resolve));
    const spawnMock = jest.mocked(childProcess.spawn);
    spawnMock.mockImplementation(() => {
      notifySpawned();
      return child as never;
    });
    const killSpy = jest.spyOn(process, 'kill').mockImplementation(() => true);
    const ac = new AbortController();
    try {
      const pending = ffmpeg.runFfmpeg(Buffer.from('abort-me'), 'bin', 'raw', [], {
        ffmpegPath: 'ffmpeg',
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
        signal: ac.signal,
      });
      await spawnedOnce;
      ac.abort(new Error('caller cancelled'));
      await expect(pending).rejects.toThrow('caller cancelled');
      expect(killSpy).toHaveBeenCalledWith(-616161, 'SIGKILL');
      expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
    } finally {
      ffmpeg.resetFfmpegLimiters();
      spawnMock.mockReset();
      killSpy.mockRestore();
    }
  });

  it('seals limiters registered after closeFfmpegLimiters (first-ever baileys-audio-probe during shutdown)', async () => {
    const spawnMock = jest.mocked(childProcess.spawn);
    let audioDesc!: { seconds: number; waveform?: Uint8Array };
    let videoDesc!: { jpegThumbnail: string };
    try {
      let freshFfmpeg!: typeof import('./ffmpeg');
      let freshProbe!: typeof import('../../engine/adapters/baileys-audio-probe');
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        freshFfmpeg = require('./ffmpeg') as typeof import('./ffmpeg');
        /* eslint-disable @typescript-eslint/no-require-imports */
        freshProbe =
          require('../../engine/adapters/baileys-audio-probe') as typeof import('../../engine/adapters/baileys-audio-probe');
        /* eslint-enable @typescript-eslint/no-require-imports */
      });
      freshFfmpeg.closeFfmpegLimiters();
      audioDesc = await freshProbe.describeAudio(Buffer.from('audio'), true);
      videoDesc = await freshProbe.describeVideo(Buffer.from('video'));
      expect(audioDesc.seconds).toBe(0);
      expect(audioDesc.waveform).toBeInstanceOf(Uint8Array);
      expect(videoDesc.jpegThumbnail).toBeNull();
      expect(spawnMock).not.toHaveBeenCalled();
      freshFfmpeg.resetFfmpegLimiters();
    } finally {
      spawnMock.mockReset();
    }
  });
});
