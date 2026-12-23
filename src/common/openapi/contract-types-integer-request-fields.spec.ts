import { BadRequestException, ValidationPipe } from '@nestjs/common';
import { getMetadataStorage } from 'class-validator';
import { contract, deref, Dto, requestBodies, Schema } from '../../../test/helpers/request-bodies';
import { GLOBAL_VALIDATION_OPTIONS } from '../../config/app-validation';
import { SaveConfigDto } from '../../modules/infra/dto/save-config.dto';
import { UpdateSessionConfigDto } from '../../modules/session/dto/session-config.dto';

/**
 * A body field the gateway validates with @IsInt answers a fraction with a 400, so the contract has to type it
 * `integer`: `number` lets a generated client or a schema-checking proxy send a value the route refuses. The check
 * reads the controllers (the DTO each route binds its body to, and the section DTOs that body nests), the
 * class-validator metadata and the committed openapi.json, so a new integer field published as `number` fails here.
 * A field the service refuses by hand, with no validator, is invisible to it: give that field an @IsInt.
 */

/** The integer fields met under the request bodies, and those among them the contract types `number`. */
type Scan = { checked: string[]; offenders: string[] };

/** The fields of a DTO, and of the DTOs it nests (the pipe validates those too), that demand an integer. */
function scanDto(dto: Dto, schema: Schema | undefined, label: string, scan: Scan): void {
  const validators = getMetadataStorage().getTargetValidationMetadatas(dto as never, undefined as never, false, false);
  for (const [field, property] of Object.entries((deref(schema)?.properties ?? {}) as Record<string, Schema>)) {
    const node = deref(property);
    if (validators.some(v => v.propertyName === field && v.name === 'isInt' && !v.each)) {
      scan.checked.push(`${label}.${field}`);
      // A list of integers admits integers only, whatever its type word says.
      const members = node?.enum as unknown[] | undefined;
      const integerList = Array.isArray(members) && members.length > 0 && members.every(Number.isInteger);
      if (!integerList && node?.type === 'number') scan.offenders.push(`${label}.${field}`);
    }
    // An object-typed section is followed, an array of DTOs is not: none holds an @IsInt field today, and @Type is
    // the way to reach one that does.
    const nested: unknown = Reflect.getMetadata('design:type', dto.prototype, field);
    if (typeof nested === 'function' && node?.properties) scanDto(nested, property, `${label}.${field}`, scan);
  }
}

/** Every body field of a route whose DTO demands an integer, and which of them the contract types `number`. */
function scanRequestBodies(): Scan {
  const scan: Scan = { checked: [], offenders: [] };
  for (const { route, dto, json } of requestBodies()) scanDto(dto, json?.schema, `${route} ${dto.name}`, scan);
  return { checked: [...new Set(scan.checked)].sort(), offenders: [...new Set(scan.offenders)].sort() };
}

describe('openapi.json types an integer-only request field as an integer', () => {
  it('has no body field validated by @IsInt that the contract types as number', () => {
    expect(scanRequestBodies().offenders).toEqual([]);
  });

  // The walk has to go into a section DTO: stopping at the top level of a body would pass without reading this field.
  it('reads the integer fields of a section the body nests', () => {
    expect(scanRequestBodies().checked).toContain('PUT /api/infra/config SaveConfigDto.database.poolSize');
  });

  it('refuses a fractional reconnectBaseDelay, and the contract says integer', async () => {
    const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_OPTIONS, disableErrorMessages: false });
    await expect(
      pipe.transform({ reconnectBaseDelay: 1500.5 }, { type: 'body', metatype: UpdateSessionConfigDto }),
    ).rejects.toBeInstanceOf(BadRequestException);
    const properties = deref(contract.components.schemas.UpdateSessionConfigDto)?.properties as Record<string, Schema>;
    expect(deref(properties.reconnectBaseDelay)?.type).toBe('integer');
  });

  it('refuses a fractional or negative database.poolSize, and the contract says an integer from 0', async () => {
    const pipe = new ValidationPipe({ ...GLOBAL_VALIDATION_OPTIONS, disableErrorMessages: false });
    for (const poolSize of [10.5, -1]) {
      await expect(
        pipe.transform({ database: { poolSize } }, { type: 'body', metatype: SaveConfigDto }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    const sent = deref(contract.components.schemas.DatabaseConfigDto)?.properties as Record<string, Schema>;
    expect(deref(sent.poolSize)).toMatchObject({ type: 'integer', minimum: 0 });
    // The value the form reads back and posts again is typed alike.
    const read = deref(contract.components.schemas.InfraConfigDatabaseDto)?.properties as Record<string, Schema>;
    expect(deref(read.poolSize)?.type).toBe('integer');
  });
});
