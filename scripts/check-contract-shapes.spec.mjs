#!/usr/bin/env node
/**
 * Spec for check-contract-shapes.mjs — a gate that cannot fail is worse than no gate, so these
 * cases pin the comparator's failure modes against inline fixtures: field presence both ways,
 * optionality flips, token-level drift (widened union, enum mismatch), and the hand parser's
 * regular cases. The `without a ?` case pins a real regression: the member regex once made its
 * literal-`?` group mandatory, so every required field silently failed to parse and the gate
 * compared against a half-empty hand type.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  comparePair,
  exposedSchemas,
  handToken,
  inlineBodies,
  parseGoTypes,
  parseHandTypes,
  parseJavaTypes,
  parseObjectToken,
  parsePythonTypes,
  schemaCoverageProblems,
  schemaToken,
  unexposedResources,
} from './check-contract-shapes.mjs';

const handSource = `
export interface Sample {
  id: string; // inline comment on field
  name?: string;
  direction: string;
  count: number | null;
}
`;

test('parseHandTypes reads required and optional members (a required field is not silently dropped)', () => {
  const types = parseHandTypes(handSource);
  assert.deepEqual(Object.keys(types.Sample), ['id', 'name', 'direction', 'count']);
  assert.equal(types.Sample.id.optional, false);
  assert.equal(types.Sample.name.optional, true);
});

test('parsers handle Windows CRLF line endings identically to LF', () => {
  const crlfHand = handSource.replace(/\n/g, '\r\n');
  assert.deepEqual(parseHandTypes(crlfHand), parseHandTypes(handSource));

  const pySource = 'class Sample(TypedDict):\n    id: str\n    name: NotRequired[str]\n';
  const crlfPy = pySource.replace(/\n/g, '\r\n');
  assert.deepEqual(parsePythonTypes(crlfPy), parsePythonTypes(pySource));
});

const schemas = {
  SampleDto: {
    type: 'object',
    required: ['id', 'direction', 'count'],
    properties: {
      id: { type: 'string' },
      name: { type: 'string' },
      direction: { type: 'string', enum: ['incoming', 'outgoing'] },
      count: { type: 'integer' },
    },
  },
  SameDto: {
    type: 'object',
    required: ['id', 'direction', 'count'],
    properties: {
      id: { type: 'string' },
      direction: { type: 'string', enum: ['incoming', 'outgoing'] },
      count: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    },
  },
};

test('comparePair returns no diffs for a conforming pair', () => {
  const hand = {
    id: { optional: false, token: 'string' },
    direction: { optional: false, token: "'incoming' | 'outgoing'" },
    count: { optional: false, token: 'number | null' },
  };
  assert.deepEqual(comparePair('Same', hand, 'SameDto', schemas.SameDto, schemas), []);
});

test('comparePair flags a field the contract has and the hand lacks, and vice versa', () => {
  const hand = { id: { optional: false, token: 'string' }, extra: { optional: false, token: 'string' } };
  const diffs = comparePair('Sample', hand, 'SampleDto', schemas.SampleDto, schemas);
  assert.ok(diffs.some(d => d.includes('hand has "extra"')));
  assert.ok(
    diffs.some(
      d =>
        d.includes('contract has "name"') ||
        d.includes('contract has "direction"') ||
        d.includes('contract has "count"'),
    ),
  );
});

test('comparePair flags an optionality flip', () => {
  const hand = { id: { optional: true, token: 'string' } };
  const diffs = comparePair('Sample', hand, 'SampleDto', schemas.SampleDto, schemas);
  assert.ok(diffs.some(d => d.includes('"id": hand optional, contract required')));
});

test('comparePair flags a widened union and an enum mismatch at token level', () => {
  const hand = {
    id: { optional: false, token: 'string' },
    direction: { optional: false, token: 'string' },
    count: { optional: false, token: 'number | null' },
  };
  const diffs = comparePair('Sample', hand, 'SampleDto', schemas.SampleDto, schemas);
  assert.ok(diffs.some(d => d.includes('"direction": hand string, contract enum(["incoming","outgoing"])')));
  assert.ok(diffs.some(d => d.includes('"count": hand number|null, contract integer')));
});

test('comparePair flags a primitive widened to a union of primitives', () => {
  // A two-member union reduces to union(...), which is not a simple token; dropping the diff on that
  // ground let `string | number` (or Python's `str | int`) stand in for a plain `string` unseen.
  const hand = {
    id: { optional: false, token: 'string | number' },
    direction: { optional: false, token: "'incoming' | 'outgoing'" },
    count: { optional: false, token: 'str | int' },
  };
  const diffs = comparePair('Sample', hand, 'SampleDto', schemas.SampleDto, schemas);
  assert.ok(diffs.some(d => d.includes('"id": hand union(number,string), contract string')));
  assert.ok(diffs.some(d => d.includes('"count": hand union(int,str), contract integer')));
});

// A contract integer is a whole number: JavaScript's one number type and every integer kind carry it, and a float kind
// does not (the gateway answers 400 for a fraction where a field is validated as an integer). A contract number takes
// every kind. Each case parses a declaration in the style of its client, so the kind maps are held to the rule too.
const field = schema => ({ type: 'object', required: ['n'], properties: { n: schema } });
const declare = {
  typescript: type => parseHandTypes(`export interface S {\n  n: ${type};\n}\n`).S,
  python: type => parsePythonTypes(`class S(TypedDict):\n    n: ${type}\n`).S,
  go: type => parseGoTypes([`type S struct {\n\tN ${type} \`json:"n"\`\n}\n`]).S,
  java: type => parseJavaTypes([`public record S(${type} n) {}`]).S,
};
const diffsOf = (client, type, schema) =>
  comparePair('S', declare[client](type), 'SDto', field(schema), {}, client !== 'java');
const WHOLE = [
  ['typescript', 'number'],
  ['python', 'int'],
  ['go', 'int'],
  ['go', 'int64'],
  ['java', 'int'],
  ['java', 'long'],
  ['java', 'Integer'],
  ['java', 'Long'],
];
const FRACTIONAL = [
  ['python', 'float'],
  ['go', 'float64'],
  ['java', 'double'],
  ['java', 'Double'],
];

for (const [client, type] of [...WHOLE, ...FRACTIONAL]) {
  test(`a contract number takes ${client} ${type}`, () => {
    assert.deepEqual(diffsOf(client, type, { type: 'number' }), []);
  });
}

for (const [client, type] of WHOLE) {
  test(`a contract integer takes ${client} ${type}`, () => {
    assert.deepEqual(diffsOf(client, type, { type: 'integer' }), []);
  });
}

for (const [client, type] of FRACTIONAL) {
  test(`a contract integer refuses ${client} ${type}, which admits a fraction`, () => {
    assert.deepEqual(diffsOf(client, type, { type: 'integer' }), ['"n": hand float, contract integer']);
  });
}

test('the integer rule holds through a null arm and an array', () => {
  const nullable = { type: 'integer', nullable: true };
  assert.deepEqual(diffsOf('python', 'Optional[int]', nullable), []);
  assert.deepEqual(diffsOf('python', 'Optional[float]', nullable), ['"n": hand float|null, contract integer|null']);
  assert.deepEqual(diffsOf('go', '*int64', nullable), []);
  assert.deepEqual(diffsOf('go', '*float64', nullable), ['"n": hand float|null, contract integer|null']);
  assert.deepEqual(diffsOf('java', 'Long', nullable), []);
  assert.deepEqual(diffsOf('java', 'Double', nullable), ['"n": hand float, contract integer']);
  const list = { type: 'array', items: { type: 'integer' } };
  assert.deepEqual(diffsOf('typescript', 'number[]', list), []);
  assert.deepEqual(diffsOf('python', 'list[int]', list), []);
  assert.deepEqual(diffsOf('python', 'list[float]', list), ['"n": hand array<float>, contract array<integer>']);
  assert.deepEqual(diffsOf('go', '[]float64', list), ['"n": hand array<float>, contract array<integer>']);
});

// A client that deliberately types one field as a float for an integer contract (FLOAT_FOR_INTEGER) keeps every other
// field of that pair compared: listing the whole pair as names-only dropped the vocabulary of its other field too.
test('a listed float field accepts the float and leaves the rest of its pair compared', () => {
  const schema = {
    type: 'object',
    required: ['type', 'startTime'],
    properties: { type: { type: 'string', enum: ['video', 'voice'] }, startTime: { type: 'integer' } },
  };
  const hand = parseGoTypes([
    'type S struct {\n\tType string `json:"type"`\n\tStartTime float64 `json:"startTime"`\n}\n',
  ]).S;
  assert.deepEqual(comparePair('S', hand, 'SDto', schema, {}, true, false, ['startTime']), [
    '"type": hand string, contract enum(["video","voice"])',
  ]);
  assert.deepEqual(comparePair('S', hand, 'SDto', schema, {}, true, false), [
    '"type": hand string, contract enum(["video","voice"])',
    '"startTime": hand float, contract integer',
  ]);
});

test('a float field that is not listed still fails, and only an integer contract takes the allowance', () => {
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer' } } };
  const hand = parseGoTypes(['type S struct {\n\tN float64 `json:"n"`\n}\n']).S;
  assert.deepEqual(comparePair('S', hand, 'SDto', schema, {}, true, false, ['other']), [
    '"n": hand float, contract integer',
  ]);
  const text = { type: 'object', required: ['n'], properties: { n: { type: 'string' } } };
  assert.deepEqual(comparePair('S', hand, 'SDto', text, {}, true, false, ['n']), ['"n": hand float, contract string']);
});

// A client that deliberately types a field as a plain string for a vocabulary of strings (STRING_FOR_ENUM) keeps that
// field's kind and list compared, and every other field of the pair: listing the whole pair as names-only let a field
// added to it go unchecked.
test('a listed string field lets go of its vocabulary only and leaves the rest of its pair compared', () => {
  const schema = {
    type: 'object',
    required: ['valid'],
    properties: {
      valid: { type: 'boolean' },
      role: { type: 'string', enum: ['admin', 'viewer'] },
      denied: { type: 'array', items: { type: 'string', enum: ['a:read', 'b:read'] } },
    },
  };
  const go = (...fields) => parseGoTypes([`type S struct {\n${fields.map(f => `\t${f}\n`).join('')}}\n`]).S;
  const loose = go(
    'Valid bool `json:"valid"`',
    'Role string `json:"role,omitempty"`',
    'Denied []string `json:"denied,omitempty"`',
  );
  assert.deepEqual(comparePair('S', loose, 'SDto', schema, {}, true, false, [], ['role', 'denied']), []);
  assert.deepEqual(comparePair('S', loose, 'SDto', schema, {}, true, false, [], ['role']), [
    '"denied": hand array<string>, contract array<enum(["a:read","b:read"])>',
  ]);
  const wrong = go(
    'Valid string `json:"valid"`',
    'Role int `json:"role,omitempty"`',
    'Denied string `json:"denied,omitempty"`',
  );
  assert.deepEqual(comparePair('S', wrong, 'SDto', schema, {}, true, false, [], ['role', 'denied']), [
    '"valid": hand string, contract boolean',
    '"role": hand integer, contract string',
    '"denied": hand string, contract array<string>',
  ]);
});

test('a listed string field still compares a vocabulary of numbers', () => {
  const schema = { type: 'object', required: ['n'], properties: { n: { type: 'integer', enum: [1, 2] } } };
  const hand = parseGoTypes(['type S struct {\n\tN string `json:"n"`\n}\n']).S;
  assert.deepEqual(comparePair('S', hand, 'SDto', schema, {}, true, false, [], ['n']), [
    '"n": hand string, contract enum([1,2])',
  ]);
});

test('the Java numeric enum rescue takes a scalar number and not a list of them', () => {
  const schema = { type: 'number', enum: [86400, 604800] };
  assert.deepEqual(diffsOf('java', 'Integer', schema), []);
  assert.equal(diffsOf('java', 'List<Integer>', schema).length, 1);
});

test('an absent-or-null Go pointer takes an integer contract only as an integer kind', () => {
  const schema = { type: 'object', properties: { n: { type: 'integer', nullable: true } } };
  const go = type => parseGoTypes([`type S struct {\n\tN *${type} \`json:"n,omitempty"\`\n}\n`]).S;
  assert.deepEqual(comparePair('S', go('int64'), 'SDto', schema, {}), []);
  assert.deepEqual(comparePair('S', go('float64'), 'SDto', schema, {}), ['"n": hand float, contract integer|null']);
});

test('comparePair fails a field whose hand type it cannot read instead of skipping it', () => {
  const schema = {
    type: 'object',
    required: ['status'],
    properties: { status: { type: 'string', enum: ['ready', 'failed'] } },
  };
  const compare = types => comparePair('Sample', types.Sample, 'SampleDto', schema, {});
  // A union too long for one line, as prettier wraps it, with 'failed' replaced.
  const wrapped = parseHandTypes("export interface Sample {\n  status:\n    | 'ready'\n    | 'gone';\n}\n");
  assert.deepEqual(compare(wrapped), ['"status": hand enum(["gone","ready"]), contract enum(["failed","ready"])']);
  // Forms no parser reduces: an alias that is not exported, a TypeScript enum, a Go type outside the known kinds.
  for (const types of [
    parseHandTypes("type Status = 'ready' | 'gone';\nexport interface Sample {\n  status: Status;\n}\n"),
    parseHandTypes("export enum Status {\n  Ready = 'ready',\n}\nexport interface Sample {\n  status: Status;\n}\n"),
  ]) {
    assert.deepEqual(compare(types), [
      '"status": hand type could not be read (Status), contract enum(["failed","ready"])',
    ]);
  }
  assert.deepEqual(compare(parseGoTypes(['type Sample struct {\n\tStatus pb.Status `json:"status"`\n}'])), [
    '"status": hand type could not be read (pb.Status), contract enum(["failed","ready"])',
  ]);
  // Go writes a time.Time as an RFC 3339 string.
  assert.equal(parseGoTypes(['type Sample struct {\n\tAt time.Time `json:"at"`\n}']).Sample.at.token, 'string');
});

test('comparePair with namesOnly keeps the field names and drops optionality and token', () => {
  // The excluded Go and Java pairs keep a deliberately looser type: that stays accepted, a renamed field does not.
  const loose = {
    id: { optional: true, token: 'number' },
    direction: { optional: false, token: 'string' },
    count: { optional: false, token: 'string' },
    name: { optional: false, token: 'string' },
  };
  assert.deepEqual(comparePair('Sample', loose, 'SampleDto', schemas.SampleDto, schemas, true, true), []);
  assert.ok(comparePair('Sample', loose, 'SampleDto', schemas.SampleDto, schemas, true).length > 0);
  const renamed = { ...loose, nmae: loose.name };
  delete renamed.name;
  const diffs = comparePair('Sample', renamed, 'SampleDto', schemas.SampleDto, schemas, true, true);
  assert.equal(diffs.length, 2);
  assert.ok(diffs[0].startsWith('hand has "nmae"') && diffs[1].startsWith('contract has "name"'));
});

test('parseObjectToken splits nested object tokens without losing members', () => {
  const members = parseObjectToken('object(id:string,sub:object(a:number,b?:boolean),tail:string)');
  assert.deepEqual(Object.keys(members), ['id', 'sub', 'tail']);
  assert.equal(members.b?.optional ?? parseObjectToken(members.sub.token).b.optional, true);
});

test('handToken reduces enums, null unions and arrays deterministically', () => {
  const types = {};
  assert.equal(handToken("'b' | 'a'", types), 'enum(["a","b"])');
  assert.equal(handToken('number | null', types), 'number|null');
  assert.equal(handToken('string[]', types), 'array<string>');
});

test('schemaToken honors the OpenAPI 3.0 sibling nullable flag', () => {
  // Regression: nullable is a sibling flag, not a type member — dropping it turned every honest
  // `string | null` hand type into a false mismatch against a plain `string` schema.
  const nullableSchema = { type: 'string', nullable: true };
  assert.equal(schemaToken(nullableSchema, {}), 'string|null');
  assert.equal(schemaToken({ type: 'string' }, {}), 'string');
  assert.equal(schemaToken({ type: 'integer', nullable: true }, {}), 'integer|null');
  assert.equal(schemaToken({ type: 'number' }, {}), 'number');
});

test('parseHandTypes resolves `extends` — inherited fields are not "missing"', () => {
  // Regression: CreatedApiKey extends ApiKey read as a bare { apiKey } shape and could never
  // conform to the schema that actually includes every inherited member.
  const types = parseHandTypes(`
export interface Base {
  id: string;
}
export interface Child extends Base {
  apiKey: string;
}
`);
  assert.deepEqual(Object.keys(types.Child), ['id', 'apiKey']);
});

test('parsePythonTypes: TypedDict totals, NotRequired, aliased Literal enums, inheritance', () => {
  const src = [
    'SessionStatus = Literal[',
    '    "created",',
    '    "ready",',
    ']',
    '',
    'class Base(TypedDict, total=False):',
    '    id: str',
    '',
    'class Session(Base):',
    '    name: str',
    '    status: SessionStatus',
    '    lastError: NotRequired[str | None]',
  ].join('\n');
  const types = parsePythonTypes(src);
  assert.equal(types.Session.id.optional, true, 'inherited total=False member stays optional');
  assert.equal(types.Session.name.optional, false);
  assert.equal(types.Session.status.token, 'enum(["created","ready"])');
  assert.equal(types.Session.lastError.optional, true);
  assert.equal(types.Session.lastError.token, 'string|null');
});

test('parsePythonTypes: a trailing comment neither hides NotRequired nor leaves an unreadable type', () => {
  const src = [
    'class Media(TypedDict):',
    '    id: str  # the media id',
    '    data: NotRequired[str]  # base64; absent when omitted (too large)',
  ].join('\n');
  const media = parsePythonTypes(src).Media;
  assert.equal(media.data.optional, true);
  assert.equal(media.data.token, 'string');
  assert.equal(media.id.optional, false);
  assert.equal(media.id.token, 'string');
});

test('parseGoTypes: omitempty optionality, pointer nullability, const-block enums, required slices', () => {
  const src = [
    'type Kind string',
    '',
    'const (',
    '\tKindOne Kind = "one"',
    '\tKindTwo Kind = "two"',
    ')',
    '',
    'type Sample struct {',
    '\tName    string   `json:"name,omitempty"`',
    '\tKind    Kind     `json:"kind"`',
    '\tItems   []string `json:"items"`',
    '\tManaged *string  `json:"managed"`',
    '}',
  ].join('\n');
  // Member maps key by JSON tag (the wire name), not the Go identifier.
  const s = parseGoTypes([src]).Sample;
  assert.equal(s.name.optional, true);
  assert.equal(s.kind.token, 'enum(["one","two"])');
  assert.equal(s.kind.optional, false);
  assert.equal(s.items.token, 'array<string>');
  assert.equal(s.items.optional, false, 'bare slice is a REQUIRED array');
  assert.equal(s.managed.optional, false, 'pointer without omitempty is required-nullable');
  assert.equal(s.managed.token, 'string|null');
});

test('parseJavaTypes: javadoc between components must not drop fields', () => {
  const src = 'public record Sample(\n    String id,\n    /** documented */\n    Long count) {}\n';
  const types = parseJavaTypes([src]);
  assert.deepEqual(Object.keys(types.Sample), ['id', 'count']);
  assert.equal(types.Sample.count.token, 'integer');
});

test('parsePythonTypes: a Literal of bare numbers is an enum, not an unreadable token', () => {
  const src = [
    'StatusFont = Literal[0, 1, 2, 6, 10]',
    '',
    'class Post(TypedDict, total=False):',
    '    font: StatusFont',
  ].join('\n');
  // Members went unread before, so the field fell through to a non-simple token and comparePair
  // skipped it: the enum silently stopped being gated while the run stayed green.
  assert.equal(parsePythonTypes(src).Post.font.token, 'enum([0,1,2,6,10])', 'sorted numerically, not 0,1,10,2,6');
});

test('parseGoTypes: a const block of bare numbers is an enum', () => {
  const src = [
    'type Window int',
    '',
    'const (',
    '\tWindowDay   Window = 86400',
    '\tWindowWeek  Window = 604800',
    '\tWindowMonth Window = 2592000 // thirty days',
    ')',
    '',
    'type Sample struct {',
    '\tWindow Window `json:"window"`',
    '}',
  ].join('\n');
  assert.equal(parseGoTypes([src]).Sample.window.token, 'enum([86400,604800,2592000])');
});

test('parseJavaTypes: enum constants resolve to their wire values, annotated or bare', () => {
  const src = [
    'public enum Scheme {',
    '    @SerializedName("socks5")',
    '    SOCKS5,',
    '    @SerializedName("http")',
    '    HTTP',
    '}',
    'public enum Plain {',
    '    RED,',
    '    BLUE',
    '}',
    'public record Sample(Scheme scheme, List<Plain> shades) {}',
  ].join('\n');
  const s = parseJavaTypes([src]).Sample;
  // Gson emits @SerializedName when present and the constant name otherwise; without this the
  // component resolved to the Java type name, which comparePair skips as non-simple.
  assert.equal(s.scheme.token, 'enum(["http","socks5"])');
  assert.equal(s.shades.token, 'array<enum(["BLUE","RED"])>');
});

test('parseJavaTypes: a bare UNKNOWN sentinel is not a wire member, an annotated "unknown" is', () => {
  const src = [
    'public enum Status {',
    '    @SerializedName("ready") READY,',
    '    /** Decoded when the gateway sends a newer value. */',
    '    UNKNOWN',
    '}',
    'public enum Kind {',
    '    @SerializedName("chat") CHAT,',
    '    @SerializedName("unknown") UNKNOWN',
    '}',
    'public record Sample(Status status, Kind kind) {}',
  ].join('\n');
  const s = parseJavaTypes([src]).Sample;
  assert.equal(s.status.token, 'enum(["ready"])');
  assert.equal(s.kind.token, 'enum(["chat","unknown"])');
});

test('isSimpleToken-gated diffing reaches inside an array of enum members', () => {
  const hand = { events: { optional: false, token: 'array<enum(["a","b"])>' } };
  const schema = {
    type: 'object',
    required: ['events'],
    properties: { events: { type: 'array', items: { enum: ['a', 'c'] } } },
  };
  const diffs = comparePair('Hand', hand, 'Dto', schema, {});
  assert.equal(diffs.length, 1, 'a vocabulary that travels as a list must still be compared');
  assert.match(diffs[0], /events/);
});

test('a nullable enum is compared on both sides, the null member of the contract enum set aside', () => {
  // OpenAPI 3.0 lists null among the members of a nullable enum; the vocabulary is the other members.
  // The token used to end in `|null`, which no comparison accepted, so such a field was never compared.
  const kind = { type: 'string', nullable: true, enum: ['a', 'b', null] };
  const schema = { type: 'object', required: ['kind'], properties: { kind } };
  assert.equal(schemaToken(kind, {}), 'enum(["a","b"])|null');
  assert.equal(handToken("'b' | 'a' | null", {}), 'enum(["a","b"])|null');

  const hand = { kind: { optional: false, token: "'a' | 'b' | null" } };
  assert.deepEqual(comparePair('Hand', hand, 'Dto', schema, {}), []);
  // A member the contract gained, and a null arm the hand lacks, are drift.
  const gained = { ...schema, properties: { kind: { ...kind, enum: ['a', 'b', 'c', null] } } };
  assert.deepEqual(comparePair('Hand', hand, 'Dto', gained, {}), [
    '"kind": hand enum(["a","b"])|null, contract enum(["a","b","c"])|null',
  ]);
  const notNull = { kind: { optional: false, token: "'a' | 'b'" } };
  assert.deepEqual(comparePair('Hand', notNull, 'Dto', schema, {}), [
    '"kind": hand enum(["a","b"]), contract enum(["a","b"])|null',
  ]);
});

test('a nullable array is compared on both sides', () => {
  const ids = { type: 'array', items: { type: 'string' }, nullable: true };
  const schema = { type: 'object', required: ['ids'], properties: { ids } };
  assert.deepEqual(comparePair('Hand', { ids: { optional: false, token: 'string[] | null' } }, 'Dto', schema, {}), []);
  assert.deepEqual(comparePair('Hand', { ids: { optional: false, token: 'string[]' } }, 'Dto', schema, {}), [
    '"ids": hand array<string>, contract array<string>|null',
  ]);
});

test('parsePythonTypes: a nullable Literal or list keeps its closing bracket and gains a null arm', () => {
  const src = [
    'class Sample(TypedDict):',
    '    a: Literal["x", "y"] | None',
    '    b: Optional[Literal["x", "y"]]',
    '    c: list[str] | None',
    '    d: Optional[List[str]]',
    '    e: str | None',
  ].join('\n');
  // The `| None` form lost its last bracket to the strip meant for Optional[...], so `Literal["x", "y"] | None`
  // read as the unparseable `Literal["x", "y"` and the field was never compared.
  const tokens = Object.values(parsePythonTypes(src).Sample).map(v => v.token);
  assert.deepEqual(tokens, [
    'enum(["x","y"])|null',
    'enum(["x","y"])|null',
    'array<string>|null',
    'array<string>|null',
    'string|null',
  ]);
});

test('parseJavaTypes: a package-qualified generic is the same shape as the bare one', () => {
  // Two request records spell the mentions list `java.util.List<String>`; matching only `List<...>`
  // left it resolving to its raw text, so its type went uncompared while the field still counted
  // as present.
  const src = 'public record Sample(java.util.List<String> mentions, List<String> tags) {}';
  const s = parseJavaTypes([src]).Sample;
  assert.equal(s.mentions.token, 'array<string>');
  assert.equal(s.tags.token, s.mentions.token);
});

test('parseJavaTypes: a generic carrying a comma is one component, not two', () => {
  // A plain split(',') tore `Map<String, Object> config` in half: the first piece was unparseable
  // and dropped, the second parsed as type `Object>` under the right field name, so the member
  // survived carrying a token nothing could compare.
  const src = 'public record Sample(String name, Map<String, Object> config, String tail) {}';
  const s = parseJavaTypes([src]).Sample;
  assert.deepEqual(Object.keys(s), ['name', 'config', 'tail']);
  assert.equal(s.config.token, 'dict');
});

test('parseJavaTypes: boxed numerics reduce to their kind rather than their class name', () => {
  // `Double` fell through to the bare class name, which is not a simple token, so comparePair
  // skipped the field: a Double component against a string contract reported nothing.
  const s = parseJavaTypes(['public record Sample(Double a, Float b, Short c, Byte d) {}']).Sample;
  assert.deepEqual(
    Object.values(s).map(v => v.token),
    ['float', 'float', 'integer', 'integer'],
  );
  const schema = { type: 'object', required: ['a'], properties: { a: { type: 'string' } } };
  assert.equal(comparePair('Sample', { a: s.a }, 'Dto', schema, {}, false).length, 1);
});

test('a run through a symlinked path still reports', () => {
  // Node realpaths the main module's URL but not argv[1], so a guard comparing the unresolved path
  // skipped every check and exited 0 whenever the invocation crossed a symlink (/tmp on macOS).
  const dir = mkdtempSync(join(tmpdir(), 'contract-shapes-'));
  try {
    symlinkSync(fileURLToPath(new URL('..', import.meta.url)), join(dir, 'repo'));
    const run = spawnSync(process.execPath, [join(dir, 'repo', 'scripts', 'check-contract-shapes.mjs')], {
      encoding: 'utf8',
    });
    assert.match(run.stdout + run.stderr, /pairs compared/);
    assert.match(run.stdout + run.stderr, /schema coverage: \d+ schemas/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const ref = name => ({ $ref: `#/components/schemas/${name}` });
const json = schema => ({ content: { 'application/json': { schema } } });
const coverageSpec = {
  paths: {
    '/api/sessions/{sessionId}/labels': {
      parameters: [{ name: 'sessionId', in: 'path' }],
      get: { responses: { 200: json({ type: 'array', items: ref('LabelDto') }), 400: json(ref('ErrorResponse')) } },
    },
    '/api/sessions/{sessionId}/status': {
      post: {
        requestBody: json(ref('PostDto')),
        responses: { 201: json(ref('StatusResultDto')), 404: { $ref: '#/components/responses/NotFound' } },
      },
    },
    '/api/audit': { get: { responses: { 200: json(ref('AuditDto')) } } },
  },
  components: {
    schemas: {
      LabelDto: { type: 'object', properties: { hexColor: { type: 'string' } } },
      PostDto: { type: 'object', properties: { text: { type: 'string' } } },
      StatusResultDto: { type: 'object', properties: { contact: { allOf: [ref('ContactDto')] } } },
      ContactDto: { type: 'object', properties: { id: { type: 'string' } } },
      ErrorResponse: { type: 'object', properties: { detail: ref('ErrorDetail') } },
      ErrorDetail: { type: 'object', properties: {} },
      AuditDto: { type: 'object', properties: {} },
    },
  },
};

test('exposedSchemas follows nested refs from bodies and 2xx responses only, inside the exposed resources', () => {
  // ContactDto is only reachable through StatusResultDto.contact: a nested shape is ungated unless it is
  // asked for too. The error envelope, a resource the README leaves out and a non-schema ref are not.
  const found = exposedSchemas(coverageSpec, new Set(['audit']));
  assert.deepEqual([...found].sort(), ['ContactDto', 'LabelDto', 'PostDto', 'StatusResultDto']);
});

test('schemaCoverageProblems fails when the mapping that held a schema is deleted', () => {
  const exposed = exposedSchemas(coverageSpec, new Set(['audit']));
  const compared = new Set(['LabelDto', 'PostDto', 'StatusResultDto', 'ContactDto']);
  assert.deepEqual(schemaCoverageProblems(exposed, compared, {}), []);
  compared.delete('LabelDto');
  const problems = schemaCoverageProblems(exposed, compared, {});
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^LabelDto .*no client compares it/);
});

test('schemaCoverageProblems accepts a recorded schema and rejects a record that went stale', () => {
  const exposed = new Set(['AckDto', 'LabelDto']);
  const compared = new Set(['LabelDto']);
  assert.deepEqual(schemaCoverageProblems(exposed, compared, { AckDto: 'shared ack type' }), []);
  const stale = schemaCoverageProblems(exposed, compared, { AckDto: 'x', LabelDto: 'x', GoneDto: 'x' });
  assert.equal(stale.length, 2);
  assert.ok(stale.some(p => /LabelDto.*now compares/.test(p)));
  assert.ok(stale.some(p => /GoneDto.*no exposed operation/.test(p)));
});

test('exposedSchemas reads a README entry with a sub-path as a path prefix, not as the whole resource', () => {
  // sdk/README.md lists `auth/api-keys` and says key validation itself is exposed. Unexposing the resource
  // `auth` dropped POST /api/auth/validate too, so its response schema was never required to be compared.
  // `automation` unexposes the automation-rules routes, whose segment carries a suffix.
  const spec = {
    paths: {
      '/api/auth/validate': { post: { responses: { 200: json(ref('ValidateDto')) } } },
      '/api/auth/api-keys': { post: { requestBody: json(ref('KeyBodyDto')), responses: { 201: json(ref('KeyDto')) } } },
      '/api/auth/api-keys/{id}': { get: { responses: { 200: json(ref('KeyDto')) } } },
      '/api/auth/api-keys-other': { get: { responses: { 200: json(ref('OtherDto')) } } },
      '/api/sessions/{sessionId}/automation-rules': { get: { responses: { 200: json(ref('RuleDto')) } } },
    },
    components: {
      schemas: Object.fromEntries(
        ['ValidateDto', 'KeyBodyDto', 'KeyDto', 'OtherDto', 'RuleDto'].map(name => [name, { type: 'object' }]),
      ),
    },
  };
  // OtherDto stays: a prefix ends at a path segment, so `auth/api-keys` does not cover `auth/api-keys-other`.
  const found = exposedSchemas(spec, new Set(['auth/api-keys', 'automation']));
  assert.deepEqual([...found].sort(), ['OtherDto', 'ValidateDto']);
});

test('unexposedResources reads the README paragraph as written and refuses a README it cannot read', () => {
  const names = ['docs', 'auth/api-keys', 'audit', 'settings', 'stats', 'automation', 'infra', 'plugins'];
  // The real README follows `auth/api-keys` with a remark that names the `auth` row of its table.
  const readme = `> Deliberately **not** exposed: \`docs\`, \`auth/api-keys\` (key validation itself is the \`auth\` row above), ${names
    .slice(2)
    .map(n => `\`${n}\``)
    .join(', ')}.\n> Everything else the gateway publishes is exposed.`;
  // `auth/api-keys` stays whole: the entry is a path under /api/auth, not the resource `auth`.
  assert.deepEqual([...unexposedResources(readme)], names);
  assert.throws(() => unexposedResources('no such paragraph'), /Deliberately not exposed/);
  assert.throws(
    () => unexposedResources('Deliberately **not** exposed: `docs`. Everything else the gateway publishes'),
    /only 1/,
  );
  // The real README must still parse cleanly, excluding stray prose backticks like `docs/18-sdk-design.md`,
  // and matching the exact pinned unexposed resource set validated against openapi.json.
  const openapi = JSON.parse(readFileSync(fileURLToPath(new URL('../openapi.json', import.meta.url)), 'utf8'));
  const real = unexposedResources(
    readFileSync(fileURLToPath(new URL('../sdk/README.md', import.meta.url)), 'utf8'),
    openapi,
  );
  assert.deepEqual(
    [...real].sort(),
    [
      'audit',
      'auth/api-keys',
      'auth/session',
      'automation',
      'docker',
      'infra',
      'ingress',
      'integration',
      'mcp',
      'metrics',
      'plugins',
      'settings',
      'stats',
    ],
  );
  assert.ok(!real.has('docs/18-sdk-design.md'));
  assert.ok(!real.has('auth'));
  const exposed = exposedSchemas(openapi, real);
  assert.ok(exposed.has('ValidateApiKeyResponseDto'));
  assert.ok(!exposed.has('ApiKeyCreatedResponseDto'));

  // A bogus or non-API token inside the unexposed list must fail validation against openapi.json.
  const bogusReadme =
    '> Deliberately **not** exposed, matching `docs/18-sdk-design.md` exactly:\n' +
    '> `auth/api-keys`, `auth/session`, `audit`, `settings`, `stats`, `automation`, `infra`, `plugins`, `bogus-resource`.\n' +
    '> Everything else the gateway publishes is exposed.';
  assert.throws(() => unexposedResources(bogusReadme, openapi), /bogus-resource/);
});

const gateRoot = fileURLToPath(new URL('..', import.meta.url));

/**
 * One run of the gate's CLI on a throwaway root. The gate resolves everything from its own location, so it
 * runs as a copy of itself beside a copy of the contract and of the dashboard types, with the real SDK
 * sources linked in. A hook receives the original text (the parsed contract for `contract`) and returns the
 * one to use. Every file is read with LF endings, so a hook anchors the same text on any checkout, and
 * written with `lineEnding`: '\r\n' also copies the SDK sources the gate reads, as a Windows checkout has them.
 * `sdk` maps a path under the repository (`sdk/go/types_group.go`) to such a hook for one SDK source, which
 * also makes the run copy the SDK sources instead of linking them.
 */
function runGateOnCopy({
  script = s => s,
  contract = c => c,
  dashboardTypes = s => s,
  lineEnding = '\n',
  sdk = {},
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'contract-shapes-copy-'));
  const read = (...path) => readFileSync(join(gateRoot, ...path), 'utf8').replace(/\r\n/g, '\n');
  const write = (path, text) => {
    mkdirSync(join(dir, ...path.slice(0, -1)), { recursive: true });
    writeFileSync(join(dir, ...path), text.replace(/\n/g, lineEnding));
  };
  try {
    if (lineEnding === '\n' && !Object.keys(sdk).length) {
      symlinkSync(join(gateRoot, 'sdk'), join(dir, 'sdk'));
    } else {
      const modelDir = ['sdk', 'java', 'src', 'main', 'java', 'com', 'rmyndharis', 'openwa', 'model'];
      const javaResDir = ['sdk', 'java', 'src', 'main', 'java', 'com', 'rmyndharis', 'openwa', 'resources'];
      const jsResDir = ['sdk', 'javascript', 'src', 'resources'];
      const pyResDir = ['sdk', 'python', 'openwa', 'resources'];
      const sources = [
        ['sdk', 'README.md'],
        ['sdk', 'javascript', 'src', 'types.ts'],
        ['sdk', 'javascript', 'src', 'client.ts'],
        ...readdirSync(join(gateRoot, ...jsResDir))
          .filter(f => f.endsWith('.ts'))
          .map(f => [...jsResDir, f]),
        ['sdk', 'python', 'openwa', 'types.py'],
        ['sdk', 'python', 'openwa', 'client.py'],
        ...readdirSync(join(gateRoot, ...pyResDir))
          .filter(f => f.endsWith('.py') && f !== '__init__.py')
          .map(f => [...pyResDir, f]),
        ...readdirSync(join(gateRoot, 'sdk', 'go'))
          .filter(f => f.endsWith('.go') && !f.endsWith('_test.go'))
          .map(f => ['sdk', 'go', f]),
        ['sdk', 'java', 'src', 'main', 'java', 'com', 'rmyndharis', 'openwa', 'OpenWAClient.java'],
        ...readdirSync(join(gateRoot, ...modelDir))
          .filter(f => f.endsWith('.java'))
          .map(f => [...modelDir, f]),
        ...readdirSync(join(gateRoot, ...javaResDir))
          .filter(f => f.endsWith('.java'))
          .map(f => [...javaResDir, f]),
      ];
      for (const path of sources) write(path, (sdk[path.join('/')] ?? (text => text))(read(...path)));
      for (const path of Object.keys(sdk)) {
        assert.ok(
          sources.some(s => s.join('/') === path),
          `${path} is not an SDK source the gate reads`,
        );
      }
    }
    write(['scripts', 'check-contract-shapes.mjs'], script(read('scripts', 'check-contract-shapes.mjs')));
    write(
      ['openapi.json'],
      JSON.stringify(contract(JSON.parse(read('openapi.json'))), null, lineEnding === '\n' ? 0 : 2),
    );
    write(['dashboard', 'src', 'services', 'api.ts'], dashboardTypes(read('dashboard', 'src', 'services', 'api.ts')));
    const run = spawnSync(process.execPath, [join(dir, 'scripts', 'check-contract-shapes.mjs')], { encoding: 'utf8' });
    return { status: run.status, output: run.stdout + run.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Replace text in the gate source, failing loudly when the anchor has moved. */
function editSource(source, from, to) {
  assert.ok(source.includes(from), `the gate source no longer contains ${JSON.stringify(from)}: move this anchor`);
  return source.replace(from, to);
}

/** The Go struct with the JSON name of one field changed, failing loudly when the struct or the field has moved. */
function renameWireField(source, type, from, to) {
  const start = source.indexOf(`type ${type} struct {`);
  assert.ok(start >= 0, `${type} is not in this Go source any more`);
  const end = source.indexOf('\n}', start);
  const body = source.slice(start, end);
  assert.ok(body.includes(`json:"${from}`), `${type} has no wire field ${from} any more`);
  return source.slice(0, start) + body.replace(`json:"${from}`, `json:"${to}`) + source.slice(end);
}

/** The TypeScript interface with one member renamed, failing loudly when the interface or the member has moved. */
function renameTsField(source, type, from, to) {
  const start = source.indexOf(`export interface ${type} {`);
  assert.ok(start >= 0, `${type} is not in this source any more`);
  const end = source.indexOf('\n}', start);
  const body = source.slice(start, end);
  assert.ok(new RegExp(`\\n  ${from}\\??:`).test(body), `${type} has no member ${from} any more`);
  return source.slice(0, start) + body.replace(new RegExp(`\\n  ${from}(\\??):`), `\n  ${to}$1:`) + source.slice(end);
}

/** One more exposed route, answering a payload that no client maps. */
function withBrandNewPayload(contract) {
  contract.components.schemas.BrandNewDto = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string' } },
  };
  contract.paths['/api/sessions/{sessionId}/brand-new'] = {
    get: { responses: { 200: { description: 'ok', ...json(ref('BrandNewDto')) } } },
  };
  return contract;
}

/** The gate source with BrandNew mapped for the dashboard, and the dashboard floor raised to match. */
function mapBrandNewForDashboard(source) {
  const mapped = editSource(
    source,
    "  'dashboard/src/services/api.ts': {\n    AccountRestriction: 'AccountRestrictionDto',",
    "  'dashboard/src/services/api.ts': {\n    BrandNew: 'BrandNewDto',\n    AccountRestriction: 'AccountRestrictionDto',",
  );
  const floor = /^ {2}'dashboard\/src\/services\/api\.ts': (\d+),$/m.exec(mapped);
  assert.ok(floor, 'the dashboard floor in MINIMUM_MAPPED has moved: move this anchor');
  return mapped.replace(floor[0], `  'dashboard/src/services/api.ts': ${Number(floor[1]) + 1},`);
}

test('the gate exits 0 on the repository and finds every exposed schema covered', () => {
  // Also pins the harness below: a copy that cannot run would fail the other cases for the wrong reason.
  // A pair whose target is a list (a body type that is also its response) has to reach the comparison and
  // the coverage set as the schemas it names.
  const run = runGateOnCopy();
  assert.equal(run.status, 0, run.output);
  assert.match(
    run.output,
    /schema coverage: \d+ schemas sent or returned, \d+ recorded unmapped in UNMAPPED_SCHEMAS, all covered/,
  );
});

test('inlineBodies names the exposed operations that send or return an object no schema name stands for', () => {
  const object = { type: 'object', properties: { labelId: { type: 'string' } } };
  const openapi = {
    paths: {
      '/api/sessions/{sessionId}/inline': { post: { requestBody: json(object), responses: { 201: json(ref('A')) } } },
      '/api/sessions/{sessionId}/named': { post: { requestBody: json(ref('A')), responses: { 200: json(ref('A')) } } },
      '/api/sessions/{sessionId}/listed': { get: { responses: { 200: json({ type: 'array', items: object }) } } },
      '/api/sessions/{sessionId}/wrapped': { get: { responses: { 200: json({ nullable: true, allOf: [ref('A')] }) } } },
      '/api/sessions/{sessionId}/failing': { get: { responses: { 400: json(object) } } },
      '/api/audit/inline': { post: { requestBody: json(object) } },
    },
  };
  assert.deepEqual(inlineBodies(openapi, new Set(['audit'])), [
    'POST /api/sessions/{sessionId}/inline',
    'GET /api/sessions/{sessionId}/listed',
  ]);
});

test('the gate exits 1 on a new inline body and on a recorded one that is gone', () => {
  // Renaming a field of an inline body changes the contract with no hand type to compare it against.
  const added = runGateOnCopy({
    contract: contract => {
      contract.paths['/api/sessions/{sessionId}/brand-new'] = {
        post: { requestBody: json({ type: 'object', properties: { id: { type: 'string' } } }), responses: {} },
      };
      return contract;
    },
  });
  assert.equal(added.status, 1, added.output);
  assert.match(added.output, /POST \/api\/sessions\/\{sessionId\}\/brand-new declares an inline object/);

  const named = runGateOnCopy({
    script: source =>
      editSource(
        source,
        'const INLINE_BODIES = {};',
        "const INLINE_BODIES = { 'POST /api/sessions/{sessionId}/channels/subscribe': 'now named' };",
      ),
  });
  assert.equal(named.status, 1, named.output);
  assert.match(named.output, /INLINE_BODIES lists POST \/api\/sessions\/\{sessionId\}\/channels\/subscribe.*remove it/);
});

test('the gate exits 1 and names an exposed payload that no client maps', () => {
  const run = runGateOnCopy({ contract: withBrandNewPayload });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /BrandNewDto is sent or returned by the SDKs but no client compares it/);
  assert.match(run.output, /schema coverage: .*FAILURES/);
});

test('a schema that only the dashboard compares, or only an excluded pair holds, is reported uncovered', () => {
  // The dashboard types are not a client of the SDK promise: BrandNewDto is compared there and still reported.
  const dashboardOnly = runGateOnCopy({
    contract: withBrandNewPayload,
    dashboardTypes: api => `${api}\nexport interface BrandNew {\n  id: string;\n}\n`,
    script: mapBrandNewForDashboard,
  });
  assert.match(dashboardOnly.output, /dashboard\/src\/services\/api\.ts: \d+ pairs compared, all conform/);
  assert.equal(dashboardOnly.status, 1, dashboardOnly.output);
  assert.match(dashboardOnly.output, /BrandNewDto is sent or returned by the SDKs but no client compares it/);

  // The Go client excludes its MembershipRequestActionRequest pair and the Java client compares it; with the
  // Java pair excluded too, no client compares MembershipRequestActionDto, and an excluded pair compares nothing.
  const excludedOnly = runGateOnCopy({
    script: source =>
      editSource(
        source,
        "  'sdk/java': {\n    UpdateSessionConfigRequest:",
        "  'sdk/java': {\n    MembershipRequestActionRequest: 'held back for this run',\n    UpdateSessionConfigRequest:",
      ),
  });
  assert.equal(excludedOnly.status, 1, excludedOnly.output);
  assert.match(
    excludedOnly.output,
    /MembershipRequestActionDto is sent or returned by the SDKs but no client compares it/,
  );
});

const javaModel = 'sdk/java/src/main/java/com/rmyndharis/openwa/model';

test('an excluded pair with a looser field type is still compared by field name', () => {
  // Each pair keeps a plain string (or a pointer) where the contract is stricter, so it is excluded from the
  // full comparison. Renaming one wire field in the hand type must still fail the run, naming the pair.
  const rename = (from, to) => text => editSource(text, from, to);
  const cases = [
    ['sdk/go/types_contact.go', 'ContactRecord ↔ ContactDto', 'json:"isBlocked"', 'json:"isBlockedd"', 'isBlockedd'],
    [
      'sdk/go/types_group.go',
      'GroupPictureResponse ↔ GroupPictureResponseDto',
      'URL string `json:"url"`',
      'URL string `json:"uri"`',
      'uri',
    ],
    [
      'sdk/go/types_group.go',
      'GroupSettings ↔ GroupSettingsResponseDto',
      'MemberAddMode *string `json:"memberAddMode,omitempty"`',
      'MemberAddMode *string `json:"memberAddmode,omitempty"`',
      'memberAddmode',
    ],
    [
      'sdk/go/types_status.go',
      'StatusRecord ↔ StatusDto',
      'json:"backgroundColor,omitempty"',
      'json:"backgroundColour,omitempty"',
      'backgroundColour',
    ],
    [
      `${javaModel}/GroupSettings.java`,
      'GroupSettings ↔ GroupSettingsResponseDto',
      'String memberAddMode) {',
      'String memberAddModes) {',
      'memberAddModes',
    ],
    [
      `${javaModel}/StatusRecord.java`,
      'StatusRecord ↔ StatusDto',
      '    String backgroundColor,',
      '    String backgroundColour,',
      'backgroundColour',
    ],
  ];
  for (const [path, pair, from, to, renamed] of cases) {
    const run = runGateOnCopy({ sdk: { [path]: rename(from, to) } });
    assert.equal(run.status, 1, `${path}: ${run.output}`);
    assert.ok(run.output.includes(`${pair}:`), `${path} did not fail on ${pair}: ${run.output}`);
    assert.match(run.output, new RegExp(`hand has "${renamed}"`), path);
  }
});

// The validate pair is compared in full in Go and Java but for the vocabulary of role and deniedPermissions
// (STRING_FOR_ENUM), so a mistyped field of it fails the run, the list of blocked capabilities included.
test('a mistyped field of the validate pair fails the gate in Go and Java', () => {
  const misc = 'sdk/go/types_misc.go';
  const record = `${javaModel}/AuthValidateResponse.java`;
  const listed = '"deniedPermissions": hand string, contract array<string>';
  const cases = [
    [misc, 'DeniedPermissions []string', 'DeniedPermissions string', listed],
    [misc, 'Scoped            bool ', 'Scoped            string ', '"scoped": hand string, contract boolean'],
    [record, 'List<String> deniedPermissions', 'String deniedPermissions', listed],
    [record, 'Boolean scoped,', 'String scoped,', '"scoped": hand string, contract boolean'],
  ];
  for (const [path, from, to, diff] of cases) {
    const run = runGateOnCopy({ sdk: { [path]: text => editSource(text, from, to) } });
    assert.equal(run.status, 1, `${path} with ${to}: ${run.output}`);
    assert.ok(run.output.includes('AuthValidateResponse ↔ ValidateApiKeyResponseDto:'), `${path}: ${run.output}`);
    assert.ok(run.output.includes(diff), `${path} did not fail on ${diff}: ${run.output}`);
  }
});

test('the gate refuses a mapping whose size differs from its floor', () => {
  // The floor is what makes a rewrite that drops pairs fail. Left one below its mapping, it let one Java pair go
  // with nothing failing: AccountRestriction stays compared by the other clients, so coverage stays green too.
  const dropped = runGateOnCopy({
    script: source =>
      editSource(
        source,
        "const JAVA_MAPPING = {\n  AccountRestriction: 'AccountRestrictionDto',\n",
        'const JAVA_MAPPING = {\n',
      ),
  });
  assert.equal(dropped.status, 1, dropped.output);
  assert.match(dropped.output, /only \d+ mapped pairs for sdk\/java \(model\/\*\.java\) \(floor \d+\)/);

  // A floor left below a grown mapping is the same hole, opened by a pair added without raising it.
  const stale = runGateOnCopy({
    script: source => {
      const floor = /^ {2}'sdk\/java': (\d+),$/m.exec(source);
      assert.ok(floor, 'the Java floor in MINIMUM_MAPPED has moved: move this anchor');
      return source.replace(floor[0], `  'sdk/java': ${Number(floor[1]) - 1},`);
    },
  });
  assert.equal(stale.status, 1, stale.output);
  assert.match(
    stale.output,
    /\d+ mapped pairs for sdk\/java \(model\/\*\.java\), above its floor of \d+: raise the floor/,
  );
});

// A pair excluded for a field type that is deliberately loose still has its field names compared: a renamed field in
// it fails the run, which listing the whole pair as excluded let through.
for (const [what, run] of [
  [
    'a Go create webhook request',
    () =>
      runGateOnCopy({
        sdk: { 'sdk/go/types_webhook.go': s => renameWireField(s, 'CreateWebhookRequest', 'url', 'uri') },
      }),
  ],
  [
    'a Go update webhook request',
    () =>
      runGateOnCopy({
        sdk: { 'sdk/go/types_webhook.go': s => renameWireField(s, 'UpdateWebhookRequest', 'url', 'uri') },
      }),
  ],
  [
    'a Go webhook response',
    () =>
      runGateOnCopy({ sdk: { 'sdk/go/types_webhook.go': s => renameWireField(s, 'WebhookResponse', 'url', 'uri') } }),
  ],
  [
    'a Go membership request action request',
    () =>
      runGateOnCopy({
        sdk: {
          'sdk/go/types_group.go': s => renameWireField(s, 'MembershipRequestActionRequest', 'participants', 'members'),
        },
      }),
  ],
  ['a dashboard webhook', () => runGateOnCopy({ dashboardTypes: api => renameTsField(api, 'Webhook', 'url', 'uri') })],
  [
    'a dashboard session',
    () => runGateOnCopy({ dashboardTypes: api => renameTsField(api, 'Session', 'name', 'title') }),
  ],
]) {
  test(`a renamed field of ${what} fails the gate`, () => {
    const result = run();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /(uri|members|title)/);
  });
}

test('the gate refuses a NAMES_ONLY entry whose pair is not excluded', () => {
  // An entry left behind after a pair is retyped and un-excluded would keep the weaker name-only comparison.
  const run = runGateOnCopy({
    script: source =>
      editSource(source, "  'sdk/java': ['GroupSettings',", "  'sdk/java': ['ContactRecord', 'GroupSettings',"),
  });
  assert.equal(run.status, 1, run.output);
  assert.match(run.output, /ContactRecord is in NAMES_ONLY but not in EXCLUDED/);
});

test('the gate and its CLI cases give the same verdicts on a CRLF checkout', () => {
  // A Windows checkout holds every file with CRLF endings: the parsers, the README reading and the anchors of
  // these cases must not depend on them. The existing case above covers the parsers on strings only.
  const clean = runGateOnCopy({ lineEnding: '\r\n' });
  assert.equal(clean.status, 0, clean.output);
  assert.match(clean.output, /schema coverage: .*all covered/);

  const dashboardOnly = runGateOnCopy({
    lineEnding: '\r\n',
    contract: withBrandNewPayload,
    dashboardTypes: api => `${api}\nexport interface BrandNew {\n  id: string;\n}\n`,
    script: mapBrandNewForDashboard,
  });
  assert.equal(dashboardOnly.status, 1, dashboardOnly.output);
  assert.match(dashboardOnly.output, /BrandNewDto is sent or returned by the SDKs but no client compares it/);
});

test('enum comparison preserves number, string and boolean wire kinds in every client parser', () => {
  const sample = {
    typescript: (a, b) => parseHandTypes(`export interface Sample {\n  value: '${a}' | '${b}';\n}\n`).Sample,
    python: (a, b) => parsePythonTypes(`class Sample(TypedDict):\n    value: Literal["${a}", "${b}"]\n`).Sample,
    go: (a, b) =>
      parseGoTypes([
        `type Kind string\nconst (\n One Kind = "${a}"\n Two Kind = "${b}"\n)\ntype Sample struct {\n Value Kind \x60json:"value"\x60\n}\n`,
      ]).Sample,
    java: (a, b) =>
      parseJavaTypes([
        `public enum Kind {\n @SerializedName("${a}") ONE,\n @SerializedName("${b}") TWO\n}\npublic record Sample(Kind value) {}\n`,
      ]).Sample,
  };
  for (const [language, parse] of Object.entries(sample)) {
    for (const values of [
      [0, 1],
      [false, true],
    ]) {
      const hand = parse(...values.map(String));
      const dto = members => ({
        type: 'object',
        required: ['value'],
        properties: { value: { type: typeof members[0], enum: members } },
      });
      assert.deepEqual(comparePair('Sample', hand, 'Dto', dto(values.map(String)), {}, language !== 'java'), []);
      assert.ok(comparePair('Sample', hand, 'Dto', dto(values), {}, language !== 'java').length > 0, language);
      const arrayHand = {
        value: {
          ...hand.value,
          token: `array<${language === 'typescript' ? handToken(hand.value.token, {}) : hand.value.token}>`,
        },
      };
      const arrayDto = {
        type: 'object',
        required: ['value'],
        properties: { value: { type: 'array', items: { type: typeof values[0], enum: values } } },
      };
      assert.ok(
        comparePair('Sample', arrayHand, 'Dto', arrayDto, {}, language !== 'java').length > 0,
        `${language} array`,
      );
    }
  }
});

test('nullable enum comparisons retain kind and Java numeric loosening accepts only numeric members', () => {
  const dto = value => ({ type: 'object', required: ['value'], properties: { value } });
  const numeric = dto({ type: 'number', enum: [0, 1, null], nullable: true });
  const strings = dto({ type: 'string', enum: ['0', '1', null], nullable: true });
  const hand = { value: { optional: false, token: "'0' | '1' | null" } };
  assert.deepEqual(comparePair('Sample', hand, 'Dto', strings, {}), []);
  assert.ok(comparePair('Sample', hand, 'Dto', numeric, {}).length > 0);
  const java = parseJavaTypes(['public record Sample(Integer value) {}']).Sample;
  assert.deepEqual(comparePair('Sample', java, 'Dto', numeric, {}, false), []);
  assert.ok(comparePair('Sample', java, 'Dto', strings, {}, false).length > 0);
});

test('TypeScript double-quoted numeric strings remain strings and JSON enum punctuation preserves later fields', () => {
  const numeric = { type: 'object', required: ['value'], properties: { value: { type: 'number', enum: [0, 1] } } };
  const hand = parseHandTypes('export interface Sample {\n  value: "0" | "1";\n}\n').Sample;
  assert.ok(comparePair('Sample', hand, 'Dto', numeric, {}).length > 0);
  const value = 'a),<"b';
  const schema = {
    type: 'object',
    required: ['value', 'tail'],
    properties: { value: { type: 'string', enum: [value] }, tail: { type: 'boolean' } },
  };
  const fields = parseObjectToken(schemaToken(schema, {}));
  assert.deepEqual(Object.keys(fields), ['tail', 'value']);
  assert.equal(fields.tail.token, 'boolean');
});

test('the CLI refuses numeric status fonts declared as strings in every typed SDK', () => {
  const edit = (s, a, b) => {
    assert.ok(s.includes(a));
    return s.replace(a, b);
  };
  const cases = [
    [
      'sdk/javascript/src/types.ts',
      s =>
        edit(
          s,
          'export type StatusFont = 0 | 1 | 2 | 6 | 7 | 8 | 9 | 10;',
          "export type StatusFont = '0' | '1' | '2' | '6' | '7' | '8' | '9' | '10';",
        ),
    ],
    [
      'sdk/python/openwa/types.py',
      s =>
        edit(
          s,
          'StatusFont = Literal[0, 1, 2, 6, 7, 8, 9, 10]',
          'StatusFont = Literal["0", "1", "2", "6", "7", "8", "9", "10"]',
        ),
    ],
    [
      'sdk/go/types_status.go',
      s =>
        edit(s, 'type StatusFont int', 'type StatusFont string').replace(
          /(StatusFont\s*=\s*)(\d+)(\s*(?:\/\/[^\n]*)?\n)/g,
          '$1"$2"$3',
        ),
    ],
    [
      `${javaModel}/SendTextStatusRequest.java`,
      () => `package com.rmyndharis.openwa.model;
import java.util.List;
import com.google.gson.annotations.SerializedName;
public record SendTextStatusRequest(String text, List<String> recipients, String backgroundColor, FixtureFont font) {
  public enum FixtureFont {
    @SerializedName("0") F0, @SerializedName("1") F1, @SerializedName("2") F2,
    @SerializedName("6") F6, @SerializedName("7") F7, @SerializedName("8") F8,
    @SerializedName("9") F9, @SerializedName("10") F10
  }
}
`,
    ],
  ];
  for (const [path, mutate] of cases) {
    const result = runGateOnCopy({ sdk: { [path]: mutate } });
    assert.equal(result.status, 1, `${path}: ${result.output}`);
    assert.match(result.output, /SendTextStatusRequest/);
    assert.match(result.output, /font/);
  }
});

for (const [name, value] of [
  ['empty', { type: 'number', enum: [] }],
  ['null-only', { type: 'number', enum: [null], nullable: true }],
]) {
  test(`Java numeric relaxation refuses a ${name} enum`, () => {
    const java = parseJavaTypes(['public record Sample(Integer value) {}']).Sample;
    const schema = { type: 'object', required: ['value'], properties: { value } };
    assert.ok(comparePair('Sample', java, 'Dto', schema, {}, false).length > 0);
    const numeric = { ...schema, properties: { value: { type: 'number', enum: [0, 1] } } };
    assert.deepEqual(comparePair('Sample', java, 'Dto', numeric, {}, false), []);
  });
}

test('resolves TypeScript export type aliases and typeof-const unions in handToken and comparePair', () => {
  const jsSrc = readFileSync(join(gateRoot, 'sdk/javascript/src/types.ts'), 'utf8');
  const jsTypes = parseHandTypes(jsSrc);
  assert.equal(handToken(jsTypes.GroupInfo.owner.token, jsTypes), 'string');
  const fakeDriftedWebhook = {
    url: { optional: false, token: jsTypes.CreateWebhookRequest.url.token },
    events: { optional: true, token: 'WebhookEvent[];' },
  };
  const fakeSchema = {
    type: 'object',
    required: ['url'],
    properties: {
      url: { type: 'string' },
      events: { type: 'array', items: { type: 'string', enum: ['only.one.event'] } },
    },
  };
  const diffs = comparePair('CreateWebhookRequest', fakeDriftedWebhook, 'CreateWebhookDto', fakeSchema, {
    CreateWebhookDto: fakeSchema,
  });
  assert.ok(
    diffs.length > 0,
    'comparePair should gate TypeScript fields typed via export type aliases (WebhookEvent[])',
  );

  const constTupleTypes = parseHandTypes(
    "export const KINDS = ['a', 'b'] as const;\nexport type Kind = (typeof KINDS)[number];\nexport interface Item {\n  kind: Kind;\n}\n",
  );
  assert.deepEqual(
    comparePair(
      'Item',
      constTupleTypes.Item,
      'ItemDto',
      { type: 'object', required: ['kind'], properties: { kind: { type: 'string', enum: ['a', 'b'] } } },
      {},
    ),
    [],
  );
});

test('parsePythonTypes parses functional TypedDicts with comment lines, comma-bearing Literal types, and functional base classes', () => {
  const pySrc = readFileSync(join(gateRoot, 'sdk/python/openwa/types.py'), 'utf8');
  const pyTypes = parsePythonTypes(pySrc);
  assert.ok(pyTypes.ListMessagesQuery, 'ListMessagesQuery should be parsed by parsePythonTypes');
  assert.equal(pyTypes.ListMessagesQuery.direction.token, 'enum(["incoming","outgoing"])');
  assert.equal(pyTypes.ListMessagesQuery.orderBy.token, 'enum(["createdAt","timestamp"])');
  assert.ok(
    pyTypes.SearchQueryParams?.match,
    'SearchQueryParams.match (Literal["word", "contains"]) should not be dropped by parsePythonTypes',
  );
  assert.equal(pyTypes.SearchQueryParams.match.token, 'enum(["contains","word"])');
  assert.ok(
    pyTypes.SearchHit,
    'SearchHit (subclass of functional TypedDict _SearchHitRequired) should be parsed by parsePythonTypes',
  );
});

test('parsePythonTypes classifies bare list as unknown and types ChatHistoryMessage.mentionedIds and MessageContact.labels as array<string>', () => {
  const pySrc = readFileSync(join(gateRoot, 'sdk/python/openwa/types.py'), 'utf8');
  const pyTypes = parsePythonTypes(pySrc);
  assert.equal(pyTypes.ChatHistoryMessage.mentionedIds.token, 'array<string>');
  assert.equal(pyTypes.MessageContact.labels.token, 'array<string>');

  const bareListTypes = parsePythonTypes('class Sample(TypedDict):\n    items: list\n');
  assert.equal(bareListTypes.Sample.items.token, 'unknown');
  const diffs = comparePair(
    'Sample',
    bareListTypes.Sample,
    'SampleDto',
    { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { type: 'string' } } } },
    {},
  );
  assert.deepEqual(diffs, ['"items": hand unknown, contract array<string>']);
});

test('comparePair recursively gates inline nested object fields on TypeScript interfaces', () => {
  const openapi = JSON.parse(readFileSync(join(gateRoot, 'openapi.json'), 'utf8'));
  const allSchemas = openapi.components.schemas;
  const dashSrc = readFileSync(join(gateRoot, 'dashboard/src/services/api.ts'), 'utf8');
  const dashTypes = parseHandTypes(dashSrc);
  const bulkDiffs = comparePair(
    'BulkMessageItem',
    dashTypes.BulkMessageItem,
    'BulkMessageItemDto',
    allSchemas.BulkMessageItemDto,
    allSchemas,
  );
  const historyDiffs = comparePair(
    'EngineHistoryMessage',
    dashTypes.EngineHistoryMessage,
    'ChatHistoryMessageDto',
    allSchemas.ChatHistoryMessageDto,
    allSchemas,
  );
  assert.match(dashTypes.BulkMessageItem.content.token, /\bmentions\?:/);
  assert.doesNotMatch(dashTypes.EngineHistoryMessage.media.token, /\barchived\?:/);
  assert.deepEqual(bulkDiffs, []);
  assert.deepEqual(historyDiffs, []);

  const driftedInline = parseHandTypes('export interface Item {\n  nested: { extra?: boolean; id: string };\n}\n');
  const inlineDiffs = comparePair(
    'Item',
    driftedInline.Item,
    'ItemDto',
    {
      type: 'object',
      required: ['nested'],
      properties: {
        nested: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
      },
    },
    {},
  );
  assert.ok(inlineDiffs.some(d => d.includes('nested.hand has "extra"')));
});

test('per-operation type binding gate catches swapped request or response schemas across all typed SDKs', () => {
  const javaMsg = 'sdk/java/src/main/java/com/rmyndharis/openwa/resources/MessagesResource.java';

  // JS: sendText returning AlbumResponse instead of MessageResponse fails
  const jsWrongRes = runGateOnCopy({
    sdk: {
      'sdk/javascript/src/resources/messages.ts': src =>
        editSource(
          src,
          '  sendText(sessionId: string, body: SendTextRequest, idempotencyKey?: string): Promise<MessageResponse> {\n' +
            '    return this.client.request<MessageResponse>({',
          '  sendText(sessionId: string, body: SendTextRequest, idempotencyKey?: string): Promise<AlbumResponse> {\n' +
            '    return this.client.request<AlbumResponse>({',
        ),
    },
  });
  assert.equal(jsWrongRes.status, 1, jsWrongRes.output);
  assert.match(jsWrongRes.output, /POST \/api\/sessions\/\*\/messages\/send-text/);
  assert.match(jsWrongRes.output, /AlbumResponse/);

  // JS: sendText taking SendPollRequest instead of SendTextRequest fails
  const jsWrongReq = runGateOnCopy({
    sdk: {
      'sdk/javascript/src/resources/messages.ts': src =>
        editSource(
          src,
          'sendText(sessionId: string, body: SendTextRequest, idempotencyKey?: string)',
          'sendText(sessionId: string, body: SendPollRequest, idempotencyKey?: string)',
        ),
    },
  });
  assert.equal(jsWrongReq.status, 1, jsWrongReq.output);
  assert.match(jsWrongReq.output, /POST \/api\/sessions\/\*\/messages\/send-text/);
  assert.match(jsWrongReq.output, /SendPollRequest/);

  // JS: ack operation returning an unrelated mapped type (AlbumResponse) fails
  const jsWrongAck = runGateOnCopy({
    sdk: {
      'sdk/javascript/src/resources/messages.ts': src =>
        editSource(
          src,
          '  react(sessionId: string, body: ReactMessageRequest): Promise<SuccessResult> {\n' +
            '    return this.client.request<SuccessResult>({',
          '  react(sessionId: string, body: ReactMessageRequest): Promise<AlbumResponse> {\n' +
            '    return this.client.request<AlbumResponse>({',
        ),
    },
  });
  assert.equal(jsWrongAck.status, 1, jsWrongAck.output);
  assert.match(jsWrongAck.output, /POST \/api\/sessions\/\*\/messages\/react/);
  assert.match(jsWrongAck.output, /AlbumResponse/);

  // Python: send_text returning AlbumResponse fails
  const pyWrongRes = runGateOnCopy({
    sdk: {
      'sdk/python/openwa/resources/messages.py': src =>
        editSource(
          src,
          'def send_text(self, session_id: str, body: SendTextRequest, *, idempotency_key: str | None = None) -> MessageResponse:',
          'def send_text(self, session_id: str, body: SendTextRequest, *, idempotency_key: str | None = None) -> AlbumResponse:',
        ),
    },
  });
  assert.equal(pyWrongRes.status, 1, pyWrongRes.output);
  assert.match(pyWrongRes.output, /POST \/api\/sessions\/\*\/messages\/send-text/);
  assert.match(pyWrongRes.output, /AlbumResponse/);

  // Go: SendAlbum decoding into MessageResponse instead of AlbumResponse fails
  const goWrongRes = runGateOnCopy({
    sdk: {
      'sdk/go/messages.go': src =>
        editSource(
          src,
          'func (s *MessagesService) SendAlbum(ctx context.Context, sessionID string, body SendAlbumRequest) (*AlbumResponse, error) {\n\tvar out AlbumResponse',
          'func (s *MessagesService) SendAlbum(ctx context.Context, sessionID string, body SendAlbumRequest) (*MessageResponse, error) {\n\tvar out MessageResponse',
        ),
    },
  });
  assert.equal(goWrongRes.status, 1, goWrongRes.output);
  assert.match(goWrongRes.output, /POST \/api\/sessions\/\*\/messages\/send-album/);
  assert.match(goWrongRes.output, /MessageResponse/);

  // Go: SendText taking SendPollRequest instead of SendTextRequest fails
  const goWrongReq = runGateOnCopy({
    sdk: {
      'sdk/go/messages.go': src =>
        editSource(
          src,
          'func (s *MessagesService) SendText(ctx context.Context, sessionID string, body SendTextRequest)',
          'func (s *MessagesService) SendText(ctx context.Context, sessionID string, body SendPollRequest)',
        ),
    },
  });
  assert.equal(goWrongReq.status, 1, goWrongReq.output);
  assert.match(goWrongReq.output, /POST \/api\/sessions\/\*\/messages\/send-text/);
  assert.match(goWrongReq.output, /SendPollRequest/);

  // Java: sendText decoding AlbumResponse.class instead of MessageResponse.class fails
  const javaWrongRes = runGateOnCopy({
    sdk: {
      [javaMsg]: src =>
        editSource(
          src,
          '            "/api/sessions/" + encodeSegment(sessionId) + "/messages/send-text",\n' +
            '            null,\n' +
            '            body,\n' +
            '            MessageResponse.class,',
          '            "/api/sessions/" + encodeSegment(sessionId) + "/messages/send-text",\n' +
            '            null,\n' +
            '            body,\n' +
            '            AlbumResponse.class,',
        ),
    },
  });
  assert.equal(javaWrongRes.status, 1, javaWrongRes.output);
  assert.match(javaWrongRes.output, /POST \/api\/sessions\/\*\/messages\/send-text/);
  assert.match(javaWrongRes.output, /AlbumResponse/);

  // Java: SessionsResource.start builds its path in a local String variable and must still be extracted and validated
  const javaSessions = 'sdk/java/src/main/java/com/rmyndharis/openwa/resources/SessionsResource.java';
  const javaStartWrongRes = runGateOnCopy({
    sdk: {
      [javaSessions]: src =>
        editSource(
          src,
          '        if (relink == null) {\n' +
            '            return client.request(HttpMethod.POST, path, null, null, SessionResponse.class);\n' +
            '        }',
          '        if (relink == null) {\n' +
            '            return client.request(HttpMethod.POST, path, null, null, AlbumResponse.class);\n' +
            '        }',
        ),
    },
  });
  assert.equal(javaStartWrongRes.status, 1, javaStartWrongRes.output);
  assert.match(javaStartWrongRes.output, /POST \/api\/sessions\/\*\/start/);
  assert.match(javaStartWrongRes.output, /AlbumResponse/);
});
