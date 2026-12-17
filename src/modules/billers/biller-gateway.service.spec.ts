import { jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { BillerProtocol } from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { BillerAdapter } from './adapters/biller-adapter.interface';
import { BillerAdapterFactory } from './biller-adapter.factory';
import { BillerGatewayService } from './biller-gateway.service';

describe('BillerGatewayService', () => {
  it('delegates inquire, pay, queryStatus, and callback verification to factory adapter', async () => {
    const adapterWithCb: BillerAdapter = {
      billerCode: 'TOPUPNET',
      inquire: jest.fn<BillerAdapter['inquire']>().mockResolvedValue({
        billAmount: Money.of('50.00'),
        rawPayload: { quote: 'Q-1' },
      }),
      pay: jest.fn<BillerAdapter['pay']>().mockResolvedValue({
        outcome: 'ACCEPTED',
        billerReference: 'TOP-1',
      }),
      queryStatus: jest.fn<BillerAdapter['queryStatus']>().mockResolvedValue({
        outcome: 'COMPLETED',
        billerReference: 'TOP-1',
      }),
      verifyCallback: jest
        .fn<NonNullable<BillerAdapter['verifyCallback']>>()
        .mockReturnValue({
          eventKey: 'evt-1',
          referenceNo: 'PAY-1',
          outcome: 'COMPLETED',
          payload: {},
        }),
    };

    const adapterWithoutCb: BillerAdapter = {
      billerCode: 'ELECTROCO',
      inquire: jest.fn<BillerAdapter['inquire']>(),
      pay: jest.fn<BillerAdapter['pay']>(),
      queryStatus: jest.fn<BillerAdapter['queryStatus']>(),
    };

    const getAdapter = jest
      .fn<(code: string) => BillerAdapter>()
      .mockImplementation((code) =>
        code === 'TOPUPNET' ? adapterWithCb : adapterWithoutCb,
      );

    const gateway = new BillerGatewayService({
      getAdapter,
    } as unknown as BillerAdapterFactory);

    const inq = await gateway.inquire({
      billerCode: 'TOPUPNET',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'TOPUP',
      customerReference: '010',
      requestedAmount: Money.of('50.00'),
    });
    expect(inq.billAmount.toString()).toBe('50.00');

    const pay = await gateway.pay({
      paymentId: 1n,
      referenceNo: 'PAY-1',
      billerCode: 'TOPUPNET',
      protocol: BillerProtocol.REST_JSON,
      serviceCode: 'TOPUP',
      customerReference: '010',
      amount: Money.of('50.00'),
    });
    expect(pay.outcome).toBe('ACCEPTED');

    const status = await gateway.queryStatus({
      paymentId: 1n,
      referenceNo: 'PAY-1',
      billerCode: 'TOPUPNET',
    });
    expect(status.outcome).toBe('COMPLETED');

    const cb = gateway.verifyAndParseCallback('TOPUPNET', {}, '{}', {});
    expect(cb.eventKey).toBe('evt-1');

    expect(() =>
      gateway.verifyAndParseCallback('ELECTROCO', {}, '{}', {}),
    ).toThrow(BadRequestException);
  });
});
