import { ApiProperty, ApiPropertyOptional, IntersectionType, OmitType, PartialType, PickType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBase64,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { ToStrictArray, ToStrictNumber, ToStrictString } from '../../../common/utils/strict-boolean';

export const CATALOG_IMAGE_MAX_BYTES = 1024 * 1024;
export const CATALOG_IMAGE_MAX_BASE64 = Math.ceil(CATALOG_IMAGE_MAX_BYTES / 3) * 4;

export class CreateProductDto {
  @ApiProperty({ example: 'Ceramic mug', maxLength: 150 })
  @ToStrictString()
  @IsString()
  @Matches(/\S/)
  @MaxLength(150)
  name!: string;

  @ApiPropertyOptional({ maxLength: 1000, example: 'Handmade ceramic mug' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(1000)
  description?: string;

  @ApiProperty({ description: 'Price in currency units (not cents).', example: 120, minimum: 0, maximum: 99999999 })
  @ToStrictNumber()
  @IsNumber({ maxDecimalPlaces: 3 })
  @Min(0)
  @Max(99999999)
  price!: number;

  @ApiProperty({ example: 'MAD', pattern: '^[A-Z]{3}$' })
  @ToStrictString()
  @IsString()
  @Matches(/^[A-Z]{3}$/)
  currency!: string;

  @ApiPropertyOptional({ description: 'Merchant product code / SKU.', maxLength: 100, example: 'MUG-01' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(100)
  retailerId?: string;

  @ApiPropertyOptional({
    description: 'HTTPS product website (link only, never downloaded).',
    maxLength: 2048,
    example: 'https://example.com/mug',
  })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @MaxLength(2048)
  @IsUrl({ protocols: ['https'], require_protocol: true, require_valid_protocol: true, disallow_auth: true })
  url?: string;

  @ApiPropertyOptional({ description: 'ISO two-letter country of origin, when applicable.', example: 'MA' })
  @IsOptional()
  @ToStrictString()
  @IsString()
  @Matches(/^[A-Z]{2}$/)
  originCountryCode?: string;

  @ApiProperty({
    description: 'One to three raw base64 JPEG/PNG files, max 1 MiB decoded each; no URLs or data URI prefixes.',
    type: [String],
    minItems: 1,
    maxItems: 3,
    example: ['iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l3kAAAAASUVORK5CYII='],
  })
  @ToStrictArray()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsString({ each: true })
  @IsBase64({}, { each: true })
  @MaxLength(CATALOG_IMAGE_MAX_BASE64, { each: true })
  imagesBase64!: string[];
}

/** Omit imagesBase64 to keep every existing photo. If supplied, validate the full replacement set. */
export class UpdateProductDto extends IntersectionType(
  OmitType(CreateProductDto, ['originCountryCode', 'imagesBase64'] as const),
  PartialType(PickType(CreateProductDto, ['imagesBase64'] as const), { skipNullProperties: false }),
) {}
