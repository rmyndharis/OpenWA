import Docker from 'dockerode';
import {
  DockerService,
  builtinPostgresNeeded,
  datastoreInUse,
  dialsBundledService,
  prestartBuiltinDatabase,
} from './docker.service';
import { recordOsEnvKeys, recordPinnedEnvKeys } from '../../config/env-precedence';
import { HOST_SPELLINGS } from '../../../test/fixtures/builtin-mode-cases';

// Prevent actual Docker connections on module init during tests
jest.mock('dockerode');

// The auto-mocked constructor: initializeDocker does `new Docker(...)` internally, so the
// onModuleInit/isDockerAvailable tests steer the daemon by replacing its implementation.
const DockerMock = Docker as unknown as jest.Mock;

/** A daemon with no local copy of any image: inspect answers 404, so createService pulls. */
const imageNotCached = () => ({
  inspect: jest.fn().mockRejectedValue(Object.assign(new Error('no such image'), { statusCode: 404 })),
});

/** The lookup a stop uses: unlike getContainerByService it throws when the daemon could not answer. */
const spyOnStopLookup = (service: DockerService) =>
  jest.spyOn(
    service as unknown as { findContainerByService: DockerService['getContainerByService'] },
    'findContainerByService',
  );

/** The pinned image reference configured on DockerService for a managed profile. */
const pinOf = (service: DockerService, profile: string): string =>
  (service as unknown as { getContainerSpec(p: string): { image: string } }).getContainerSpec(profile).image;

describe('DockerService.getRunningBuiltinServices', () => {
  const container = (name: string, service: string, state: string, labels: Record<string, string> = {}) => ({
    id: name,
    name,
    state,
    status: state,
    labels: { 'com.openwa.service': service, 'com.openwa.builtin': 'true', ...labels },
  });

  it('reports a service built-in only when its labeled container is actually running', async () => {
    const service = new DockerService();
    jest
      .spyOn(service, 'listContainers')
      .mockResolvedValue([
        container('openwa-postgres', 'database', 'running'),
        container('openwa-redis', 'cache', 'exited'),
      ]);

    expect(await service.getRunningBuiltinServices()).toEqual({ database: 'openwa', cache: false, storage: false });
  });

  it('names a running container Docker Compose created, by its project label', async () => {
    const service = new DockerService();
    jest
      .spyOn(service, 'listContainers')
      .mockResolvedValue([
        container('openwa-postgres', 'database', 'running', { 'com.docker.compose.project': 'openwa' }),
        container('openwa-redis', 'cache', 'running'),
        container('openwa-minio', 'storage', 'exited', { 'com.docker.compose.project': 'openwa' }),
      ]);

    expect(await service.getRunningBuiltinServices()).toEqual({ database: 'compose', cache: 'openwa', storage: false });
  });

  it('reports all false when a live inventory contains no bundled containers', async () => {
    const service = new DockerService();
    jest.spyOn(service, 'listContainers').mockResolvedValue([]);
    expect(await service.getRunningBuiltinServices()).toEqual({ database: false, cache: false, storage: false });
  });
});

describe('DockerService.buildDockerOptions', () => {
  let service: DockerService;
  const originalDockerHost = process.env.DOCKER_HOST;
  const originalAllowLocal = process.env.DOCKER_ALLOW_LOCAL_SOCKET;

  beforeEach(() => {
    service = new DockerService();
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
  });

  afterEach(() => {
    if (originalDockerHost === undefined) {
      delete process.env.DOCKER_HOST;
    } else {
      process.env.DOCKER_HOST = originalDockerHost;
    }
    if (originalAllowLocal === undefined) {
      delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
    } else {
      process.env.DOCKER_ALLOW_LOCAL_SOCKET = originalAllowLocal;
    }
  });

  it('returns TCP options when DOCKER_HOST is set to tcp://host:port', () => {
    process.env.DOCKER_HOST = 'tcp://docker-proxy:2375';
    expect(service.buildDockerOptions()).toEqual({
      host: 'docker-proxy',
      port: 2375,
      protocol: 'http',
    });
  });

  it('returns null by default when DOCKER_HOST is unset and local socket fallback is not opted in', () => {
    expect(service.buildDockerOptions()).toBeNull();
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'false';
    expect(service.buildDockerOptions()).toBeNull();
  });

  it('returns null for unix:// DOCKER_HOST unless DOCKER_ALLOW_LOCAL_SOCKET=true', () => {
    process.env.DOCKER_HOST = 'unix:///run/docker.sock';
    expect(service.buildDockerOptions()).toBeNull();
  });

  it('allows default /var/run/docker.sock fallback only when DOCKER_ALLOW_LOCAL_SOCKET=true', () => {
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'true';
    expect(service.buildDockerOptions()).toEqual({
      socketPath: '/var/run/docker.sock',
    });
  });

  it('allows explicit unix:// socket paths when DOCKER_ALLOW_LOCAL_SOCKET=true', () => {
    process.env.DOCKER_HOST = 'unix:///run/docker.sock';
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'true';
    expect(service.buildDockerOptions()).toEqual({
      socketPath: '/run/docker.sock',
    });
  });

  it('returns null for unsupported DOCKER_HOST schemes even when local socket is enabled', () => {
    process.env.DOCKER_HOST = 'ssh://root@remote-host';
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'true';
    expect(service.buildDockerOptions()).toBeNull();
  });

  it.each(['tcp://docker-proxy:0', 'tcp://docker-proxy:65536', 'tcp://docker-proxy:99999999999999999999'])(
    'returns null for out-of-range TCP port in DOCKER_HOST=%s',
    raw => {
      process.env.DOCKER_HOST = raw;
      expect(service.buildDockerOptions()).toBeNull();
    },
  );

  it.each([
    ['tcp://[::1]:2375', '[::1]', 2375],
    ['tcp://[fd00::1]:2375', '[fd00::1]', 2375],
    ['tcp://docker-proxy:80', 'docker-proxy', 80],
    ['tcp://[::1]:80', '[::1]', 80],
  ])('accepts bracketed IPv6 and explicit port 80 DOCKER_HOST=%s', (raw, host, port) => {
    process.env.DOCKER_HOST = raw;
    expect(service.buildDockerOptions()).toEqual({ host, port, protocol: 'http' });
  });

  it.each([
    'tcp://docker-proxy/evil:2375',
    'tcp://docker-proxy:2375/',
    'tcp://docker-proxy?a=b:2375',
    'tcp://docker-proxy:2375?',
    'tcp://docker-proxy#frag:2375',
    'tcp://docker-proxy:2375#',
    'tcp://user@docker-proxy:2375',
    'tcp://@docker-proxy:2375',
    'tcp://:@docker-proxy:2375',
    'tcp://user:pass@docker-proxy:2375',
    'tcp://docker proxy:2375',
  ])('rejects malformed or URL-control-injected DOCKER_HOST=%s', raw => {
    process.env.DOCKER_HOST = raw;
    expect(service.buildDockerOptions()).toBeNull();
  });
});

describe('DockerService.stopManagedService (stop-only teardown)', () => {
  // Teardown is deliberately stop-only: the pinned docker-socket-proxy 3.4 never reads its
  // DELETE env flag (deletion is admitted only as an undocumented side effect of its POST
  // method gate), so the code must not depend on container.remove() at all.
  const makeService = (container: unknown) => {
    const service = new DockerService();
    const lookup = spyOnStopLookup(service).mockResolvedValue(container as never);
    return { service, lookup };
  };

  it('maps the profile to its service label and stops a running container without removing it', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
      stop: jest.fn().mockResolvedValue(undefined),
      remove: jest.fn(),
    };
    const { service, lookup } = makeService(container);

    await expect(service.stopManagedService('postgres')).resolves.toBe(true);

    expect(lookup).toHaveBeenCalledWith('database');
    expect(container.stop).toHaveBeenCalledTimes(1);
    expect(container.remove).not.toHaveBeenCalled();
  });

  it('leaves an already-stopped container alone (no stop, no remove)', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      stop: jest.fn(),
      remove: jest.fn(),
    };
    const { service } = makeService(container);

    await expect(service.stopManagedService('redis')).resolves.toBe(true);

    expect(container.stop).not.toHaveBeenCalled();
    expect(container.remove).not.toHaveBeenCalled();
  });

  it('returns true when the container is already gone', async () => {
    const { service } = makeService(null);
    await expect(service.stopManagedService('minio')).resolves.toBe(true);
  });

  it('reports failure honestly when stop fails (and still never removes)', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
      stop: jest.fn().mockRejectedValue(new Error('daemon gone')),
      remove: jest.fn(),
    };
    const { service } = makeService(container);

    await expect(service.stopManagedService('postgres')).resolves.toBe(false);

    expect(container.remove).not.toHaveBeenCalled();
  });
});

describe('DockerService.getContainerByService exact-name fallback', () => {
  // Label lookup returns nothing → exercises the name fallback. The fallback must match the exact
  // OpenWA-managed container name, never a substring (a substring — and especially the empty string —
  // would let an arbitrary container be resolved and torn down).
  function withFakeDocker(containers: Array<{ Id: string; Names: string[] }>) {
    const service = new DockerService();
    const listContainers = jest
      .fn()
      .mockResolvedValueOnce([]) // label-filtered lookup: no match
      .mockResolvedValueOnce(containers); // fallback: all containers
    const getContainer = jest.fn((id: string) => ({ id }));
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers, getContainer },
      isAvailable: true,
    });
    return { service, getContainer };
  }

  it('does not resolve any container for an empty service name', async () => {
    const { service, getContainer } = withFakeDocker([{ Id: 'abc', Names: ['/openwa-postgres'] }]);
    expect(await service.getContainerByService('')).toBeNull();
    expect(getContainer).not.toHaveBeenCalled();
  });

  it('does not resolve a container by substring of its name', async () => {
    const { service, getContainer } = withFakeDocker([{ Id: 'abc', Names: ['/openwa-postgres-primary'] }]);
    // 'postgres' is a substring of 'openwa-postgres-primary' but not the exact managed name.
    expect(await service.getContainerByService('postgres')).toBeNull();
    expect(getContainer).not.toHaveBeenCalled();
  });

  it('resolves the exact openwa-<service> container', async () => {
    const { service, getContainer } = withFakeDocker([
      { Id: 'p', Names: ['/openwa-postgres'] },
      { Id: 'r', Names: ['/openwa-redis'] },
    ]);
    const result = await service.getContainerByService('redis');
    expect(getContainer).toHaveBeenCalledWith('r');
    expect(result).toEqual({ id: 'r' });
  });
});

describe('DockerService.onModuleInit', () => {
  // The probe runs against whatever buildDockerOptions() points at, but the dockerode
  // constructor is the auto-mock — the "daemon" is whatever the test's fake says it is,
  // so no real socket is ever touched.
  const ENV_KEYS = [
    'DOCKER_HOST',
    'DOCKER_ALLOW_LOCAL_SOCKET',
    'REDIS_BUILTIN',
    'POSTGRES_BUILTIN',
    'MINIO_BUILTIN',
    'DATABASE_TYPE',
    'DATABASE_PASSWORD',
    'MAIN_DATABASE_TYPE',
    'MAIN_DATABASE_HOST',
    'MAIN_DATABASE_PASSWORD',
    'STORAGE_TYPE',
    'REDIS_ENABLED',
    'QUEUE_ENABLED',
    'CACHE_ENABLED',
    'DATABASE_HOST',
    'REDIS_HOST',
    'S3_ENDPOINT',
  ];
  let savedEnv: Record<string, string | undefined> = {};

  const happyDocker = () => ({
    ping: jest.fn().mockResolvedValue(undefined),
    listContainers: jest.fn().mockResolvedValue([]),
    getImage: imageNotCached,
    pull: (_image: string, cb: (err: Error | null, stream: null) => void) => cb(null, null),
    modem: { followProgress: (_stream: null, cb: (err: Error | null) => void) => cb(null) },
    createVolume: jest.fn().mockResolvedValue({}),
    createContainer: jest.fn().mockResolvedValue({ start: jest.fn().mockResolvedValue(undefined) }),
  });

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.DOCKER_HOST = 'tcp://docker-proxy:2375';
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    recordPinnedEnvKeys({});
    DockerMock.mockReset();
  });

  it('disables Docker without touching dockerode or retrying when neither DOCKER_HOST nor local socket opt-in is set', async () => {
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
    const service = new DockerService();

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(DockerMock).not.toHaveBeenCalled();
    expect(service.isDockerAvailable()).toBe(false);
    expect(service.isDockerAvailable()).toBe(false);
    expect(DockerMock).not.toHaveBeenCalled();
  });

  it('does not throw when the Docker socket is absent (opted-in local socket) - orchestration is disabled and bootstrap is skipped', async () => {
    delete process.env.DOCKER_HOST;
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'true';
    DockerMock.mockImplementation(() => ({
      ping: jest.fn().mockRejectedValue(new Error('connect ENOENT /var/run/docker.sock')),
    }));
    const service = new DockerService();

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.isDockerAvailable()).toBe(false);
  });

  it('bootstraps the env-configured built-in profiles when the daemon is reachable', async () => {
    process.env.REDIS_BUILTIN = 'true';
    process.env.REDIS_ENABLED = 'true';
    const docker = happyDocker();
    DockerMock.mockImplementation(() => docker);
    const service = new DockerService();

    await expect(service.onModuleInit()).resolves.toBeUndefined();

    expect(service.isDockerAvailable()).toBe(true);
    expect(docker.createContainer).toHaveBeenCalledWith(expect.objectContaining({ name: 'openwa-redis' }));
  });

  it('logs a warning but still resolves when bootstrap orchestration fails', async () => {
    process.env.REDIS_BUILTIN = 'true';
    process.env.REDIS_ENABLED = 'true';
    const docker = {
      ...happyDocker(),
      pull: (_image: string, cb: (err: Error | null, stream: null) => void) => cb(new Error('pull denied'), null),
    };
    DockerMock.mockImplementation(() => docker);
    const service = new DockerService();
    const warn = jest
      .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
      .mockImplementation(() => undefined);

    await expect(service.onModuleInit()).resolves.toBeUndefined();
    expect(service.isDockerAvailable()).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[Bootstrap Orchestration] Issues'));
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  // A built-in flag starts its container only for a datastore this boot uses: a flag left beside a SQLite database,
  // local storage or a Redis nothing reaches would otherwise run a container on every boot that nothing dials.
  // Redis is reached by the queue and the cache as well as by REDIS_ENABLED.
  describe.each([
    ['openwa-postgres', 'POSTGRES_BUILTIN', [{ DATABASE_TYPE: 'postgres' }], [{}, { DATABASE_TYPE: 'sqlite' }]],
    [
      'openwa-redis',
      'REDIS_BUILTIN',
      [{ REDIS_ENABLED: 'true' }, { QUEUE_ENABLED: 'true' }, { CACHE_ENABLED: 'true' }],
      [{}, { REDIS_ENABLED: 'false', QUEUE_ENABLED: 'false', CACHE_ENABLED: 'false' }],
    ],
    ['openwa-minio', 'MINIO_BUILTIN', [{ STORAGE_TYPE: 's3' }], [{}, { STORAGE_TYPE: 'local' }]],
  ] as const)('%s', (container, flag, used, unused) => {
    const started = async (env: Record<string, string>): Promise<boolean> => {
      Object.assign(process.env, { [flag]: 'true' }, env);
      const docker = happyDocker();
      DockerMock.mockImplementation(() => docker);
      await new DockerService().onModuleInit();
      return docker.createContainer.mock.calls.some(([spec]) => (spec as { name: string }).name === container);
    };

    it.each(used.map(env => [JSON.stringify(env), env]))('is started when %s', async (_label, env) => {
      expect(await started(env)).toBe(true);
    });

    it.each(unused.map(env => [JSON.stringify(env), env]))('is not started when %s', async (_label, env) => {
      expect(await started(env)).toBe(false);
    });
  });

  // The host the environment pins outranks the saved file at boot, so a bundled container started for a host pinned
  // elsewhere would run with nothing dialling it. A pinned host that reaches the container in any spelling still starts
  // it: the next boot dials it.
  describe.each([
    ['openwa-postgres', 'POSTGRES_BUILTIN', { DATABASE_TYPE: 'postgres' }, 'DATABASE_HOST', 'database'],
    ['openwa-redis', 'REDIS_BUILTIN', { REDIS_ENABLED: 'true' }, 'REDIS_HOST', 'redis'],
    ['openwa-minio', 'MINIO_BUILTIN', { STORAGE_TYPE: 's3' }, 'S3_ENDPOINT', 'storage'],
  ] as const)('%s with its host pinned', (container, flag, use, hostKey, service) => {
    it.each([
      ...HOST_SPELLINGS[service].reach.map(host => [host, true] as const),
      ...HOST_SPELLINGS[service].elsewhere.map(host => [host, false] as const),
    ])('to %j is started: %s', async (host, expected) => {
      Object.assign(process.env, { [flag]: 'true', [hostKey]: host }, use);
      recordPinnedEnvKeys({ [hostKey]: host });
      const docker = happyDocker();
      DockerMock.mockImplementation(() => docker);
      await new DockerService().onModuleInit();

      const names = docker.createContainer.mock.calls.map(([spec]) => (spec as { name: string }).name);
      expect(names.includes(container)).toBe(expected);
    });
  });

  it.each<[string, Record<string, string>, boolean]>([
    [
      'sqlite data + postgres main targeting bundled MAIN_DATABASE_HOST=postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
      true,
    ],
    [
      'sqlite data + postgres main targeting bundled MAIN_DATABASE_HOST=openwa-postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'openwa-postgres',
        POSTGRES_BUILTIN: 'true',
      },
      true,
    ],
    [
      'sqlite data + postgres main inheriting bundled DATABASE_HOST=postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
      true,
    ],
    [
      'sqlite data + postgres main with unset hosts',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
      true,
    ],
    [
      'external postgres data + bundled postgres main',
      {
        DATABASE_TYPE: 'postgres',
        DATABASE_HOST: 'external-pg.internal',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
      true,
    ],
    [
      'sqlite data + postgres main targeting external host',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'external-pg.internal',
        POSTGRES_BUILTIN: 'true',
      },
      false,
    ],
    [
      'sqlite data + postgres main with POSTGRES_BUILTIN=false',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'false',
      },
      false,
    ],
  ])('bootstrapOrchestration matches prestartBuiltinDatabase for %s', async (_label, env, expected) => {
    Object.assign(process.env, env);
    if (env.DATABASE_HOST === 'external-pg.internal') {
      recordPinnedEnvKeys({ DATABASE_HOST: env.DATABASE_HOST });
    }
    const docker = happyDocker();
    DockerMock.mockImplementation(() => docker);
    await new DockerService().onModuleInit();

    const names = docker.createContainer.mock.calls.map(([spec]) => (spec as { name: string }).name);
    expect(builtinPostgresNeeded(env)).toBe(expected);
    expect(names.includes('openwa-postgres')).toBe(expected);
  });
});

describe('DockerService.getContainerSpec (postgres split-DB password)', () => {
  const ENV_KEYS = [
    'DATABASE_TYPE',
    'DATABASE_HOST',
    'DATABASE_PASSWORD',
    'MAIN_DATABASE_TYPE',
    'MAIN_DATABASE_HOST',
    'MAIN_DATABASE_PASSWORD',
  ];
  let savedEnv: Record<string, string | undefined> = {};

  const getPostgresEnv = (): string[] => {
    const service = new DockerService();
    const spec = (
      service as unknown as { getContainerSpec(profile: string): { env?: string[] } | null }
    ).getContainerSpec('postgres');
    return spec?.env ?? [];
  };

  beforeEach(() => {
    savedEnv = {};
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    recordPinnedEnvKeys({});
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    recordPinnedEnvKeys({});
  });

  it('uses MAIN_DATABASE_PASSWORD in sqlite-data + bundled-postgres-main mode', () => {
    process.env.DATABASE_TYPE = 'sqlite';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_HOST = 'postgres';
    process.env.MAIN_DATABASE_PASSWORD = 'main-only-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=main-only-secret',
      'POSTGRES_DB=openwa',
    ]);
  });

  it('uses MAIN_DATABASE_PASSWORD when sqlite-data + postgres-main leaves hosts unset', () => {
    process.env.DATABASE_TYPE = 'sqlite';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_PASSWORD = 'unset-host-main-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=unset-host-main-secret',
      'POSTGRES_DB=openwa',
    ]);
  });

  it('uses MAIN_DATABASE_PASSWORD in external-postgres-data + bundled-postgres-main mode without leaking external DATABASE_PASSWORD', () => {
    process.env.DATABASE_TYPE = 'postgres';
    process.env.DATABASE_HOST = 'external-pg.internal';
    process.env.DATABASE_PASSWORD = 'external-data-secret';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_HOST = 'openwa-postgres';
    process.env.MAIN_DATABASE_PASSWORD = 'bundled-main-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=bundled-main-secret',
      'POSTGRES_DB=openwa',
    ]);
  });

  it('falls back to DATABASE_PASSWORD then openwa in split-DB bundled-main mode when MAIN_DATABASE_PASSWORD is unset', () => {
    process.env.DATABASE_TYPE = 'sqlite';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_HOST = 'postgres';
    process.env.DATABASE_PASSWORD = 'shared-fallback-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=shared-fallback-secret',
      'POSTGRES_DB=openwa',
    ]);

    delete process.env.DATABASE_PASSWORD;
    expect(getPostgresEnv()).toEqual(['POSTGRES_USER=openwa', 'POSTGRES_PASSWORD=openwa', 'POSTGRES_DB=openwa']);
  });

  it('falls back to DATABASE_PASSWORD when MAIN_DATABASE_PASSWORD is whitespace-only in split-DB bundled-main mode', () => {
    process.env.DATABASE_TYPE = 'sqlite';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_HOST = 'postgres';
    process.env.MAIN_DATABASE_PASSWORD = '   ';
    process.env.DATABASE_PASSWORD = 'shared-fallback-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=shared-fallback-secret',
      'POSTGRES_DB=openwa',
    ]);
  });

  it('keeps DATABASE_PASSWORD when data uses bundled postgres even if MAIN_DATABASE_PASSWORD is set', () => {
    process.env.DATABASE_TYPE = 'postgres';
    process.env.DATABASE_HOST = 'postgres';
    process.env.DATABASE_PASSWORD = 'bundled-data-secret';
    process.env.MAIN_DATABASE_TYPE = 'postgres';
    process.env.MAIN_DATABASE_HOST = 'postgres';
    process.env.MAIN_DATABASE_PASSWORD = 'different-main-secret';

    expect(getPostgresEnv()).toEqual([
      'POSTGRES_USER=openwa',
      'POSTGRES_PASSWORD=bundled-data-secret',
      'POSTGRES_DB=openwa',
    ]);
  });
});

describe('dialsBundledService and datastoreInUse (split-DB postgres main)', () => {
  it('treats sqlite data + MAIN_DATABASE_TYPE=postgres on bundled host as using and dialing postgres', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_TYPE: 'sqlite',
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_HOST: 'postgres',
    };
    const read = (k: string) => env[k];
    expect(datastoreInUse('postgres', read)).toBe(true);
    expect(dialsBundledService('postgres', read)).toBe(true);
  });

  it('inherits DATABASE_HOST when MAIN_DATABASE_TYPE=postgres leaves MAIN_DATABASE_HOST blank', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_TYPE: 'sqlite',
      DATABASE_HOST: 'openwa-postgres',
      MAIN_DATABASE_TYPE: 'postgres',
    };
    expect(dialsBundledService('postgres', k => env[k])).toBe(true);
  });

  it('returns false when both data and main point at external postgres hosts', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'rds-data.internal',
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_HOST: 'rds-main.internal',
    };
    expect(datastoreInUse('postgres', k => env[k])).toBe(true);
    expect(dialsBundledService('postgres', k => env[k])).toBe(false);
  });

  it('returns true when external postgres data runs beside bundled postgres main', () => {
    const env: Record<string, string | undefined> = {
      DATABASE_TYPE: 'postgres',
      DATABASE_HOST: 'rds-data.internal',
      MAIN_DATABASE_TYPE: 'postgres',
      MAIN_DATABASE_HOST: 'postgres',
    };
    expect(dialsBundledService('postgres', k => env[k])).toBe(true);
  });
});

describe('prestartBuiltinDatabase', () => {
  const builtin = { DATABASE_TYPE: 'postgres', POSTGRES_BUILTIN: 'true' };
  const origDockerHost = process.env.DOCKER_HOST;

  beforeEach(() => {
    process.env.DOCKER_HOST = 'tcp://docker-proxy:2375';
  });

  afterEach(() => {
    if (origDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = origDockerHost;
    DockerMock.mockReset();
  });

  it('starts a stopped built-in postgres container through a real DockerService', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      start: jest.fn().mockResolvedValue(undefined),
    };
    const docker = {
      ping: jest.fn().mockResolvedValue(undefined),
      listContainers: jest.fn().mockResolvedValue([{ Id: 'pg' }]),
      getContainer: jest.fn().mockReturnValue(container),
    };
    DockerMock.mockImplementation(() => docker);

    await prestartBuiltinDatabase(builtin, new DockerService());

    expect(docker.listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['com.openwa.service=database'] },
      abortSignal: expect.any(AbortSignal) as unknown,
    });
    expect(container.start).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an sqlite deployment', { DATABASE_TYPE: 'sqlite', POSTGRES_BUILTIN: 'true' }],
    ['an external postgres', { DATABASE_TYPE: 'postgres', POSTGRES_BUILTIN: 'false' }],
    ['no built-in flag', { DATABASE_TYPE: 'postgres' }],
    [
      'sqlite data + postgres main targeting an external host',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'external-pg.internal',
        POSTGRES_BUILTIN: 'true',
      },
    ],
    [
      'sqlite data + postgres main without built-in flag',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'false',
      },
    ],
  ])('does nothing for %s', async (_label, env) => {
    const service = { startBuiltinDatabase: jest.fn().mockResolvedValue(undefined) };
    await prestartBuiltinDatabase(env, service);
    expect(service.startBuiltinDatabase).not.toHaveBeenCalled();
  });

  it.each([
    [
      'sqlite data + postgres main targeting bundled MAIN_DATABASE_HOST=postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
    ],
    [
      'sqlite data + postgres main targeting bundled MAIN_DATABASE_HOST=openwa-postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'openwa-postgres',
        POSTGRES_BUILTIN: 'true',
      },
    ],
    [
      'sqlite data + postgres main inheriting bundled DATABASE_HOST=postgres',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        DATABASE_HOST: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
    ],
    [
      'sqlite data + postgres main with unset hosts',
      {
        DATABASE_TYPE: 'sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        POSTGRES_BUILTIN: 'true',
      },
    ],
  ])('starts built-in postgres for %s', async (_label, env) => {
    const service = { startBuiltinDatabase: jest.fn().mockResolvedValue(undefined) };
    await prestartBuiltinDatabase(env, service);
    expect(service.startBuiltinDatabase).toHaveBeenCalledTimes(1);
  });

  it('starts built-in postgres when DATABASE_HOST is pinned externally but MAIN_DATABASE_HOST targets bundled postgres', async () => {
    recordPinnedEnvKeys({ DATABASE_HOST: 'external-pg.internal' });
    const service = { startBuiltinDatabase: jest.fn().mockResolvedValue(undefined) };
    try {
      await prestartBuiltinDatabase(
        {
          DATABASE_TYPE: 'postgres',
          DATABASE_HOST: 'external-pg.internal',
          MAIN_DATABASE_TYPE: 'postgres',
          MAIN_DATABASE_HOST: 'postgres',
          POSTGRES_BUILTIN: 'true',
        },
        service,
      );
    } finally {
      recordPinnedEnvKeys({});
    }
    expect(service.startBuiltinDatabase).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...HOST_SPELLINGS.database.reach.map(host => [host, 1] as const),
    ...HOST_SPELLINGS.database.elsewhere.map(host => [host, 0] as const),
  ])('with DATABASE_HOST pinned to %j starts the container %i times', async (host, calls) => {
    recordPinnedEnvKeys({ DATABASE_HOST: host });
    const service = { startBuiltinDatabase: jest.fn().mockResolvedValue(undefined) };
    try {
      await prestartBuiltinDatabase({ ...builtin, DATABASE_HOST: host }, service);
    } finally {
      recordPinnedEnvKeys({});
    }
    expect(service.startBuiltinDatabase).toHaveBeenCalledTimes(calls);
  });

  it('gives up after the timeout when the Docker endpoint never answers', async () => {
    const service = { startBuiltinDatabase: () => new Promise<void>(() => undefined) };
    await expect(prestartBuiltinDatabase(builtin, service, 10)).resolves.toBeUndefined();
  });

  it('never throws, so boot proceeds to the data connection as before', async () => {
    const service = { startBuiltinDatabase: jest.fn().mockRejectedValue(new Error('boom')) };
    await expect(prestartBuiltinDatabase(builtin, service)).resolves.toBeUndefined();
  });

  it('never throws when Docker cannot list the containers', async () => {
    const docker = {
      ping: jest.fn().mockResolvedValue(undefined),
      listContainers: jest.fn().mockRejectedValue(new Error('socket hang up')),
    };
    DockerMock.mockImplementation(() => docker);

    await expect(prestartBuiltinDatabase(builtin, new DockerService())).resolves.toBeUndefined();

    expect(docker.listContainers).toHaveBeenCalled();
  });
});

describe('DockerService.isDockerAvailable', () => {
  const originalDockerHost = process.env.DOCKER_HOST;
  const originalAllowLocal = process.env.DOCKER_ALLOW_LOCAL_SOCKET;

  afterEach(() => {
    if (originalDockerHost === undefined) delete process.env.DOCKER_HOST;
    else process.env.DOCKER_HOST = originalDockerHost;
    if (originalAllowLocal === undefined) delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
    else process.env.DOCKER_ALLOW_LOCAL_SOCKET = originalAllowLocal;
    DockerMock.mockReset();
  });

  it('returns the live availability flag', () => {
    delete process.env.DOCKER_HOST; // no re-probe: the flag is reported as-is
    delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
    const service = new DockerService();
    expect(service.isDockerAvailable()).toBe(false);
    Object.assign(service as unknown as Record<string, unknown>, { isAvailable: true });
    expect(service.isDockerAvailable()).toBe(true);
  });

  it('does not trigger background re-probes for unix:// DOCKER_HOST when local socket access is disabled', () => {
    process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
    delete process.env.DOCKER_ALLOW_LOCAL_SOCKET;
    const service = new DockerService();
    expect(service.isDockerAvailable()).toBe(false);
    expect(DockerMock).not.toHaveBeenCalled();
  });

  it('re-probes once in the background when DOCKER_HOST is set and the first probe failed', async () => {
    process.env.DOCKER_HOST = 'tcp://docker-proxy:2375';
    const ping = jest.fn().mockResolvedValue(undefined);
    DockerMock.mockImplementation(() => ({ ping }));
    const service = new DockerService();

    // The first call reports the stale false and kicks off the one-shot re-probe...
    expect(service.isDockerAvailable()).toBe(false);
    // ...and the in-flight guard stops a second probe from piling up.
    expect(service.isDockerAvailable()).toBe(false);
    expect(DockerMock).toHaveBeenCalledTimes(1);

    await new Promise(resolve => setImmediate(resolve));

    expect(ping).toHaveBeenCalledTimes(1);
    expect(service.isDockerAvailable()).toBe(true);
  });
});

describe('DockerService.listContainers', () => {
  const makeService = (listContainers: jest.Mock) => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers },
      isAvailable: true,
    });
    return service;
  };

  it('returns no live inventory when Docker is unavailable', async () => {
    expect(await new DockerService().listContainers()).toBeNull();
  });

  it('maps only OpenWA containers (label or /openwa- name) to ContainerInfo', async () => {
    const service = makeService(
      jest.fn().mockResolvedValue([
        {
          Id: 'aabbccddeeff00112233',
          Names: ['/openwa-postgres'],
          State: 'running',
          Status: 'Up 2 hours',
          Labels: { 'com.openwa.service': 'database', 'com.openwa.builtin': 'true' },
        },
        { Id: '11223344556677889900', Names: ['/openwa-redis'], State: 'exited', Status: 'Exited (0) yesterday' },
        // Label-only match with sparse fields: falls back to 'unknown' placeholders.
        { Id: 'ffee0011223344556677', Labels: { 'com.openwa.service': 'cache' } },
        { Id: 'deadbeef0011', Names: ['/unrelated'], State: 'running', Status: 'Up', Labels: {} },
      ]),
    );

    expect(await service.listContainers()).toEqual([
      {
        id: 'aabbccddeeff',
        name: 'openwa-postgres',
        state: 'running',
        status: 'Up 2 hours',
        labels: { 'com.openwa.service': 'database', 'com.openwa.builtin': 'true' },
      },
      { id: '112233445566', name: 'openwa-redis', state: 'exited', status: 'Exited (0) yesterday', labels: {} },
      {
        id: 'ffee00112233',
        name: 'unknown',
        state: 'unknown',
        status: 'unknown',
        labels: { 'com.openwa.service': 'cache' },
      },
    ]);
  });

  it('returns no live inventory when the daemon listing fails', async () => {
    const service = makeService(jest.fn().mockRejectedValue(new Error('daemon gone')));
    expect(await service.listContainers()).toBeNull();
  });
});

describe('DockerService.getContainerByService label match and guard rails', () => {
  it('returns null when Docker is unavailable', async () => {
    expect(await new DockerService().getContainerByService('database')).toBeNull();
  });

  it('resolves the container by its com.openwa.service label', async () => {
    const service = new DockerService();
    const listContainers = jest.fn().mockResolvedValue([{ Id: 'label-hit-1', Names: ['/openwa-postgres'] }]);
    const getContainer = jest.fn((id: string) => ({ id }));
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers, getContainer },
      isAvailable: true,
    });

    const result = await service.getContainerByService('database');

    expect(listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['com.openwa.service=database'] },
      abortSignal: expect.any(AbortSignal) as unknown,
    });
    expect(getContainer).toHaveBeenCalledWith('label-hit-1');
    expect(result).toEqual({ id: 'label-hit-1' });
  });

  it('returns null when the daemon lookup fails', async () => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers: jest.fn().mockRejectedValue(new Error('daemon gone')) },
      isAvailable: true,
    });
    expect(await service.getContainerByService('database')).toBeNull();
  });
});

describe('DockerService.createService', () => {
  const withDocker = (docker: unknown) => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, { docker, isAvailable: true });
    return service;
  };

  it('returns false when Docker is unavailable', async () => {
    expect(await new DockerService().createService('redis')).toBe(false);
  });

  it('returns false for an unknown profile', async () => {
    expect(await withDocker({}).createService('not-a-profile')).toBe(false);
  });

  it('returns true without pulling when the container already exists and is running', async () => {
    const service = withDocker({});
    const container = { inspect: jest.fn().mockResolvedValue({ State: { Running: true } }), start: jest.fn() };
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);

    await expect(service.createService('postgres')).resolves.toBe(true);
    expect(container.start).not.toHaveBeenCalled();
  });

  it('starts the retained container when it exists but is stopped', async () => {
    const service = withDocker({});
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      start: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);

    await expect(service.createService('redis')).resolves.toBe(true);
    expect(container.start).toHaveBeenCalledTimes(1);
  });

  it('pulls, creates the volume and container, and starts it (a pre-existing volume is fine)', async () => {
    const start = jest.fn().mockResolvedValue(undefined);
    const docker = {
      getImage: imageNotCached,
      pull: (_image: string, cb: (err: Error | null, stream: null) => void) => cb(null, null),
      modem: { followProgress: (_stream: null, cb: (err: Error | null) => void) => cb(null) },
      // EEXIST races are normal — the volume may survive from an earlier run.
      createVolume: jest.fn().mockRejectedValue(new Error('volume already exists')),
      createContainer: jest.fn().mockResolvedValue({ start }),
    };
    const service = withDocker(docker);
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);

    await expect(service.createService('redis')).resolves.toBe(true);

    expect(docker.createVolume).toHaveBeenCalledWith({ Name: 'openwa_redis-data' });
    expect(docker.createContainer).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'openwa-redis', Image: pinOf(service, 'redis') }),
    );
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('returns false when the daemon rejects the image pull', async () => {
    const docker = {
      modem: {},
      getImage: imageNotCached,
      pull: (_image: string, cb: (err: Error | null, stream: null) => void) =>
        cb(new Error('pull access denied'), null),
    };
    const service = withDocker(docker);
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);

    await expect(service.createService('redis')).resolves.toBe(false);
  });

  it('creates the container from a cached image without pulling it', async () => {
    const start = jest.fn().mockResolvedValue(undefined);
    const getImage = jest.fn(() => ({ inspect: jest.fn().mockResolvedValue({ Id: 'sha256:abc' }) }));
    const docker = {
      modem: {},
      getImage,
      pull: jest.fn(),
      createVolume: jest.fn().mockResolvedValue({}),
      createContainer: jest.fn().mockResolvedValue({ start }),
    };
    const service = withDocker(docker);
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);

    await expect(service.createService('redis')).resolves.toBe(true);

    expect(getImage).toHaveBeenCalledWith(pinOf(service, 'redis'));
    expect(docker.pull).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('pulls the pinned image once when it is not on the host', async () => {
    const pull = jest.fn((_image: string, cb: (err: Error | null, stream: null) => void) => cb(null, null));
    const docker = {
      getImage: imageNotCached,
      pull,
      modem: { followProgress: (_stream: null, cb: (err: Error | null) => void) => cb(null) },
      createVolume: jest.fn().mockResolvedValue({}),
      createContainer: jest.fn().mockResolvedValue({ start: jest.fn().mockResolvedValue(undefined) }),
    };
    const service = withDocker(docker);
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);

    await expect(service.createService('redis')).resolves.toBe(true);
    expect(pull).toHaveBeenCalledTimes(1);
    expect(pull).toHaveBeenCalledWith(pinOf(service, 'redis'), expect.any(Function));
  });
});

describe('DockerService.startService', () => {
  it('goes on to create the container when the container list fails', async () => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers: jest.fn().mockRejectedValue(new Error('socket hang up')) },
      isAvailable: true,
    });
    const createService = jest.spyOn(service, 'createService').mockResolvedValue(true);

    await expect(service.startService('database')).resolves.toBe(true);
    expect(createService).toHaveBeenCalledWith('postgres');
  });

  it('creates the mapped profile when no container exists yet', async () => {
    const service = new DockerService();
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
    const createService = jest.spyOn(service, 'createService').mockResolvedValue(true);

    await expect(service.startService('database')).resolves.toBe(true);
    expect(createService).toHaveBeenCalledWith('postgres');
  });

  it('passes an unmapped service name through as its own profile', async () => {
    const service = new DockerService();
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
    const createService = jest.spyOn(service, 'createService').mockResolvedValue(false);

    await expect(service.startService('custom-service')).resolves.toBe(false);
    expect(createService).toHaveBeenCalledWith('custom-service');
  });

  it('returns true when the container is already running', async () => {
    const service = new DockerService();
    const container = { inspect: jest.fn().mockResolvedValue({ State: { Running: true } }), start: jest.fn() };
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);

    await expect(service.startService('cache')).resolves.toBe(true);
    expect(container.start).not.toHaveBeenCalled();
  });

  it('starts a stopped container', async () => {
    const service = new DockerService();
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      start: jest.fn().mockResolvedValue(undefined),
    };
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);

    await expect(service.startService('cache')).resolves.toBe(true);
    expect(container.start).toHaveBeenCalledTimes(1);
  });

  it('returns false when the daemon rejects the start', async () => {
    const service = new DockerService();
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      start: jest.fn().mockRejectedValue(new Error('daemon gone')),
    };
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);

    await expect(service.startService('cache')).resolves.toBe(false);
  });
});

describe('DockerService image drift warning', () => {
  const OLD_IMAGE = 'minio/minio:RELEASE.2024-01-01T00-00-00Z';
  const retained = (running: boolean, image?: string) => ({
    inspect: jest.fn().mockResolvedValue({
      Name: '/openwa-minio',
      State: { Running: running },
      ...(image ? { Config: { Image: image } } : {}),
    }),
    start: jest.fn().mockResolvedValue(undefined),
  });
  const setup = (container: unknown) => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, { docker: {}, isAvailable: true });
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);
    const warn = jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn');
    warn.mockImplementation(() => undefined);
    return { service, warn };
  };

  // The bundled Redis got its memory ceiling in its command, so a retained container goes without it.
  it('warns when a retained container runs another command than this release gives it', async () => {
    const OLD_CMD = [
      'sh',
      '-c',
      'exec docker-entrypoint.sh redis-server --appendonly yes --maxmemory-policy noeviction',
    ];
    const redisPin = pinOf(new DockerService(), 'redis');
    const retainedRedis = (cmd: string[]) => ({
      inspect: jest.fn().mockResolvedValue({
        Name: '/openwa-redis',
        State: { Running: true },
        Config: { Image: redisPin, Cmd: cmd },
      }),
      start: jest.fn().mockResolvedValue(undefined),
    });
    const { service, warn } = setup(retainedRedis(OLD_CMD));

    await expect(service.startService('cache')).resolves.toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    const message = String((warn.mock.calls[0] as unknown[])[0]);
    expect(message).toContain('openwa-redis');
    expect(message).toContain('docker rm -f openwa-redis');
    expect(message).not.toContain('redis-server');

    const spec = (service as unknown as { getContainerSpec(p: string): { cmd: string[] } }).getContainerSpec('redis');
    warn.mockClear();
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(retainedRedis(spec.cmd) as never);
    await expect(service.startService('cache')).resolves.toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns when a stopped retained container runs an older image, and still starts it', async () => {
    const container = retained(false, OLD_IMAGE);
    const { service, warn } = setup(container);

    await expect(service.startService('storage')).resolves.toBe(true);

    expect(container.start).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String((warn.mock.calls[0] as unknown[])[0]);
    expect(message).toContain('openwa-minio');
    expect(message).toContain(OLD_IMAGE);
    expect(message).toContain(pinOf(service, 'minio'));
    expect(message).toContain('docker rm -f openwa-minio');
    expect(message).not.toContain('data migration');
  });

  it('adds the data-migration caveat for a drifted PostgreSQL container', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({
        Name: '/openwa-postgres',
        State: { Running: false },
        Config: { Image: 'postgres:15-alpine' },
      }),
      start: jest.fn().mockResolvedValue(undefined),
    };
    const { service, warn } = setup(container);

    await expect(service.startService('database')).resolves.toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    const message = String((warn.mock.calls[0] as unknown[])[0]);
    expect(message).toContain('docker rm -f openwa-postgres');
    expect(message).toContain('major version change needs a data migration');
  });

  it('warns for a running drifted container without starting it', async () => {
    const container = retained(true, OLD_IMAGE);
    const { service, warn } = setup(container);

    await expect(service.startService('storage')).resolves.toBe(true);
    expect(container.start).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stays quiet when the container runs the pinned image or reports no image', async () => {
    const pinned = setup(null);
    const onPin = retained(false, pinOf(pinned.service, 'minio'));
    jest.spyOn(pinned.service, 'getContainerByService').mockResolvedValue(onPin as never);
    await expect(pinned.service.startService('storage')).resolves.toBe(true);
    expect(pinned.warn).not.toHaveBeenCalled();

    const bare = setup(retained(false));
    await expect(bare.service.startService('storage')).resolves.toBe(true);
    expect(bare.warn).not.toHaveBeenCalled();
  });

  // A container Docker Compose created belongs to the compose file: `docker rm -f` plus an OpenWA restart would recreate
  // it outside Compose, under the container_name the next `docker compose up` needs, and its command is the file's.
  describe('for a container Docker Compose created', () => {
    const composed = (name: string, config: Record<string, unknown>, service: string) => ({
      inspect: jest.fn().mockResolvedValue({
        Name: `/${name}`,
        State: { Running: true },
        Config: {
          ...config,
          Labels: {
            'com.docker.compose.project': 'openwa',
            'com.docker.compose.service': service,
            'com.openwa.builtin': 'true',
          },
        },
      }),
      start: jest.fn().mockResolvedValue(undefined),
    });

    it('compares no command, which the compose file sets', async () => {
      const probe = setup(null);
      // The memory ceiling raised next to a raised mem_limit, as the compose file invites.
      const raised = [
        'sh',
        '-c',
        'exec docker-entrypoint.sh redis-server --appendonly yes --maxmemory 768mb --maxmemory-policy noeviction',
      ];
      const { service, warn } = setup(
        composed('openwa-redis', { Image: pinOf(probe.service, 'redis'), Cmd: raised }, 'redis'),
      );

      await expect(service.startService('cache')).resolves.toBe(true);
      expect(warn).not.toHaveBeenCalled();
    });

    it("gives Compose's way out for an image that differs from the pin", async () => {
      const { service, warn } = setup(composed('openwa-minio', { Image: OLD_IMAGE }, 'minio'));

      await expect(service.startService('storage')).resolves.toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String((warn.mock.calls[0] as unknown[])[0]);
      expect(message).toContain(OLD_IMAGE);
      expect(message).toContain(pinOf(service, 'minio'));
      expect(message).toContain('docker-compose.yml');
      expect(message).toContain('docker compose up -d --force-recreate minio');
      expect(message).not.toContain('docker rm -f');
      expect(message).not.toContain('restart OpenWA');
    });
  });

  it('warns on the createService name-fallback branch too', async () => {
    const { service, warn } = setup(retained(false, OLD_IMAGE));

    await expect(service.createService('minio')).resolves.toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(OLD_IMAGE));
  });

  it('does not turn a drifted retained container into an orchestration failure', async () => {
    const { service } = setup(retained(false, OLD_IMAGE));

    const result = await service.orchestrateProfiles(['minio']);
    expect(result.success).toBe(true);
    expect(result.containersStarted).toEqual(['minio']);
  });
});

describe('DockerService.stopService', () => {
  const makeService = (container: unknown) => {
    const service = new DockerService();
    spyOnStopLookup(service).mockResolvedValue(container as never);
    return service;
  };

  it('stops a running container and retains it', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
      stop: jest.fn().mockResolvedValue(undefined),
    };
    await expect(makeService(container).stopService('database')).resolves.toBe(true);
    expect(container.stop).toHaveBeenCalledTimes(1);
  });

  it('returns true when the container is already stopped', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      stop: jest.fn(),
    };
    await expect(makeService(container).stopService('database')).resolves.toBe(true);
    expect(container.stop).not.toHaveBeenCalled();
  });

  it('returns true when the container does not exist', async () => {
    await expect(makeService(null).stopService('database')).resolves.toBe(true);
  });

  it('returns false when the daemon rejects the stop', async () => {
    const container = {
      inspect: jest.fn().mockResolvedValue({ State: { Running: true } }),
      stop: jest.fn().mockRejectedValue(new Error('daemon gone')),
    };
    await expect(makeService(container).stopService('database')).resolves.toBe(false);
  });
});

describe('DockerService.orchestrateProfiles', () => {
  const availableService = () => {
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, { docker: {}, isAvailable: true });
    return service;
  };

  it('fails fast when Docker is unavailable, keeping the estimated restart time', async () => {
    const result = await new DockerService().orchestrateProfiles(['postgres', 'redis', 'minio']);
    expect(result).toEqual({
      success: false,
      message: 'Docker is not available',
      containersStarted: [],
      containersStopped: [],
      errors: [],
      estimatedTime: 15 + 20 + 13 + 15,
    });
  });

  it('starts each mapped profile in order and reports the success message', async () => {
    const service = availableService();
    const startService = jest.spyOn(service, 'startService').mockResolvedValue(true);

    const result = await service.orchestrateProfiles(['postgres', 'redis']);

    expect(startService).toHaveBeenNthCalledWith(1, 'database');
    expect(startService).toHaveBeenNthCalledWith(2, 'cache');
    expect(result).toEqual({
      success: true,
      message: 'Successfully orchestrated 2 service(s)',
      containersStarted: ['postgres', 'redis'],
      containersStopped: [],
      errors: [],
      estimatedTime: 15 + 20 + 13,
    });
  });

  it('collects per-profile failures and still succeeds when at least one started', async () => {
    const service = availableService();
    jest.spyOn(service, 'startService').mockImplementation((svc: string) => Promise.resolve(svc === 'database'));

    const result = await service.orchestrateProfiles(['postgres', 'redis']);

    expect(result.success).toBe(true);
    expect(result.containersStarted).toEqual(['postgres']);
    expect(result.errors).toEqual([
      "Failed to create or start the 'redis' container; see the server log for the Docker error.",
    ]);
    expect(result.message).toBe(result.errors.join('; '));
  });

  it('captures a thrown start error instead of rejecting, and fails when nothing started', async () => {
    const service = availableService();
    jest.spyOn(service, 'startService').mockRejectedValue(new Error('boom'));

    const result = await service.orchestrateProfiles(['postgres']);

    expect(result.success).toBe(false);
    expect(result.containersStarted).toEqual([]);
    expect(result.errors).toEqual(['Failed to start postgres: boom']);
    expect(result.message).toBe('Failed to start postgres: boom');
  });
});

describe('DockerService availability recovery', () => {
  const keys = [
    'DOCKER_HOST',
    'DOCKER_ALLOW_LOCAL_SOCKET',
    'DATABASE_TYPE',
    'STORAGE_TYPE',
    'REDIS_ENABLED',
    'QUEUE_ENABLED',
    'CACHE_ENABLED',
    'POSTGRES_BUILTIN',
    'REDIS_BUILTIN',
    'MINIO_BUILTIN',
    'REDIS_HOST',
    'DATABASE_PASSWORD',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_ACCESS_KEY',
    'S3_SECRET_KEY',
  ];
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, {
      DOCKER_HOST: 'tcp://proxy.invalid:2375',
      DATABASE_TYPE: 'sqlite',
      STORAGE_TYPE: 'local',
      POSTGRES_BUILTIN: 'true',
      REDIS_BUILTIN: 'true',
      MINIO_BUILTIN: 'true',
      REDIS_HOST: 'redis',
      DATABASE_PASSWORD: '',
      S3_ACCESS_KEY_ID: '',
      S3_SECRET_ACCESS_KEY: '',
      S3_ACCESS_KEY: '',
      S3_SECRET_KEY: '',
    });
    recordPinnedEnvKeys({});
    recordOsEnvKeys(process.env);
    jest.useFakeTimers();
  });

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    recordPinnedEnvKeys({});
    recordOsEnvKeys(process.env);
    DockerMock.mockReset();
    jest.useRealTimers();
  });

  it.each([
    [{ REDIS_ENABLED: 'true' }, false, ['openwa-redis']],
    [{ QUEUE_ENABLED: 'true' }, false, ['openwa-redis']],
    [{ CACHE_ENABLED: 'true' }, false, ['openwa-redis']],
    [{ REDIS_ENABLED: 'true' }, true, []],
    [{}, false, []],
  ] as const)(
    'reconciles selected services once for %j with an external pin %s',
    async (selection, external, expected) => {
      Object.assign(process.env, selection);
      if (external) {
        process.env.REDIS_HOST = 'cache.external.invalid';
        recordPinnedEnvKeys({ REDIS_HOST: 'cache.external.invalid' });
      }
      let reconnect: (() => void) | undefined;
      let releaseStart: (() => void) | undefined;
      const reconnecting = new Promise<void>(resolve => (reconnect = resolve));
      const starting = new Promise<void>(resolve => (releaseStart = resolve));
      const created: string[] = [];
      const daemon = {
        ping: jest
          .fn()
          .mockRejectedValueOnce(new Error('proxy not ready'))
          .mockImplementation(() => reconnecting),
        listContainers: jest.fn().mockResolvedValue([]),
        getImage: () => ({ inspect: () => Promise.resolve({}) }),
        modem: {},
        createVolume: jest.fn().mockResolvedValue({}),
        createContainer: jest.fn((config: { name: string }) => {
          created.push(config.name);
          return Promise.resolve({ start: () => starting });
        }),
      };
      DockerMock.mockImplementation(() => daemon);
      const service = new DockerService();
      await service.onModuleInit();
      for (let i = 0; i < 10; i++) service.isDockerAvailable();
      expect(DockerMock).toHaveBeenCalledTimes(2);
      reconnect!();
      await jest.advanceTimersByTimeAsync(1);
      expect(created).toEqual(expected);
      for (let i = 0; i < 10; i++) service.isDockerAvailable();
      expect(created).toEqual(expected);
      expect(DockerMock).toHaveBeenCalledTimes(2);
      releaseStart!();
      await jest.advanceTimersByTimeAsync(1);
      expect(created).toEqual(expected);
    },
  );

  it('recovers a previously reachable local socket after its inventory fails', async () => {
    delete process.env.DOCKER_HOST;
    process.env.DOCKER_ALLOW_LOCAL_SOCKET = 'true';
    process.env.POSTGRES_BUILTIN = 'false';
    process.env.REDIS_BUILTIN = 'false';
    process.env.MINIO_BUILTIN = 'false';
    const daemon = {
      ping: jest.fn().mockResolvedValue(undefined),
      listContainers: jest.fn().mockRejectedValueOnce(new Error('daemon restarted')).mockResolvedValue([]),
    };
    DockerMock.mockImplementation(() => daemon);
    const service = new DockerService();
    await service.onModuleInit();
    await expect(service.listContainers()).resolves.toBeNull();
    expect(service.isDockerAvailable()).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(service.isDockerAvailable()).toBe(true);
    await expect(service.listContainers()).resolves.toEqual([]);
  });
});

describe('DockerService image inspection failures', () => {
  function serviceFor(docker: unknown): DockerService {
    const service = new DockerService();
    service.callTimeoutMs = 40;
    Object.assign(service as unknown as Record<string, unknown>, { docker, isAvailable: true });
    jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
    return service;
  }

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('aborts the real Dockerode image request without starting a pull after its deadline', async () => {
    const RealDocker = jest.requireActual<typeof import('dockerode')>('dockerode');
    let signal: AbortSignal | undefined;
    const dial = jest.fn(
      (options: { abortSignal?: AbortSignal }, callback: (error: Error | null, value?: unknown) => void) => {
        signal = options.abortSignal;
        signal?.addEventListener('abort', () => callback(new Error('inspection aborted')), { once: true });
      },
    );
    const modem = { Promise, dial };
    const pull = jest.fn();
    const service = serviceFor({
      modem,
      getImage: () => new RealDocker.Image(modem, pinOf(new DockerService(), 'redis')),
      pull,
    });
    jest.useFakeTimers();
    const result = service.createService('redis');
    await jest.advanceTimersByTimeAsync(80);

    await expect(result).resolves.toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(modem.dial).toBe(dial);
    expect(pull).not.toHaveBeenCalled();
  });

  it.each([401, 500, undefined])('does not pull after an inspection error with status %s', async statusCode => {
    const pull = jest.fn();
    const error = Object.assign(new Error('inspection failed'), { statusCode });
    const service = serviceFor({
      modem: {},
      getImage: () => ({ inspect: () => Promise.reject(error) }),
      pull,
    });

    await expect(service.createService('redis')).resolves.toBe(false);
    expect(pull).not.toHaveBeenCalled();
  });

  it('lets a missing image finish pulling after the short inspection deadline', async () => {
    let finishPull: ((error: Error | null) => void) | undefined;
    const start = jest.fn().mockResolvedValue(undefined);
    const service = serviceFor({
      modem: { followProgress: (_stream: unknown, callback: (error: Error | null) => void) => (finishPull = callback) },
      getImage: imageNotCached,
      pull: (_image: string, callback: (error: Error | null, stream: unknown) => void) => callback(null, {}),
      createVolume: jest.fn().mockResolvedValue({}),
      createContainer: jest.fn().mockResolvedValue({ start }),
    });
    jest.useFakeTimers();
    let finished = false;
    const result = service.createService('redis').then(value => {
      finished = true;
      return value;
    });
    await jest.advanceTimersByTimeAsync(160);
    expect(finished).toBe(false);
    expect(finishPull).toBeDefined();
    finishPull!(null);
    await expect(result).resolves.toBe(true);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe('DockerService existing container inspection deadlines', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it.each(['create', 'start', 'stop'] as const)(
    'aborts a stalled inspection before %s mutates a container',
    async operation => {
      const service = new DockerService();
      service.callTimeoutMs = 40;
      Object.assign(service as unknown as Record<string, unknown>, { docker: {}, isAvailable: true });
      let signal: AbortSignal | undefined;
      const container = {
        inspect: jest.fn(
          (options?: Docker.ContainerInspectOptions) =>
            new Promise<never>((_resolve, reject) => {
              signal = options?.abortSignal;
              signal?.addEventListener('abort', () => reject(new Error('inspection aborted')), { once: true });
            }),
        ),
        start: jest.fn(),
        stop: jest.fn(),
      };
      jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);
      spyOnStopLookup(service).mockResolvedValue(container as never);
      jest.useFakeTimers();
      let settled: boolean | undefined;
      const action =
        operation === 'create'
          ? service.createService('redis')
          : operation === 'start'
            ? service.startService('cache')
            : service.stopService('cache');
      const work = action.then(value => {
        settled = value;
        return value;
      });
      await jest.advanceTimersByTimeAsync(80);
      expect(settled).toBe(false);
      expect(signal?.aborted).toBe(true);
      expect(container.inspect).toHaveBeenCalledTimes(1);
      expect(container.start).not.toHaveBeenCalled();
      expect(container.stop).not.toHaveBeenCalled();
      await expect(work).resolves.toBe(false);
    },
  );
});

describe('DockerService service-label lookup and call timeouts', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('createService(postgres) finds an existing container labeled com.openwa.service=database', async () => {
    const start = jest.fn().mockResolvedValue(undefined);
    const getContainer = jest.fn().mockReturnValue({
      inspect: jest.fn().mockResolvedValue({ State: { Running: false } }),
      start,
    });
    const listContainers = jest.fn().mockResolvedValue([{ Id: 'pg-custom-1', Names: ['/custom-pg-name'] }]);
    const service = new DockerService();
    Object.assign(service as unknown as Record<string, unknown>, {
      docker: { listContainers, getContainer },
      isAvailable: true,
    });

    await expect(service.createService('postgres')).resolves.toBe(true);
    expect(listContainers).toHaveBeenCalledWith({
      all: true,
      filters: { label: ['com.openwa.service=database'] },
      abortSignal: expect.any(AbortSignal) as unknown,
    });
    expect(getContainer).toHaveBeenCalledWith('pg-custom-1');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('bounds stalled pull, createVolume, createContainer, start, and stop calls cleanly', async () => {
    jest.useFakeTimers();

    const makeHung = () => new Promise<never>(() => undefined);

    // 1. Stalled pull
    {
      const service = new DockerService();
      service.callTimeoutMs = 30;
      (service as unknown as { pullTimeoutMs?: number }).pullTimeoutMs = 50;
      Object.assign(service as unknown as Record<string, unknown>, {
        docker: {
          modem: { followProgress: jest.fn() },
          getImage: () => ({
            inspect: jest.fn().mockRejectedValue(Object.assign(new Error('404'), { statusCode: 404 })),
          }),
          pull: (_img: string, cb: (err: Error | null, stream: unknown) => void) => cb(null, { destroy: jest.fn() }),
        },
        isAvailable: true,
      });
      jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
      const p = service.createService('redis');
      await jest.advanceTimersByTimeAsync(60);
      await expect(p).resolves.toBe(false);
    }

    // 2. Stalled createVolume times out cleanly and proceeds to createContainer + start
    {
      const service = new DockerService();
      service.callTimeoutMs = 30;
      const start = jest.fn().mockResolvedValue(undefined);
      const createContainer = jest.fn().mockResolvedValue({ start });
      Object.assign(service as unknown as Record<string, unknown>, {
        docker: {
          modem: {},
          getImage: () => ({ inspect: jest.fn().mockResolvedValue({ Id: 'sha256:abc' }) }),
          createVolume: jest.fn().mockImplementation(makeHung),
          createContainer,
        },
        isAvailable: true,
      });
      jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
      const p = service.createService('redis');
      await jest.advanceTimersByTimeAsync(40);
      await expect(p).resolves.toBe(true);
      expect(createContainer).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
    }

    // 3. Stalled createContainer
    {
      const service = new DockerService();
      service.callTimeoutMs = 30;
      Object.assign(service as unknown as Record<string, unknown>, {
        docker: {
          modem: {},
          getImage: () => ({ inspect: jest.fn().mockResolvedValue({ Id: 'sha256:abc' }) }),
          createVolume: jest.fn().mockResolvedValue({}),
          createContainer: jest.fn().mockImplementation(makeHung),
        },
        isAvailable: true,
      });
      jest.spyOn(service, 'getContainerByService').mockResolvedValue(null);
      const p = service.createService('redis');
      await jest.advanceTimersByTimeAsync(40);
      await expect(p).resolves.toBe(false);
    }

    // 4. Stalled container.start()
    {
      const service = new DockerService();
      service.callTimeoutMs = 30;
      const container = { inspect: jest.fn().mockResolvedValue({ State: { Running: false } }), start: makeHung };
      Object.assign(service as unknown as Record<string, unknown>, { docker: {}, isAvailable: true });
      jest.spyOn(service, 'getContainerByService').mockResolvedValue(container as never);
      const p = service.createService('redis');
      await jest.advanceTimersByTimeAsync(40);
      await expect(p).resolves.toBe(false);
    }

    // 5. Stalled container.stop()
    {
      const service = new DockerService();
      service.callTimeoutMs = 30;
      (service as unknown as { stopTimeoutMs?: number }).stopTimeoutMs = 45;
      const container = { inspect: jest.fn().mockResolvedValue({ State: { Running: true } }), stop: makeHung };
      Object.assign(service as unknown as Record<string, unknown>, { docker: {}, isAvailable: true });
      jest
        .spyOn(service as unknown as { findContainerByService: () => unknown }, 'findContainerByService')
        .mockResolvedValue(container as never);
      const p = service.stopService('cache');
      await jest.advanceTimersByTimeAsync(50);
      await expect(p).resolves.toBe(false);
    }
  });

  it('ignores whitespace-only canonical S3 keys in getContainerSpec("minio") and falls back to legacy keys or defaults', () => {
    const keys = ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const;
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      process.env.S3_ACCESS_KEY_ID = '   ';
      process.env.S3_SECRET_ACCESS_KEY = '\t  ';
      process.env.S3_ACCESS_KEY = 'legacy-user';
      process.env.S3_SECRET_KEY = 'legacy-pass';
      recordPinnedEnvKeys({
        S3_ACCESS_KEY_ID: '   ',
        S3_SECRET_ACCESS_KEY: '\t  ',
        S3_ACCESS_KEY: 'legacy-user',
        S3_SECRET_KEY: 'legacy-pass',
      });
      const service = new DockerService();
      const getSpec = (profile: string): { env?: string[] } | null =>
        (service as unknown as { getContainerSpec(p: string): { env?: string[] } | null }).getContainerSpec(profile);
      const specWithLegacy = getSpec('minio');
      expect(specWithLegacy?.env).toEqual(['MINIO_ROOT_USER=legacy-user', 'MINIO_ROOT_PASSWORD=legacy-pass']);

      process.env.S3_ACCESS_KEY = '  ';
      process.env.S3_SECRET_KEY = '  ';
      recordPinnedEnvKeys({
        S3_ACCESS_KEY_ID: '   ',
        S3_SECRET_ACCESS_KEY: '\t  ',
        S3_ACCESS_KEY: '  ',
        S3_SECRET_KEY: '  ',
      });
      const specWithDefault = getSpec('minio');
      expect(specWithDefault?.env).toEqual(['MINIO_ROOT_USER=minioadmin', 'MINIO_ROOT_PASSWORD=minioadmin']);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      recordPinnedEnvKeys({});
    }
  });

  it('honors DATABASE_USERNAME and DATABASE_NAME in getContainerSpec("postgres") env and pg_isready healthcheck', () => {
    const keys = [
      'DATABASE_TYPE',
      'DATABASE_USERNAME',
      'DATABASE_PASSWORD',
      'DATABASE_NAME',
      'MAIN_DATABASE_TYPE',
      'MAIN_DATABASE_USERNAME',
      'MAIN_DATABASE_PASSWORD',
      'MAIN_DATABASE_NAME',
    ] as const;
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
      for (const key of keys) delete process.env[key];
      process.env.DATABASE_TYPE = 'postgres';
      process.env.DATABASE_USERNAME = 'alice';
      process.env.DATABASE_PASSWORD = 'pw1';
      process.env.DATABASE_NAME = 'custom_db';
      recordPinnedEnvKeys({
        DATABASE_TYPE: 'postgres',
        DATABASE_USERNAME: 'alice',
        DATABASE_PASSWORD: 'pw1',
        DATABASE_NAME: 'custom_db',
      });
      const service = new DockerService();
      const getSpec = (profile: string): { env?: string[]; healthcheck?: { test: string[] } } | null =>
        (
          service as unknown as {
            getContainerSpec(p: string): { env?: string[]; healthcheck?: { test: string[] } } | null;
          }
        ).getContainerSpec(profile);

      const dataSpec = getSpec('postgres');
      expect(dataSpec?.env).toEqual(['POSTGRES_USER=alice', 'POSTGRES_PASSWORD=pw1', 'POSTGRES_DB=custom_db']);
      expect(dataSpec?.healthcheck?.test).toEqual(['CMD-SHELL', 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"']);

      // mainOnlyBundledPostgres uses MAIN_DATABASE_* and ignores sqlite DATABASE_NAME path
      process.env.DATABASE_TYPE = 'sqlite';
      process.env.DATABASE_NAME = './data/openwa.sqlite';
      process.env.MAIN_DATABASE_TYPE = 'postgres';
      process.env.MAIN_DATABASE_HOST = 'postgres';
      process.env.MAIN_DATABASE_USERNAME = 'main_admin';
      process.env.MAIN_DATABASE_PASSWORD = 'pw2';
      process.env.MAIN_DATABASE_NAME = 'main_only_db';
      recordPinnedEnvKeys({
        DATABASE_TYPE: 'sqlite',
        DATABASE_NAME: './data/openwa.sqlite',
        MAIN_DATABASE_TYPE: 'postgres',
        MAIN_DATABASE_HOST: 'postgres',
        MAIN_DATABASE_USERNAME: 'main_admin',
        MAIN_DATABASE_PASSWORD: 'pw2',
        MAIN_DATABASE_NAME: 'main_only_db',
      });
      const mainSpec = getSpec('postgres');
      expect(mainSpec?.env).toEqual(['POSTGRES_USER=main_admin', 'POSTGRES_PASSWORD=pw2', 'POSTGRES_DB=main_only_db']);
      expect(mainSpec?.healthcheck?.test).toEqual(['CMD-SHELL', 'pg_isready -U "$POSTGRES_USER" -d "$POSTGRES_DB"']);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      recordPinnedEnvKeys({});
    }
  });

  it('logs bootstrap errors even when result.success is true', async () => {
    const savedRedis = process.env.REDIS_BUILTIN;
    const savedRedisEnabled = process.env.REDIS_ENABLED;
    process.env.REDIS_BUILTIN = 'true';
    process.env.REDIS_ENABLED = 'true';
    recordPinnedEnvKeys({ REDIS_BUILTIN: 'true', REDIS_ENABLED: 'true' });
    try {
      const service = new DockerService();
      const internal = service as unknown as {
        bootstrapOrchestration(): Promise<void>;
        isAvailable: boolean;
        logger: { log: jest.Mock; warn: jest.Mock };
      };
      internal.isAvailable = true;
      jest.spyOn(service, 'orchestrateProfiles').mockResolvedValue({
        success: true,
        message: 'partial',
        containersStarted: ['openwa-redis'],
        containersStopped: [],
        estimatedTime: 15,
        errors: ['minio: failed to start'],
      });
      const warnSpy = jest.spyOn(internal.logger, 'warn').mockImplementation(() => undefined);
      const logSpy = jest.spyOn(internal.logger, 'log').mockImplementation(() => undefined);

      await internal.bootstrapOrchestration();

      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('Started 1 container(s)'));
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('minio: failed to start'));
    } finally {
      if (savedRedis === undefined) delete process.env.REDIS_BUILTIN;
      else process.env.REDIS_BUILTIN = savedRedis;
      if (savedRedisEnabled === undefined) delete process.env.REDIS_ENABLED;
      else process.env.REDIS_ENABLED = savedRedisEnabled;
      recordPinnedEnvKeys({});
    }
  });
});
