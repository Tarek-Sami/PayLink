import { BadRequestException, Injectable } from '@nestjs/common';
import { BillerAdapter } from './adapters/biller-adapter.interface';
import { AquaCoAdapter } from './adapters/aquaco.adapter';
import { ElectroCoAdapter } from './adapters/electroco.adapter';
import { TopUpNetAdapter } from './adapters/topupnet.adapter';

@Injectable()
export class BillerAdapterFactory {
  private readonly adapters = new Map<string, BillerAdapter>();

  constructor(
    electroCo: ElectroCoAdapter,
    aquaCo: AquaCoAdapter,
    topUpNet: TopUpNetAdapter,
  ) {
    this.register(electroCo);
    this.register(aquaCo);
    this.register(topUpNet);
  }

  register(adapter: BillerAdapter): void {
    this.adapters.set(adapter.billerCode.toUpperCase(), adapter);
  }

  getAdapter(billerCode: string): BillerAdapter {
    const adapter = this.adapters.get(billerCode.trim().toUpperCase());
    if (!adapter) {
      throw new BadRequestException(
        `No biller adapter configured for ${billerCode}`,
      );
    }
    return adapter;
  }
}
