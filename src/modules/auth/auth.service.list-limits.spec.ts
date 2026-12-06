import 'reflect-metadata';
import { DataSource, Repository } from 'typeorm';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { AuthService } from './auth.service';
import type { ApiKeyUsageTracker } from './api-key-usage-tracker.service';
import { ALLOWED_SESSIONS_MAX } from './dto';

/** The startup check of stored list lengths against a real better-sqlite3 database, where a mocked find shows nothing. */
describe('AuthService startup check of stored list lengths', () => {
  let ds: DataSource;
  let repo: Repository<ApiKey>;

  beforeAll(async () => {
    ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [ApiKey], synchronize: true });
    await ds.initialize();
    repo = ds.getRepository(ApiKey);
  });

  afterAll(async () => {
    await ds.destroy();
  });

  it('names an active key whose stored session list is longer than an update takes', async () => {
    const row = (name: string, isActive: boolean) =>
      repo.create({
        name,
        keyPrefix: name,
        keyHash: name,
        role: ApiKeyRole.OPERATOR,
        isActive,
        allowedIps: null,
        allowedSessions: Array.from({ length: ALLOWED_SESSIONS_MAX + 1 }, (_, index) => `s${index}`),
        expiresAt: null,
        usageCount: 0,
      });
    const [kept] = await repo.save([row('crm-bot', true), row('revoked-bot', false)]);
    const service = new AuthService(repo, {} as ApiKeyUsageTracker, {} as never);
    const warn = jest
      .spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
      .mockImplementation(() => undefined);

    await service.onApplicationBootstrap();

    expect(warn.mock.calls).toEqual([
      [
        expect.stringContaining('"crm-bot"'),
        expect.objectContaining({
          keyId: kept.id,
          field: 'allowedSessions',
          entries: ALLOWED_SESSIONS_MAX + 1,
          action: 'api_key_list_over_limit',
        }),
      ],
    ]);
  });
});
