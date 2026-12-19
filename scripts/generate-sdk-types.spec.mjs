import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  computeOutputs,
  extractVocabularies,
  renderGoSchemas,
  renderGoWebhookEventBlock,
  renderJavaSchemas,
  renderJavaWebhookEventBlock,
  renderPhpSchemas,
  renderPythonSchemas,
  renderTypeScriptSchemas,
  replaceGeneratedBlock,
  runCli,
} from './generate-sdk-types.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const COPY_FILES = [
  'openapi.json',
  'sdk/README.md',
  'sdk/javascript/src/types.ts',
  'sdk/javascript/src/generated/openapi-schemas.ts',
  'sdk/python/openwa/types.py',
  'sdk/python/openwa/_generated_schemas.py',
  'sdk/go/types_webhook.go',
  'sdk/go/openapi_schemas_gen.go',
  'sdk/java/src/main/java/com/rmyndharis/openwa/model/WebhookEvent.java',
  'sdk/java/src/main/java/com/rmyndharis/openwa/schema/OpenApiSchemas.java',
  'sdk/php/src/Generated/OpenApiSchemas.php',
  'sdk/redaction-vectors.json',
  'sdk/javascript/test/redaction-vectors.json',
  'sdk/python/tests/redaction_vectors.json',
  'sdk/go/testdata/redaction-vectors.json',
  'sdk/java/src/test/resources/redaction-vectors.json',
  'sdk/php/tests/Fixtures/redaction-vectors.json',
];

function makeTempCopy() {
  const dir = mkdtempSync(join(tmpdir(), 'openwa-sdk-types-'));
  for (const rel of COPY_FILES) {
    const dest = join(dir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, rel), dest);
  }
  return dir;
}

function runScriptInCopy(dir, args = ['--check']) {
  const scriptsDir = join(dir, 'scripts');
  mkdirSync(scriptsDir, { recursive: true });
  cpSync(join(REPO_ROOT, 'scripts', 'check-contract-shapes.mjs'), join(scriptsDir, 'check-contract-shapes.mjs'));
  cpSync(join(REPO_ROOT, 'scripts', 'generate-sdk-types.mjs'), join(scriptsDir, 'generate-sdk-types.mjs'));
  const res = spawnSync(process.execPath, [join(scriptsDir, 'generate-sdk-types.mjs'), ...args], {
    encoding: 'utf8',
  });
  return { status: res.status, output: res.stdout + res.stderr };
}

test('--check exits 0 on the committed repository', () => {
  const res = spawnSync(process.execPath, [join(REPO_ROOT, 'scripts', 'generate-sdk-types.mjs'), '--check'], {
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /SDK generated types OK \(\d+ exposed schemas across 5 SDKs, 14 files\)/);
});

test('--check exits 1 and names drifted or missing generated outputs', () => {
  const dir = makeTempCopy();
  try {
    const phpPath = join(dir, 'sdk/php/src/Generated/OpenApiSchemas.php');
    writeFileSync(phpPath, `${readFileSync(phpPath, 'utf8')}\n// drift\n`, 'utf8');

    const drifted = runScriptInCopy(dir, ['--check']);
    assert.equal(drifted.status, 1, drifted.output);
    assert.match(drifted.output, /sdk\/php\/src\/Generated\/OpenApiSchemas\.php/);

    unlinkSync(join(dir, 'sdk/go/openapi_schemas_gen.go'));
    const missing = runScriptInCopy(dir, ['--check']);
    assert.equal(missing.status, 1, missing.output);
    assert.match(missing.output, /sdk\/go\/openapi_schemas_gen\.go \(missing\)/);

    const regen = runScriptInCopy(dir, []);
    assert.equal(regen.status, 0, regen.output);
    assert.equal(existsSync(join(dir, 'sdk/go/openapi_schemas_gen.go')), true);

    const clean = runScriptInCopy(dir, ['--check']);
    assert.equal(clean.status, 0, clean.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--check detects OpenAPI schema and enum drift across all 5 SDKs and write mode repairs it', () => {
  const dir = makeTempCopy();
  try {
    const openapiPath = join(dir, 'openapi.json');
    const openapi = JSON.parse(readFileSync(openapiPath, 'utf8'));
    openapi.components.schemas.CreateWebhookDto.properties.events.items.enum.push('custom.synthetic');
    openapi.components.schemas.AddLabelDto.properties.extraFlag = { type: 'boolean' };
    writeFileSync(openapiPath, JSON.stringify(openapi, null, 2), 'utf8');

    const drifted = runScriptInCopy(dir, ['--check']);
    assert.equal(drifted.status, 1, drifted.output);
    for (const rel of [
      'sdk/javascript/src/types.ts',
      'sdk/python/openwa/types.py',
      'sdk/go/types_webhook.go',
      'sdk/java/src/main/java/com/rmyndharis/openwa/model/WebhookEvent.java',
      'sdk/javascript/src/generated/openapi-schemas.ts',
      'sdk/python/openwa/_generated_schemas.py',
      'sdk/go/openapi_schemas_gen.go',
      'sdk/java/src/main/java/com/rmyndharis/openwa/schema/OpenApiSchemas.java',
      'sdk/php/src/Generated/OpenApiSchemas.php',
    ]) {
      assert.ok(drifted.output.includes(rel), `expected drift output to list ${rel}, got:\n${drifted.output}`);
    }

    const regen = runScriptInCopy(dir, []);
    assert.equal(regen.status, 0, regen.output);
    assert.match(readFileSync(join(dir, 'sdk/go/types_webhook.go'), 'utf8'), /EventCustomSynthetic\s+WebhookEvent = "custom\.synthetic"/);
    assert.match(
      readFileSync(join(dir, 'sdk/java/src/main/java/com/rmyndharis/openwa/model/WebhookEvent.java'), 'utf8'),
      /@SerializedName\("custom\.synthetic"\)\n\s+CUSTOM_SYNTHETIC/,
    );
    assert.match(readFileSync(join(dir, 'sdk/javascript/src/generated/openapi-schemas.ts'), 'utf8'), /extraFlag\?: boolean;/);

    const fixed = runScriptInCopy(dir, ['--check']);
    assert.equal(fixed.status, 0, fixed.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Python renderer handles keywords via functional TypedDict and emits 3.9-compatible annotations', () => {
  const openapi = {
    components: {
      schemas: {
        AKeywordDto: {
          type: 'object',
          required: ['from', 'target'],
          properties: {
            from: { type: 'string' },
            class: { type: 'integer', nullable: true },
            target: { $ref: '#/components/schemas/ZRegularDto' },
          },
        },
        ZRegularDto: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string' },
            note: { type: 'string', nullable: true },
          },
        },
      },
    },
  };
  const vocabs = {
    ApiKeyCapability: ['messages:read'],
    ChatKind: ['individual'],
    SessionStatus: ['ready'],
    MessageType: ['text'],
    WebhookEvent: ['message.received', '*'],
    WebhookDeliveryEvent: ['message.received'],
    PinDurationSeconds: [86400],
    StatusFont: [0, 1],
  };

  const rendered = renderPythonSchemas(openapi, ['AKeywordDto', 'ZRegularDto'], vocabs);
  assert.match(rendered, /from __future__ import annotations/);
  assert.match(rendered, /if sys\.version_info >= \(3, 11\):/);
  assert.match(rendered, /class ZRegularDto\(TypedDict\):/);
  assert.match(rendered, /AKeywordDto = TypedDict\(\n    "AKeywordDto",\n    \{/);
  assert.match(rendered, /"from": str,/);
  assert.match(rendered, /"class": NotRequired\[Optional\[int\]\],/);
  // Class-form ZRegularDto is emitted before functional AKeywordDto so runtime resolution needs no forward ref.
  assert.ok(rendered.indexOf('class ZRegularDto(TypedDict):') < rendered.indexOf('AKeywordDto = TypedDict('));
  // No PEP 604 `|` union operators inside runtime-evaluated dicts.
  assert.ok(!rendered.includes(' | None'));
});

test('Go outputs are gofmt-clean and preserve expected initialisms', () => {
  const webhookBlock = renderGoWebhookEventBlock(['session.qr', 'group.join_request', '*']);
  assert.equal(
    webhookBlock,
    [
      '\tEventSessionQR        WebhookEvent = "session.qr"',
      '\tEventGroupJoinRequest WebhookEvent = "group.join_request"',
      '\tEventAll              WebhookEvent = "*"',
    ].join('\n'),
  );

  const syntheticGo = renderGoSchemas(
    {
      components: {
        schemas: {
          EmptyDto: { type: 'object', properties: {} },
          SampleDto: {
            type: 'object',
            required: ['id', 'url'],
            properties: {
              id: { type: 'string' },
              url: { type: 'string' },
              count: { type: 'integer' },
            },
          },
        },
      },
    },
    ['EmptyDto', 'SampleDto'],
  );
  assert.match(syntheticGo, /type OpenAPIEmptyDto struct\{\}/);
  assert.match(syntheticGo, /\tID    string `json:"id"`/);
  assert.match(syntheticGo, /\tURL   string `json:"url"`/);
  assert.match(syntheticGo, /\tCount \*int64 `json:"count,omitempty"`/);

  const gofmt = spawnSync('gofmt', ['-l', 'sdk/go/openapi_schemas_gen.go', 'sdk/go/types_webhook.go'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  if (gofmt.error?.code !== 'ENOENT') {
    assert.equal(gofmt.status, 0, gofmt.stderr);
    assert.equal(gofmt.stdout.trim(), '', `gofmt reported formatting drift:\n${gofmt.stdout}`);
  }
});

test('replaceGeneratedBlock preserves surrounding code, Java UNKNOWN sentinel, and rejects broken markers', () => {
  const before = [
    '// header',
    '// BEGIN GENERATED: Demo',
    'old line 1',
    'old line 2',
    '// END GENERATED: Demo',
    '// footer',
  ].join('\n');
  const after = replaceGeneratedBlock(before, 'Demo', 'new line');
  assert.equal(
    after,
    ['// header', '// BEGIN GENERATED: Demo', 'new line', '// END GENERATED: Demo', '// footer'].join('\n'),
  );

  const javaWithSentinel = [
    'public enum SampleEvent {',
    '    // BEGIN GENERATED: WebhookEvent',
    '    @SerializedName("old")',
    '    OLD,',
    '    // END GENERATED: WebhookEvent',
    '    UNKNOWN',
    '}',
  ].join('\n');
  const bodyWithSentinel = renderJavaWebhookEventBlock(['message.received', '*'], javaWithSentinel);
  const updatedJava = replaceGeneratedBlock(javaWithSentinel, 'WebhookEvent', bodyWithSentinel);
  assert.match(updatedJava, /@SerializedName\("\*"\)\n    ALL,\n    \/\/ END GENERATED: WebhookEvent\n    UNKNOWN/);

  assert.throws(() => replaceGeneratedBlock('no markers here', 'Demo', 'x'), /Expected exactly one ordered marker pair/);
  assert.throws(
    () => replaceGeneratedBlock('// END GENERATED: Demo\n// BEGIN GENERATED: Demo', 'Demo', 'x'),
    /Expected exactly one ordered marker pair/,
  );
});

test('generated schema modules are deterministic, use LF endings, and contain no forbidden dash glyphs', () => {
  const first = computeOutputs(REPO_ROOT);
  const second = computeOutputs(REPO_ROOT);
  assert.deepEqual(first, second);

  const openapi = JSON.parse(readFileSync(join(REPO_ROOT, 'openapi.json'), 'utf8'));
  const vocabs = extractVocabularies(openapi);
  const sampleNames = ['AddLabelDto', 'SubscribeChannelDto'];
  for (const text of [
    renderTypeScriptSchemas(openapi, sampleNames, vocabs),
    renderPythonSchemas(openapi, sampleNames, vocabs),
    renderGoSchemas(openapi, sampleNames),
    renderJavaSchemas(openapi, sampleNames),
    renderPhpSchemas(openapi, sampleNames, vocabs),
  ]) {
    assert.ok(!text.includes('\r\n'));
    assert.ok(!/[\u2013\u2014\u2015]/.test(text));
  }

  for (const output of first.outputs.slice(4, 9)) {
    assert.ok(!output.content.includes('\r\n'), `${output.path} should use LF line endings`);
    assert.ok(!/[\u2013\u2014\u2015]/.test(output.content), `${output.path} should not contain unicode dashes`);
  }
  for (const output of first.outputs.slice(9)) {
    assert.ok(!output.content.includes('\r\n'), `${output.path} should use LF line endings`);
    assert.ok(!/[\u2013\u2014\u2015]/.test(output.content), `${output.path} should not contain unicode dashes`);
  }

  assert.equal(runCli(['--unknown'], REPO_ROOT), 1);
});

test('Java record components sanitize digit-leading names, forbidden literals, and collisions', () => {
  const rendered = renderJavaSchemas(
    {
      components: {
        schemas: {
          EdgeDto: {
            type: 'object',
            properties: {
              '0foo': { type: 'string' },
              true: { type: 'boolean' },
              false: { type: 'boolean' },
              null: { type: 'string' },
              _: { type: 'integer' },
              'foo-bar': { type: 'string' },
              foo_bar: { type: 'string' },
              'foo.bar': { type: 'string' },
            },
          },
        },
      },
    },
    ['EdgeDto'],
  );

  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("0foo"\) String field_0foo,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("true"\) Boolean true_,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("false"\) Boolean false_,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("null"\) String null_,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("_"\) Long __,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("foo-bar"\) String foo_bar,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("foo_bar"\) String foo_bar2,/);
  assert.match(rendered, /@com\.google\.gson\.annotations\.SerializedName\("foo\.bar"\) String foo_bar3/);
});

test('Go and Java map null-only enums to any and Object instead of string', () => {
  const openapi = {
    components: {
      schemas: {
        NullEnumDto: {
          type: 'object',
          required: ['onlyNull'],
          properties: {
            onlyNull: { type: 'string', nullable: true, enum: [null] },
          },
        },
      },
    },
  };

  const goRendered = renderGoSchemas(openapi, ['NullEnumDto']);
  assert.match(goRendered, /\tOnlyNull any `json:"onlyNull"`/);

  const javaRendered = renderJavaSchemas(openapi, ['NullEnumDto']);
  assert.match(javaRendered, /Object onlyNull/);
});

test('TypeScript multi-member allOf parenthesizes top-level union members', () => {
  const vocabs = {
    ApiKeyCapability: ['messages:read'],
    ChatKind: ['individual'],
    SessionStatus: ['ready'],
    MessageType: ['text'],
    WebhookEvent: ['message.received', '*'],
    WebhookDeliveryEvent: ['message.received'],
    PinDurationSeconds: [86400],
    StatusFont: [0],
  };
  const rendered = renderTypeScriptSchemas(
    {
      components: {
        schemas: {
          A: { type: 'object', properties: { a: { type: 'string' } } },
          B: { type: 'object', properties: { b: { type: 'string' } } },
          C: { type: 'object', properties: { c: { type: 'string' } } },
          Combined: {
            type: 'object',
            required: ['unionAndRef', 'inlineAndRef'],
            properties: {
              unionAndRef: {
                allOf: [
                  { oneOf: [{ $ref: '#/components/schemas/A' }, { $ref: '#/components/schemas/B' }] },
                  { $ref: '#/components/schemas/C' },
                ],
              },
              inlineAndRef: {
                allOf: [
                  {
                    type: 'object',
                    required: ['kind'],
                    properties: { kind: { type: 'string', enum: ['x', 'y'] } },
                  },
                  { $ref: '#/components/schemas/C' },
                ],
              },
            },
          },
        },
      },
    },
    ['A', 'B', 'C', 'Combined'],
    vocabs,
  );

  assert.match(rendered, /unionAndRef: \(A \| B\) & C;/);
  assert.match(rendered, /inlineAndRef: \{ kind: 'x' \| 'y' \} & C;/);
});

test('direct CLI invocation works through a symlinked path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'openwa-sdk-symlink-'));
  try {
    const linkedRepo = join(dir, 'repo-link');
    symlinkSync(REPO_ROOT, linkedRepo);
    const linkedScript = join(linkedRepo, 'scripts', 'generate-sdk-types.mjs');
    const res = spawnSync(process.execPath, [linkedScript, '--check'], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /SDK generated types OK \(\d+ exposed schemas across 5 SDKs, 14 files\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Go renderer emits pointer slices/maps for optional containers and OpenAPINullable for optional nullable fields', () => {
  const openapi = {
    components: {
      schemas: {
        FilterDto: {
          type: 'object',
          required: ['conditions'],
          properties: {
            conditions: { type: 'array', items: { type: 'string' } },
          },
        },
        PatchDto: {
          type: 'object',
          required: ['requiredNullable'],
          properties: {
            requiredNullable: { type: 'string', nullable: true },
            optionalSlice: { type: 'array', items: { type: 'string' } },
            optionalMap: { type: 'object' },
            optionalNullableScalar: { type: 'integer', nullable: true },
            optionalNullableRef: { nullable: true, allOf: [{ $ref: '#/components/schemas/FilterDto' }] },
          },
        },
      },
    },
  };

  const rendered = renderGoSchemas(openapi, ['FilterDto', 'PatchDto']);
  assert.match(rendered, /type OpenAPINullable\[T any\] \[\]openAPINullableValue\[T\]/);
  assert.match(rendered, /func OpenAPINull\[T any\]\(\) OpenAPINullable\[T\]/);
  assert.match(rendered, /func OpenAPIValue\[T any\]\(v T\) OpenAPINullable\[T\]/);
  assert.match(rendered, /func \(n OpenAPINullable\[T\]\) IsSet\(\) bool/);
  assert.match(rendered, /func \(n OpenAPINullable\[T\]\) IsNull\(\) bool/);
  assert.match(rendered, /func \(n OpenAPINullable\[T\]\) Get\(\) \(T, bool\)/);
  assert.match(rendered, /\tConditions \[\]string `json:"conditions"`/);
  assert.match(rendered, /\tRequiredNullable\s+\*string\s+`json:"requiredNullable"`/);
  assert.match(rendered, /\tOptionalSlice\s+\*\[\]string\s+`json:"optionalSlice,omitempty"`/);
  assert.match(rendered, /\tOptionalMap\s+\*map\[string\]any\s+`json:"optionalMap,omitempty"`/);
  assert.match(rendered, /\tOptionalNullableScalar\s+OpenAPINullable\[int64\]\s+`json:"optionalNullableScalar,omitempty"`/);
  assert.match(
    rendered,
    /\tOptionalNullableRef\s+OpenAPINullable\[OpenAPIFilterDto\]\s+`json:"optionalNullableRef,omitempty"`/,
  );
});

test('--check detects PinDurationSeconds and StatusFont drift in sdk/javascript/src/types.ts and repairs it', () => {
  const dir = makeTempCopy();
  try {
    const openapiPath = join(dir, 'openapi.json');
    const openapi = JSON.parse(readFileSync(openapiPath, 'utf8'));
    openapi.components.schemas.PinMessageDto.properties.durationSeconds.enum.push(172800);
    openapi.components.schemas.SendTextStatusDto.properties.font.enum.push(11);
    writeFileSync(openapiPath, JSON.stringify(openapi, null, 2), 'utf8');

    const drifted = runScriptInCopy(dir, ['--check']);
    assert.equal(drifted.status, 1, drifted.output);
    assert.ok(drifted.output.includes('sdk/javascript/src/types.ts'), drifted.output);

    const regen = runScriptInCopy(dir, []);
    assert.equal(regen.status, 0, regen.output);
    const jsTypes = readFileSync(join(dir, 'sdk/javascript/src/types.ts'), 'utf8');
    assert.match(jsTypes, /export type PinDurationSeconds = 86400 \| 604800 \| 2592000 \| 172800;/);
    assert.match(jsTypes, /export type StatusFont = 0 \| 1 \| 2 \| 6 \| 7 \| 8 \| 9 \| 10 \| 11;/);

    const clean = runScriptInCopy(dir, ['--check']);
    assert.equal(clean.status, 0, clean.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('all five renderers handle nested nullable unions, empty unions, double-nullable allOf, float enums, and type null safely', () => {
  const vocabs = {
    ApiKeyCapability: ['messages:read'],
    ChatKind: ['individual'],
    SessionStatus: ['ready'],
    MessageType: ['text'],
    WebhookEvent: ['message.received', '*'],
    WebhookDeliveryEvent: ['message.received'],
    PinDurationSeconds: [86400],
    StatusFont: [0],
  };
  const openapi = {
    components: {
      schemas: {
        Inner: { type: 'object', properties: { id: { type: 'string' } } },
        EdgeDto: {
          type: 'object',
          required: ['nullableNestedObj', 'nullableNestedArr', 'emptyUnion', 'floatEnum', 'closedObj', 'nullOnlyEnum'],
          properties: {
            nullableNestedObj: {
              type: 'object',
              nullable: true,
              required: ['x'],
              properties: {
                x: { oneOf: [{ type: 'string' }, { type: 'null' }, { type: 'integer' }] },
              },
            },
            nullableNestedArr: {
              type: 'array',
              nullable: true,
              items: { oneOf: [{ type: 'string' }, { type: 'null' }, { type: 'integer' }] },
            },
            emptyUnion: { oneOf: [] },
            doubleNullableRef: {
              nullable: true,
              allOf: [{ $ref: '#/components/schemas/Inner', nullable: true }],
            },
            floatEnum: { type: 'number', enum: [1.5, 2.5], nullable: true },
            closedObj: { type: 'object', additionalProperties: false },
            nullOnlyEnum: { enum: [null] },
            nullableOneOfWithNull: {
              nullable: true,
              oneOf: [{ type: 'string' }, { type: 'null' }],
            },
            optionalNullBranchUnion: {
              oneOf: [{ type: 'string' }, { type: 'null' }],
            },
            nullableUnknownRef: {
              $ref: '#/components/schemas/NotExposed',
              nullable: true,
            },
          },
        },
      },
    },
  };

  const tsRendered = renderTypeScriptSchemas(openapi, ['Inner', 'EdgeDto'], vocabs);
  assert.match(tsRendered, /nullableNestedObj: \{ x: string \| null \| number \} \| null;/);
  assert.match(tsRendered, /nullableNestedArr: \(string \| null \| number\)\[\] \| null;/);
  assert.match(tsRendered, /emptyUnion: unknown;/);
  assert.match(tsRendered, /doubleNullableRef\?: Inner \| null;/);
  assert.match(tsRendered, /closedObj: Record<string, never>;/);
  assert.match(tsRendered, /nullOnlyEnum: null;/);
  assert.doesNotMatch(tsRendered, /never \| null/);

  const pyRendered = renderPythonSchemas(openapi, ['Inner', 'EdgeDto'], vocabs);
  assert.match(pyRendered, /emptyUnion: Any/);
  assert.match(pyRendered, /doubleNullableRef: NotRequired\[Optional\[Inner\]\]/);
  assert.doesNotMatch(pyRendered, /Optional\[Optional\[/);
  assert.match(pyRendered, /floatEnum: Optional\[float\]/);
  assert.doesNotMatch(pyRendered, /Literal\[1\.5/);
  assert.match(pyRendered, /nullOnlyEnum: None/);
  assert.match(pyRendered, /nullableOneOfWithNull: NotRequired\[Optional\[str\]\]/);
  assert.doesNotMatch(pyRendered, /Optional\[Union\[[^\]]*None/);

  const goRendered = renderGoSchemas(openapi, ['Inner', 'EdgeDto']);
  assert.match(goRendered, /\tEmptyUnion\s+any\s+`json:"emptyUnion"`/);
  assert.match(goRendered, /\tDoubleNullableRef\s+OpenAPINullable\[OpenAPIInner\]\s+`json:"doubleNullableRef,omitempty"`/);
  assert.match(goRendered, /\tFloatEnum\s+\*float64\s+`json:"floatEnum"`/);
  assert.match(goRendered, /\tOptionalNullBranchUnion\s+OpenAPINullable\[any\]\s+`json:"optionalNullBranchUnion,omitempty"`/);

  const javaRendered = renderJavaSchemas(openapi, ['Inner', 'EdgeDto']);
  assert.match(javaRendered, /Object emptyUnion/);
  assert.match(javaRendered, /Inner doubleNullableRef/);
  assert.match(javaRendered, /Double floatEnum/);

  const phpRendered = renderPhpSchemas(openapi, ['Inner', 'EdgeDto'], vocabs);
  assert.match(phpRendered, /nullableNestedObj: array\{x: string\|null\|int\}\|null/);
  assert.match(phpRendered, /nullableNestedArr: list<string\|null\|int>\|null/);
  assert.match(phpRendered, /emptyUnion: mixed/);
  assert.match(phpRendered, /doubleNullableRef\?: Inner\|null/);
  assert.match(phpRendered, /closedObj: array\{\}/);
  assert.match(phpRendered, /floatEnum: int\|float\|null/);
  assert.match(phpRendered, /nullOnlyEnum: null/);
  assert.match(phpRendered, /nullableUnknownRef\?: mixed/);
  assert.doesNotMatch(phpRendered, /mixed\|null/);
  assert.doesNotMatch(phpRendered, /1\.5/);
});
