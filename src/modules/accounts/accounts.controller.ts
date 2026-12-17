import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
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
import { AccountsService } from './accounts.service';
import {
  BlockAccountDto,
  UnblockAccountDto,
  UpgradeVerificationDto,
} from './dto/accounts.dto';

@ApiTags('Accounts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/accounts')
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Get('me')
  @ApiOperation({ summary: 'Get authenticated account profile and policy limits' })
  @ApiResponse({ status: 200, description: 'Account profile' })
  getProfile(@CurrentUser() user: AuthenticatedUser) {
    return this.accountsService.getProfile(BigInt(user.userId));
  }

  @Patch('me/verification')
  @Roles(UserRole.CUSTOMER, UserRole.AGENT)
  @ApiOperation({ summary: 'Upgrade customer account from BASIC to VERIFIED' })
  @ApiResponse({ status: 200, description: 'Account verification upgraded' })
  upgradeVerification(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpgradeVerificationDto,
  ) {
    return this.accountsService.upgradeVerification(BigInt(user.userId), dto);
  }

  @Patch(':id/block')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Block a customer account (Support/Admin)' })
  @ApiResponse({ status: 200, description: 'Account blocked' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  blockAccount(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: BlockAccountDto,
  ) {
    return this.accountsService.blockAccount(
      BigInt(id),
      BigInt(actor.userId),
      dto,
    );
  }

  @Patch(':id/unblock')
  @Roles(UserRole.SUPPORT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Unblock a customer account (Support/Admin)' })
  @ApiResponse({ status: 200, description: 'Account unblocked' })
  @ApiResponse({ status: 403, description: 'Forbidden' })
  unblockAccount(
    @Param('id', ParseIntPipe) id: number,
    @CurrentUser() actor: AuthenticatedUser,
    @Body() dto: UnblockAccountDto,
  ) {
    return this.accountsService.unblockAccount(
      BigInt(id),
      BigInt(actor.userId),
      dto,
    );
  }
}
