import { Module } from '@nestjs/common';
import { MessagingModule } from '../messaging/messaging.module';
import { ReconciliationConsumer } from './reconciliation.consumer';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

@Module({
  imports: [MessagingModule],
  controllers: [ReconciliationController],
  providers: [ReconciliationService, ReconciliationConsumer],
  exports: [ReconciliationService],
})
export class ReconciliationModule {}
