import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { deref, requestBodies, Schema } from '../../../test/helpers/request-bodies';
import { GLOBAL_VALIDATION_OPTIONS } from '../../config/app-validation';

/**
 * Swagger UI's "Try it out" fills in a request body before the reader types anything: the example the operation
 * states, else one built from the schema that holds EVERY property, the optional ones included. A property with no
 * example arrives as the word "string", so `POST /sessions` offered `proxyUrl: "string"` and answered the first
 * request of a new user with a 400. The property's own `example` settles a body whose fields can all be sent
 * together; where one of them has to stay out, only a body stated with `@ApiBody({ examples })` can leave it out.
 */
const sample = (node: Schema | undefined): unknown => {
  const schema = deref(node) ?? {};
  if ('example' in schema) return schema.example;
  if ('default' in schema) return schema.default;
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const branches = (schema.oneOf ?? schema.anyOf ?? schema.allOf) as Schema[] | undefined;
  if (branches) return sample(branches[0]);
  if (schema.type === 'array') return schema.items ? [sample(schema.items as Schema)] : [];
  if (schema.properties) {
    const fields = Object.entries(schema.properties as Record<string, Schema>).filter(([, field]) => !field.deprecated);
    return Object.fromEntries(fields.map(([name, field]) => [name, sample(field)]));
  }
  return { string: 'string', integer: 0, number: 0, boolean: true }[String(schema.type)] ?? {};
};

const offered = requestBodies().flatMap(({ route, dto, json }) => {
  if (!json) return [];
  const stated = json.examples ? Object.values(json.examples).map(({ value }) => value) : [];
  return (stated.length > 0 ? stated : [sample(json.schema)]).map(body => ({ route, dto, body }));
});

/** Whether a media object names both sources: base64 wins, so the url beside it is never fetched. */
const namesBothSources = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  (('url' in value && 'base64' in value) || Object.values(value).some(namesBothSources));

describe('every request body Swagger UI fills in', () => {
  it('is found for the routes that bind a DTO', () => {
    expect(new Set(offered.map(({ route }) => route)).size).toBeGreaterThan(80);
  });

  it('passes the validation of its own route', async () => {
    const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_OPTIONS, disableErrorMessages: false });
    const refused: string[] = [];
    for (const { route, dto, body } of offered) {
      await pipe.transform(body, { type: 'body', metatype: dto as never }).catch((error: BadRequestException) => {
        refused.push(`${route}: ${JSON.stringify((error.getResponse() as { message: unknown }).message)}`);
      });
    }
    expect(refused).toEqual([]);
  });

  it('holds real values, not the placeholder of a property without an example', () => {
    const placeholders = offered.filter(({ body }) => JSON.stringify(body).includes('"string"'));
    expect(placeholders.map(({ route, body }) => `${route}: ${JSON.stringify(body)}`)).toEqual([]);
  });

  // Built from the schema, such a body holds every field: sending it as it stands rewrites the whole record.
  it('is stated for an update that takes several fields and requires none', () => {
    const built = requestBodies().filter(({ route, json }) => {
      const schema = deref(json?.schema) ?? {};
      const fields = Object.keys(schema.properties ?? {}).length;
      return /^(PUT|PATCH) /.test(route) && !json?.examples && fields > 1 && !(schema.required as unknown[])?.length;
    });
    expect(built.map(({ route }) => route)).toEqual([]);
  });

  it('names one media source, never a url beside a base64', () => {
    expect(offered.filter(({ body }) => namesBothSources(body)).map(({ route }) => route)).toEqual([]);
  });
});
