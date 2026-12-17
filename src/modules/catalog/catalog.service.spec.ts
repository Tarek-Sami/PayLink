import { jest } from '@jest/globals';
import { BadRequestException } from '@nestjs/common';
import { BillerProtocol, CatalogStatus, Prisma } from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CatalogService, ServiceWithBillerAndFields } from './catalog.service';

describe('CatalogService', () => {
  const sampleService: ServiceWithBillerAndFields = {
    id: 1n,
    billerId: 1n,
    code: 'ELECTRICITY_BILL',
    name: 'Electricity Bill Payment',
    minAmount: new Prisma.Decimal('10.00'),
    maxAmount: new Prisma.Decimal('1000.00'),
    status: CatalogStatus.ACTIVE,
    createdAt: new Date(),
    updatedAt: new Date(),
    biller: {
      id: 1n,
      code: 'ELECTROCO',
      name: 'ElectroCo',
      protocol: BillerProtocol.REST_JSON,
      status: CatalogStatus.ACTIVE,
      callbackUrl: null,
      adapterConfig: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    inputFields: [
      {
        id: 1n,
        serviceId: 1n,
        fieldName: 'meterNumber',
        fieldType: 'string',
        isRequired: true,
        validationRule: '^[0-9]{6,14}$',
      },
    ],
  };

  it('throws when biller or service is disabled', async () => {
    const findUnique = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      ...sampleService,
      biller: { ...sampleService.biller, status: CatalogStatus.DISABLED },
    });
    const service = new CatalogService(
      { billerService: { findUnique } } as unknown as PrismaService,
      {} as AuditService,
    );

    await expect(service.getActiveServiceOrThrow(1n)).rejects.toThrow(
      BadRequestException,
    );
  });

  it('validates amount bounds and required input field regex rules', () => {
    const service = new CatalogService(
      {} as PrismaService,
      {} as AuditService,
    );

    expect(() =>
      service.validatePaymentAmountAndInputs(sampleService, Money.of('5.00'), {
        meterNumber: '123456',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.validatePaymentAmountAndInputs(sampleService, Money.of('100.00'), {
        meterNumber: 'ABC',
      }),
    ).toThrow(BadRequestException);

    expect(() =>
      service.validatePaymentAmountAndInputs(sampleService, Money.of('100.00'), {
        meterNumber: '12345678',
      }),
    ).not.toThrow();
  });

  it('lists active billers and supports admin create/update biller and service with audit records', async () => {
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const createdBiller = {
      ...sampleService.biller,
      id: 2n,
      code: 'NETCO',
      services: [],
    };
    const createdService = {
      ...sampleService,
      id: 3n,
      billerId: 2n,
      code: 'FIBER',
      inputFields: [],
    };

    const prismaMock = {
      biller: {
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([
          { ...sampleService.biller, services: [sampleService] },
        ]),
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdBiller),
        create: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdBiller),
        update: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ ...createdBiller, status: CatalogStatus.DISABLED }),
      },
      billerService: {
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdService),
        create: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(createdService),
        update: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ ...createdService, status: CatalogStatus.DISABLED }),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) => fn(prismaMock)),
    } as unknown as PrismaService;

    const service = new CatalogService(prismaMock, {
      record: recordMock,
    } as unknown as AuditService);

    const active = await service.listActiveBillers();
    expect(active).toHaveLength(1);
    expect(active[0].services[0].inputFields[0].fieldName).toBe('meterNumber');

    const b = await service.createBiller(1n, {
      code: 'netco',
      name: 'NetCo Fiber',
      protocol: BillerProtocol.REST_JSON,
    });
    expect(b.code).toBe('NETCO');

    const bDisabled = await service.updateBiller(2n, 1n, {
      status: CatalogStatus.DISABLED,
    });
    expect(bDisabled.status).toBe(CatalogStatus.DISABLED);

    const s = await service.createService(1n, {
      billerId: '2',
      code: 'fiber',
      name: 'Home Fiber',
      minAmount: '10.00',
      maxAmount: '500.00',
    });
    expect(s.code).toBe('FIBER');

    const sDisabled = await service.updateService(3n, 1n, {
      status: CatalogStatus.DISABLED,
    });
    expect(sDisabled.status).toBe(CatalogStatus.DISABLED);
    expect(recordMock).toHaveBeenCalledTimes(4);
  });
});
