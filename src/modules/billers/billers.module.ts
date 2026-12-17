import { Module } from '@nestjs/common';
import { BILLER_GATEWAY } from '../payments/ports/biller-gateway.port';
import { AquaCoAdapter } from './adapters/aquaco.adapter';
import { ElectroCoAdapter } from './adapters/electroco.adapter';
import { TopUpNetAdapter } from './adapters/topupnet.adapter';
import { BillerAdapterFactory } from './biller-adapter.factory';
import { BillerGatewayService } from './biller-gateway.service';

@Module({
  providers: [
    ElectroCoAdapter,
    AquaCoAdapter,
    TopUpNetAdapter,
    BillerAdapterFactory,
    BillerGatewayService,
    {
      provide: BILLER_GATEWAY,
      useExisting: BillerGatewayService,
    },
  ],
  exports: [BillerAdapterFactory, BillerGatewayService, BILLER_GATEWAY],
})
export class BillersModule {}
