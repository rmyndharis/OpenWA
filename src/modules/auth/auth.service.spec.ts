// Spread the real fs so every method passes through, but as configurable props the test can spy on
// (the bare `import * as fs` namespace is non-configurable, so jest.spyOn can't redefine its methods).
jest.mock('fs', () => ({ __esModule: true, ...jest.requireActual<typeof import('fs')>('fs') }));

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Repository, type QueryDeepPartialEntity } from 'typeorm';
import {
  BadRequestException,
  UnauthorizedException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { createHash, createHmac } from 'crypto';
import * as fs from 'fs';
import { AuthService, resolveSeedApiKey, bannerKeyLine, UnresolvedApiKeyException } from './auth.service';
import { ApiKeyUsageTracker } from './api-key-usage-tracker.service';
import { getRequestActor, runWithRequestId } from '../../common/services/request-context';
import { ActiveKeyIndex } from './active-key-index';
import { ApiKey, ApiKeyRole } from './entities/api-key.entity';
import { BrowserSession } from './entities/browser-session.entity';
import { ApiKeyCapability } from './api-key-permissions';
import { ALLOWED_CHATS_MAX, ALLOWED_IPS_MAX, ALLOWED_SESSIONS_MAX } from './dto';

// Helpers
const hashKey = (key: string) => createHash('sha256').update(key).digest('hex');

function createMockApiKey(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'uuid-1',
    name: 'Test Key',
    keyHash: hashKey('test-key'),
    keyPrefix: 'test-key-pre',
    role: ApiKeyRole.OPERATOR,
    allowedIps: null,
    allowedSessions: null,
    allowedChats: null,
    deniedPermissions: null,
    isActive: true,
    expiresAt: null,
    lastUsedAt: null,
    usageCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('resolveSeedApiKey (first-boot default admin key)', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.API_MASTER_KEY;
    delete process.env.ALLOW_DEV_API_KEY;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  it('uses API_MASTER_KEY verbatim when set', () => {
    process.env.API_MASTER_KEY = 'my-explicit-master-key';
    expect(resolveSeedApiKey()).toBe('my-explicit-master-key');
  });

  // validateApiKey hashes the trimmed key, so a seed hashed with a trailing newline (a Kubernetes secret
  // made --from-file) could never authenticate, and the non-empty table meant it was never reseeded.
  it('trims surrounding whitespace from API_MASTER_KEY so the seeded key can authenticate', () => {
    process.env.API_MASTER_KEY = '  my-explicit-master-key\n';
    expect(resolveSeedApiKey()).toBe('my-explicit-master-key');
  });

  it('treats a whitespace-only API_MASTER_KEY as unset and generates a key', () => {
    process.env.API_MASTER_KEY = '   ';
    expect(resolveSeedApiKey()).toMatch(/^owa_k1_[a-f0-9]{64}$/);
  });

  it('generates a random owa_k1_ key by default (no opt-in)', () => {
    expect(resolveSeedApiKey()).toMatch(/^owa_k1_[a-f0-9]{64}$/);
  });

  it('returns the fixed dev-admin-key only when ALLOW_DEV_API_KEY=true', () => {
    process.env.ALLOW_DEV_API_KEY = 'true';
    expect(resolveSeedApiKey()).toBe('dev-admin-key');
  });

  it('prefers API_MASTER_KEY over the dev opt-in', () => {
    process.env.API_MASTER_KEY = 'master-wins';
    process.env.ALLOW_DEV_API_KEY = 'true';
    expect(resolveSeedApiKey()).toBe('master-wins');
  });
});

describe('bannerKeyLine (startup banner key masking)', () => {
  const FULL = 'owa_k1_0123456789abcdef0123456789abcdef';

  it('prints the full key only when it was just created', () => {
    expect(bannerKeyLine(FULL, true)).toBe(FULL);
  });

  it('masks the key on subsequent boots — the full secret is never re-logged', () => {
    const line = bannerKeyLine(FULL, false, FULL.slice(0, 12));
    expect(line).not.toContain('0123456789abcdef'); // the secret tail must not appear
    expect(line.startsWith('owa_k1_0')).toBe(true); // a short fingerprint is fine
    expect(line).toMatch(/data[\\/]\.api-key/); // points the operator to the real source
    expect(line).not.toContain('dashboard'); // the dashboard only ever shows a key's prefix
  });

  // The tag is only known to be a tag when the stored row says the key was generated.
  it('prints no fingerprint unless the stored prefix says the key was generated', () => {
    for (const stored of [undefined, null, '', '(master key)', 'Acme-Prod-Ga']) {
      expect(bannerKeyLine(FULL, false, stored)).toMatch(/^\(full key in .*\.api-key\)$/);
    }
  });

  it('names the bootstrap key file BOOTSTRAP_KEY_FILE points at', () => {
    const original = process.env.BOOTSTRAP_KEY_FILE;
    process.env.BOOTSTRAP_KEY_FILE = '/run/secrets/openwa-key';
    try {
      expect(bannerKeyLine(FULL, false)).toContain('(full key in /run/secrets/openwa-key)');
    } finally {
      if (original === undefined) delete process.env.BOOTSTRAP_KEY_FILE;
      else process.env.BOOTSTRAP_KEY_FILE = original;
    }
  });

  it('points at the dashboard when there is no key to name', () => {
    expect(bannerKeyLine(null, false)).toBe('(check dashboard for keys)');
  });

  // A key is told from the placeholder by where it came from, not by how it starts: an API_MASTER_KEY may begin
  // with any character, an opening parenthesis and the placeholder's own words included.
  it('never takes a key for the placeholder by its first character', () => {
    for (const key of ['(Acme-Prod-Gateway-Master-2026-Q4!', '(check dashboard for keys)']) {
      expect(bannerKeyLine(key, false)).toMatch(/^\(full key in .*\.api-key\)$/);
    }
  });

  // An API_MASTER_KEY is taken verbatim, so its first characters are part of the secret, not a fixed tag.
  it('prints no part of an operator-chosen key on later boots', () => {
    const master = 'Acme-Prod-Gateway-Master-2026-Q4!';
    const line = bannerKeyLine(master, false);
    expect(line).not.toContain(master.slice(0, 4));
    expect(line).toMatch(/^\(full key in .*\.api-key\)$/);
  });
});

describe('AuthService', () => {
  let service: AuthService;
  let repository: jest.Mocked<Partial<Repository<ApiKey>>>;
  /** In-memory stand-in for the api_keys table, shared by the findOne/remove mocks and the
   * statement double below. */
  let keys: Map<string, ApiKey>;
  /** Statements whose write committed (affected = 1), newest last, with whether the last-admin
   * guard clause was bound — for assertions on what actually landed, and how. */
  let committedWrites: Array<{ mode: 'update' | 'delete'; patch?: Record<string, unknown>; guarded: boolean }>;
  /** The raw AND-fragment the last-admin guard binds, so the SQL predicate itself is asserted. */
  let lastAdminFragments: string[];
  let keyIndex: { refreshSoon: jest.Mock };

  beforeEach(async () => {
    keyIndex = { refreshSoon: jest.fn() };
    repository = {
      count: jest.fn(),
      find: jest.fn(),
      findOne: jest.fn(),
      create: jest.fn(),
      save: jest.fn(),
      update: jest.fn(),
      remove: jest.fn(),
      increment: jest.fn(),
      createQueryBuilder: jest.fn(),
    };
    setupKeys([]);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        ApiKeyUsageTracker,
        {
          provide: getRepositoryToken(ApiKey, 'main'),
          useValue: repository,
        },
        { provide: ActiveKeyIndex, useValue: keyIndex },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  // ── last-admin guard test double ──────────────────────────────────

  /**
   * In-memory stand-in for the api_keys table: findOne()/save()/remove() and the query-builder
   * double below are all backed by the same Map. The last-admin guard lives inside the guarded
   * SQL statement itself, so the double's execute() evaluates the guard and performs the write as
   * ONE synchronous step — mirroring the single atomic statement, so concurrency scenarios stay
   * deterministic (statements interleave only before or after that step, never inside it). Only
   * statements built through withLastAdminGuard carry the guard (the double mirrors the clause
   * onto the andWhere call); an unguarded statement always touches an existing row.
   */
  function setupKeys(seed: ApiKey[]): void {
    keys = new Map(seed.map(k => [k.id, k]));
    committedWrites = [];
    lastAdminFragments = [];
    (repository.findOne as jest.Mock).mockImplementation((options: { where: { id: string } }) =>
      Promise.resolve(keys.get(options.where.id) ?? null),
    );
    (repository.remove as jest.Mock).mockImplementation((key: ApiKey) => {
      keys.delete(key.id);
      return Promise.resolve(key);
    });
    (repository.save as jest.Mock).mockImplementation((key: ApiKey) => {
      keys.set(key.id, key);
      return Promise.resolve(key);
    });
    (repository.createQueryBuilder as jest.Mock).mockImplementation(() => {
      const qb = {
        mode: 'update' as 'update' | 'delete',
        patch: undefined as Record<string, unknown> | undefined,
        targetId: undefined as string | undefined,
        guarded: false,
        update() {
          this.mode = 'update';
          return this;
        },
        delete() {
          this.mode = 'delete';
          return this;
        },
        from() {
          return this;
        },
        set(patch: Record<string, unknown>) {
          this.patch = patch;
          return this;
        },
        where(_fragment: string, params: { id: string }) {
          this.targetId = params.id;
          return this;
        },
        andWhere(fragment: string) {
          this.guarded = true;
          lastAdminFragments.push(fragment);
          return this;
        },
        setParameters() {
          return this;
        },
        execute(): Promise<{ affected: number }> {
          const target = keys.get(this.targetId as string);
          if (!target) return Promise.resolve({ affected: 0 });
          const guardPasses =
            !this.guarded ||
            !isUsableAdminRow(target) ||
            [...keys.values()].some(
              k =>
                k.id !== target.id &&
                isUsableAdminRow(k) &&
                (!k.expiresAt || (!!target.expiresAt && k.expiresAt >= target.expiresAt)),
            );
          if (!guardPasses) return Promise.resolve({ affected: 0 });
          if (this.mode === 'delete') keys.delete(this.targetId as string);
          else Object.assign(target, this.patch ?? {});
          committedWrites.push({ mode: this.mode, patch: this.patch, guarded: this.guarded });
          return Promise.resolve({ affected: 1 });
        },
      };
      return qb;
    });
  }

  /** JS mirror of the guard's "usable admin" row predicate (the SQL definition lives in the
   * service): an active, unexpired ADMIN key with no session, chat OR capability scope. */
  function isUsableAdminRow(key: ApiKey): boolean {
    return (
      key.role === ApiKeyRole.ADMIN &&
      key.isActive &&
      (!key.expiresAt || key.expiresAt.getTime() > Date.now()) &&
      (!key.allowedSessions || key.allowedSessions.length === 0) &&
      (!key.allowedChats || key.allowedChats.length === 0) &&
      (!key.deniedPermissions || key.deniedPermissions.length === 0)
    );
  }

  function setupLiveAdmins(...ids: string[]): void {
    setupKeys(ids.map(id => createMockApiKey({ id, role: ApiKeyRole.ADMIN })));
  }

  // ── createApiKey ──────────────────────────────────────────────────

  describe('createApiKey', () => {
    it('should generate a key with owa_k1_ prefix and save to DB', async () => {
      const mockSaved = createMockApiKey({ name: 'My Key' });
      (repository.create as jest.Mock).mockReturnValue(mockSaved);
      (repository.save as jest.Mock).mockResolvedValue(mockSaved);

      const result = await service.createApiKey({ name: 'My Key' });

      expect(result.rawKey).toMatch(/^owa_k1_[a-f0-9]{64}$/);
      expect(result.apiKey).toBe(mockSaved);
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'My Key',
          role: ApiKeyRole.OPERATOR, // default
        }),
      );
    });

    it('should use the provided role instead of default', async () => {
      const mockSaved = createMockApiKey({ role: ApiKeyRole.ADMIN });
      (repository.create as jest.Mock).mockReturnValue(mockSaved);
      (repository.save as jest.Mock).mockResolvedValue(mockSaved);

      await service.createApiKey({ name: 'Admin Key', role: ApiKeyRole.ADMIN });

      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ role: ApiKeyRole.ADMIN }));
    });

    it('stores the blocked-capability list normalized, and NULL when nothing known was named', async () => {
      (repository.create as jest.Mock).mockImplementation((dto: Partial<ApiKey>) => ({ ...dto, id: 'uuid-new' }));
      (repository.save as jest.Mock).mockImplementation((key: ApiKey) => Promise.resolve(key));

      await service.createApiKey({
        name: 'no reads',
        deniedPermissions: [ApiKeyCapability.MESSAGES_READ, ApiKeyCapability.MESSAGES_READ],
      });
      expect(repository.create).toHaveBeenCalledWith(
        expect.objectContaining({ deniedPermissions: [ApiKeyCapability.MESSAGES_READ] }),
      );

      await service.createApiKey({ name: 'unblocked' });
      expect(repository.create).toHaveBeenLastCalledWith(expect.objectContaining({ deniedPermissions: null }));
    });

    it('should store the SHA-256 hash, not the raw key', async () => {
      const mockSaved = createMockApiKey();
      (repository.create as jest.Mock).mockReturnValue(mockSaved);
      (repository.save as jest.Mock).mockResolvedValue(mockSaved);

      const result = await service.createApiKey({ name: 'Test' });

      const expectedHash = hashKey(result.rawKey);
      expect(repository.create).toHaveBeenCalledWith(expect.objectContaining({ keyHash: expectedHash }));
    });

    // ISO 8601 week, ordinal and basic forms pass @IsDateString but are an Invalid Date to `new Date`,
    // which was stored as NaN and read back as an expiry that never arrives.
    it.each(['2020-W01-1', '2026-274', '20261001T101010Z'])('refuses an unparseable expiresAt %s', async expiresAt => {
      (repository.create as jest.Mock).mockImplementation((dto: Partial<ApiKey>) => ({ ...dto, id: 'uuid-new' }));

      await expect(service.createApiKey({ name: 'tmp', expiresAt })).rejects.toThrow(BadRequestException);
      expect(repository.save).not.toHaveBeenCalled();
    });
  });

  // ── findAll / findOne ─────────────────────────────────────────────

  describe('findAll', () => {
    it('should return all API keys ordered by createdAt DESC', async () => {
      const keys = [createMockApiKey(), createMockApiKey({ id: 'uuid-2' })];
      (repository.find as jest.Mock).mockResolvedValue(keys);

      const result = await service.findAll();

      expect(result).toHaveLength(2);
      expect(repository.find).toHaveBeenCalledWith({ order: { createdAt: 'DESC' } });
    });
  });

  describe('findOne', () => {
    it('should return the API key if found', async () => {
      const key = createMockApiKey();
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const result = await service.findOne('uuid-1');
      expect(result).toBe(key);
    });

    it('should throw NotFoundException if key not found', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.findOne('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  // ── update ────────────────────────────────────────────────────────

  describe('update', () => {
    it('should update only the provided fields', async () => {
      setupKeys([createMockApiKey({ id: 'uuid-1' })]);

      const result = await service.update('uuid-1', { name: 'Updated' });

      expect(result.name).toBe('Updated');
      expect(result.role).toBe(ApiKeyRole.OPERATOR); // unchanged
    });

    it('evicts active WebSocket sockets when allowedSessions narrows', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });
      setupKeys([createMockApiKey({ id: 'uuid-1', allowedSessions: ['sess-A', 'sess-B'] })]);

      await service.update('uuid-1', { allowedSessions: ['sess-A'] });

      expect(evictApiKey).toHaveBeenCalledWith('uuid-1', 'authorization_changed');
    });

    it('evicts active WebSocket sockets when the role changes', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });
      setupKeys([createMockApiKey({ id: 'uuid-1', role: ApiKeyRole.OPERATOR })]);

      await service.update('uuid-1', { role: ApiKeyRole.ADMIN });

      expect(evictApiKey).toHaveBeenCalledWith('uuid-1', 'authorization_changed');
    });

    // The stored name blocked every capability; the list set again blocks one.
    it('evicts active WebSocket sockets when a blocked name this release does not know is set again', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });
      setupKeys([
        createMockApiKey({ id: 'uuid-1', deniedPermissions: [ApiKeyCapability.MESSAGES_READ, 'future:cap' as never] }),
      ]);

      await service.update('uuid-1', { deniedPermissions: [ApiKeyCapability.MESSAGES_READ] });

      expect(evictApiKey).toHaveBeenCalledWith('uuid-1', 'authorization_changed');
    });

    it('does not evict on a benign (name-only) update', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });
      setupKeys([createMockApiKey({ id: 'uuid-1', name: 'original' })]);

      await service.update('uuid-1', { name: 'renamed' });

      expect(evictApiKey).not.toHaveBeenCalled();
    });

    it('rejects demoting or expiring the last usable admin', async () => {
      setupKeys([createMockApiKey({ id: 'uuid-1', role: ApiKeyRole.ADMIN })]);

      await expect(service.update('uuid-1', { role: ApiKeyRole.OPERATOR })).rejects.toThrow(/last active admin/i);
      await expect(
        service.update('uuid-1', { expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      ).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // neither write landed
    });

    it.each([ApiKeyRole.OPERATOR, ApiKeyRole.ADMIN])(
      'refuses an unparseable expiresAt on a %s key without writing it',
      async role => {
        setupKeys([
          createMockApiKey({ id: 'uuid-1', role }),
          createMockApiKey({ id: 'uuid-2', role: ApiKeyRole.ADMIN }),
        ]);

        await expect(service.update('uuid-1', { expiresAt: '2026-W40-1' })).rejects.toThrow(BadRequestException);
        expect(committedWrites).toHaveLength(0);
        expect((await service.findOne('uuid-1')).expiresAt).toBeNull();
      },
    );
  });

  // ── delete / revoke ───────────────────────────────────────────────

  describe('delete', () => {
    it('should remove the API key from DB', async () => {
      setupKeys([createMockApiKey()]);

      await service.delete('uuid-1');

      await expect(service.findOne('uuid-1')).rejects.toThrow(NotFoundException);
    });

    it('should throw NotFoundException for non-existent key', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.delete('nonexistent')).rejects.toThrow(NotFoundException);
    });

    it('evicts active WebSocket sockets authenticated with the deleted key', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });

      setupKeys([createMockApiKey()]);

      await service.delete('uuid-1');

      await expect(service.findOne('uuid-1')).rejects.toThrow(NotFoundException);
      expect(evictApiKey).toHaveBeenCalledWith('uuid-1', 'deleted');
    });

    it('rejects deleting the last usable admin but allows it when another usable admin exists', async () => {
      setupKeys([createMockApiKey({ id: 'uuid-1', role: ApiKeyRole.ADMIN })]);

      await expect(service.delete('uuid-1')).rejects.toThrow(/last active admin/i);

      setupKeys([
        createMockApiKey({ id: 'uuid-1', role: ApiKeyRole.ADMIN }),
        createMockApiKey({ id: 'uuid-2', role: ApiKeyRole.ADMIN }),
      ]);

      await expect(service.delete('uuid-1')).resolves.toBeUndefined();
      await expect(service.findOne('uuid-1')).rejects.toThrow(NotFoundException); // one delete committed
      await expect(service.findOne('uuid-2')).resolves.toBeDefined(); // the survivor is intact
    });
  });

  describe('active key index', () => {
    it('is refreshed after every key write', async () => {
      (repository.create as jest.Mock).mockImplementation((dto: Partial<ApiKey>) => ({ ...dto, id: 'uuid-new' }));
      await service.createApiKey({ name: 'new' });
      expect(keyIndex.refreshSoon).toHaveBeenCalledTimes(1);

      setupKeys([createMockApiKey({ id: 'uuid-1' }), createMockApiKey({ id: 'uuid-2' })]);
      await service.update('uuid-1', { name: 'renamed' });
      expect(keyIndex.refreshSoon).toHaveBeenCalledTimes(2);
      await service.revoke('uuid-1');
      expect(keyIndex.refreshSoon).toHaveBeenCalledTimes(3);
      await service.delete('uuid-2');
      expect(keyIndex.refreshSoon).toHaveBeenCalledTimes(4);
    });
  });

  describe('revoke', () => {
    it('should set isActive to false', async () => {
      setupKeys([createMockApiKey({ id: 'uuid-1', isActive: true })]);

      const result = await service.revoke('uuid-1');

      expect(result.isActive).toBe(false);
    });

    it('evicts active WebSocket sockets authenticated with the revoked key', async () => {
      const evictApiKey = jest.fn();
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockReturnValue({ evictApiKey });

      setupKeys([createMockApiKey({ id: 'uuid-1', isActive: true })]);

      await service.revoke('uuid-1');

      expect((await service.findOne('uuid-1')).isActive).toBe(false);
      expect(evictApiKey).toHaveBeenCalledWith('uuid-1', 'revoked');
    });

    it('does not roll back the revoke if WebSocket eviction throws (best-effort)', async () => {
      jest
        .spyOn((service as unknown as { moduleRef: { get: (...a: unknown[]) => unknown } }).moduleRef, 'get')
        .mockImplementation(() => {
          throw new Error('gateway unavailable');
        });

      setupKeys([createMockApiKey({ id: 'uuid-1', isActive: true })]);

      const result = await service.revoke('uuid-1');

      expect(result.isActive).toBe(false); // revoke still succeeded
    });

    it('rejects revoking the last usable admin', async () => {
      setupKeys([createMockApiKey({ id: 'uuid-1', role: ApiKeyRole.ADMIN, isActive: true })]);

      await expect(service.revoke('uuid-1')).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the write never landed
      expect((await service.findOne('uuid-1')).isActive).toBe(true);
    });
  });

  // ── last-admin guard under concurrency ─────────────────────────────

  describe('last-admin guard under concurrency', () => {
    const outcomes = (results: PromiseSettledResult<unknown>[]) => ({
      succeeded: results.filter(r => r.status === 'fulfilled'),
      conflicts: results.filter(r => r.status === 'rejected' && r.reason instanceof ConflictException),
    });

    it('rejects exactly one of two concurrent deletes against the last two admins', async () => {
      setupLiveAdmins('admin-a', 'admin-b');

      // Without statement-level guard+write, both checks run before either delete commits and both
      // pass.
      const results = await Promise.allSettled([service.delete('admin-a'), service.delete('admin-b')]);

      const { succeeded, conflicts } = outcomes(results);
      expect(succeeded).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      const survivors = await Promise.allSettled([service.findOne('admin-a'), service.findOne('admin-b')]);
      expect(survivors.filter(r => r.status === 'fulfilled')).toHaveLength(1); // one admin survives — no lockout
    });

    it('rejects exactly one of a concurrent demote and revoke against the last two admins', async () => {
      setupLiveAdmins('admin-a', 'admin-b');

      const results = await Promise.allSettled([
        service.update('admin-a', { role: ApiKeyRole.OPERATOR }),
        service.revoke('admin-b'),
      ]);

      const { succeeded, conflicts } = outcomes(results);
      expect(succeeded).toHaveLength(1);
      expect(conflicts).toHaveLength(1);
      // The loser's write never happened: exactly one capability-stripping write in total.
      const strippingWrites = committedWrites.filter(
        w =>
          w.mode === 'delete' ||
          (w.patch?.role !== undefined && w.patch.role !== ApiKeyRole.ADMIN) ||
          w.patch?.isActive === false,
      );
      expect(strippingWrites).toHaveLength(1);
    });

    it('lets concurrent deletes proceed when another usable admin remains', async () => {
      setupLiveAdmins('admin-a', 'admin-b', 'admin-c');

      const results = await Promise.allSettled([service.delete('admin-a'), service.delete('admin-b')]);

      const { succeeded, conflicts } = outcomes(results);
      expect(succeeded).toHaveLength(2);
      expect(conflicts).toHaveLength(0);
      await expect(service.findOne('admin-a')).rejects.toThrow(NotFoundException);
      await expect(service.findOne('admin-b')).rejects.toThrow(NotFoundException);
    });

    it('lets the guard pass non-admin mutations and runs a benign admin update unguarded', async () => {
      setupKeys([
        createMockApiKey({ id: 'op-del', role: ApiKeyRole.OPERATOR }),
        createMockApiKey({ id: 'op-rev', role: ApiKeyRole.OPERATOR }),
        createMockApiKey({ id: 'op-demote', role: ApiKeyRole.OPERATOR }),
        createMockApiKey({ id: 'adm-1', role: ApiKeyRole.ADMIN }),
      ]);

      await service.delete('op-del'); // non-admin delete
      await service.revoke('op-rev'); // non-admin revoke
      await service.update('op-demote', { role: ApiKeyRole.VIEWER }); // demote of a non-admin
      await service.update('adm-1', { name: 'renamed' }); // benign update of an admin

      // Delete, revoke and demote carry the guard whatever role the pre-read saw, and it passes on
      // a row that is not a usable admin. The benign admin rename runs unguarded even though the
      // target IS a usable admin, because a non-stripping patch cannot strand the system.
      expect(committedWrites.map(w => [w.mode, w.guarded])).toEqual([
        ['delete', true],
        ['update', true],
        ['update', true],
        ['update', false],
      ]);
      await expect(service.findOne('op-del')).rejects.toThrow(NotFoundException);
      expect((await service.findOne('op-rev')).isActive).toBe(false);
    });
  });

  // ── racing mutations on the unguarded paths ───────────────────────

  describe('racing mutations on unguarded targets', () => {
    // Both scenarios model the same interleaving: the pre-read (findOne #1) returns a STALE
    // snapshot, a concurrent mutation has already committed into the table by the time the
    // write runs. The write must carry only its own patch — a full-entity save from the stale
    // snapshot would resurrect the concurrent commit.
    it('a rename does not resurrect a concurrent revoke: the write carries only name', async () => {
      setupKeys([createMockApiKey({ id: 'op-1', role: ApiKeyRole.OPERATOR, isActive: false, name: 'original' })]);
      (repository.findOne as jest.Mock).mockResolvedValueOnce(
        createMockApiKey({ id: 'op-1', role: ApiKeyRole.OPERATOR, isActive: true, name: 'original' }), // stale pre-read
      );

      const result = await service.update('op-1', { name: 'renamed' });

      expect(result.name).toBe('renamed');
      expect(result.isActive).toBe(false); // the revoke survives the rename
      expect((await service.findOne('op-1')).isActive).toBe(false); // in the table, not just the reply
    });

    it('a revoke does not clobber a concurrent rename: isActive is the only column written', async () => {
      setupKeys([createMockApiKey({ id: 'op-1', role: ApiKeyRole.OPERATOR, isActive: true, name: 'renamed-by-peer' })]);
      (repository.findOne as jest.Mock).mockResolvedValueOnce(
        createMockApiKey({ id: 'op-1', role: ApiKeyRole.OPERATOR, isActive: true, name: 'original' }), // stale pre-read
      );

      const result = await service.revoke('op-1');

      expect(result.isActive).toBe(false);
      expect(result.name).toBe('renamed-by-peer'); // the concurrent rename survives the revoke
      expect((await service.findOne('op-1')).name).toBe('renamed-by-peer');
    });

    // The pre-read saw an operator, but a concurrent promotion (and the delete of the old admin) has
    // committed by the time the write runs: the target is now the last usable admin, and the guard
    // must judge that live row rather than the stale role.
    describe('a target promoted to the last usable admin after the pre-read', () => {
      beforeEach(() => {
        setupKeys([createMockApiKey({ id: 'key-b', role: ApiKeyRole.ADMIN })]);
        (repository.findOne as jest.Mock).mockResolvedValueOnce(
          createMockApiKey({ id: 'key-b', role: ApiKeyRole.OPERATOR }), // stale pre-read
        );
      });

      it('refuses to scope it', async () => {
        await expect(service.update('key-b', { allowedSessions: ['s1'] })).rejects.toThrow(ConflictException);
        expect(committedWrites).toHaveLength(0);
      });

      it('refuses to revoke it', async () => {
        await expect(service.revoke('key-b')).rejects.toThrow(ConflictException);
        expect(committedWrites).toHaveLength(0);
      });

      it('refuses to delete it', async () => {
        await expect(service.delete('key-b')).rejects.toThrow(ConflictException);
        await expect(service.findOne('key-b')).resolves.toBeDefined();
      });
    });
  });

  // ── last-admin invariant vs session-scoped admins ─────────────────

  describe('last-admin invariant vs session-scoped admins', () => {
    // Key-lifecycle routes are fenced behind @RequireUnscopedKey, so a session-scoped admin can
    // never manage keys: it must NOT count as a surviving admin, and scoping the last unscoped
    // admin must be rejected like a demotion — otherwise the system locks itself out for good.
    const unscopedAdmin = (id: string) => createMockApiKey({ id, role: ApiKeyRole.ADMIN });
    const scopedAdmin = (id: string) => createMockApiKey({ id, role: ApiKeyRole.ADMIN, allowedSessions: ['sess-1'] });
    // A chat-scoped admin is likewise fenced out of key management (its routes are not
    // @ChatScoped, so the guard refuses it), so it must not count as a usable admin either.
    const chatScopedAdmin = (id: string) =>
      createMockApiKey({ id, role: ApiKeyRole.ADMIN, allowedChats: ['123@g.us'] });
    // A capability-scoped admin is fenced out of key management too (those routes carry no
    // capability tag), so it must not count as a usable admin either.
    const permissionScopedAdmin = (id: string) =>
      createMockApiKey({ id, role: ApiKeyRole.ADMIN, deniedPermissions: [ApiKeyCapability.MESSAGES_SEND] });

    it('rejects deleting the last unscoped admin even while a session-scoped admin survives', async () => {
      setupKeys([unscopedAdmin('admin-a'), scopedAdmin('admin-scoped')]);

      await expect(service.delete('admin-a')).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the refused delete never landed
      await expect(service.findOne('admin-a')).resolves.toBeDefined();
    });

    it('rejects revoking the last unscoped admin even while a session-scoped admin survives', async () => {
      setupKeys([unscopedAdmin('admin-a'), scopedAdmin('admin-scoped')]);

      await expect(service.revoke('admin-a')).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the refused write never landed
    });

    it('rejects demoting the last unscoped admin even while a session-scoped admin survives', async () => {
      setupKeys([unscopedAdmin('admin-a'), scopedAdmin('admin-scoped')]);

      await expect(service.update('admin-a', { role: ApiKeyRole.OPERATOR })).rejects.toThrow(/last active admin/i);
    });

    it('rejects scoping the last unscoped admin — the same capability-stripping as a demotion', async () => {
      setupKeys([unscopedAdmin('admin-a'), scopedAdmin('admin-scoped')]);

      await expect(service.update('admin-a', { allowedSessions: ['sess-9'] })).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the refused write never landed
    });

    it('treats an empty allowedSessions write as unscoped — not capability-stripping', async () => {
      setupKeys([unscopedAdmin('admin-a')]);

      await expect(service.update('admin-a', { allowedSessions: [] })).resolves.toBeDefined();
    });

    it('lets a session-scoped admin be deleted — it never counted toward the invariant', async () => {
      setupKeys([unscopedAdmin('admin-a'), scopedAdmin('admin-scoped')]);

      await expect(service.delete('admin-scoped')).resolves.toBeUndefined();
      await expect(service.findOne('admin-scoped')).rejects.toThrow(NotFoundException);
      await expect(service.findOne('admin-a')).resolves.toBeDefined();
    });

    it('the guard SQL excludes a chat-scoped key (the predicate the database actually runs)', async () => {
      // The isUsableAdminRow mirror above cannot prove the SQL: the string is never executed by the
      // mock. Assert the AND-fragment the guard binds names allowedChats, so dropping the clause
      // fails here rather than in production.
      setupKeys([unscopedAdmin('admin-a'), chatScopedAdmin('admin-chat')]);

      await expect(service.update('admin-a', { role: ApiKeyRole.OPERATOR })).rejects.toThrow(/last active admin/i);
      expect(lastAdminFragments.join(' ')).toContain('allowedChats');
    });

    it('rejects deleting the last unscoped admin even while a chat-scoped admin survives', async () => {
      setupKeys([unscopedAdmin('admin-a'), chatScopedAdmin('admin-chat')]);

      await expect(service.delete('admin-a')).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the refused delete never landed
      await expect(service.findOne('admin-a')).resolves.toBeDefined();
    });

    it('rejects scoping the last unscoped admin to chats — the same capability-stripping', async () => {
      setupKeys([unscopedAdmin('admin-a'), chatScopedAdmin('admin-chat')]);

      await expect(service.update('admin-a', { allowedChats: ['123@g.us'] })).rejects.toThrow(/last active admin/i);
      expect(committedWrites).toHaveLength(0); // the refused write never landed
    });

    it('the guard SQL excludes a capability-scoped key', async () => {
      setupKeys([unscopedAdmin('admin-a'), permissionScopedAdmin('admin-perm')]);

      await expect(service.update('admin-a', { role: ApiKeyRole.OPERATOR })).rejects.toThrow(/last active admin/i);
      expect(lastAdminFragments.join(' ')).toContain('deniedPermissions');
    });

    it('rejects scoping the last unscoped admin to capabilities — the same capability-stripping', async () => {
      setupKeys([unscopedAdmin('admin-a'), permissionScopedAdmin('admin-perm')]);

      await expect(service.update('admin-a', { deniedPermissions: [ApiKeyCapability.MESSAGES_READ] })).rejects.toThrow(
        /last active admin/i,
      );
      expect(committedWrites).toHaveLength(0); // the refused write never landed
    });

    it('treats an empty blocked-capability write as nothing blocked — not capability-stripping', async () => {
      setupKeys([unscopedAdmin('admin-a')]);

      await expect(service.update('admin-a', { deniedPermissions: [] })).resolves.toBeDefined();
    });

    it('lets a capability-scoped admin be deleted — it never counted toward the invariant', async () => {
      setupKeys([unscopedAdmin('admin-a'), permissionScopedAdmin('admin-perm')]);

      await expect(service.delete('admin-perm')).resolves.toBeUndefined();
      await expect(service.findOne('admin-a')).resolves.toBeDefined();
    });

    it('lets a chat-scoped admin be deleted — it never counted toward the invariant', async () => {
      setupKeys([unscopedAdmin('admin-a'), chatScopedAdmin('admin-chat')]);

      await expect(service.delete('admin-chat')).resolves.toBeUndefined();
      await expect(service.findOne('admin-a')).resolves.toBeDefined();
    });

    it('allows stripping an unscoped admin when another unscoped admin remains', async () => {
      setupKeys([unscopedAdmin('admin-a'), unscopedAdmin('admin-b'), scopedAdmin('admin-scoped')]);

      await expect(service.update('admin-a', { allowedSessions: ['sess-9'] })).resolves.toBeDefined();
    });

    it('evaluates the guard against the row’s live state, not the pre-read snapshot', async () => {
      // The pre-read sees a usable admin; by the time the guarded statement runs, a concurrent
      // mutation has already demoted it. The guard reads the row's CURRENT state inside the
      // statement (the table double below), so there is no spurious conflict — the delete goes
      // through and the demoted key is gone.
      setupKeys([createMockApiKey({ id: 'admin-a', role: ApiKeyRole.OPERATOR })]);
      (repository.findOne as jest.Mock).mockResolvedValueOnce(
        createMockApiKey({ id: 'admin-a', role: ApiKeyRole.ADMIN }), // stale pre-read
      );

      await expect(service.delete('admin-a')).resolves.toBeUndefined();
      await expect(service.findOne('admin-a')).rejects.toThrow(NotFoundException);
    });
  });

  // ── validateApiKey ────────────────────────────────────────────────

  describe('validateApiKey', () => {
    it('should return the API key for a valid raw key', async () => {
      const rawKey = 'test-key';
      const key = createMockApiKey({ keyHash: hashKey(rawKey) });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.save as jest.Mock).mockImplementation(k => Promise.resolve(k));

      const result = await service.validateApiKey(rawKey);

      expect(result.id).toBe(key.id);
      expect(result.usageCount).toBe(1);
      expect(result.lastUsedAt).toBeInstanceOf(Date);
    });

    it('accepts a key padded with whitespace, as HTTP header parsing already does', async () => {
      // A key pasted with a stray space authenticates over REST (header values are trimmed in
      // transit) and must authenticate over the WebSocket handshake too, which carries the
      // literal string from the CONNECT payload.
      const rawKey = 'padded-key';
      const key = createMockApiKey({ keyHash: hashKey(rawKey) });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.save as jest.Mock).mockImplementation(k => Promise.resolve(k));

      await expect(service.validateApiKey(` ${rawKey}\n`)).resolves.toMatchObject({ id: key.id });
    });

    it('leaves the usage stats alone when the caller opts out of recording', async () => {
      const rawKey = 'gate-key';
      const key = createMockApiKey({ keyHash: hashKey(rawKey), lastUsedAt: new Date(Date.now() - 5 * 60_000) });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const result = await service.validateApiKey(rawKey, undefined, undefined, { recordUsage: false });

      expect(result.id).toBe(key.id);
      expect(result.usageCount).toBe(0);
      expect(repository.update).not.toHaveBeenCalled();
      expect(repository.increment).not.toHaveBeenCalled();
    });

    it('coalesces the usage-stat write within the throttle window', async () => {
      const rawKey = 'recent-key';
      const seen = new Date(Date.now() - 1000); // inside the throttle window
      const key = createMockApiKey({ keyHash: hashKey(rawKey), lastUsedAt: seen, usageCount: 5 });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const result = await service.validateApiKey(rawKey);

      expect(repository.update).not.toHaveBeenCalled(); // throttled — no DB write this request
      expect(result.usageCount).toBe(6); // but the count is still reflected in-memory
      expect(result.lastUsedAt!.getTime()).toBeGreaterThan(seen.getTime()); // and so is the stamp
    });

    it('flushes the usage-stat write once the throttle window has elapsed', async () => {
      const rawKey = 'stale-key';
      const key = createMockApiKey({
        keyHash: hashKey(rawKey),
        lastUsedAt: new Date(Date.now() - 5 * 60_000),
        usageCount: 5,
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.update as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.validateApiKey(rawKey);

      // Scoped to the usage columns: persisting the whole entity here would write back the
      // authorisation state this request loaded, reverting any concurrent administrator change.
      const [criteria, patch] = (repository.update as jest.Mock).mock.calls[0] as [
        { id: string },
        QueryDeepPartialEntity<ApiKey>,
      ];
      expect(criteria).toEqual({ id: key.id });
      expect(Object.keys(patch).sort()).toEqual(['lastUsedAt', 'usageCount']);
      // An increment by this request's delta, not the loaded value plus it.
      expect((patch.usageCount as () => string)()).toBe('"usageCount" + 1');
      expect(repository.save).not.toHaveBeenCalled();
    });

    it('should throw UnauthorizedException for invalid key', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);

      await expect(service.validateApiKey('wrong-key')).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException for revoked key', async () => {
      const key = createMockApiKey({ isActive: false, keyHash: hashKey('revoked') });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      await expect(service.validateApiKey('revoked')).rejects.toThrow('API key is revoked');
    });

    // Only a key that matches no row is marked unresolved, so its audit row may be sampled per IP; a
    // rejection of a stored key must stay a plain 401 so every attempt is audited.
    it('marks only an unknown key as unresolved, keeping the UnauthorizedException name', async () => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);
      const unknown = await service.validateApiKey('wrong-key').catch((err: unknown) => err);
      expect(unknown).toBeInstanceOf(UnresolvedApiKeyException);
      expect((unknown as Error).name).toBe('UnauthorizedException');

      (repository.findOne as jest.Mock).mockResolvedValue(createMockApiKey({ isActive: false }));
      const revoked = await service.validateApiKey('revoked').catch((err: unknown) => err);
      expect(revoked).toBeInstanceOf(UnauthorizedException);
      expect(revoked).not.toBeInstanceOf(UnresolvedApiKeyException);
    });

    it.each([
      ['revoked', { isActive: false }, undefined, undefined],
      ['expired', { expiresAt: new Date(Date.now() - 60_000) }, undefined, undefined],
      ['IP-refused', { allowedIps: ['10.0.0.1'] }, '192.168.1.1', undefined],
      ['session-refused', { allowedSessions: ['session-A'] }, undefined, 'session-B'],
    ])('stamps the request actor with a %s key before refusing it', async (_label, overrides, ip, session) => {
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockApiKey({ id: 'key-9', name: 'Leaked', ...overrides }),
      );

      const actor = await runWithRequestId('req-1', async () => {
        await expect(service.validateApiKey('raw', ip, session)).rejects.toThrow();
        return getRequestActor();
      });

      expect(actor).toMatchObject({ apiKeyId: 'key-9', apiKeyName: 'Leaked' });
    });

    it('should throw UnauthorizedException for expired key', async () => {
      const expired = new Date();
      expired.setDate(expired.getDate() - 1);
      const key = createMockApiKey({ expiresAt: expired, keyHash: hashKey('expired') });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      await expect(service.validateApiKey('expired')).rejects.toThrow('API key has expired');
    });

    it('refuses a key whose stored expiry does not parse as a date', async () => {
      // Older releases stored an unparseable expiry as an Invalid Date; it must not mean "never expires".
      const key = createMockApiKey({ expiresAt: new Date('2020-W01-1'), keyHash: hashKey('bad-expiry') });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      await expect(service.validateApiKey('bad-expiry')).rejects.toThrow('API key has expired');
    });

    it('answers 403, not 401, when the IP is not allowed', async () => {
      const key = createMockApiKey({
        allowedIps: ['10.0.0.1'],
        keyHash: hashKey('ip-restricted'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const err = await service.validateApiKey('ip-restricted', '192.168.1.1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe('IP address not allowed');
    });

    it('should pass when client IP matches allowed IPs', async () => {
      const key = createMockApiKey({
        allowedIps: ['10.0.0.1'],
        keyHash: hashKey('ip-ok'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.save as jest.Mock).mockImplementation(k => Promise.resolve(k));

      const result = await service.validateApiKey('ip-ok', '10.0.0.1');
      expect(result.id).toBe(key.id);
    });

    it('should fail closed when an IP whitelist is set but the client IP is unknown', async () => {
      const key = createMockApiKey({
        allowedIps: ['10.0.0.1'],
        keyHash: hashKey('ip-no-client'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const err = await service.validateApiKey('ip-no-client').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe('Client IP could not be determined');
    });

    it('rejects a malformed client IP instead of coercing it into an allowed range', async () => {
      const key = createMockApiKey({
        allowedIps: ['10.0.0.1/32'],
        keyHash: hashKey('ip-malformed'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      // The previous lenient parser read '10.0.0.1abc' as 10.0.0.1 and let it through; the shared
      // hardened matcher rejects a non-numeric octet, so the per-key whitelist holds.
      await expect(service.validateApiKey('ip-malformed', '10.0.0.1abc')).rejects.toThrow('IP address not allowed');
    });

    it('answers 403, not 401, when the session is not in allowedSessions', async () => {
      const key = createMockApiKey({
        allowedSessions: ['session-A'],
        keyHash: hashKey('sess-restricted'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      const err = await service.validateApiKey('sess-restricted', undefined, 'session-B').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as Error).message).toBe('API key not authorized for this session');
    });

    it('keeps 401 for a revoked or expired key', async () => {
      for (const overrides of [{ isActive: false }, { expiresAt: new Date(Date.now() - 60_000) }]) {
        (repository.findOne as jest.Mock).mockResolvedValue(createMockApiKey(overrides));
        const err = await service.validateApiKey('raw').catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnauthorizedException);
      }
    });
  });

  // ── usage-stat lost-update safety + shutdown flush ────────────────

  describe('usage-stat lost-update safety', () => {
    it('keeps the accumulated delta when the windowed write fails, and the next flush carries it', async () => {
      const rawKey = 'flaky-key';
      // Fresh row per findOne, as TypeORM returns it (no identity map): the DB state never
      // reflects the failed write, so the delta must survive in the pending map.
      const freshRow = () =>
        createMockApiKey({ keyHash: hashKey(rawKey), lastUsedAt: new Date(Date.now() - 5 * 60_000), usageCount: 5 });
      (repository.findOne as jest.Mock).mockImplementation(() => Promise.resolve(freshRow()));
      (repository.update as jest.Mock)
        .mockRejectedValueOnce(new Error('db write failed'))
        .mockResolvedValue({ affected: 1 });

      // The windowed write fails: the request still succeeds (the key is valid) and the delta is kept.
      const first = await service.validateApiKey(rawKey);
      expect(first.usageCount).toBe(6);

      // Still due on the next request (DB lastUsedAt was never written) → the retry persists the
      // failed delta plus this request's increment — nothing is lost.
      await service.validateApiKey(rawKey);
      const writes = (repository.update as jest.Mock).mock.calls as Array<[unknown, QueryDeepPartialEntity<ApiKey>]>;
      expect((writes[1][1].usageCount as () => string)()).toBe('"usageCount" + 2'); // failed delta 1 + this request 1

      // The successful retry drained the accumulator — nothing left for the shutdown flush.
      await service.onModuleDestroy();
      expect(repository.increment).not.toHaveBeenCalled();
    });
  });

  describe('usage-stat shutdown flush', () => {
    it('flushes pending deltas on module destroy with an atomic increment, only once', async () => {
      const rawKey = 'recent-key';
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockApiKey({ keyHash: hashKey(rawKey), lastUsedAt: new Date(), usageCount: 5 }),
      );
      (repository.increment as jest.Mock).mockResolvedValue({ affected: 1 });

      await service.validateApiKey(rawKey); // inside the throttle window → coalesced, no DB write
      expect(repository.update).not.toHaveBeenCalled();

      await service.onModuleDestroy();
      expect(repository.increment).toHaveBeenCalledWith({ id: 'uuid-1' }, 'usageCount', 1);

      await service.onModuleDestroy(); // idempotent — nothing left pending
      expect(repository.increment).toHaveBeenCalledTimes(1);
    });

    it('does nothing on destroy when there is nothing pending', async () => {
      await service.onModuleDestroy();
      expect(repository.increment).not.toHaveBeenCalled();
    });

    it('tolerates a failing flush (destroy still resolves — stats are best-effort)', async () => {
      const rawKey = 'recent-key';
      (repository.findOne as jest.Mock).mockResolvedValue(
        createMockApiKey({ keyHash: hashKey(rawKey), lastUsedAt: new Date(), usageCount: 5 }),
      );
      (repository.increment as jest.Mock).mockRejectedValue(new Error('db gone'));

      await service.validateApiKey(rawKey);
      await expect(service.onModuleDestroy()).resolves.toBeUndefined();
    });
  });

  // ── bootstrap API key file (data/.api-key) staleness ─────────────

  describe('bootstrap API key file (data/.api-key)', () => {
    let existsSpy: jest.SpyInstance;
    let readSpy: jest.Mock;
    let unlinkSpy: jest.Mock;
    let logSpy: jest.SpyInstance;

    const bannerText = (): string => (logSpy.mock.calls as unknown[][]).map(call => String(call[0])).join('\n');

    beforeEach(() => {
      existsSpy = jest.spyOn(fs, 'existsSync').mockReturnValue(false);
      readSpy = jest.spyOn(fs, 'readFileSync') as unknown as jest.Mock;
      readSpy.mockReturnValue('');
      unlinkSpy = jest.spyOn(fs, 'unlinkSync') as unknown as jest.Mock;
      unlinkSpy.mockImplementation(() => undefined);
      logSpy = jest
        .spyOn((service as unknown as { logger: { log: (...args: unknown[]) => void } }).logger, 'log')
        .mockImplementation(() => undefined);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('revoke removes the bootstrap key file when it still holds the revoked key', async () => {
      setupKeys([createMockApiKey({ isActive: true })]); // keyHash matches hashKey('test-key')
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('test-key\n');

      await service.revoke('uuid-1');

      expect(unlinkSpy).toHaveBeenCalledWith(expect.stringContaining('.api-key'));
    });

    it('revoke leaves the file alone when it holds a different (still live) key', async () => {
      setupKeys([createMockApiKey({ isActive: true })]);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('another-key');

      await service.revoke('uuid-1');

      expect(unlinkSpy).not.toHaveBeenCalled();
    });

    it('delete removes the bootstrap key file when it still holds the deleted key', async () => {
      setupKeys([createMockApiKey()]);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('test-key');

      await service.delete('uuid-1');

      expect(unlinkSpy).toHaveBeenCalledWith(expect.stringContaining('.api-key'));
    });

    it('tolerates a missing file on revoke (nothing to clean up)', async () => {
      setupKeys([createMockApiKey({ isActive: true })]);
      existsSpy.mockReturnValue(false);

      await service.revoke('uuid-1');

      expect(unlinkSpy).not.toHaveBeenCalled();
    });

    it('boot removes a stale bootstrap file and the banner no longer advertises the dead key', async () => {
      (repository.count as jest.Mock).mockResolvedValue(1); // not first boot → the file path is consulted
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('owa_k1_deaddeaddead');
      (repository.findOne as jest.Mock).mockResolvedValue(null); // hash no longer resolves to any key

      await service.onModuleInit();

      expect(unlinkSpy).toHaveBeenCalledWith(expect.stringContaining('.api-key'));
      expect(bannerText()).toContain('(check dashboard for keys)');
      expect(bannerText()).not.toContain('owa_k1_d'); // no fingerprint of the dead key
    });

    it('boot keeps the bootstrap file when only the pepper changed (prefix matches, hash does not)', async () => {
      const warnSpy = jest
        .spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      (repository.count as jest.Mock).mockResolvedValue(1);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('owa_k1_pepperchanged');
      // The hash lookup misses (the current pepper hashes the same key differently), but the
      // unhashed prefix still resolves to the live row → wrong pepper, not a stale file.
      (repository.findOne as jest.Mock)
        .mockResolvedValueOnce(null)
        .mockResolvedValue(createMockApiKey({ keyPrefix: 'owa_k1_peppe', keyHash: 'hash-under-old-pepper' }));

      await service.onModuleInit();

      expect(repository.findOne).toHaveBeenCalledWith({ where: { keyPrefix: 'owa_k1_peppe' } });
      expect(unlinkSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('API_KEY_PEPPER'), expect.anything());
      expect(bannerText()).toContain('(check dashboard for keys)'); // still not advertised as live
    });

    it('boot still deletes the file when no row carries the file key prefix (genuine staleness)', async () => {
      (repository.count as jest.Mock).mockResolvedValue(1);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('owa_k1_deaddeaddead');
      (repository.findOne as jest.Mock).mockResolvedValue(null); // neither the hash nor the prefix resolves

      await service.onModuleInit();

      expect(repository.findOne).toHaveBeenCalledWith({ where: { keyPrefix: 'owa_k1_deadd' } });
      expect(unlinkSpy).toHaveBeenCalledWith(expect.stringContaining('.api-key'));
    });

    it('boot treats a revoked bootstrap key as stale too', async () => {
      (repository.count as jest.Mock).mockResolvedValue(1);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('test-key');
      (repository.findOne as jest.Mock).mockResolvedValue(createMockApiKey({ isActive: false }));

      await service.onModuleInit();

      expect(unlinkSpy).toHaveBeenCalled();
      expect(bannerText()).toContain('(check dashboard for keys)');
    });

    // A list stored before its limit keeps working; nothing else would tell the operator which key holds one.
    it('names at startup each active key holding a list longer than a create or update takes', async () => {
      const warn = jest
        .spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      const list = (length: number) => Array.from({ length }, (_, index) => `e${index}`);
      (repository.find as jest.Mock).mockResolvedValue([
        createMockApiKey({
          id: 'over',
          name: 'crm-bot',
          allowedIps: list(ALLOWED_IPS_MAX + 1),
          allowedSessions: list(ALLOWED_SESSIONS_MAX + 2),
          allowedChats: list(ALLOWED_CHATS_MAX),
        }),
        createMockApiKey({ id: 'within', allowedChats: list(ALLOWED_CHATS_MAX), allowedSessions: null }),
      ]);

      await service.onApplicationBootstrap();

      expect(repository.find).toHaveBeenCalledWith(expect.objectContaining({ where: { isActive: true } }));
      expect(warn.mock.calls.map(([, context]) => context)).toEqual([
        expect.objectContaining({ keyId: 'over', field: 'allowedIps', entries: ALLOWED_IPS_MAX + 1 }),
        expect.objectContaining({ keyId: 'over', field: 'allowedSessions', entries: ALLOWED_SESSIONS_MAX + 2 }),
      ]);
      // The key list in the dashboard shows names, not ids.
      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        expect.stringContaining('"crm-bot"'),
        expect.stringContaining('"crm-bot"'),
      ]);
    });

    it('starts though it cannot read the keys to check their lists, and says so', async () => {
      const warn = jest
        .spyOn((service as unknown as { logger: { warn: (...args: unknown[]) => void } }).logger, 'warn')
        .mockImplementation(() => undefined);
      (repository.find as jest.Mock).mockRejectedValue(new Error('connection lost'));

      await expect(service.onApplicationBootstrap()).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ error: 'connection lost', action: 'api_key_list_check_failed' }),
      );
    });

    // /api/docs answers 404 whenever Swagger is off, which is the default under NODE_ENV=production.
    it.each([
      ['off by default in production', { NODE_ENV: 'production' }, false],
      ['on in production when enabled', { NODE_ENV: 'production', ENABLE_SWAGGER: 'true' }, true],
      ['on by default outside production', { NODE_ENV: 'development' }, true],
      ['off outside production when disabled', { NODE_ENV: 'development', ENABLE_SWAGGER: 'false' }, false],
    ])('boot prints the API docs URL only when it is served: %s', async (_label, env, served) => {
      const saved = { NODE_ENV: process.env.NODE_ENV, ENABLE_SWAGGER: process.env.ENABLE_SWAGGER };
      delete process.env.ENABLE_SWAGGER;
      Object.assign(process.env, env);
      try {
        (repository.count as jest.Mock).mockResolvedValue(1);

        await service.onModuleInit();

        expect(bannerText()).toContain('Dashboard:');
        expect(bannerText().includes('/api/docs')).toBe(served);
      } finally {
        for (const [name, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });

    it('boot keeps a live bootstrap key: file untouched, banner shows the masked fingerprint', async () => {
      (repository.count as jest.Mock).mockResolvedValue(1);
      existsSpy.mockReturnValue(true);
      readSpy.mockReturnValue('test-key');
      (repository.findOne as jest.Mock).mockResolvedValue(createMockApiKey({ isActive: true }));

      await service.onModuleInit();

      expect(unlinkSpy).not.toHaveBeenCalled();
      expect(bannerText()).toMatch(/\(full key in \S*data[\\/]\.api-key\)/);
    });

    it('seeds a default admin key and the written key successfully authenticates against the persisted hash', async () => {
      const savedEnv = {
        API_MASTER_KEY: process.env.API_MASTER_KEY,
        ALLOW_DEV_API_KEY: process.env.ALLOW_DEV_API_KEY,
        BOOTSTRAP_KEY_FILE: process.env.BOOTSTRAP_KEY_FILE,
      };
      delete process.env.API_MASTER_KEY;
      delete process.env.ALLOW_DEV_API_KEY;
      process.env.BOOTSTRAP_KEY_FILE = '/isolated/virtual/path/.api-key';

      const chmodSpy = jest.spyOn(fs, 'chmodSync').mockImplementation(() => undefined);
      let capturedWrittenKey = '';
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation((_file, data) => {
        if (typeof data === 'string') {
          capturedWrittenKey = data;
        } else if (Buffer.isBuffer(data)) {
          capturedWrittenKey = data.toString('utf-8');
        }
        return undefined;
      });

      let persistedEntity: ApiKey | undefined;
      (repository.count as jest.Mock).mockResolvedValue(0);
      (repository.create as jest.Mock).mockImplementation((dto: Partial<ApiKey>) => {
        return createMockApiKey({
          name: dto.name,
          keyHash: dto.keyHash,
          keyPrefix: dto.keyPrefix,
          role: dto.role,
          isActive: true,
        });
      });
      (repository.save as jest.Mock).mockImplementation((entity: ApiKey) => {
        persistedEntity = entity;
        return Promise.resolve(entity);
      });

      try {
        await service.onModuleInit();

        expect(keyIndex.refreshSoon).toHaveBeenCalled();
        expect(writeSpy).toHaveBeenCalledWith(
          '/isolated/virtual/path/.api-key',
          expect.stringMatching(/^owa_k1_[a-f0-9]{64}$/),
          expect.objectContaining({ mode: 0o600 }),
        );
        expect(capturedWrittenKey).toMatch(/^owa_k1_[a-f0-9]{64}$/);
        expect(bannerText()).toContain('API Key (newly created)');

        (repository.findOne as jest.Mock).mockImplementation((options?: { where?: { keyHash?: string } }) => {
          if (persistedEntity && options?.where?.keyHash === persistedEntity.keyHash) {
            return Promise.resolve(persistedEntity);
          }
          return Promise.resolve(null);
        });

        const validated = await service.validateApiKey(capturedWrittenKey);
        expect(validated).toBeDefined();
        expect(validated.role).toBe(ApiKeyRole.ADMIN);
        expect(validated.name).toBe('Default Admin Key');

        // Negative check: a mismatched hash fails validation with Invalid API key (401)
        expect(persistedEntity).toBeDefined();
        persistedEntity!.keyHash = 'tampered-or-wrong-hash';
        await expect(service.validateApiKey(capturedWrittenKey)).rejects.toThrow('Invalid API key');
      } finally {
        for (const [key, val] of Object.entries(savedEnv)) {
          if (val === undefined) delete process.env[key];
          else process.env[key] = val;
        }
        chmodSpy.mockRestore();
        writeSpy.mockRestore();
      }
    });
  });

  // ── hasPermission ─────────────────────────────────────────────────

  describe('hasPermission', () => {
    it('should allow ADMIN to access ADMIN routes', () => {
      const key = createMockApiKey({ role: ApiKeyRole.ADMIN });
      expect(service.hasPermission(key, ApiKeyRole.ADMIN)).toBe(true);
    });

    it('should allow ADMIN to access OPERATOR routes', () => {
      const key = createMockApiKey({ role: ApiKeyRole.ADMIN });
      expect(service.hasPermission(key, ApiKeyRole.OPERATOR)).toBe(true);
    });

    it('should allow ADMIN to access VIEWER routes', () => {
      const key = createMockApiKey({ role: ApiKeyRole.ADMIN });
      expect(service.hasPermission(key, ApiKeyRole.VIEWER)).toBe(true);
    });

    it('should deny VIEWER access to OPERATOR routes', () => {
      const key = createMockApiKey({ role: ApiKeyRole.VIEWER });
      expect(service.hasPermission(key, ApiKeyRole.OPERATOR)).toBe(false);
    });

    it('should deny OPERATOR access to ADMIN routes', () => {
      const key = createMockApiKey({ role: ApiKeyRole.OPERATOR });
      expect(service.hasPermission(key, ApiKeyRole.ADMIN)).toBe(false);
    });
  });

  // ── isIpAllowed / ipInCidr (via validateApiKey) ───────────────────

  describe('IP CIDR validation (via validateApiKey)', () => {
    it('should allow IP within CIDR range', async () => {
      const key = createMockApiKey({
        allowedIps: ['192.168.1.0/24'],
        keyHash: hashKey('cidr-ok'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.save as jest.Mock).mockImplementation(k => Promise.resolve(k));

      const result = await service.validateApiKey('cidr-ok', '192.168.1.100');
      expect(result.id).toBe(key.id);
    });

    it('should reject IP outside CIDR range', async () => {
      const key = createMockApiKey({
        allowedIps: ['192.168.1.0/24'],
        keyHash: hashKey('cidr-fail'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);

      await expect(service.validateApiKey('cidr-fail', '10.0.0.1')).rejects.toThrow('IP address not allowed');
    });

    it('should handle mixed exact IP and CIDR entries', async () => {
      const key = createMockApiKey({
        allowedIps: ['10.0.0.5', '192.168.0.0/16'],
        keyHash: hashKey('mixed'),
      });
      (repository.findOne as jest.Mock).mockResolvedValue(key);
      (repository.save as jest.Mock).mockImplementation(k => Promise.resolve(k));

      // Exact match
      const r1 = await service.validateApiKey('mixed', '10.0.0.5');
      expect(r1.id).toBe(key.id);

      // Reset usage for second call
      key.usageCount = 0;

      // CIDR match
      const r2 = await service.validateApiKey('mixed', '192.168.50.1');
      expect(r2.id).toBe(key.id);
    });
  });

  // ── API_KEY_PEPPER wiring ─────────────────────────────────────────
  // Proves the service's hashing path actually reads the env var (not just the pure helper). We
  // assert on the keyHash the service QUERIES findOne with, since the mock returns regardless.
  describe('hashKey reads API_KEY_PEPPER', () => {
    const ORIGINAL_ENV = process.env;
    afterEach(() => {
      process.env = ORIGINAL_ENV;
    });

    const queriedHash = async (rawKey: string): Promise<string> => {
      (repository.findOne as jest.Mock).mockResolvedValue(null);
      await expect(service.validateApiKey(rawKey)).rejects.toThrow(UnauthorizedException);
      const calls = (repository.findOne as jest.Mock).mock.calls as Array<[{ where: { keyHash: string } }]>;
      return calls[0][0].where.keyHash;
    };

    it('hashes with HMAC-SHA256 when the pepper is set', async () => {
      process.env = { ...ORIGINAL_ENV, API_KEY_PEPPER: 'server-pepper' };
      const queried = await queriedHash('owa_raw_key');
      expect(queried).toBe(createHmac('sha256', 'server-pepper').update('owa_raw_key').digest('hex'));
      expect(queried).not.toBe(createHash('sha256').update('owa_raw_key').digest('hex'));
    });

    it('hashes with plain SHA-256 when the pepper is unset (existing keys keep validating)', async () => {
      process.env = { ...ORIGINAL_ENV };
      delete process.env.API_KEY_PEPPER;
      const queried = await queriedHash('owa_raw_key');
      expect(queried).toBe(createHash('sha256').update('owa_raw_key').digest('hex'));
    });
  });
});

// SQLite serves every caller on one connection: a write another request makes while an implicit save
// transaction is open becomes part of it, and the rollback of a failed insert would discard it too.
describe('AuthService key inserts beside other writes on one SQLite connection', () => {
  let ds: DataSource;
  let service: AuthService;
  /** Waits for the write the failing insert let through, and reports whether it is on disk. */
  let besideWriteKept: () => Promise<boolean>;

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [ApiKey, BrowserSession],
      synchronize: true,
    }).initialize();
    const sessions = ds.getRepository(BrowserSession);
    const { identifiers } = await sessions.insert({ tokenHash: 't1', apiKeyId: 'k1', expiresAt: new Date() });
    const id = (identifiers[0] as { id: string }).id;
    let beside = Promise.resolve();
    ds.subscribers.push({
      listenTo: () => ApiKey,
      beforeInsert: () => {
        beside = (async () => {
          await sessions.update(id, { revokedAt: new Date() });
        })();
        throw new Error('abort key insert');
      },
    });
    besideWriteKept = async () => {
      await beside;
      return (await sessions.findOneByOrFail({ id })).revokedAt !== null;
    };
    service = new AuthService(ds.getRepository(ApiKey), {} as never, {} as never);
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('does not roll back a concurrent write when creating a key fails', async () => {
    await expect(service.createApiKey({ name: 'ops' })).rejects.toThrow('abort key insert');
    expect(await besideWriteKept()).toBe(true);
  });

  it('does not roll back a concurrent write when seeding the first key fails', async () => {
    await expect(service.onModuleInit()).rejects.toThrow('abort key insert');
    expect(await besideWriteKept()).toBe(true);
  });
});

describe('AuthService.update keyIndex immediate eviction', () => {
  let ds: DataSource;

  beforeEach(async () => {
    ds = await new DataSource({
      type: 'better-sqlite3',
      database: ':memory:',
      entities: [ApiKey, BrowserSession],
      synchronize: true,
    }).initialize();
  });

  afterEach(async () => {
    await ds.destroy();
  });

  it('passes evictApiKeyId on authorization changes and omits it on rename-only updates', async () => {
    const keyIndex = { invalidate: jest.fn(), refreshSoon: jest.fn() };
    const auth = new AuthService(
      ds.getRepository(ApiKey),
      { forget: jest.fn() } as never,
      { get: jest.fn() } as never,
      keyIndex as never,
    );
    await auth.createApiKey({ name: 'Admin 1', role: ApiKeyRole.ADMIN });
    const { apiKey } = await auth.createApiKey({ name: 'Op 1', role: ApiKeyRole.OPERATOR });
    keyIndex.invalidate.mockClear();

    await auth.update(apiKey.id, { name: 'Op Renamed' });
    expect(keyIndex.invalidate).toHaveBeenCalledWith({ reason: 'api_key' });

    keyIndex.invalidate.mockClear();
    await auth.update(apiKey.id, { allowedIps: ['10.0.0.1'] });
    expect(keyIndex.invalidate).toHaveBeenCalledWith({ reason: 'api_key', evictApiKeyId: apiKey.id });
  });
});
