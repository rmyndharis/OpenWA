import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { applyGlobalValidation } from '../src/config/app-validation';
import { AuthService } from '../src/modules/auth/auth.service';
import { ApiKeyRole } from '../src/modules/auth/entities/api-key.entity';
import { Session } from '../src/modules/session/entities/session.entity';
import { SessionOwnershipService } from '../src/modules/session/session-ownership.service';
import { noFileError } from '../src/engine/adapters/inbound-media-cap';
import { EngineRegistry } from '../src/engine/engine-registry.service';
import { BYTES, CHAT, described, FILE, ID } from './helpers/message-media-fetch';

/**
 * `POST .../messages/:chatId/:messageId/media` stores the file of an older message, which the GET on the same path
 * then serves. The rules of the storing have specs of their own; this holds the two routes to each other, and to the
 * keys that may call them, through the HTTP stack. The engine is a stub registered in the live EngineRegistry.
 */
describe('Fetching the file of a message (e2e)', () => {
  let app: INestApplication<App>;
  let sessionId: string;
  const keys: Record<string, string> = {};

  const download = jest.fn(() => Promise.resolve(FILE));
  const findMessageMedia = jest.fn(() => Promise.resolve({ message: described(), download }));

  const media = (method: 'get' | 'post', key: string, chatId = CHAT) =>
    request(app.getHttpServer())
      [method](`/api/sessions/${sessionId}/messages/${chatId}/${ID}/media`)
      .set('X-API-Key', keys[key]);

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    applyGlobalValidation(app);
    await app.init();

    const sessionRepo: Repository<Session> = app.get(getRepositoryToken(Session, 'data'));
    sessionId = (await sessionRepo.save(sessionRepo.create({ name: `e2e-media-fetch-${Date.now()}` }))).id;
    // As a started session: this node holds it, and its engine is the live one.
    expect(await app.get(SessionOwnershipService).claim(sessionId)).toBe(true);
    app.get(EngineRegistry).set(sessionId, { findMessageMedia } as never);

    const auth = app.get(AuthService);
    for (const [name, role, allowedChats] of [
      ['viewer', ApiKeyRole.VIEWER],
      ['operator', ApiKeyRole.OPERATOR],
      ['ofChat', ApiKeyRole.OPERATOR, [CHAT]],
      ['ofAnotherChat', ApiKeyRole.OPERATOR, ['628999@c.us']],
    ] as const) {
      const key = await auth.createApiKey({
        name: `e2e-media-fetch-${name}`,
        role,
        ...(allowedChats && { allowedChats: [...allowedChats] }),
      });
      keys[name] = key.rawKey;
    }
  });

  afterAll(async () => {
    await app?.close();
  });

  it('is for OPERATOR keys, within the chats of the key', async () => {
    await media('post', 'viewer').expect(403);
    await media('post', 'ofAnotherChat').expect(403);
    expect(findMessageMedia).not.toHaveBeenCalled();
  });

  it('names the setting that refuses a file', async () => {
    process.env.MEDIA_DOWNLOAD_ENABLED = 'false';
    try {
      const refused = await media('post', 'operator').expect(422);
      expect(refused.body).toMatchObject({
        statusCode: 422,
        code: 'REFUSED_BY_SETTING',
        setting: 'MEDIA_DOWNLOAD_ENABLED',
      });
    } finally {
      delete process.env.MEDIA_DOWNLOAD_ENABLED;
    }
    expect(findMessageMedia).not.toHaveBeenCalled();
  });

  // A client asks again once the session runs, and not at all for a message with no file.
  it('tells a message with no file from a session that is not started by a code', async () => {
    findMessageMedia.mockRejectedValueOnce(noFileError(ID));
    const refused = await media('post', 'operator').expect(400);
    expect(refused.body).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: `Message ${ID} has no file`,
      code: 'NO_MEDIA',
    });

    const status = await media('post', 'operator', 'status@broadcast').expect(400);
    expect(status.body).not.toHaveProperty('code');

    const engines = app.get(EngineRegistry);
    const engine = engines.get(sessionId)!;
    engines.delete(sessionId);
    try {
      const stopped = await media('post', 'operator').expect(400);
      expect(stopped.body).not.toHaveProperty('code');
    } finally {
      engines.set(sessionId, engine);
    }
  });

  it('stores the file once, and the read serves it from then on', async () => {
    await media('get', 'viewer').expect(404);

    const fetched = await media('post', 'ofChat').expect(200);
    expect(fetched.body).toEqual({ mimetype: 'image/jpeg', sizeBytes: BYTES.length, fetched: true });

    const read = await media('get', 'viewer').buffer(true).expect(200).expect('Content-Type', 'image/jpeg');
    expect(read.body).toEqual(BYTES);

    const again = await media('post', 'operator').expect(200);
    expect(again.body).toEqual({ mimetype: 'image/jpeg', sizeBytes: BYTES.length, fetched: false });
    expect(download).toHaveBeenCalledTimes(1);
  });
});
