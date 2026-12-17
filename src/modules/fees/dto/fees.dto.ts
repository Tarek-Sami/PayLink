import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNumberString,
  IsOptional,
  IsString,
  ValidateNested,
} from 'class-validator';
import { FeeType, RuleScope } from '../../../../generated/prisma';

export class FeeTierDto {
  @ApiProperty({ example: '0.00' })
  @IsNumberString()
  minAmount!: string;

  @ApiPropertyOptional({ example: '100.00', nullable: true })
  @IsOptional()
  @IsNumberString()
  maxAmount?: string | null;

  @ApiProperty({ enum: ['FIXED', 'PERCENTAGE'], example: 'FIXED' })
  @IsString()
  feeType!: 'FIXED' | 'PERCENTAGE';

  @ApiProperty({ example: '2.00' })
  @IsNumberString()
  feeValue!: string;
}

export class CalculateFeeQueryDto {
  @ApiProperty({ example: '1' })
  @IsNumberString()
  serviceId!: string;

  @ApiProperty({ example: '150.00' })
  @IsNumberString()
  amount!: string;
}

export class CreateFeeRuleDto {
  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsNumberString()
  billerId?: string;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsNumberString()
  serviceId?: string;

  @ApiProperty({ enum: RuleScope, example: RuleScope.SERVICE })
  @IsEnum(RuleScope)
  ruleScope!: RuleScope;

  @ApiProperty({ enum: FeeType, example: FeeType.PERCENTAGE })
  @IsEnum(FeeType)
  feeType!: FeeType;

  @ApiProperty({ example: '1.5000' })
  @IsNumberString()
  feeValue!: string;

  @ApiPropertyOptional({ type: [FeeTierDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FeeTierDto)
  tiersJson?: FeeTierDto[];

  @ApiPropertyOptional({ example: '2.00' })
  @IsOptional()
  @IsNumberString()
  minimumFee?: string;

  @ApiPropertyOptional({ example: '10.00' })
  @IsOptional()
  @IsNumberString()
  minAmount?: string;

  @ApiPropertyOptional({ example: '5000.00' })
  @IsOptional()
  @IsNumberString()
  maxAmount?: string;

  @ApiPropertyOptional({ example: '2026-12-01' })
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional({ example: '2026-12-31' })
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdateFeeRuleDto {
  @ApiPropertyOptional({ enum: FeeType })
  @IsOptional()
  @IsEnum(FeeType)
  feeType?: FeeType;

  @ApiPropertyOptional({ example: '2.5000' })
  @IsOptional()
  @IsNumberString()
  feeValue?: string;

  @ApiPropertyOptional({ type: [FeeTierDto] })
  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => FeeTierDto)
  tiersJson?: FeeTierDto[];

  @ApiPropertyOptional({ example: '2.00' })
  @IsOptional()
  @IsNumberString()
  minimumFee?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  startDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  endDate?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
