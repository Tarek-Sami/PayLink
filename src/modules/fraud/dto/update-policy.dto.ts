import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsNumberString, IsOptional, Min } from 'class-validator';

export class UpdatePaymentPolicyDto {
  @ApiPropertyOptional({ example: '30000.00' })
  @IsOptional()
  @IsNumberString()
  dailyLimit?: string;

  @ApiPropertyOptional({ example: '5.00' })
  @IsOptional()
  @IsNumberString()
  minPayment?: string;

  @ApiPropertyOptional({ example: '12000.00' })
  @IsOptional()
  @IsNumberString()
  maxPayment?: string;

  @ApiPropertyOptional({ example: 5 })
  @IsOptional()
  @IsInt()
  @Min(1)
  velocityLimit?: number;

  @ApiPropertyOptional({ example: 60 })
  @IsOptional()
  @IsInt()
  @Min(1)
  velocityWindowSec?: number;

  @ApiPropertyOptional({ example: 600 })
  @IsOptional()
  @IsInt()
  @Min(1)
  blockDurationSec?: number;
}
