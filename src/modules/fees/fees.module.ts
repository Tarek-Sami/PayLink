import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { CatalogModule } from '../catalog/catalog.module';
import { CommissionService } from './commission.service';
import { FeeService } from './fee.service';
import { FeesController } from './fees.controller';

@Module({
  imports: [AccountsModule, CatalogModule],
  controllers: [FeesController],
  providers: [FeeService, CommissionService],
  exports: [FeeService, CommissionService],
})
export class FeesModule {}
