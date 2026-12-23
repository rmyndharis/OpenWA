import 'reflect-metadata';
import { RequestMethod } from '@nestjs/common';
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';

export type Schema = Record<string, unknown>;
type JsonBody = { schema: Schema; example?: unknown; examples?: Record<string, { value: unknown }> };
type Contract = {
  paths: Record<string, Record<string, { requestBody?: { content?: Record<string, JsonBody> } }>>;
  components: { schemas: Record<string, Schema> };
};

const SRC = join(__dirname, '..', '..', 'src');
export const contract = JSON.parse(readFileSync(join(SRC, '..', 'openapi.json'), 'utf8')) as Contract;

export const deref = (node: Schema | undefined): Schema | undefined => {
  let current = node;
  for (let depth = 0; current && '$ref' in current && depth < 8; depth++) {
    current = contract.components.schemas[String(current.$ref).split('/').pop() as string];
  }
  return current;
};

const controllerFiles = (dir: string, found: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) controllerFiles(full, found);
    else if (entry.endsWith('.controller.ts')) found.push(full);
  }
  return found;
};

/** The contract's path templates that a concrete route path (`:id` segments) can stand for. */
const templatesFor = (concrete: string): string[] =>
  Object.keys(contract.paths).filter(template =>
    new RegExp('^' + template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{[^}]+\}/g, '[^/]+') + '$').test(concrete),
  );

/** A class (a DTO is one), as far as the checks need it. */
export type Dto = { name: string; prototype: object };

/** Every route that binds its body to a DTO, and what the contract publishes as the JSON body of that route. */
export function requestBodies(): { route: string; dto: Dto; json: JsonBody | undefined }[] {
  const bodies: { route: string; dto: Dto; json: JsonBody | undefined }[] = [];
  for (const file of controllerFiles(SRC)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const controllers = require(file) as Record<string, unknown>;
    for (const controller of Object.values(controllers)) {
      if (typeof controller !== 'function') continue;
      const base = Reflect.getMetadata('path', controller) as string | string[] | undefined;
      if (base === undefined) continue;
      const proto = (controller as { prototype: Record<string, unknown> }).prototype;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (typeof handler !== 'function') continue;
        const method = Reflect.getMetadata('method', handler) as RequestMethod | undefined;
        const path = Reflect.getMetadata('path', handler) as string | string[] | undefined;
        if (method === undefined || path === undefined) continue;
        const args = (Reflect.getMetadata('__routeArguments__', controller, name) ?? {}) as Record<
          string,
          { index: number }
        >;
        const types = (Reflect.getMetadata('design:paramtypes', proto, name) ?? []) as Array<Dto | undefined>;
        for (const [key, arg] of Object.entries(args)) {
          if (Number(key.split(':')[0]) !== 3) continue; // Nest's route argument kind BODY
          const dto = types[arg.index];
          if (!dto || ['String', 'Number', 'Boolean', 'Object', 'Array'].includes(dto.name)) continue;
          const route = ('/api/' + [[base].flat()[0], [path].flat()[0]].filter(s => s && s !== '/').join('/')).replace(
            /\/+/g,
            '/',
          );
          const operation = templatesFor(route.replace(/:[A-Za-z]+/g, 'x'))
            .map(template => contract.paths[template][RequestMethod[method].toLowerCase()])
            .find(Boolean);
          bodies.push({
            route: `${RequestMethod[method]} ${route}`,
            dto,
            json: operation?.requestBody?.content?.['application/json'],
          });
        }
      }
    }
  }
  return bodies;
}
