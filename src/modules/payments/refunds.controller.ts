import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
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
import {
  CreateRefundRequestDto,
  ListRefundsQueryDto,
  ReviewRefundRequestDto,
} from './dto/payments.dto';
import { RefundService } from './refund.service';

@ApiTags('Refunds')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1')
export class RefundsController {
  constructor(private readonly refundService: RefundService) {}

  @Post('payments/:referenceNo/refund-requests')
  @Roles(UserRole.CUSTOMER)
  @ApiOperation({
    summary: 'Request a refund for a COMPLETED payment (Customer)',
  })
  @ApiResponse({ status: 201, description: 'Refund request submitted' })
  @ApiResponse({ status: 409, description: 'Duplicate refund request' })
  requestRefund(
    @Param('referenceNo') referenceNo: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateRefundRequestDto,
  ) {
    return this.refundService.requestRefund(
      referenceNo,
      BigInt(user.userId),
      dto,
    );
  }

  @Patch('refund-requests/:id/review')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({
    summary: 'Approve or reject a pending refund request (Support/Admin)',
  })
  @ApiResponse({ status: 200, description: 'Refund reviewed and processed if approved' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  @ApiResponse({ status: 409, description: 'Already reviewed / processed' })
  reviewRefund(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() reviewer: AuthenticatedUser,
    @Body() dto: ReviewRefundRequestDto,
  ) {
    return this.refundService.reviewRefund(
      BigInt(id),
      BigInt(reviewer.userId),
      dto,
    );
  }

  @Get('refund-requests')
  @ApiOperation({ summary: 'List refund requests (own for customer, all for Support/Admin)' })
  listRefunds(
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListRefundsQueryDto,
  ) {
    return this.refundService.listRefunds(
      BigInt(user.userId),
      user.role,
      query.status,
    );
  }
}
