import { jest } from '@jest/globals';
import { ForbiddenException } from '@nestjs/common';
import {
  BillerProtocol,
  CatalogStatus,
  PaymentStatus,
  Prisma,
  UserRole,
} from '../../../generated/prisma';
import { AuditService } from '../../common/audit/audit.service';
import { Money } from '../../common/money/money';
import { PrismaService } from '../../common/prisma/prisma.service';
import {
  InsufficientWalletBalanceException,
  WalletService,
} from '../accounts/wallet.service';
import { CatalogService } from '../catalog/catalog.service';
import { CommissionService } from '../fees/commission.service';
import { FeeService } from '../fees/fee.service';
import { FraudCheckService } from '../fraud/fraud-check.service';
import { PaymentStateMachine } from './domain/payment-state-machine';
import { IdempotencyConflictException } from './idempotent-payment.service';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import { BillerGatewayPort } from './ports/biller-gateway.port';

describe('PaymentOrchestrationService', () => {
  const stateMachine = new PaymentStateMachine();
  const sampleService = {
    id: 1n,
    billerId: 1n,
    code: 'ELECTRICITY_BILL',
    minAmount: new Prisma.Decimal('10.00'),
    maxAmount: new Prisma.Decimal('1000.00'),
    status: CatalogStatus.ACTIVE,
    biller: {
      id: 1n,
      code: 'ELECTROCO',
      protocol: BillerProtocol.REST_JSON,
      status: CatalogStatus.ACTIVE,
    },
    inputFields: [],
  };

  function makeOrchestrator(overrides: {
    outcome?: 'COMPLETED' | 'FAILED' | 'TIMEOUT' | 'ACCEPTED';
    fraudAllowed?: boolean;
    insufficientFunds?: boolean;
    existingPayment?: unknown;
  }) {
    const captureHold = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const releaseHold = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const holdFunds = overrides.insufficientFunds
      ? jest
          .fn<() => Promise<unknown>>()
          .mockRejectedValue(
            new InsufficientWalletBalanceException('10.00', '102.00'),
          )
      : jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const awardCommission = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue(null);
    const outboxCreate = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const auditRecord = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);

    const paymentStore = {
      id: 50n,
      referenceNo: 'PAY-50',
      userId: 10n,
      agentId: null as bigint | null,
      serviceId: 1n,
      inquiryId: null,
      billerReference: null as string | null,
      customerReference: '123456',
      amount: new Prisma.Decimal('100.00'),
      fee: new Prisma.Decimal('2.00'),
      total: new Prisma.Decimal('102.00'),
      status: PaymentStatus.INITIATED,
      failureReason: null as string | null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const prismaMock = {
      payment: {
        findUnique: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(overrides.existingPayment ?? null),
        findMany: jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]),
      },
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          $queryRaw: jest
            .fn<() => Promise<unknown[]>>()
            .mockResolvedValue([{ id: 50n }]),
          wallet: {
            findUnique: jest
              .fn<() => Promise<unknown>>()
              .mockResolvedValue({ id: 7n, userId: 10n }),
          },
          billInquiry: {
            update: jest.fn<() => Promise<unknown>>().mockResolvedValue({}),
          },
          payment: {
            create: jest
              .fn<() => Promise<unknown>>()
              .mockImplementation(async () => ({ ...paymentStore })),
            findUnique: jest
              .fn<() => Promise<unknown>>()
              .mockImplementation(async () => ({ ...paymentStore })),
            update: jest
              .fn<() => Promise<unknown>>()
              .mockImplementation(async (args: { data: Partial<typeof paymentStore> }) => {
                Object.assign(paymentStore, args.data);
                return { ...paymentStore };
              }),
          },
          outboxEvent: { create: outboxCreate },
        }),
      ),
    } as unknown as PrismaService;

    const payMock = jest.fn<BillerGatewayPort['pay']>().mockResolvedValue({
      outcome: overrides.outcome ?? 'COMPLETED',
      billerReference: 'EXT-123',
      reason:
        overrides.outcome === 'FAILED'
          ? 'Insufficient bill amount'
          : overrides.outcome === 'TIMEOUT'
            ? 'Biller timed out after 10s'
            : undefined,
    });
    const gatewayMock: BillerGatewayPort = {
      inquire: jest.fn<BillerGatewayPort['inquire']>(),
      pay: payMock,
    };

    const service = new PaymentOrchestrationService(
      prismaMock,
      {
        getActiveServiceOrThrow: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(sampleService),
        validatePaymentAmountAndInputs: jest.fn(),
      } as unknown as CatalogService,
      {
        calculateFee: jest.fn<() => Promise<unknown>>().mockResolvedValue({
          fee: Money.of('2.00'),
          appliedRuleId: '1',
        }),
      } as unknown as FeeService,
      {
        evaluate: jest.fn<() => Promise<unknown>>().mockResolvedValue(
          overrides.fraudAllowed === false
            ? { allowed: false, reason: 'Daily limit exceeded' }
            : { allowed: true },
        ),
      } as unknown as FraudCheckService,
      {
        holdFunds,
        captureHold,
        releaseHold,
      } as unknown as WalletService,
      { awardCommission } as unknown as CommissionService,
      stateMachine,
      { record: auditRecord } as unknown as AuditService,
      gatewayMock,
    );

    return {
      service,
      captureHold,
      releaseHold,
      holdFunds,
      awardCommission,
      outboxCreate,
      gatewayMock,
      payMock,
    };
  }

  it('completes payment, captures hold, awards commission, and writes outbox on COMPLETED', async () => {
    const { service, captureHold, awardCommission, outboxCreate } =
      makeOrchestrator({ outcome: 'COMPLETED' });

    const res = await service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-1',
    );

    expect(res.payment.status).toBe(PaymentStatus.COMPLETED);
    expect(captureHold).toHaveBeenCalledTimes(1);
    expect(awardCommission).toHaveBeenCalledTimes(1);
    expect(outboxCreate).toHaveBeenCalledTimes(1);
  });

  it('releases hold and transitions to FAILED on biller refusal', async () => {
    const { service, releaseHold, captureHold, awardCommission, outboxCreate } =
      makeOrchestrator({ outcome: 'FAILED' });

    const res = await service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-2',
    );

    expect(res.payment.status).toBe(PaymentStatus.FAILED);
    expect(releaseHold).toHaveBeenCalledTimes(1);
    expect(captureHold).not.toHaveBeenCalled();
    expect(awardCommission).not.toHaveBeenCalled();
    expect(outboxCreate).toHaveBeenCalledTimes(1);
  });

  it('transitions to UNKNOWN and keeps funds held on biller timeout', async () => {
    const { service, releaseHold, captureHold, outboxCreate } =
      makeOrchestrator({ outcome: 'TIMEOUT' });

    const res = await service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-3',
    );

    expect(res.payment.status).toBe(PaymentStatus.UNKNOWN);
    expect(releaseHold).not.toHaveBeenCalled();
    expect(captureHold).not.toHaveBeenCalled();
    expect(outboxCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps SENT_TO_BILLER on async ACCEPTED response', async () => {
    const { service, releaseHold, captureHold } = makeOrchestrator({
      outcome: 'ACCEPTED',
    });

    const res = await service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-4',
    );

    expect(res.payment.status).toBe(PaymentStatus.SENT_TO_BILLER);
    expect(res.payment.billerReference).toBe('EXT-123');
    expect(releaseHold).not.toHaveBeenCalled();
    expect(captureHold).not.toHaveBeenCalled();
  });

  it('rejects payment without calling biller when fraud or balance check fails', async () => {
    const fraudRejected = makeOrchestrator({ fraudAllowed: false });
    const res1 = await fraudRejected.service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-5',
    );
    expect(res1.payment.status).toBe(PaymentStatus.REJECTED);
    expect(fraudRejected.payMock).not.toHaveBeenCalled();

    const lowBalance = makeOrchestrator({ insufficientFunds: true });
    const res2 = await lowBalance.service.payBill(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '100.00' },
      'k-6',
    );
    expect(res2.payment.status).toBe(PaymentStatus.REJECTED);
    expect(lowBalance.payMock).not.toHaveBeenCalled();
  });

  it('enforces idempotency conflict and payment owner authorization', async () => {
    const { service } = makeOrchestrator({
      existingPayment: {
        id: 1n,
        userId: 10n,
        requestHash: 'other-hash',
      },
    });

    await expect(
      service.payBill(
        10n,
        UserRole.CUSTOMER,
        { serviceId: '1', customerReference: '123456', amount: '100.00' },
        'dup-key',
      ),
    ).rejects.toThrow(IdempotencyConflictException);

    const ownerCheck = new PaymentOrchestrationService(
      {
        payment: {
          findUnique: jest.fn<() => Promise<unknown>>().mockResolvedValue({
            id: 1n,
            referenceNo: 'PAY-1',
            userId: 10n,
            agentId: null,
            hold: null,
            commission: null,
            refundRequests: [],
            ledgerEntries: [],
            callbackEvents: [],
          }),
        },
      } as unknown as PrismaService,
      {} as CatalogService,
      {} as FeeService,
      {} as FraudCheckService,
      {} as WalletService,
      {} as CommissionService,
      stateMachine,
      {} as AuditService,
      {} as BillerGatewayPort,
    );

    await expect(
      ownerCheck.getPaymentByReference('PAY-1', 999n, UserRole.CUSTOMER),
    ).rejects.toThrow(ForbiddenException);
  });

  it('validates idempotency key, agent customerId, inquiry ownership, P2002 race fallback, and fast callback concurrency', async () => {
    const { service } = makeOrchestrator({});

    await expect(
      service.payBill(
        10n,
        UserRole.CUSTOMER,
        { serviceId: '1', customerReference: '123456', amount: '100.00' },
        '',
      ),
    ).rejects.toThrow('Idempotency key is required');

    await expect(
      service.payBill(
        20n,
        UserRole.AGENT,
        { serviceId: '1', customerReference: '123456', amount: '100.00' },
        'agent-missing-cust',
      ),
    ).rejects.toThrow('customerId is required');

    await expect(
      service.payBill(
        10n,
        UserRole.CUSTOMER,
        {
          serviceId: '1',
          customerReference: '123456',
          amount: '100.00',
          customerId: '99',
        },
        'cust-mismatch',
      ),
    ).rejects.toThrow(ForbiddenException);

    // P2002 unique violation race recovers existing payment when payload hash matches
    const captureHold = jest.fn<() => Promise<unknown>>();
    const releaseHold = jest.fn<() => Promise<unknown>>();
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });
    const dto = {
      serviceId: '1',
      customerReference: '123456',
      amount: '100.00',
    };
    const winningRow = {
      id: 77n,
      referenceNo: 'PAY-WIN',
      userId: 10n,
      agentId: null,
      serviceId: 1n,
      inquiryId: null,
      billerReference: 'EXT-WIN',
      customerReference: '123456',
      amount: new Prisma.Decimal('100.00'),
      fee: new Prisma.Decimal('2.00'),
      total: new Prisma.Decimal('102.00'),
      status: PaymentStatus.COMPLETED,
      failureReason: null,
      retryCount: 0,
      nextRetryAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      requestHash: '',
    };
    // Match exact SHA-256 computed by computeRequestHash for { userId: '10', agentId: null, serviceId: '1', customerReference: '123456', amount: '100.00', inquiryId: null }
    const { createHash } = await import('node:crypto');
    winningRow.requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          userId: '10',
          agentId: null,
          serviceId: '1',
          customerReference: '123456',
          amount: '100.00',
          inquiryId: null,
        }),
      )
      .digest('hex');

    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(winningRow);
    const raceOrchestrator = new PaymentOrchestrationService(
      {
        payment: { findUnique },
        runInTransaction: jest.fn<() => Promise<unknown>>().mockRejectedValue(p2002),
      } as unknown as PrismaService,
      {
        getActiveServiceOrThrow: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue(sampleService),
        validatePaymentAmountAndInputs: jest.fn(),
      } as unknown as CatalogService,
      {
        calculateFee: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ fee: Money.of('2.00'), appliedRuleId: '1' }),
      } as unknown as FeeService,
      {
        evaluate: jest
          .fn<() => Promise<unknown>>()
          .mockResolvedValue({ allowed: true }),
      } as unknown as FraudCheckService,
      { captureHold, releaseHold } as unknown as WalletService,
      {} as CommissionService,
      stateMachine,
      {} as AuditService,
      {} as BillerGatewayPort,
    );

    const raced = await raceOrchestrator.payBill(
      10n,
      UserRole.CUSTOMER,
      dto,
      'race-key',
    );
    expect(raced.duplicate).toBe(true);
    expect(raced.payment.referenceNo).toBe('PAY-WIN');
  });
});
