import { StreamableFile } from '@nestjs/common';
import { INTERCEPTORS_METADATA, RESPONSE_PASSTHROUGH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { Readable } from 'stream';
import type { Server } from 'http';
import request from 'supertest';
import { StatusController } from './status.controller';
import { StatusService } from './status.service';
import { SendIdempotencyInterceptor } from '../message/idempotency/send-idempotency.interceptor';
import { SendIdempotencyService } from '../message/idempotency/send-idempotency.service';
import type { Response } from 'express';

/**
 * `getStatusMedia` serves third-party bytes from the API origin, exactly like the chat-media route
 * (message.controller.spec.ts holds that pair). StatusService already reduces the Content-Type to
 * an inert set, but defense is layered: attachment means even a mimetype mistake can never render
 * as active content here. The header was held by nothing — deleting the line passed every suite.
 */
describe('StatusController — stored status media download', () => {
  // A fresh stream per call: the service hands over an opened file, which can be read once.
  const getStatusMedia = jest.fn(() =>
    Promise.resolve({ stream: Readable.from([Buffer.from('GIF89a')]), size: 6, mimetype: 'image/gif' }),
  );
  const controller = new StatusController({ getStatusMedia } as unknown as StatusService);

  // Express merges the object form of `res.set` into the header bag; accumulating mirrors that
  // regardless of how many calls the handler splits its headers across.
  const mediaResponseHeaders = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    const res = { set: (fields: Record<string, string>) => Object.assign(headers, fields) } as unknown as Response;
    await controller.getStatusMedia('session-1', 'falsestatus@status', res);
    return headers;
  };

  it('sends nosniff, so a wrong Content-Type cannot be re-interpreted as active content', async () => {
    expect((await mediaResponseHeaders())['X-Content-Type-Options']).toBe('nosniff');
  });

  it('sends the media as an attachment, so it is never rendered on the API origin', async () => {
    expect((await mediaResponseHeaders())['Content-Disposition']).toBe('attachment');
  });

  // The headers are set on the response object directly; the bytes travel in the returned
  // StreamableFile, which Nest only sends for a passthrough-declared response parameter.
  it('declares the response passthrough, so Nest sends the returned file rather than discarding it', () => {
    expect(Reflect.getMetadata(RESPONSE_PASSTHROUGH_METADATA, StatusController, 'getStatusMedia')).toBe(true);
  });

  it('returns the stored bytes as the response body', async () => {
    const res = { set: () => undefined } as unknown as Response;

    const body = await controller.getStatusMedia('session-1', 'falsestatus@status', res);

    expect(body).toBeInstanceOf(StreamableFile);
    expect(body.getHeaders().length).toBe(6);
    expect(Buffer.concat(await body.getStream().toArray())).toEqual(Buffer.from('GIF89a'));
  });
});

describe('StatusController - send idempotency', () => {
  it.each(['sendTextStatus', 'sendImageStatus', 'sendVideoStatus', 'sendVoiceStatus'] as const)(
    '%s declares @IdempotentSend() interceptor, Idempotency-Key header, and 422 response metadata',
    method => {
      const handler = Object.getOwnPropertyDescriptor(StatusController.prototype, method)!.value as object;
      const interceptors = (Reflect.getMetadata(INTERCEPTORS_METADATA, handler) ?? []) as unknown[];
      const params = (Reflect.getMetadata('swagger/apiParameters', handler) ?? []) as Array<{
        name?: string;
        in?: string;
      }>;
      const responses = (Reflect.getMetadata('swagger/apiResponse', handler) ?? {}) as Record<string, unknown>;

      expect(interceptors).toContain(SendIdempotencyInterceptor);
      expect(params).toContainEqual(expect.objectContaining({ name: 'Idempotency-Key', in: 'header' }));
      expect(Object.keys(responses)).toContain('422');
    },
  );

  it.each([
    ['send-text', 'postTextStatus', { text: 'hello' }],
    ['send-image', 'postImageStatus', { image: { url: 'https://example.com/a.jpg' } }],
    ['send-video', 'postVideoStatus', { video: { url: 'https://example.com/a.mp4' } }],
    ['send-voice', 'postVoiceStatus', { audio: { base64: 'T2dnUw==' } }],
  ] as const)(
    'replays identical %s retries and rejects key reuse with a different body (422)',
    async (slug, serviceMethod, payload) => {
      const records = new Map<string, { id: string; requestHash: string; status: string; body?: unknown }>();
      const store: Pick<SendIdempotencyService, 'claim' | 'complete' | 'markFailed' | 'release'> = {
        claim: jest.fn(({ sessionId, key, requestHash }: { sessionId: string; key: string; requestHash: string }) => {
          const composite = `${sessionId}:${key}`;
          const existing = records.get(composite);
          if (!existing) {
            const id = `id-${records.size + 1}`;
            records.set(composite, { id, requestHash, status: 'pending' });
            return Promise.resolve({ kind: 'claimed' as const, id });
          }
          if (existing.requestHash !== requestHash) return Promise.resolve({ kind: 'mismatch' as const });
          if (existing.status === 'completed') return Promise.resolve({ kind: 'replay' as const, body: existing.body });
          return Promise.resolve({ kind: 'in_progress' as const });
        }),
        complete: jest.fn((id: string, body: unknown) => {
          for (const rec of records.values()) {
            if (rec.id === id) {
              rec.status = 'completed';
              rec.body = body;
            }
          }
          return Promise.resolve();
        }),
        markFailed: jest.fn(() => Promise.resolve()),
        release: jest.fn((id: string) => {
          for (const [k, rec] of records.entries()) {
            if (rec.id === id) records.delete(k);
          }
          return Promise.resolve();
        }),
      };

      const result = { statusId: 'st-1', timestamp: '2026-12-17T00:00:00.000Z', expiresAt: '2026-12-18T00:00:00.000Z' };
      const stubMethod = jest.fn().mockResolvedValue(result);
      const moduleRef = await Test.createTestingModule({
        controllers: [StatusController],
        providers: [
          { provide: StatusService, useValue: { [serviceMethod]: stubMethod } },
          { provide: SendIdempotencyService, useValue: store },
        ],
      }).compile();
      const app = moduleRef.createNestApplication();
      await app.init();
      try {
        const first = await request(app.getHttpServer() as Server)
          .post(`/sessions/s1/status/${slug}`)
          .set('Idempotency-Key', `status-${slug}-1`)
          .send(payload)
          .expect(201);
        expect(first.body).toEqual(result);
        expect(first.headers['idempotent-replayed']).toBeUndefined();
        expect(stubMethod).toHaveBeenCalledTimes(1);

        const replay = await request(app.getHttpServer() as Server)
          .post(`/sessions/s1/status/${slug}`)
          .set('Idempotency-Key', `status-${slug}-1`)
          .send(payload)
          .expect(201);
        expect(replay.body).toEqual(result);
        expect(replay.headers['idempotent-replayed']).toBe('true');
        expect(stubMethod).toHaveBeenCalledTimes(1);

        const conflict = await request(app.getHttpServer() as Server)
          .post(`/sessions/s1/status/${slug}`)
          .set('Idempotency-Key', `status-${slug}-1`)
          .send({ ...payload, recipients: ['628111111111@c.us'] })
          .expect(422);
        expect((conflict.body as { code?: string }).code).toBe('IDEMPOTENCY_KEY_REUSED');
        expect(stubMethod).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    },
  );
});
