import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import type { Repository } from 'typeorm';
import {
  ALLOWED_CHATS_MAX,
  ALLOWED_IPS_MAX,
  ALLOWED_SESSIONS_MAX,
  ApiKeyResponseDto,
  CreateApiKeyDto,
  UpdateApiKeyDto,
} from './api-key.dto';
import { AuthService } from '../auth.service';
import { API_KEY_CAPABILITIES } from '../api-key-permissions';
import type { ApiKey } from '../entities/api-key.entity';
import type { ApiKeyUsageTracker } from '../api-key-usage-tracker.service';

const property = (dto: object, name: string) =>
  Reflect.getMetadata('swagger/apiModelProperties', dto, name) as {
    description?: string;
    nullable?: boolean;
    minLength?: number;
    maxLength?: number;
    maxItems?: number;
  };

describe('API key DTO contract', () => {
  it('describes keyPrefix with the length the service stores', async () => {
    const repository = { create: (row: ApiKey) => row, save: (row: ApiKey) => Promise.resolve(row) };
    const service = new AuthService(repository as unknown as Repository<ApiKey>, {} as ApiKeyUsageTracker, {} as never);
    const { apiKey } = await service.createApiKey({ name: 'probe' });

    expect(property(ApiKeyResponseDto.prototype, 'keyPrefix').description).toContain(
      `First ${apiKey.keyPrefix.length} characters`,
    );
  });

  it('declares null as the way to clear expiresAt, the only empty value validation accepts', async () => {
    expect(property(UpdateApiKeyDto.prototype, 'expiresAt').nullable).toBe(true);

    const errors = async (expiresAt: unknown) =>
      (await validate(plainToInstance(UpdateApiKeyDto, { expiresAt }))).map(error => error.property);
    expect(await errors(null)).toEqual([]);
    expect(await errors('')).toEqual(['expiresAt']);
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('publishes the name length bounds %p validates', dto => {
    expect(property(dto.prototype, 'name')).toEqual(expect.objectContaining({ minLength: 3, maxLength: 100 }));
  });

  // @ArrayMaxSize is runtime-only: a client generated from the schema learns the bound from maxItems or not at all.
  it.each([CreateApiKeyDto, UpdateApiKeyDto])('publishes the allowedChats bound of %p', dto => {
    expect(property(dto.prototype, 'allowedChats').maxItems).toBe(ALLOWED_CHATS_MAX);
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('bounds the allowedChats list of %p', async dto => {
    // Search binds one SQL parameter per expanded id and a socket holds at most 4096 rooms, two address
    // forms per phone, so an unbounded list made search answer 500 and every subscribe refuse.
    const errors = async (count: number) =>
      (
        await validate(
          plainToInstance(dto, {
            name: 'probe',
            allowedChats: Array.from({ length: count }, (_, index) => `62811${String(index).padStart(7, '0')}`),
          }),
        )
      ).map(error => error.property);
    expect(await errors(ALLOWED_CHATS_MAX)).toEqual([]);
    expect(await errors(ALLOWED_CHATS_MAX + 1)).toEqual(['allowedChats']);
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('publishes and holds the allowedIps bound of %p', async dto => {
    expect(property(dto.prototype, 'allowedIps').maxItems).toBe(ALLOWED_IPS_MAX);
    const errors = async (count: number) =>
      (
        await validate(
          plainToInstance(dto, {
            name: 'probe',
            allowedIps: Array.from({ length: count }, (_, index) => `10.0.${Math.floor(index / 256)}.${index % 256}`),
          }),
        )
      ).map(error => error.property);
    expect(await errors(ALLOWED_IPS_MAX)).toEqual([]);
    expect(await errors(ALLOWED_IPS_MAX + 1)).toEqual(['allowedIps']);
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('publishes and holds the allowedSessions bound of %p', async dto => {
    expect(property(dto.prototype, 'allowedSessions').maxItems).toBe(ALLOWED_SESSIONS_MAX);
    const errors = async (count: number) =>
      (
        await validate(
          plainToInstance(dto, { name: 'probe', allowedSessions: Array.from({ length: count }, (_, i) => `s${i}`) }),
        )
      ).map(error => error.property);
    expect(await errors(ALLOWED_SESSIONS_MAX)).toEqual([]);
    expect(await errors(ALLOWED_SESSIONS_MAX + 1)).toEqual(['allowedSessions']);
  });

  // An empty list is "no restriction" for these three fields, and class-transformer turned an object into an
  // empty list, so a map sent by mistake created a key that reached every chat, session and address.
  it.each([CreateApiKeyDto, UpdateApiKeyDto])('refuses a restriction list of %p given as an object', async dto => {
    for (const field of ['allowedChats', 'allowedSessions', 'allowedIps']) {
      for (const value of [{}, { '628111@c.us': true }]) {
        const errors = await validate(plainToInstance(dto, { name: 'probe', [field]: value }));
        expect(errors.map(e => e.property)).toEqual([field]);
        // An object is no list of unique entries either, as class-validator's own check answered.
        if (field !== 'allowedIps') expect(Object.keys(errors[0].constraints ?? {})).toContain('arrayUnique');
      }
    }
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])(
    'still takes the restriction lists of %p as lists, empty ones too',
    async dto => {
      const body = { name: 'probe', allowedChats: ['628111@c.us'], allowedSessions: [], allowedIps: ['10.0.0.0/8'] };
      expect(await validate(plainToInstance(dto, body))).toEqual([]);
      expect(plainToInstance(dto, body).allowedSessions).toEqual([]);
    },
  );

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('refuses a list of %p that names an entry twice', async dto => {
    const lists = {
      allowedSessions: ['s1', 's2'],
      allowedChats: ['628111@c.us', '628112@c.us'],
      deniedPermissions: API_KEY_CAPABILITIES.slice(0, 2),
    };
    for (const [field, distinct] of Object.entries(lists)) {
      expect(await validate(plainToInstance(dto, { name: 'probe', [field]: distinct }))).toEqual([]);
      const errors = await validate(plainToInstance(dto, { name: 'probe', [field]: [...distinct, distinct[0]] }));
      expect(errors.map(error => [error.property, error.constraints])).toEqual([
        [field, { arrayUnique: `All ${field}'s elements must be unique` }],
      ]);
    }
  });

  it.each([CreateApiKeyDto, UpdateApiKeyDto])('takes a long allowedSessions list of %p', async dto => {
    const count = 2000;
    let reads = 0;
    const sessions = new Proxy(
      Array.from({ length: count }, (_, index) => `s${index}`),
      {
        get: (target, key, receiver) => {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );

    expect(await validate(Object.assign(new dto(), { name: 'probe', allowedSessions: sessions }))).toEqual([]);
    expect(reads).toBeLessThan(count * 10);
  });
});
