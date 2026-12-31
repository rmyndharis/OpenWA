import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsString, Matches, MaxLength } from 'class-validator';
import { ToStrictString } from '../../../common/utils/strict-boolean';

export class CreateCollectionDto {
  @ApiProperty({ maxLength: 30, example: 'Summer' })
  @ToStrictString()
  @IsString()
  @MaxLength(30)
  @Matches(/\S/)
  name!: string;

  @ApiProperty({ type: [String], minItems: 1, maxItems: 500, uniqueItems: true })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ArrayUnique()
  @IsString({ each: true })
  @Matches(/^[A-Za-z0-9_-]{1,255}$/, { each: true })
  productIds!: string[];
}

export class CatalogCollectionDto {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;
}
