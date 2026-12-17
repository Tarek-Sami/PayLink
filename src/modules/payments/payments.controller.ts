import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { UserRole } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { CreatePaymentDto, SearchPaymentsQueryDto } from './dto/payments.dto';
import { PaymentOrchestrationService } from './payment-orchestration.service';

@ApiTags('Payments')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/payments')
export class PaymentsController {
  constructor(
    private readonly paymentService: PaymentOrchestrationService,
  ) {}

  @Post()
  @Roles(UserRole.CUSTOMER, UserRole.AGENT)
  @ApiHeader({
    name: 'Idempotency-Key',
    required: false,
    description: 'Unique key preventing duplicate charges on retries',
  })
  @ApiOperation({ summary: 'Submit an idempotent bill payment' })
  @ApiResponse({ status: 201, description: 'Payment processed or returned idempotently' })
  @ApiResponse({ status: 409, description: 'Idempotency key payload conflict' })
  payBill(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreatePaymentDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.paymentService.payBill(
      BigInt(user.userId),
      user.role,
      dto,
      idempotencyKey,
    );
  }

  @Get()
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Search payments by reference or status (Support/Admin)' })
  searchPayments(@Query() query: SearchPaymentsQueryDto) {
    return this.paymentService.searchPayments(query);
  }

  @Get(':referenceNo')
  @ApiOperation({ summary: 'Get payment details and status by reference number' })
  getByReference(
    @Param('referenceNo') referenceNo: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.paymentService.getPaymentByReference(
      referenceNo,
      BigInt(user.userId),
      user.role,
    );
  }
}
