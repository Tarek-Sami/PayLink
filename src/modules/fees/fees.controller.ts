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
  ApiTags,
} from '@nestjs/swagger';
import { UserRole } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { CurrentUser } from '../../common/auth/current-user.decorator';
import { JwtAuthGuard } from '../../common/auth/jwt-auth.guard';
import { Roles } from '../../common/auth/roles.decorator';
import { RolesGuard } from '../../common/auth/roles.guard';
import { Money } from '../../common/money/money';
import { CatalogService } from '../catalog/catalog.service';
import {
  CalculateFeeQueryDto,
  CreateFeeRuleDto,
  UpdateFeeRuleDto,
} from './dto/fees.dto';
import { FeeService } from './fee.service';

@ApiTags('Fees & Commissions')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1')
export class FeesController {
  constructor(
    private readonly feeService: FeeService,
    private readonly catalogService: CatalogService,
  ) {}

  @Get('fees/calculate')
  @ApiOperation({ summary: 'Preview calculated fee and total for a service' })
  async calculate(@Query() query: CalculateFeeQueryDto) {
    const service = await this.catalogService.getActiveServiceOrThrow(
      BigInt(query.serviceId),
    );
    const amount = Money.of(query.amount);
    const result = await this.feeService.calculateFee({
      billerId: service.billerId,
      serviceId: service.id,
      amount,
    });
    return {
      serviceId: service.id.toString(),
      amount: amount.toString(),
      fee: result.fee.toString(),
      total: amount.add(result.fee).toString(),
      appliedRuleId: result.appliedRuleId,
      ruleScope: result.ruleScope,
      feeType: result.feeType,
    };
  }

  @Get('admin/fees')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'List all fee and promotional rules (Admin)' })
  listFeeRules() {
    return this.feeService.listFeeRules();
  }

  @Post('admin/fees')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Create a fee or promotion rule (Admin)' })
  createFeeRule(
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: CreateFeeRuleDto,
  ) {
    return this.feeService.createFeeRule(BigInt(admin.userId), dto);
  }

  @Patch('admin/fees/:id')
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update a fee rule at runtime (Admin)' })
  updateFeeRule(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() admin: AuthenticatedUser,
    @Body() dto: UpdateFeeRuleDto,
  ) {
    return this.feeService.updateFeeRule(
      BigInt(id),
      BigInt(admin.userId),
      dto,
    );
  }
}
