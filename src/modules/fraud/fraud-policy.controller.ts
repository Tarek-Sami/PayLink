import {
  Body,
  Controller,
  Param,
  ParseEnumPipe,
  Patch,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { UserRole, VerificationLevel } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { UpdatePaymentPolicyDto } from './dto/update-policy.dto';
import { FraudCheckService } from './fraud-check.service';

@ApiTags('Admin Policies & Limits')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/admin/policies')
export class FraudPolicyController {
  constructor(private readonly fraudCheckService: FraudCheckService) {}

  @Patch(':level')
  @Roles(UserRole.ADMIN)
  @ApiOperation({
    summary: 'Update verification-level payment and velocity limits (Admin)',
  })
  updatePolicy(
    @Param('level', new ParseEnumPipe(VerificationLevel)) level: VerificationLevel,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: UpdatePaymentPolicyDto,
  ) {
    return this.fraudCheckService.updatePolicy(
      level,
      BigInt(admin.userId),
      dto,
    );
  }
}
