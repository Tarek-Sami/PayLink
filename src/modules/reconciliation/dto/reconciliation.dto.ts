import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class SettlementJsonItemDto {
  @ApiProperty({ example: 'AQUA-RCP-1001' })
  @IsString()
  @MinLength(1)
  externalReference!: string;

  @ApiPropertyOptional({ example: 'PAY-123456' })
  @IsOptional()
  @IsString()
  paymentReference?: string;

  @ApiProperty({ example: '85.00' })
  @IsString()
  amount!: string;

  @ApiProperty({ example: 'SETTLED' })
  @IsString()
  status!: string;

  @ApiPropertyOptional({ example: '2026-12-15T10:00:00Z' })
  @IsOptional()
  @IsString()
  settledAt?: string;
}

export class IngestSettlementDto {
  @ApiProperty({ example: 'AQUACO' })
  @IsString()
  @MinLength(2)
  billerCode!: string;

  @ApiProperty({ example: 'aquaco-2026-12-15.csv' })
  @IsString()
  @MinLength(1)
  fileName!: string;

  @ApiProperty({ enum: ['CSV', 'JSON'], example: 'CSV' })
  @IsIn(['CSV', 'JSON'])
  format!: 'CSV' | 'JSON';

  @ApiPropertyOptional({ example: '2026-12-15' })
  @IsOptional()
  @IsString()
  settlementDate?: string;

  @ApiPropertyOptional({
    description: 'CSV file content when format=CSV',
    example:
      'external_reference,payment_reference,amount,status,settled_at\nAQUA-1,PAY-1,85.00,SETTLED,2026-12-15T10:00:00Z',
  })
  @IsOptional()
  @IsString()
  csvContent?: string;

  @ApiPropertyOptional({ type: [SettlementJsonItemDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => SettlementJsonItemDto)
  records?: SettlementJsonItemDto[];

  @ApiPropertyOptional({
    description:
      'If true, leaves settlement.uploaded in outbox without waiting for immediate relay flush',
    default: false,
  })
  @IsOptional()
  @IsBoolean()
  deferProcessing?: boolean;
}

export class ListReportsQueryDto {
  @ApiPropertyOptional({ example: 'AQUACO' })
  @IsOptional()
  @IsString()
  billerCode?: string;

  @ApiPropertyOptional({ enum: ['BALANCED', 'DISCREPANCY_FOUND'] })
  @IsOptional()
  @IsIn(['BALANCED', 'DISCREPANCY_FOUND'])
  reportStatus?: 'BALANCED' | 'DISCREPANCY_FOUND';
}
