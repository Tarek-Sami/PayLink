import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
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
import { TopUpWalletDto } from './dto/accounts.dto';
import { WalletService } from './wallet.service';

@ApiTags('Wallets')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('api/v1/wallets')
export class WalletsController {
  constructor(
    private readonly walletService: WalletService,
    private readonly accountsService: AccountsService,
  ) {}

  @Get('me')
  @Roles(UserRole.CUSTOMER, UserRole.AGENT)
  @ApiOperation({ summary: 'Get authenticated wallet available and held balances' })
  @ApiResponse({ status: 200, description: 'Wallet balances' })
  getMyWallet(@CurrentUser() user: AuthenticatedUser) {
    return this.walletService.getWalletSummary(BigInt(user.userId));
  }

  @Post('topups')
  @Roles(UserRole.CUSTOMER, UserRole.AGENT, UserRole.ADMIN)
  @ApiOperation({ summary: 'Top up wallet via simulated card or agent cash' })
  @ApiResponse({ status: 201, description: 'Wallet topped up' })
  topUp(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: TopUpWalletDto,
  ) {
    return this.accountsService.topUpWallet(
      BigInt(user.userId),
      user.role,
      dto,
    );
  }

  @Get('me/ledger')
  @Roles(UserRole.CUSTOMER, UserRole.AGENT)
  @ApiOperation({ summary: 'Get ledger transaction history for authenticated wallet' })
  @ApiResponse({ status: 200, description: 'Ledger entries' })
  getMyLedger(@CurrentUser() user: AuthenticatedUser) {
    return this.accountsService.getSerializedLedger(BigInt(user.userId));
  }
}
