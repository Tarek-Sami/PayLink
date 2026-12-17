import { jest } from '@jest/globals';
import {
  BillerProtocol,
  CatalogStatus,
  InquiryStatus,
  Prisma,
} from '../../../generated/prisma';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CatalogService } from '../catalog/catalog.service';
import { FeeService } from '../fees/fee.service';
import { InquiryService } from './inquiry.service';
import { BillerGatewayPort } from './ports/biller-gateway.port';

describe('InquiryService', () => {
  it('retrieves bill amount, computes fee/total, and persists inquiry', async () => {
    const createMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 12n,
      userId: 3n,
      serviceId: 1n,
      customerReference: '123456',
      billAmount: new Prisma.Decimal('150.00'),
      calculatedFee: new Prisma.Decimal('3.00'),
      totalAmount: new Prisma.Decimal('153.00'),
      status: InquiryStatus.RETRIEVED,
      externalRef: 'EXT-INQ-1',
      createdAt: new Date(),
    });

    const service = new InquiryService(
      { billInquiry: { create: createMock } } as unknown as PrismaService,
      {
        getActiveServiceOrThrow: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({
            id: 1n,
            billerId: 1n,
            code: 'ELECTRICITY_BILL',
            status: CatalogStatus.ACTIVE,
            biller: {
              id: 1n,
              code: 'ELECTROCO',
              protocol: BillerProtocol.REST_JSON,
            },
            inputFields: [],
          }),
        validateRequiredFields: jest.fn(),
        validatePaymentAmountAndInputs: jest.fn(),
      } as unknown as CatalogService,
      {
        calculateFee: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ fee: Money.of('3.00') }),
      } as unknown as FeeService,
      {
        inquire: jest.fn<BillerGatewayPort['inquire']>().mockResolvedValue({
          billAmount: Money.of('150.00'),
          externalRef: 'EXT-INQ-1',
        }),
        pay: jest.fn<BillerGatewayPort['pay']>(),
      },
    );

    const res = await service.createInquiry(3n, {
      serviceId: '1',
      customerReference: '123456',
    });

    expect(res.billAmount).toBe('150.00');
    expect(res.fee).toBe('3.00');
    expect(res.total).toBe('153.00');
    expect(createMock).toHaveBeenCalledTimes(1);
  });
});
