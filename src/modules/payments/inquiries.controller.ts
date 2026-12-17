import { Body, Controller, Post, UseGuards } from '@nestjs/common';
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
import { CreateInquiryDto } from './dto/payments.dto';
import { InquiryService } from './inquiry.service';

@ApiTags('Bill Inquiries')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/inquiries')
export class InquiriesController {
  constructor(private readonly inquiryService: InquiryService) {}

  @Post()
  @Roles(UserRole.CUSTOMER, UserRole.AGENT)
  @ApiOperation({
    summary: 'Perform a bill inquiry and calculate applicable fee and total',
  })
  @ApiResponse({ status: 201, description: 'Inquiry retrieved' })
  createInquiry(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateInquiryDto,
  ) {
    return this.inquiryService.createInquiry(BigInt(user.userId), dto);
  }
}
