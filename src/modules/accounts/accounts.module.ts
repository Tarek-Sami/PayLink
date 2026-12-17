import { Module } from '@nestjs/common';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';
import { WalletService } from './wallet.service';
import { WalletsController } from './wallets.controller';

@Module({
  controllers: [AccountsController, WalletsController],
  providers: [WalletService, AccountsService],
  exports: [WalletService, AccountsService],
})
export class AccountsModule {}
