import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsEnum,
  IsNumberString,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { BillerProtocol, CatalogStatus } from '../../../../generated/prisma';

export class ServiceInputFieldDto {
  @ApiProperty({ example: 'meterNumber' })
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  fieldName!: string;

  @ApiProperty({ example: 'string' })
  @IsString()
  @MinLength(1)
  @MaxLength(40)
  fieldType!: string;

  @ApiProperty({ example: true })
  @IsBoolean()
  isRequired!: boolean;

  @ApiPropertyOptional({ example: '^[0-9]{6,14}$' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  validationRule?: string;
}

export class CreateBillerDto {
  @ApiProperty({ example: 'NETCO' })
  @IsString()
  @MinLength(2)
  @MaxLength(40)
  code!: string;

  @ApiProperty({ example: 'NetCo Fiber' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @ApiProperty({ enum: BillerProtocol, example: BillerProtocol.REST_JSON })
  @IsEnum(BillerProtocol)
  protocol!: BillerProtocol;

  @ApiPropertyOptional({ enum: CatalogStatus, default: CatalogStatus.ACTIVE })
  @IsOptional()
  @IsEnum(CatalogStatus)
  status?: CatalogStatus;

  @ApiPropertyOptional({ example: 'http://mock-billers:4000/callbacks/netco' })
  @IsOptional()
  @IsString()
  callbackUrl?: string;
}

export class UpdateBillerDto {
  @ApiPropertyOptional({ example: 'ElectroCo Electricity v2' })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ enum: CatalogStatus })
  @IsOptional()
  @IsEnum(CatalogStatus)
  status?: CatalogStatus;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  callbackUrl?: string;
}

export class CreateServiceDto {
  @ApiProperty({ example: '1' })
  @IsNumberString()
  billerId!: string;

  @ApiProperty({ example: 'FIBER_INTERNET' })
  @IsString()
  @MinLength(2)
  @MaxLength(60)
  code!: string;

  @ApiProperty({ example: 'Home Fiber Bill' })
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @ApiProperty({ example: '10.00' })
  @IsNumberString()
  minAmount!: string;

  @ApiProperty({ example: '5000.00' })
  @IsNumberString()
  maxAmount!: string;

  @ApiPropertyOptional({ enum: CatalogStatus, default: CatalogStatus.ACTIVE })
  @IsOptional()
  @IsEnum(CatalogStatus)
  status?: CatalogStatus;

  @ApiPropertyOptional({ type: [ServiceInputFieldDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ServiceInputFieldDto)
  inputFields?: ServiceInputFieldDto[];
}

export class UpdateServiceDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name?: string;

  @ApiPropertyOptional({ example: '10.00' })
  @IsOptional()
  @IsNumberString()
  minAmount?: string;

  @ApiPropertyOptional({ example: '8000.00' })
  @IsOptional()
  @IsNumberString()
  maxAmount?: string;

  @ApiPropertyOptional({ enum: CatalogStatus })
  @IsOptional()
  @IsEnum(CatalogStatus)
  status?: CatalogStatus;
}
