import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsDateString,
  IsEnum,
  IsNumberString,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PaymentStatus, RefundStatus } from '../../../../generated/prisma';

export class CreateInquiryDto {
  @ApiProperty({ example: '1' })
  @IsNumberString()
  serviceId!: string;

  @ApiProperty({ example: '12345678' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  customerReference!: string;

  @ApiPropertyOptional({ example: { meterNumber: '12345678' } })
  @IsOptional()
  @IsObject()
  inputPayload?: Record<string, unknown>;

  @ApiPropertyOptional({
    example: '100.00',
    description: 'Optional requested amount for variable/top-up services',
  })
  @IsOptional()
  @IsNumberString()
  amount?: string;
}

export class CreatePaymentDto {
  @ApiProperty({ example: '1' })
  @IsNumberString()
  serviceId!: string;

  @ApiProperty({ example: '12345678' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  customerReference!: string;

  @ApiProperty({ example: '100.00' })
  @IsNumberString()
  amount!: string;

  @ApiPropertyOptional({
    example: 'idem-key-12345',
    description: 'Can also be supplied via the Idempotency-Key HTTP header',
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(150)
  idempotencyKey?: string;

  @ApiPropertyOptional({ example: '1' })
  @IsOptional()
  @IsNumberString()
  inquiryId?: string;

  @ApiPropertyOptional({
    example: '2',
    description: 'Customer user ID when an Agent initiates payment on behalf of a customer',
  })
  @IsOptional()
  @IsNumberString()
  customerId?: string;

  @ApiPropertyOptional({ example: { meterNumber: '12345678' } })
  @IsOptional()
  @IsObject()
  inputPayload?: Record<string, unknown>;
}

export class SearchPaymentsQueryDto {
  @ApiPropertyOptional({ example: 'PAY-123' })
  @IsOptional()
  @IsString()
  referenceNo?: string;

  @ApiPropertyOptional({ enum: PaymentStatus })
  @IsOptional()
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;
}

export class CreateRefundRequestDto {
  @ApiProperty({ example: 'Biller service not delivered as expected' })
  @IsString()
  @MinLength(5)
  @MaxLength(400)
  reason!: string;
}

export enum RefundReviewDecision {
  APPROVE = 'APPROVE',
  REJECT = 'REJECT',
}

export class ReviewRefundRequestDto {
  @ApiProperty({ enum: RefundReviewDecision, example: RefundReviewDecision.APPROVE })
  @IsEnum(RefundReviewDecision)
  decision!: RefundReviewDecision;

  @ApiPropertyOptional({ example: 'Verified failure with biller support team' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export class ListRefundsQueryDto {
  @ApiPropertyOptional({ enum: RefundStatus })
  @IsOptional()
  @IsEnum(RefundStatus)
  status?: RefundStatus;
}

export class DailyStatsQueryDto {
  @ApiPropertyOptional({ example: '2026-12-15' })
  @IsOptional()
  @IsDateString()
  date?: string;
}
