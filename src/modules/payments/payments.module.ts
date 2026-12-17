import { Module } from '@nestjs/common';
import { AccountsModule } from '../accounts/accounts.module';
import { BillersModule } from '../billers/billers.module';
import { CatalogModule } from '../catalog/catalog.module';
import { FeesModule } from '../fees/fees.module';
import { FraudModule } from '../fraud/fraud.module';
import { AdminStatsController } from './admin-stats.controller';
import { AdminStatsService } from './admin-stats.service';
import { BillerCallbackController } from './biller-callback.controller';
import { PaymentStateMachine } from './domain/payment-state-machine';
import { IdempotentPaymentService } from './idempotent-payment.service';
import { InquiriesController } from './inquiries.controller';
import { InquiryService } from './inquiry.service';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import { PaymentStatusRequeryService } from './payment-status-requery.service';
import { PaymentsController } from './payments.controller';
import { RefundService } from './refund.service';
import { RefundsController } from './refunds.controller';

@Module({
  imports: [
    AccountsModule,
    CatalogModule,
    FeesModule,
    FraudModule,
    BillersModule,
  ],
  controllers: [
    InquiriesController,
    PaymentsController,
    RefundsController,
    AdminStatsController,
    BillerCallbackController,
  ],
  providers: [
    PaymentStateMachine,
    IdempotentPaymentService,
    InquiryService,
    PaymentOrchestrationService,
    PaymentStatusRequeryService,
    RefundService,
    AdminStatsService,
  ],
  exports: [
    PaymentStateMachine,
    IdempotentPaymentService,
    PaymentOrchestrationService,
    PaymentStatusRequeryService,
    RefundService,
  ],
})
export class PaymentsModule {}
