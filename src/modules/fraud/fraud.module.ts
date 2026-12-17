import { Module } from '@nestjs/common';
import { FraudCheckService } from './fraud-check.service';
import { FraudPolicyController } from './fraud-policy.controller';

@Module({
  controllers: [FraudPolicyController],
  providers: [FraudCheckService],
  exports: [FraudCheckService],
})
export class FraudModule {}
