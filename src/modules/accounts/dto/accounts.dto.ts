import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEnum,
  IsInt,
  IsNumberString,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { TopUpMethod, VerificationLevel } from '../../../../generated/prisma';

export class UpgradeVerificationDto {
  @ApiProperty({ enum: VerificationLevel, example: VerificationLevel.VERIFIED })
  @IsEnum(VerificationLevel)
  verificationLevel!: VerificationLevel;
}

export class BlockAccountDto {
  @ApiProperty({ example: 'Suspicious activity reported by support' })
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;

  @ApiPropertyOptional({ example: 60, description: 'Optional temporary block duration in minutes' })
  @IsOptional()
  @IsInt()
  @Min(1)
  durationMinutes?: number;
}

export class UnblockAccountDto {
  @ApiProperty({ example: 'Customer identity verified by support' })
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  reason!: string;
}

export class TopUpWalletDto {
  @ApiProperty({ enum: TopUpMethod, example: TopUpMethod.CARD_SIMULATED })
  @IsEnum(TopUpMethod)
  method!: TopUpMethod;

  @ApiProperty({ example: '250.00' })
  @IsNumberString()
  amount!: string;

  @ApiPropertyOptional({
    example: '2',
    description: 'Target customer user ID (required when agent performs AGENT_CASH top-up for a customer)',
  })
  @IsOptional()
  @IsNumberString()
  targetUserId?: string;

  @ApiPropertyOptional({ example: 'CARD-TX-10001' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  externalReference?: string;
}
