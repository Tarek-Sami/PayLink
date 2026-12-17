import { jest } from '@jest/globals';
import {
  BadRequestException,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import type { Request } from 'express';
import { RefundStatus, UserRole } from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { AdminStatsController } from './admin-stats.controller';
import { AdminStatsService } from './admin-stats.service';
import { BillerCallbackController } from './biller-callback.controller';
import {
  CreatePaymentDto,
  CreateRefundRequestDto,
  RefundReviewDecision,
  ReviewRefundRequestDto,
} from './dto/payments.dto';
import { InquiriesController } from './inquiries.controller';
import { InquiryService } from './inquiry.service';
import { PaymentOrchestrationService } from './payment-orchestration.service';
import { PaymentsController } from './payments.controller';
import { BillerGatewayPort } from './ports/biller-gateway.port';
import { RefundService } from './refund.service';
import { RefundsController } from './refunds.controller';

describe('Payments Module Controllers & DTO Validation', () => {
  const customer: AuthenticatedUser = {
    userId: '10',
    email: 'cust@paylink.test',
    role: UserRole.CUSTOMER,
  };
  const support: AuthenticatedUser = {
    userId: '99',
    email: 'support@paylink.test',
    role: UserRole.SUPPORT,
  };

  it('PaymentsController converts userId BigInt and forwards Idempotency-Key and queries', async () => {
    const payBillMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ duplicate: false, payment: { id: '1' } });
    const searchMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);
    const getByRefMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ referenceNo: 'PAY-1' });

    const controller = new PaymentsController({
      payBill: payBillMock,
      searchPayments: searchMock,
      getPaymentByReference: getByRefMock,
    } as unknown as PaymentOrchestrationService);

    await controller.payBill(
      customer,
      { serviceId: '1', customerReference: '123456', amount: '50.00' },
      'idem-hdr-1',
    );
    expect(payBillMock).toHaveBeenCalledWith(
      10n,
      UserRole.CUSTOMER,
      { serviceId: '1', customerReference: '123456', amount: '50.00' },
      'idem-hdr-1',
    );

    await controller.searchPayments({ referenceNo: 'PAY-1' });
    expect(searchMock).toHaveBeenCalledWith({ referenceNo: 'PAY-1' });

    await controller.getByReference('PAY-1', customer);
    expect(getByRefMock).toHaveBeenCalledWith(
      'PAY-1',
      10n,
      UserRole.CUSTOMER,
    );
  });

  it('BillerCallbackController extracts rawBody buffer or JSON fallback and propagates HMAC failure', async () => {
    const verifyAndParseCallbackMock = jest
      .fn<BillerGatewayPort['verifyAndParseCallback']>()
      .mockReturnValueOnce({
        eventKey: 'evt-1',
        referenceNo: 'PAY-1',
        outcome: 'COMPLETED',
        payload: {},
      })
      .mockImplementationOnce(() => {
        throw new UnauthorizedException('Invalid HMAC');
      });
    const handleCallbackMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: 'PROCESSED' });

    const controller = new BillerCallbackController(
      {
        verifyAndParseCallback: verifyAndParseCallbackMock,
      } as unknown as BillerGatewayPort,
      { handleBillerCallback: handleCallbackMock } as unknown as PaymentOrchestrationService,
    );

    const payload = { eventId: 'evt-1' };
    const rawBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    await controller.receiveCallback(
      'TOPUPNET',
      { 'x-topupnet-signature': 'sig' },
      payload,
      { rawBody: rawBuf } as unknown as Request & { rawBody?: Buffer },
    );
    expect(verifyAndParseCallbackMock).toHaveBeenCalledWith(
      'TOPUPNET',
      { 'x-topupnet-signature': 'sig' },
      JSON.stringify(payload),
      payload,
    );
    expect(handleCallbackMock).toHaveBeenCalledTimes(1);

    await expect(
      controller.receiveCallback(
        'TOPUPNET',
        {},
        payload,
        {} as unknown as Request & { rawBody?: Buffer },
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('InquiriesController, RefundsController, and AdminStatsController delegate cleanly', async () => {
    const createInquiryMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: '1' });
    const inqCtrl = new InquiriesController({
      createInquiry: createInquiryMock,
    } as unknown as InquiryService);
    await inqCtrl.createInquiry(customer, {
      serviceId: '1',
      customerReference: '123456',
    });
    expect(createInquiryMock).toHaveBeenCalledWith(10n, {
      serviceId: '1',
      customerReference: '123456',
    });

    const requestRefundMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: RefundStatus.PENDING });
    const reviewRefundMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: RefundStatus.PROCESSED });
    const listRefundsMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);
    const refundCtrl = new RefundsController({
      requestRefund: requestRefundMock,
      reviewRefund: reviewRefundMock,
      listRefunds: listRefundsMock,
    } as unknown as RefundService);

    await refundCtrl.requestRefund('PAY-1', customer, {
      reason: 'Double charge',
    });
    expect(requestRefundMock).toHaveBeenCalledWith('PAY-1', 10n, {
      reason: 'Double charge',
    });

    await refundCtrl.reviewRefund(5, support, {
      decision: RefundReviewDecision.APPROVE,
      note: 'Verified',
    });
    expect(reviewRefundMock).toHaveBeenCalledWith(5n, 99n, {
      decision: RefundReviewDecision.APPROVE,
      note: 'Verified',
    });

    await refundCtrl.listRefunds(support, { status: RefundStatus.PENDING });
    expect(listRefundsMock).toHaveBeenCalledWith(
      99n,
      UserRole.SUPPORT,
      RefundStatus.PENDING,
    );

    const dailyStatsMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ totalPayments: 5 });
    const auditLogsMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);
    const statsCtrl = new AdminStatsController({
      getDailyStats: dailyStatsMock,
      listAuditLogs: auditLogsMock,
    } as unknown as AdminStatsService);

    await statsCtrl.getDailyStats({ date: '2026-12-15' });
    expect(dailyStatsMock).toHaveBeenCalledWith('2026-12-15');
    await statsCtrl.listAuditLogs();
    expect(auditLogsMock).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed payment and refund DTOs via ValidationPipe', async () => {
    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });

    await expect(
      pipe.transform(
        { serviceId: '', amount: '-10' },
        { type: 'body', metatype: CreatePaymentDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { reason: '' },
        { type: 'body', metatype: CreateRefundRequestDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { decision: 'INVALID' },
        { type: 'body', metatype: ReviewRefundRequestDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
