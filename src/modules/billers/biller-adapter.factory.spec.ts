import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BillerProtocol } from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { AquaCoAdapter } from './adapters/aquaco.adapter';
import { BillerAdapter } from './adapters/biller-adapter.interface';
import { ElectroCoAdapter } from './adapters/electroco.adapter';
import { TopUpNetAdapter } from './adapters/topupnet.adapter';
import { BillerAdapterFactory } from './biller-adapter.factory';
import { BillerGatewayService } from './biller-gateway.service';

describe('BillerAdapterFactory & BillerGatewayService', () => {
  const config = { get: () => undefined } as unknown as ConfigService;

  it('resolves ELECTROCO, AQUACO, and TOPUPNET adapters case-insensitively and throws on unknown biller', () => {
    const factory = new BillerAdapterFactory(
      new ElectroCoAdapter(config),
      new AquaCoAdapter(config),
      new TopUpNetAdapter(config),
    );

    expect(factory.getAdapter('electroco').billerCode).toBe('ELECTROCO');
    expect(factory.getAdapter('AQUACO').billerCode).toBe('AQUACO');
    expect(factory.getAdapter('TopUpNet').billerCode).toBe('TOPUPNET');
    expect(() => factory.getAdapter('UNKNOWN_BILLER')).toThrow(
      BadRequestException,
    );
  });

  it('Hard Case 8: supports registering a new biller adapter without modifying PaymentsModule', async () => {
    const factory = new BillerAdapterFactory(
      new ElectroCoAdapter(config),
      new AquaCoAdapter(config),
      new TopUpNetAdapter(config),
    );
    const gateway = new BillerGatewayService(factory);

    const gasCoAdapter: BillerAdapter = {
      billerCode: 'GASCO',
      inquire: async () => ({ billAmount: Money.of('65.00'), externalRef: 'GAS-1' }),
      pay: async () => ({ outcome: 'COMPLETED', billerReference: 'GAS-TX-1' }),
      queryStatus: async () => ({ outcome: 'COMPLETED', billerReference: 'GAS-TX-1' }),
    };

    factory.register(gasCoAdapter);

    const payRes = await gateway.pay({
      paymentId: 1n,
      referenceNo: 'PAY-GAS-1',
      billerCode: 'GASCO',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'GAS_BILL',
      customerReference: 'G-100',
      amount: Money.of('65.00'),
    });
    expect(payRes.outcome).toBe('COMPLETED');
    expect(payRes.billerReference).toBe('GAS-TX-1');
  });
});
