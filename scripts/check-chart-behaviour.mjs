#!/usr/bin/env node
/**
 * Chart behaviour guard.
 *
 * CI already runs `helm lint`, `helm template` and `kubeconform` against the chart. All three answer
 * the same question — does this render into schema-valid YAML — and none of them can see a chart that
 * renders perfectly and behaves wrongly in a cluster: a ServiceMonitor selector that matches two
 * Services, a probe budget that boot cannot meet, or a configuration change that reaches no running
 * container. Each of those shipped, and each passed every existing check.
 *
 * So this guard renders the chart with real helm and asserts against the rendered objects rather than
 * against the template source. Reading the objects is what makes the assertions possible: "does the
 * pod template change" is not a property of any one template file, it is a property of the render.
 *
 * `render-is-deterministic` is a control, not a feature check. `config-change-rolls-pods` can be
 * satisfied by a checksum over anything that varies per render — a timestamp, a random value — which
 * would roll every pod on every `helm upgrade`, a worse defect than the one being prevented, and one
 * that reads as a pass. The control fails on exactly that. Keep the two together; the feature check
 * alone is not evidence.
 *
 * Run locally: `npm run check:chart`. Runs in CI (Helm chart and workflows job). Needs Docker.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Pinned in step with the `helm lint` / `helm template` steps of .github/workflows/ci.yml. A version
// skew here renders with an older helm, which fails loudly rather than passing something wrong. The
// digest is theirs too: the image they pulled is then used as it is, without asking the registry again.
const HELM_IMAGE = 'alpine/helm:4.2.3@sha256:b97ba4f9b27fe7af16ee3d37e6815783c9d4a51289b6240a9024ec471611ae9b';
const CHARTS = fileURLToPath(new URL('../charts', import.meta.url));

const render = (...setArgs) =>
  execFileSync('docker', ['run', '--rm', '-v', `${CHARTS}:/charts:ro`, HELM_IMAGE, 'template', 'ci', '/charts/openwa', ...setArgs], {
    encoding: 'utf8',
    maxBuffer: 1 << 24,
  });

/** Render with `valuesYaml` as a values file (`-f -`), which parses numbers unlike `--set`. */
const renderValues = (valuesYaml, release = 'ci') =>
  execFileSync('docker', ['run', '-i', '--rm', '-v', `${CHARTS}:/charts:ro`, HELM_IMAGE, 'template', release, '/charts/openwa', '-f', '-'], {
    encoding: 'utf8',
    input: valuesYaml,
    maxBuffer: 1 << 24,
  });

const documents = out => out.split('\n---\n');
const kindOf = doc => /^kind:\s*(\S+)/m.exec(doc)?.[1];
const nameOf = doc => /^\s{2}name:\s*(\S+)/m.exec(doc)?.[1];
const byKind = (out, kind) => documents(out).filter(d => kindOf(d) === kind);

/**
 * The flat scalar entries of the mapping at `path`, e.g. `mapAt(doc, ['spec', 'selector', 'matchLabels'])`.
 *
 * Indentation-aware rather than a regex per call site: the same key sits at a different depth in each
 * object, and a regex written for one depth does not fail on another — it silently matches nothing and
 * yields an empty mapping, which an `every()` over its entries then reports as "matches everything".
 * Nested blocks below `path` are flattened in; every caller here reads scalars it names explicitly.
 */
function mapAt(doc, path) {
  const lines = doc.split('\n');
  let depth = -1;
  let i = 0;
  for (const key of path) {
    const re = new RegExp(`^(\\s*)${key}:\\s*$`);
    let found = -1;
    for (; i < lines.length; i++) {
      const m = re.exec(lines[i]);
      if (m && m[1].length > depth) {
        found = m[1].length;
        break;
      }
    }
    if (found < 0) return null;
    depth = found;
    i++;
  }
  const out = {};
  for (; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (lines[i].length - lines[i].trimStart().length <= depth) break;
    const m = /^([^:]+):\s*(.*)$/.exec(trimmed);
    if (m) out[m[1].trim()] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/** The StatefulSet's pod template — the bytes the kubelet compares to decide whether to roll pods. */
function podTemplate(out) {
  const doc = byKind(out, 'StatefulSet')[0] ?? '';
  const at = doc.indexOf('\n  template:');
  return at < 0 ? '' : doc.slice(at);
}

/**
 * When the kubelet gives up on a probe. The first attempt fires at `initialDelaySeconds` and the
 * verdict lands on the Nth consecutive failure, so the budget is initialDelay + period × (threshold −
 * 1) — one period shorter than the obvious reading.
 */
const probeBudget = probe =>
  Number(probe?.initialDelaySeconds ?? 0) + Number(probe?.periodSeconds ?? 10) * (Number(probe?.failureThreshold ?? 3) - 1);

const results = [];
const check = (id, ok, detail) => results.push({ id, ok, detail });

// A configuration-only upgrade must perturb the pod template. Both the ConfigMap and the Secret reach
// the container through envFrom, which is read once at container creation — so without a pod-template
// change the rollout is a no-op and the running container keeps the values it started with.
{
  const sts = nameOf(byKind(render(), 'StatefulSet')[0] ?? '') ?? 'StatefulSet';
  const envRolls = podTemplate(render('--set', 'env.LOG_LEVEL=info')) !== podTemplate(render('--set', 'env.LOG_LEVEL=debug'));
  const secretRolls = podTemplate(render('--set', 'secretEnv.API_KEY=aaa')) !== podTemplate(render('--set', 'secretEnv.API_KEY=bbb'));
  const stale = [!envRolls && 'ConfigMap (env)', !secretRolls && 'Secret (secretEnv)'].filter(Boolean);
  check(
    'config-change-rolls-pods',
    envRolls && secretRolls,
    stale.length ? `${sts}: pod template unchanged by ${stale.join(' and ')} — an upgrade would roll nothing` : 'env and secretEnv each move the pod template',
  );
}

// CONTROL. Two identical renders must produce an identical pod template. A checksum over anything
// that varies per render satisfies the assertion above while restarting every pod on every upgrade.
{
  const a = podTemplate(render());
  const b = podTemplate(render());
  const at = [...a].findIndex((ch, i) => ch !== b[i]);
  check(
    'render-is-deterministic',
    a === b,
    a === b
      ? 'two identical renders agree, so the checksums above are over the configuration and not over the render'
      : `pod template differs between two identical renders at offset ${at}: ${JSON.stringify(a.slice(at, at + 60))} vs ${JSON.stringify(b.slice(at, at + 60))}`,
  );
}

// Boot is long (migrations, the database connect retry, plugin load, backfills). That belongs to a
// startupProbe: it suspends the liveness probe until it succeeds, so the boot window and the
// running-health window can be set independently. Without one, the liveness budget alone
// decides how long boot may take.
{
  const sts = byKind(render(), 'StatefulSet')[0] ?? '';
  const startup = mapAt(sts, ['startupProbe']);
  const liveness = mapAt(sts, ['livenessProbe']);
  const startupBudget = probeBudget(startup);
  const livenessBudget = probeBudget(liveness);
  check(
    'boot-budget-exceeds-liveness-budget',
    Boolean(startup) && startupBudget > livenessBudget,
    !startup
      ? `${nameOf(sts) ?? 'StatefulSet'}: no startupProbe, so boot must finish inside the ${livenessBudget}s liveness budget or the kubelet restarts the pod mid-boot`
      : `startupProbe allows ${startupBudget}s, liveness allows ${livenessBudget}s`,
  );
}

// A probe that times out counts as a failure. The kubelet default is 1s, which /ready misses by
// design (it bounds each database probe at READINESS_PROBE_TIMEOUT_MS so it can answer its own 503)
// and which a CPU-throttled pod can miss even on the static /live route. The constant is read from
// the controller so the two cannot drift; a rename fails here rather than skipping the check.
{
  const source = readFileSync(new URL('../src/modules/health/health.controller.ts', import.meta.url), 'utf8');
  const match = /READINESS_PROBE_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(source);
  const handlerMs = match ? Number(match[1].replace(/_/g, '')) : NaN;
  const sts = byKind(render(), 'StatefulSet')[0] ?? '';
  const timeout = name => Number(mapAt(sts, [name])?.timeoutSeconds ?? 1);
  const readiness = timeout('readinessProbe');
  const short = ['livenessProbe', 'startupProbe'].filter(name => timeout(name) < 2);
  check(
    'probe-timeouts-cover-handlers',
    Number.isFinite(handlerMs) && readiness * 1000 > handlerMs && short.length === 0,
    !Number.isFinite(handlerMs)
      ? 'READINESS_PROBE_TIMEOUT_MS not found in src/modules/health/health.controller.ts'
      : readiness * 1000 <= handlerMs
        ? `readinessProbe times out at ${readiness}s, not above the ${handlerMs}ms the handler may take`
        : short.length
          ? `${short.join(' and ')} time out below 2s`
          : `readiness ${readiness}s exceeds the ${handlerMs}ms handler bound; liveness and startup allow ${timeout('livenessProbe')}s and ${timeout('startupProbe')}s`,
  );
}

// The image also starts as a non-root uid, which is the only way to meet Pod Security "restricted".
// That needs a pod-level securityContext (fsGroup is what makes a fresh volume writable by the uid)
// and a way to drop the capability list the root entrypoint needs, while the default stays as it is.
// The profile rendered is the one values.yaml documents, so the comment cannot drift from what works.
{
  const podContext = out => {
    const sts = byKind(out, 'StatefulSet')[0] ?? '';
    return /^ {6}securityContext:\n((?: {8}.*\n)+)/m.exec(sts)?.[1] ?? '';
  };
  const addsCaps = out => /^ {14}add:/m.test(byKind(out, 'StatefulSet')[0] ?? '');
  const byDefault = render();
  const values = readFileSync(`${CHARTS}/openwa/values.yaml`, 'utf8').replace(/\r\n/g, '\n');
  const profile = /^# {3}podSecurityContext:\n(?:# {3}.*\n)+/m.exec(values)?.[0] ?? '';
  const nonRoot = renderValues(profile.replace(/^# {3}/gm, ''));
  const pod = podContext(nonRoot);
  const problems = [
    podContext(byDefault) && 'the default render sets a pod securityContext',
    !addsCaps(byDefault) && 'the default render lost the capabilities the root entrypoint needs',
    !/^ {14}- KILL$/m.test(byKind(byDefault, 'StatefulSet')[0] ?? '') &&
      'the root init cannot forward shutdown signals after the privilege drop',
    !/runAsNonRoot: true/.test(pod) && 'podSecurityContext.runAsNonRoot does not reach the pod spec',
    !/fsGroup: 997/.test(pod) && 'podSecurityContext.fsGroup does not reach the pod spec',
    // Without it the kubelet re-owns every file on the volume on every mount before the pod starts.
    !/fsGroupChangePolicy: OnRootMismatch/.test(pod) && 'podSecurityContext.fsGroupChangePolicy is not OnRootMismatch',
    addsCaps(nonRoot) && 'containerSecurityContext.capabilities.add: null still renders an add list',
  ].filter(Boolean);
  check(
    'non-root-profile-renders',
    problems.length === 0,
    problems.length ? problems.join('; ') : 'the default is unchanged, and podSecurityContext plus add: null render a non-root pod',
  );
}

// One scrape target per pod per endpoint. Prometheus Operator yields a target for every address of
// every Service matching the selector and de-duplicates nothing by pod, so a selector matching N
// Services produces N series sets separated only by the `service` label.
{
  const out = render('--set', 'serviceMonitor.enabled=true');
  const monitor = byKind(out, 'ServiceMonitor')[0] ?? '';
  const selector = mapAt(monitor, ['spec', 'selector', 'matchLabels']) ?? {};
  const port = /^\s*-\s*port:\s*(\S+)/m.exec(monitor)?.[1];
  const matched = byKind(out, 'Service')
    .filter(doc => {
      const labels = mapAt(doc, ['metadata', 'labels']) ?? {};
      return Object.entries(selector).every(([k, v]) => labels[k] === v);
    })
    .filter(doc => new RegExp(`^\\s*-?\\s*name:\\s*${port}\\b`, 'm').test(doc))
    .map(doc => nameOf(doc) ?? '(unnamed)');
  check(
    'one-scrape-target-per-pod',
    Object.keys(selector).length > 0 && matched.length === 1,
    Object.keys(selector).length === 0
      ? `${nameOf(monitor) ?? 'ServiceMonitor'}: empty selector — it would match every Service in the namespace`
      : `${matched.length} Service(s) match the selector on port '${port}': ${matched.join(', ') || '(none)'}`,
  );
}

// The ServiceMonitor's bearer token must name a key its Secret holds, or the Prometheus Operator cannot read the
// token and no metrics arrive. The chart's own Secret stores each secretEnv entry under its variable name, which
// the default key `token` is not, so the setup values.yaml documents is rendered and its key looked up there.
{
  const values = readFileSync(`${CHARTS}/openwa/values.yaml`, 'utf8').replace(/\r\n/g, '\n');
  const setup = /^# {3}serviceMonitor:\n(?:# {3}.*\n)+/m.exec(values)?.[0] ?? '';
  const documented = setup.replace(/^# {3}/gm, '');
  const out = renderValues(`${documented}secretEnv:\n  METRICS_TOKEN: a-long-random-token\n`, 'openwa');
  const ref = mapAt(byKind(out, 'ServiceMonitor')[0] ?? '', ['bearerTokenSecret']) ?? {};
  const secret = byKind(out, 'Secret').find(doc => nameOf(doc) === ref.name);
  const keys = mapAt(secret ?? '', ['stringData']) ?? {};
  check(
    'servicemonitor-token-key-exists',
    Boolean(setup) && Boolean(secret) && ref.key in keys,
    !setup
      ? 'values.yaml documents no serviceMonitor setup to scrape with'
      : !secret
        ? `the documented bearerTokenSecret names ${ref.name ?? 'no Secret'}, which the chart does not render`
        : ref.key in keys
          ? `the documented setup reads the token from ${ref.name}, key ${ref.key}`
          : `the documented key ${ref.key} is not in Secret ${ref.name}, which holds ${Object.keys(keys).join(', ')}`,
  );
}

// A values file is parsed as YAML, so an unquoted number reaches the templates as a float64, and
// `quote` prints one of a million or more in exponent form. The app then reads "5.24288e+07" for a
// byte limit (and refuses to boot) or "1.2345678e+07" for a password. `--set` parses integers as
// int64, so the renders above never see it. Fractions and booleans must still pass through as written.
{
  const out = renderValues(
    'env:\n  MEDIA_DOWNLOAD_MAX_BYTES: 52428800\n  CHECK_RATIO: 1.5\n  CHECK_FLAG: true\n' +
      'secretEnv:\n  DATABASE_PASSWORD: 12345678\n',
  );
  const data = mapAt(byKind(out, 'ConfigMap')[0] ?? '', ['data']) ?? {};
  const secret = mapAt(byKind(out, 'Secret')[0] ?? '', ['stringData']) ?? {};
  const got = {
    MEDIA_DOWNLOAD_MAX_BYTES: data.MEDIA_DOWNLOAD_MAX_BYTES,
    CHECK_RATIO: data.CHECK_RATIO,
    CHECK_FLAG: data.CHECK_FLAG,
    DATABASE_PASSWORD: secret.DATABASE_PASSWORD,
  };
  const want = { MEDIA_DOWNLOAD_MAX_BYTES: '52428800', CHECK_RATIO: '1.5', CHECK_FLAG: 'true', DATABASE_PASSWORD: '12345678' };
  const wrong = Object.keys(want).filter(k => got[k] !== want[k]);
  check(
    'values-file-numbers-render-as-written',
    wrong.length === 0,
    wrong.length
      ? `values-file entries rendered differently from how they were written: ${wrong.map(k => `${k}=${JSON.stringify(got[k])}`).join(', ')}`
      : 'unquoted numbers in a values file reach the ConfigMap and Secret as written',
  );
}

// The kubelet injects Docker-link variables for every Service in the namespace unless the pod opts
// out, so a Service named `redis` or `database` sets REDIS_PORT or DATABASE_PORT to tcp://<ip>:<port>
// and boot validation refuses it. The app reads no service-link variable.
{
  const sts = byKind(render(), 'StatefulSet')[0] ?? '';
  const links = /^\s*enableServiceLinks:\s*(\S+)/m.exec(sts)?.[1];
  check(
    'no-service-link-env',
    links === 'false',
    links === 'false'
      ? 'enableServiceLinks: false, so no Service in the namespace can set REDIS_PORT or DATABASE_PORT'
      : `${nameOf(sts) ?? 'StatefulSet'}: enableServiceLinks is ${links ?? 'unset (defaults to true)'}, so a Service named redis or database injects REDIS_PORT or DATABASE_PORT`,
  );
}

// With NODE_ENV=production the app sends upgrade-insecure-requests, so a dashboard opened over a
// TLS-less ingress fetches its scripts over https and renders blank. NOTES must warn on exactly that
// combination: ingress.tls or an explicit CSP_UPGRADE_INSECURE_REQUESTS=false silences it. `helm
// template` does not render NOTES, so this one goes through a client-side dry-run install.
{
  const notes = (...setArgs) =>
    execFileSync('docker', ['run', '--rm', '-v', `${CHARTS}:/charts:ro`, HELM_IMAGE, 'install', 'ci', '/charts/openwa', '--dry-run=client', ...setArgs], {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
    }).split('\nNOTES:\n')[1] ?? '';
  const warns = out => out.includes('this ingress has no TLS');
  const tls = ['--set', 'ingress.tls[0].secretName=openwa-tls', '--set', 'ingress.tls[0].hosts[0]=openwa.example.com'];
  const cases = [
    ['ingress without TLS', true, ['--set', 'ingress.enabled=true']],
    ['CSP upgrade off', false, ['--set', 'ingress.enabled=true', '--set-string', 'env.CSP_UPGRADE_INSECURE_REQUESTS=false']],
    // `--set` parses this one as a YAML boolean rather than a string.
    ['CSP upgrade off as a boolean', false, ['--set', 'ingress.enabled=true', '--set', 'env.CSP_UPGRADE_INSECURE_REQUESTS=false']],
    ['ingress with TLS', false, ['--set', 'ingress.enabled=true', ...tls]],
    // A null drops the key from the ConfigMap, so the image's NODE_ENV=production applies.
    ['NODE_ENV removed', true, ['--set', 'ingress.enabled=true', '--set', 'env.NODE_ENV=null']],
    // An empty value reaches the container and overrides the image default.
    ['NODE_ENV empty', false, ['--set', 'ingress.enabled=true', '--set-string', 'env.NODE_ENV=']],
    ['no ingress', false, []],
  ];
  const wrong = cases.filter(([, want, args]) => warns(notes(...args)) !== want).map(([name, want]) => `${name} (expected ${want ? 'a' : 'no'} warning)`);
  check(
    'notes-warn-on-tls-less-ingress',
    wrong.length === 0,
    wrong.length ? `NOTES got the plain-http ingress warning wrong for: ${wrong.join(', ')}` : 'NOTES warns only when the ingress has no TLS and the CSP upgrade is on',
  );
}

// `helm upgrade --reuse-values` renders the new templates with the PREVIOUS release's values, which hold
// none of the keys a newer chart added. A template that reads one without a default fails the upgrade
// with a nil pointer, and so does a chart that stops rendering when a block is removed.
{
  let detail;
  let ok = false;
  try {
    const sts = byKind(render('--set', 'startupProbe=null', '--set', 'secretChecksumAnnotation=null'), 'StatefulSet')[0] ?? '';
    const probe = mapAt(sts, ['startupProbe']);
    const annotations = mapAt(sts, ['template', 'metadata', 'annotations']) ?? {};
    ok =
      probe?.periodSeconds === '5' &&
      probe?.failureThreshold === '60' &&
      Boolean(annotations['checksum/secret']);
    detail = ok
      ? 'values without startupProbe or secretChecksumAnnotation render with the 5 s / 60 probe defaults and keep checksum/secret'
      : `values without new keys rendered periodSeconds ${probe?.periodSeconds}, failureThreshold ${probe?.failureThreshold}, checksum/secret=${annotations['checksum/secret'] ?? '(absent)'}`;
  } catch (error) {
    detail = `the chart does not render with values that predate new keys: ${String(error.stderr ?? error.message).split('\n')[0]}`;
  }
  check('renders-with-previous-release-values', ok, detail);
}

// Operators can opt out of publishing the sha256 of the rendered Secret in pod annotations
// (secretChecksumAnnotation: false), and setting existingSecret omits the empty-template hash as well.
{
  const annotationsOf = (...args) =>
    mapAt(byKind(render(...args), 'StatefulSet')[0] ?? '', ['template', 'metadata', 'annotations']) ?? {};
  const def = annotationsOf();
  const optOut = annotationsOf('--set', 'secretChecksumAnnotation=false');
  const ext = annotationsOf('--set', 'existingSecret=ext');
  const optOutStable =
    podTemplate(render('--set', 'secretChecksumAnnotation=false', '--set', 'secretEnv.API_KEY=aaa')) ===
    podTemplate(render('--set', 'secretChecksumAnnotation=false', '--set', 'secretEnv.API_KEY=bbb'));
  const problems = [
    !def['checksum/secret'] && 'default render omitted checksum/secret',
    'checksum/secret' in optOut && 'secretChecksumAnnotation=false still rendered checksum/secret',
    !optOut['checksum/config'] && 'secretChecksumAnnotation=false dropped checksum/config',
    !optOutStable && 'secretChecksumAnnotation=false still perturbed pod template on secretEnv change',
    'checksum/secret' in ext && 'existingSecret=ext still rendered checksum/secret',
    !ext['checksum/config'] && 'existingSecret=ext dropped checksum/config',
  ].filter(Boolean);
  check(
    'secret-checksum-annotation-toggle',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'default renders checksum/secret; secretChecksumAnnotation=false and existingSecret omit it while keeping checksum/config',
  );
}

// Multi-replica HA requires shared PostgreSQL (data + main), Redis, and SESSION_PROXY_SECRET.
// Missing any prerequisite must fail template rendering cleanly; PORT remains forbidden.
for (const [label, args] of [
  ['replicaCount=2 default SQLite', ['--set', 'replicaCount=2']],
  [
    'replicaCount=2 missing MAIN_DATABASE_TYPE=postgres',
    [
      '--set',
      'replicaCount=2',
      '--set',
      'env.DATABASE_TYPE=postgres',
      '--set',
      'env.REDIS_ENABLED=true',
      '--set',
      'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
    ],
  ],
  [
    'replicaCount=2 missing REDIS_ENABLED=true',
    [
      '--set',
      'replicaCount=2',
      '--set',
      'env.DATABASE_TYPE=postgres',
      '--set',
      'env.MAIN_DATABASE_TYPE=postgres',
      '--set',
      'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
    ],
  ],
  [
    'replicaCount=2 missing SESSION_PROXY_SECRET',
    [
      '--set',
      'replicaCount=2',
      '--set',
      'env.DATABASE_TYPE=postgres',
      '--set',
      'env.MAIN_DATABASE_TYPE=postgres',
      '--set',
      'env.REDIS_ENABLED=true',
      '--set',
      'env.STORAGE_TYPE=s3',
    ],
  ],
  [
    'replicaCount=2 missing STORAGE_TYPE=s3',
    [
      '--set',
      'replicaCount=2',
      '--set',
      'env.DATABASE_TYPE=postgres',
      '--set',
      'env.MAIN_DATABASE_TYPE=postgres',
      '--set',
      'env.REDIS_ENABLED=true',
      '--set',
      'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
    ],
  ],
  ['env.PORT=3000', ['--set-string', 'env.PORT=3000']],
  ['secretEnv.PORT=3000', ['--set-string', 'secretEnv.PORT=3000']],
]) {
  let failedCleanly = false;
  let detail = '';
  try {
    render(...args);
    detail = `${label} rendered without failing`;
  } catch (error) {
    failedCleanly = true;
    detail = String(error.stderr ?? error.message).split('\n')[0];
  }
  check(`rejects-${label.replaceAll(/[= ]/g, '-').toLowerCase()}`, failedCleanly, detail);
}

// Multi-replica HA succeeds when PostgreSQL (data + main), Redis, and SESSION_PROXY_SECRET (or
// existingSecret) are configured, and injects Downward-API POD_NAME/NODE_ID + headless NODE_URL.
{
  const haBaseArgs = [
    '--set',
    'replicaCount=2',
    '--set',
    'env.DATABASE_TYPE=postgres',
    '--set',
    'env.MAIN_DATABASE_TYPE=postgres',
    '--set',
    'env.REDIS_ENABLED=true',
    '--set',
    'env.STORAGE_TYPE=s3',
  ];
  const haSecretOut = render(...haBaseArgs, '--set', 'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret');
  const haExistingOut = render(...haBaseArgs, '--set', 'existingSecret=my-ha-secret');
  const sts = byKind(haSecretOut, 'StatefulSet')[0] ?? '';
  const stsExisting = byKind(haExistingOut, 'StatefulSet')[0] ?? '';
  const headless = byKind(haSecretOut, 'Service').find(doc => (nameOf(doc) ?? '').endsWith('-headless'));
  const hasReplicas = /^\s*replicas:\s*2\b/m.test(sts) && /^\s*replicas:\s*2\b/m.test(stsExisting);
  const hasDownwardPodName =
    /-\s+name:\s*POD_NAME[\s\S]*?fieldPath:\s*metadata\.name/.test(sts) &&
    /-\s+name:\s*POD_NAME[\s\S]*?fieldPath:\s*metadata\.name/.test(stsExisting);
  const hasDownwardNodeId =
    /-\s+name:\s*NODE_ID[\s\S]*?fieldPath:\s*metadata\.name/.test(sts) &&
    /-\s+name:\s*NODE_ID[\s\S]*?fieldPath:\s*metadata\.name/.test(stsExisting);
  const hasHeadlessNodeUrl =
    /-\s+name:\s*NODE_URL\s*\n\s*value:\s*"http:\/\/\$\(POD_NAME\)\.ci-openwa-headless\.default\.svc\.cluster\.local:2785"/.test(
      sts,
    );
  const hasHeadlessSvc = Boolean(headless) && /clusterIP:\s*None/.test(headless ?? '');
  const customNodeIdOut = render(
    ...haBaseArgs,
    '--set',
    'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
    '--set',
    'env.NODE_ID=custom-id',
  );
  const customNodeIdSts = byKind(customNodeIdOut, 'StatefulSet')[0] ?? '';
  const podNameIdx = customNodeIdSts.indexOf('name: POD_NAME');
  const nodeUrlIdx = customNodeIdSts.indexOf('name: NODE_URL');
  const customNodeIdKeepsPodNameAndUrl =
    podNameIdx > 0 &&
    nodeUrlIdx > podNameIdx &&
    !/name:\s*NODE_ID\b/.test(customNodeIdSts) &&
    /value:\s*"http:\/\/\$\(POD_NAME\)\.ci-openwa-headless\.default\.svc\.cluster\.local:2785"/.test(customNodeIdSts);
  const overrideOut = render(
    ...haBaseArgs,
    '--set',
    'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
    '--set',
    'env.NODE_ID=custom-id',
    '--set',
    'env.NODE_URL=http://custom-node:2785',
  );
  const overrideSts = byKind(overrideOut, 'StatefulSet')[0] ?? '';
  const respectsOverrides =
    !/fieldPath:\s*metadata\.name/.test(overrideSts) && !/value:\s*"http:\/\/\$\(POD_NAME\)\./.test(overrideSts);
  const problems = [
    !hasReplicas && 'replicas: 2 missing from rendered StatefulSet',
    !hasDownwardPodName && 'Downward-API POD_NAME missing from rendered StatefulSet',
    !hasDownwardNodeId && 'Downward-API NODE_ID missing from rendered StatefulSet',
    !hasHeadlessNodeUrl && 'headless NODE_URL using $(POD_NAME) missing from rendered StatefulSet',
    !hasHeadlessSvc && 'headless Service missing or not clusterIP: None',
    !customNodeIdKeepsPodNameAndUrl &&
      'custom env.NODE_ID without env.NODE_URL must inject POD_NAME before NODE_URL using $(POD_NAME)',
    !respectsOverrides && 'explicit env.NODE_ID/NODE_URL overrides were still shadowed by auto-injected env',
  ].filter(Boolean);
  check(
    'multi-replica-ha-renders-with-downward-api-and-headless-url',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'replicaCount=2 renders with Downward-API POD_NAME/NODE_ID, headless $(POD_NAME) NODE_URL, custom NODE_ID fallback, and both secretEnv and existingSecret',
  );
}

// Bounded /tmp emptyDir sizeLimit must be present on the StatefulSet volume.
{
  const sts = byKind(render(), 'StatefulSet')[0] ?? '';
  const hasTmpLimit = /name:\s*tmp[\s\S]*?emptyDir:[\s\S]*?sizeLimit:\s*\S+/.test(sts);
  check(
    'tmp-emptydir-sizelimit',
    hasTmpLimit,
    hasTmpLimit ? '/tmp emptyDir has bounded sizeLimit' : 'StatefulSet /tmp emptyDir is missing sizeLimit',
  );
}

// Long release names (48-53 chars) must keep the headless Service name within the 63-char DNS label limit
// and agree across the headless Service, StatefulSet serviceName, and auto-injected NODE_URL.
{
  const haValues =
    'replicaCount: 2\n' +
    'env:\n' +
    '  DATABASE_TYPE: postgres\n' +
    '  MAIN_DATABASE_TYPE: postgres\n' +
    '  REDIS_ENABLED: "true"\n' +
    '  STORAGE_TYPE: s3\n' +
    'secretEnv:\n' +
    '  SESSION_PROXY_SECRET: test-proxy-secret\n';
  const problems = [];
  for (const [label, release] of [
    ['48-char release', 'a'.repeat(48)],
    ['53-char release (hyphen at 54)', 'a'.repeat(53)],
  ]) {
    const out = renderValues(haValues, release);
    const sts = byKind(out, 'StatefulSet')[0] ?? '';
    const headless = byKind(out, 'Service').find(doc => /clusterIP:\s*None/.test(doc));
    const headlessName = nameOf(headless ?? '') ?? '';
    const serviceName = /^\s*serviceName:\s*(\S+)/m.exec(sts)?.[1] ?? '';
    const expectedUrl = `"http://$(POD_NAME).${headlessName}.default.svc.cluster.local:2785"`;
    if (!headlessName || headlessName.length > 63) {
      problems.push(`${label}: headless Service name "${headlessName}" exceeds 63 chars`);
    }
    if (!headlessName.endsWith('-headless') || headlessName.endsWith('--headless')) {
      problems.push(`${label}: malformed headless Service name "${headlessName}"`);
    }
    if (serviceName !== headlessName) {
      problems.push(`${label}: StatefulSet serviceName "${serviceName}" disagrees with headless Service "${headlessName}"`);
    }
    if (!sts.includes(`value: ${expectedUrl}`)) {
      problems.push(`${label}: NODE_URL does not target headless Service "${headlessName}"`);
    }
  }
  check(
    'headless-service-name-bounded-to-63-chars',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'long release names keep headless Service, StatefulSet serviceName, and NODE_URL consistent and <= 63 chars',
  );
}

// When existingSecret is set, secretEnv is ignored and no chart Secret is created, so leftover
// secretEnv.NODE_ID / secretEnv.NODE_URL entries must not suppress Downward-API injection.
{
  const out = render(
    '--set',
    'replicaCount=2',
    '--set',
    'env.DATABASE_TYPE=postgres',
    '--set',
    'env.MAIN_DATABASE_TYPE=postgres',
    '--set',
    'env.REDIS_ENABLED=true',
    '--set',
    'env.STORAGE_TYPE=s3',
    '--set',
    'existingSecret=my-ha-secret',
    '--set',
    'secretEnv.NODE_ID=ignored-node-id',
    '--set',
    'secretEnv.NODE_URL=http://ignored-node:2785',
  );
  const sts = byKind(out, 'StatefulSet')[0] ?? '';
  const hasPodName = /-\s+name:\s*POD_NAME[\s\S]*?fieldPath:\s*metadata\.name/.test(sts);
  const hasNodeId = /-\s+name:\s*NODE_ID[\s\S]*?fieldPath:\s*metadata\.name/.test(sts);
  const hasNodeUrl =
    /-\s+name:\s*NODE_URL\s*\n\s*value:\s*"http:\/\/\$\(POD_NAME\)\.ci-openwa-headless\.default\.svc\.cluster\.local:2785"/.test(
      sts,
    );
  const problems = [
    !hasPodName && 'POD_NAME missing',
    !hasNodeId && 'NODE_ID missing',
    !hasNodeUrl && 'headless NODE_URL missing',
  ].filter(Boolean);
  check(
    'existing-secret-ignores-secret-env-node-overrides',
    problems.length === 0,
    problems.length
      ? `existingSecret let secretEnv.NODE_ID/NODE_URL suppress injection: ${problems.join(', ')}`
      : 'existingSecret ignores secretEnv.NODE_ID/NODE_URL and injects Downward-API POD_NAME/NODE_ID + headless NODE_URL',
  );
}

// Custom clusterDomain overrides cluster.local in auto-injected NODE_URL, and null/absent falls back to cluster.local.
{
  const haBaseArgs = [
    '--set',
    'replicaCount=2',
    '--set',
    'env.DATABASE_TYPE=postgres',
    '--set',
    'env.MAIN_DATABASE_TYPE=postgres',
    '--set',
    'env.REDIS_ENABLED=true',
    '--set',
    'env.STORAGE_TYPE=s3',
    '--set',
    'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
  ];
  const customSts = byKind(render(...haBaseArgs, '--set', 'clusterDomain=corp.internal'), 'StatefulSet')[0] ?? '';
  const fallbackSts = byKind(render(...haBaseArgs, '--set', 'clusterDomain=null'), 'StatefulSet')[0] ?? '';
  const customOk = customSts.includes(
    'value: "http://$(POD_NAME).ci-openwa-headless.default.svc.corp.internal:2785"',
  );
  const fallbackOk = fallbackSts.includes(
    'value: "http://$(POD_NAME).ci-openwa-headless.default.svc.cluster.local:2785"',
  );
  const problems = [
    !customOk && 'clusterDomain=corp.internal did not reach NODE_URL',
    !fallbackOk && 'clusterDomain=null did not fall back to cluster.local',
  ].filter(Boolean);
  check(
    'cluster-domain-customizable-with-default',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'clusterDomain customizes NODE_URL and falls back to cluster.local when unset',
  );
}

// terminationGracePeriodSeconds falls back to 90 when null/absent (for example during
// `helm upgrade --reuse-values`), while preserving an explicit 0 instead of treating 0 as empty.
{
  const graceOf = (...args) => {
    const sts = byKind(render(...args), 'StatefulSet')[0] ?? '';
    return /^\s*terminationGracePeriodSeconds:\s*(\S+)/m.exec(sts)?.[1];
  };
  const whenNull = graceOf('--set', 'terminationGracePeriodSeconds=null');
  const whenZero = graceOf('--set', 'terminationGracePeriodSeconds=0');
  const problems = [
    whenNull !== '90' && `terminationGracePeriodSeconds=null rendered ${whenNull ?? '(absent)'}, expected 90`,
    whenZero !== '0' && `terminationGracePeriodSeconds=0 rendered ${whenZero ?? '(absent)'}, expected 0`,
  ].filter(Boolean);
  check(
    'termination-grace-period-fallback-preserves-zero',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'terminationGracePeriodSeconds=null falls back to 90 and explicit 0 renders as 0',
  );
}

// ServiceMonitor must not crash when bearerTokenSecret is null and must default interval and
// bearerTokenSecret.key when those fields are null instead of emitting null YAML scalars.
{
  const problems = [];
  try {
    const nullSecretOut = render(
      '--set',
      'serviceMonitor.enabled=true',
      '--set',
      'serviceMonitor.bearerTokenSecret=null',
      '--set',
      'serviceMonitor.interval=null',
    );
    const nullSecretDoc = byKind(nullSecretOut, 'ServiceMonitor')[0] ?? '';
    const nullSecretInterval = /^\s*interval:\s*(\S+)/m.exec(nullSecretDoc)?.[1];
    if (nullSecretInterval !== '30s') {
      problems.push(`serviceMonitor.interval=null rendered ${nullSecretInterval ?? '(absent)'}, expected 30s`);
    }
    if (/bearerTokenSecret:/.test(nullSecretDoc)) {
      problems.push('serviceMonitor.bearerTokenSecret=null still rendered bearerTokenSecret');
    }
  } catch (error) {
    problems.push(`serviceMonitor with null bearerTokenSecret/interval failed to render: ${String(error.stderr ?? error.message).split('\n')[0]}`);
  }
  try {
    const nullKeyOut = render(
      '--set',
      'serviceMonitor.enabled=true',
      '--set',
      'serviceMonitor.bearerTokenSecret.name=my-metrics-secret',
      '--set',
      'serviceMonitor.bearerTokenSecret.key=null',
    );
    const nullKeyDoc = byKind(nullKeyOut, 'ServiceMonitor')[0] ?? '';
    const ref = mapAt(nullKeyDoc, ['bearerTokenSecret']) ?? {};
    if (ref.name !== 'my-metrics-secret') {
      problems.push(`bearerTokenSecret.name rendered ${ref.name ?? '(absent)'}, expected my-metrics-secret`);
    }
    if (ref.key !== 'token') {
      problems.push(`bearerTokenSecret.key=null rendered ${ref.key ?? '(absent)'}, expected token`);
    }
  } catch (error) {
    problems.push(`serviceMonitor with null bearerTokenSecret.key failed to render: ${String(error.stderr ?? error.message).split('\n')[0]}`);
  }
  check(
    'servicemonitor-null-fields-fall-back-safely',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'ServiceMonitor handles null bearerTokenSecret, defaults null interval to 30s, and defaults null bearerTokenSecret.key to token',
  );
}

// PodDisruptionBudget.minAvailable falls back to 1 when null/absent while preserving explicit 0,
// and serviceAccount=null renders cleanly without a ServiceAccount using serviceAccountName: default.
{
  const problems = [];
  const minAvailOf = (...args) => {
    const pdb = byKind(render('--set', 'podDisruptionBudget.enabled=true', ...args), 'PodDisruptionBudget')[0] ?? '';
    return /^\s*minAvailable:\s*(\S+)/m.exec(pdb)?.[1];
  };
  const pdbNull = minAvailOf('--set', 'podDisruptionBudget.minAvailable=null');
  const pdbZero = minAvailOf('--set', 'podDisruptionBudget.minAvailable=0');
  if (pdbNull !== '1') {
    problems.push(`podDisruptionBudget.minAvailable=null rendered ${pdbNull ?? '(absent)'}, expected 1`);
  }
  if (pdbZero !== '0') {
    problems.push(`podDisruptionBudget.minAvailable=0 rendered ${pdbZero ?? '(absent)'}, expected 0`);
  }
  try {
    const nullBlocksOut = render(
      '--set',
      'ingress=null',
      '--set',
      'podDisruptionBudget=null',
      '--set',
      'serviceMonitor=null',
      '--set',
      'serviceAccount=null',
    );
    const saDocs = byKind(nullBlocksOut, 'ServiceAccount');
    const ingDocs = byKind(nullBlocksOut, 'Ingress');
    const pdbDocs = byKind(nullBlocksOut, 'PodDisruptionBudget');
    const smDocs = byKind(nullBlocksOut, 'ServiceMonitor');
    const sts = byKind(nullBlocksOut, 'StatefulSet')[0] ?? '';
    const saName = /^\s*serviceAccountName:\s*(\S+)/m.exec(sts)?.[1];
    if (saDocs.length !== 0) {
      problems.push(`serviceAccount=null rendered ${saDocs.length} ServiceAccount object(s), expected 0`);
    }
    if (ingDocs.length !== 0 || pdbDocs.length !== 0 || smDocs.length !== 0) {
      problems.push(
        `null optional blocks rendered unexpected objects (Ingress=${ingDocs.length}, PDB=${pdbDocs.length}, SM=${smDocs.length})`,
      );
    }
    if (saName !== 'default') {
      problems.push(`serviceAccount=null rendered serviceAccountName=${saName ?? '(absent)'}, expected default`);
    }
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '-v',
        `${CHARTS}:/charts:ro`,
        HELM_IMAGE,
        'install',
        'ci',
        '/charts/openwa',
        '--dry-run=client',
        '--set',
        'ingress=null',
        '--set',
        'podDisruptionBudget=null',
        '--set',
        'serviceMonitor=null',
        '--set',
        'serviceAccount=null',
      ],
      { encoding: 'utf8', maxBuffer: 1 << 24 },
    );
  } catch (error) {
    problems.push(`null optional chart blocks failed to render: ${String(error.stderr ?? error.message).split('\n')[0]}`);
  }
  check(
    'pdb-minavailable-and-serviceaccount-null-safe',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'PDB minAvailable=null defaults to 1 while preserving 0, and null ingress/PDB/serviceMonitor/serviceAccount render cleanly',
  );
}

// Null values inside env/secretEnv (for keys not in values.yaml) are omitted rather than rendered
// as bare YAML null, and null resources/containerSecurityContext omit their blocks cleanly.
{
  const problems = [];
  try {
    const out = render(
      '--set',
      'env.EXTRA_NULL=null',
      '--set',
      'secretEnv.EXTRA_SECRET_NULL=null',
      '--set',
      'resources=null',
      '--set',
      'containerSecurityContext=null',
    );
    const cm = byKind(out, 'ConfigMap')[0] ?? '';
    const sec = byKind(out, 'Secret')[0] ?? '';
    const sts = byKind(out, 'StatefulSet')[0] ?? '';
    if (/^\s*EXTRA_NULL:/m.test(cm)) {
      problems.push('ConfigMap rendered null env.EXTRA_NULL key');
    }
    if (/^\s*EXTRA_SECRET_NULL:/m.test(sec)) {
      problems.push('Secret rendered null secretEnv.EXTRA_SECRET_NULL key');
    }
    if (/^\s*null\s*$/m.test(sts)) {
      problems.push('StatefulSet rendered a bare null block for resources or containerSecurityContext');
    }
    const containersBlock = (sts.split(/^\s*containers:\s*$/m)[1] ?? '').split(/^\s*volumes:\s*$/m)[0] ?? '';
    if (/^\s*securityContext:/m.test(containersBlock)) {
      problems.push('StatefulSet container rendered securityContext when containerSecurityContext=null');
    }
    if (/^\s*resources:/m.test(containersBlock)) {
      problems.push('StatefulSet container rendered resources when resources=null');
    }
  } catch (error) {
    problems.push(`null env/secretEnv/resources/containerSecurityContext failed: ${String(error.stderr ?? error.message).split('\n')[0]}`);
  }
  check(
    'null-env-and-container-blocks-omitted',
    problems.length === 0,
    problems.length
      ? problems.join('; ')
      : 'null env/secretEnv entries and null resources/containerSecurityContext blocks are omitted cleanly',
  );
}

// Multi-replica opt-out for local media storage renders cleanly when explicitly set, and emits
// a clear warning in NOTES.txt (while STORAGE_TYPE=s3 emits no local-storage warning).
{
  const problems = [];
  const notes = (...setArgs) =>
    execFileSync('docker', ['run', '--rm', '-v', `${CHARTS}:/charts:ro`, HELM_IMAGE, 'install', 'ci', '/charts/openwa', '--dry-run=client', ...setArgs], {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
    }).split('\nNOTES:\n')[1] ?? '';
  const baseHa = [
    '--set', 'replicaCount=2',
    '--set', 'env.DATABASE_TYPE=postgres',
    '--set', 'env.MAIN_DATABASE_TYPE=postgres',
    '--set', 'env.REDIS_ENABLED=true',
    '--set', 'secretEnv.SESSION_PROXY_SECRET=test-proxy-secret',
  ];
  const optOutNotes = notes(...baseHa, '--set', 'storage.allowLocalWithMultipleReplicas=true');
  if (!optOutNotes.includes('storage.allowLocalWithMultipleReplicas=true') || !optOutNotes.includes('WARNING:')) {
    problems.push('NOTES.txt did not warn when storage.allowLocalWithMultipleReplicas=true was used');
  }
  const s3Notes = notes(...baseHa, '--set', 'env.STORAGE_TYPE=s3');
  if (s3Notes.includes('storage.allowLocalWithMultipleReplicas=true')) {
    problems.push('NOTES.txt warned about local storage even when env.STORAGE_TYPE=s3 was set');
  }
  const ingressNotes = notes('--set', 'ingress.enabled=true');
  if (!ingressNotes.includes('TRUSTED_PROXIES')) {
    problems.push('NOTES.txt did not mention TRUSTED_PROXIES when ingress.enabled=true');
  }
  check(
    'ha-storage-guard-opt-out-and-trusted-proxies-notes',
    problems.length === 0,
    problems.length ? problems.join('; ') : 'replicaCount > 1 storage opt-out warns in NOTES and ingress notes mention TRUSTED_PROXIES',
  );
}

// Opt-in NetworkPolicy, updateStrategy, topologySpreadConstraints, and PDB maxUnavailable render cleanly.
{
  const problems = [];
  if (byKind(render(), 'NetworkPolicy').length !== 0) {
    problems.push('NetworkPolicy rendered by default when disabled');
  }
  const npOut = renderValues(
    'networkPolicy:\n' +
    '  enabled: true\n' +
    '  ingressFrom:\n' +
    '    - namespaceSelector:\n' +
    '        matchLabels:\n' +
    '          kubernetes.io/metadata.name: ingress-nginx\n' +
    '  egress:\n' +
    '    - to:\n' +
    '        - ipBlock:\n' +
    '            cidr: 0.0.0.0/0\n' +
    'updateStrategy:\n' +
    '  type: RollingUpdate\n' +
    'topologySpreadConstraints:\n' +
    '  - maxSkew: 1\n' +
    '    topologyKey: kubernetes.io/hostname\n' +
    '    whenUnsatisfiable: ScheduleAnyway\n' +
    'podDisruptionBudget:\n' +
    '  enabled: true\n' +
    '  maxUnavailable: 0\n',
  );
  const np = byKind(npOut, 'NetworkPolicy')[0] ?? '';
  if (!np || !np.includes('port: 2785') || !np.includes('- Egress') || !np.includes('ingress-nginx')) {
    problems.push('NetworkPolicy did not render expected ingress/egress rules');
  }
  const sts = byKind(npOut, 'StatefulSet')[0] ?? '';
  if (!sts.includes('updateStrategy:') || !sts.includes('type: RollingUpdate')) {
    problems.push('StatefulSet did not render updateStrategy');
  }
  if (!sts.includes('topologySpreadConstraints:') || !sts.includes('topologyKey: kubernetes.io/hostname')) {
    problems.push('StatefulSet did not render topologySpreadConstraints');
  }
  const pdb = byKind(npOut, 'PodDisruptionBudget')[0] ?? '';
  if (!/^\s*maxUnavailable:\s*0\b/m.test(pdb) || /^\s*minAvailable:/m.test(pdb)) {
    problems.push('PodDisruptionBudget with maxUnavailable=0 did not emit maxUnavailable without minAvailable');
  }
  if (!np.includes('app.kubernetes.io/instance: ci') || !/egress:[\s\S]*port: 2785/.test(np)) {
    problems.push('NetworkPolicy with egress did not auto-inject same-release pod egress on TCP 2785');
  }
  try {
    renderValues('env: null\nsecretEnv: null\n');
    renderValues('env:\n  PORT: null\nsecretEnv:\n  PORT: null\n');
  } catch (error) {
    problems.push(`env/secretEnv null handling failed schema validation: ${String(error.stderr ?? error.message).split('\n')[0]}`);
  }
  const bigPdb = byKind(
    renderValues('podDisruptionBudget:\n  enabled: true\n  maxUnavailable: 1000000\n'),
    'PodDisruptionBudget',
  )[0] ?? '';
  if (!/^\s*maxUnavailable:\s*1000000\s*$/m.test(bigPdb)) {
    problems.push('PodDisruptionBudget with large integer maxUnavailable rendered in scientific notation');
  }
  const zeroNotes = execFileSync(
    'docker',
    ['run', '--rm', '-v', `${CHARTS}:/charts:ro`, HELM_IMAGE, 'install', 'ci', '/charts/openwa', '--dry-run=client', '--set', 'replicaCount=0'],
    { encoding: 'utf8', maxBuffer: 1 << 24 },
  );
  if (!zeroNotes.includes('Scaled to zero replicas') || zeroNotes.includes('Single-replica mode')) {
    problems.push('NOTES.txt misreported replicaCount=0 as single-replica mode');
  }
  const pctPdb = byKind(
    renderValues('podDisruptionBudget:\n  enabled: true\n  maxUnavailable: "50%"\n'),
    'PodDisruptionBudget',
  )[0] ?? '';
  if (!/^\s*maxUnavailable:\s*"?50%"?\s*$/m.test(pctPdb) || /^\s*minAvailable:/m.test(pctPdb)) {
    problems.push('PodDisruptionBudget with maxUnavailable="50%" did not emit maxUnavailable without minAvailable');
  }
  for (const bad of ['""', '"not-a-percent"']) {
    let rejected = false;
    try {
      renderValues(`podDisruptionBudget:\n  enabled: true\n  maxUnavailable: ${bad}\n`);
    } catch {
      rejected = true;
    }
    if (!rejected) {
      problems.push(`values.schema.json accepted invalid podDisruptionBudget.maxUnavailable=${bad}`);
    }
  }
  check(
    'networkpolicy-updatestrategy-topologyspread-and-pdb-maxunavailable',
    problems.length === 0,
    problems.length ? problems.join('; ') : 'NetworkPolicy (including same-release egress), env/secretEnv null handling, updateStrategy, topologySpreadConstraints, and PDB validation render cleanly',
  );
}

// Large integer values render as exact decimals (never float64 scientific notation), and required
// top-level blocks / enabled ingress fields fail schema validation when null or empty.
{
  const problems = [];
  const bigSts = byKind(
    renderValues(
      'terminationGracePeriodSeconds: 1000000\n' +
      'startupProbe:\n' +
      '  periodSeconds: 1000000\n' +
      '  failureThreshold: 1000000\n',
    ),
    'StatefulSet',
  )[0] ?? '';
  if (!/^\s*terminationGracePeriodSeconds:\s*1000000\s*$/m.test(bigSts)) {
    problems.push('terminationGracePeriodSeconds=1000000 rendered in scientific notation');
  }
  if (!/^\s*periodSeconds:\s*1000000\s*$/m.test(bigSts)) {
    problems.push('startupProbe.periodSeconds=1000000 rendered in scientific notation');
  }
  if (!/^\s*failureThreshold:\s*1000000\s*$/m.test(bigSts)) {
    problems.push('startupProbe.failureThreshold=1000000 rendered in scientific notation');
  }
  // `--set-string` and a quoted value both give a string, which earlier charts accepted.
  const stringPort = byKind(render('--set-string', 'service.port=8080'), 'Service').find(d => nameOf(d) === 'ci-openwa') ?? '';
  if (!/^\s*port:\s*8080\s*$/m.test(stringPort)) {
    problems.push('service.port given as a string does not render as the Service port');
  }
  for (const [label, yamlText] of [
    ['image: null', 'image: null\n'],
    ['service: null', 'service: null\n'],
    ['persistence: null', 'persistence: null\n'],
    ['service.port out of range', 'service:\n  port: 70000\n'],
    ['service.port out of range as a string', 'service:\n  port: "70000"\n'],
    ['service.port that is no number', 'service:\n  port: http\n'],
    ['enabled ingress with empty host', 'ingress:\n  enabled: true\n  host: ""\n'],
    ['enabled ingress with empty paths', 'ingress:\n  enabled: true\n  paths: []\n'],
  ]) {
    let rejected = false;
    try {
      renderValues(yamlText);
    } catch {
      rejected = true;
    }
    if (!rejected) {
      problems.push(`values.schema.json accepted invalid configuration: ${label}`);
    }
  }
  check(
    'integer-formatting-and-core-block-schema-guards',
    problems.length === 0,
    problems.length ? problems.join('; ') : 'large integers format as decimal and null/invalid image, service, persistence, and enabled ingress values are rejected',
  );
}

const failed = results.filter(r => !r.ok);
if (failed.length) {
  console.error('\n✖ Chart behaviour check failed:');
  for (const r of failed) console.error(`  - ${r.id}: ${r.detail}`);
  console.error('\nThese assert against the rendered objects, so `helm lint` and `kubeconform` cannot catch them.');
  console.error('Re-run with `npm run check:chart` after fixing the chart.\n');
  process.exit(1);
}
for (const r of results) console.log(`  ✓ ${r.id} — ${r.detail}`);
console.log(`✓ Chart behaviour check OK (${results.length} assertions against the rendered chart).`);
