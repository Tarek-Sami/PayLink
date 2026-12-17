import { BillerProtocol } from '../../../../generated/prisma';
import { Money } from '../../../common/money/money';

export const BILLER_GATEWAY = Symbol('BILLER_GATEWAY');

export interface BillerInquiryRequest {
  billerCode: string;
  protocol: BillerProtocol;
  serviceCode: string;
  customerReference: string;
  inputPayload?: Record<string, unknown>;
  requestedAmount?: Money;
}

export interface BillerInquiryResponse {
  billAmount: Money;
  externalRef?: string;
}

export interface BillerPayRequest {
  paymentId: bigint;
  referenceNo: string;
  billerCode: string;
  protocol: BillerProtocol;
  serviceCode: string;
  customerReference: string;
  amount: Money;
  inputPayload?: Record<string, unknown>;
  callbackUrl?: string;
}

export type BillerPayOutcome = 'COMPLETED' | 'FAILED' | 'TIMEOUT' | 'ACCEPTED';

export interface BillerPayResponse {
  outcome: BillerPayOutcome;
  billerReference?: string;
  reason?: string;
}

export interface BillerStatusQueryRequest {
  paymentId: bigint;
  referenceNo: string;
  billerCode: string;
  billerReference?: string | null;
}

export interface VerifiedBillerCallback {
  eventKey: string;
  referenceNo: string;
  billerReference?: string;
  outcome: 'COMPLETED' | 'FAILED';
  reason?: string;
  payload: Record<string, unknown>;
}

export interface BillerGatewayPort {
  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse>;
  pay(request: BillerPayRequest): Promise<BillerPayResponse>;
  queryStatus(request: BillerStatusQueryRequest): Promise<BillerPayResponse>;
  verifyAndParseCallback(
    billerCode: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: unknown,
  ): VerifiedBillerCallback;
}

export class DefaultStage3BillerGateway implements BillerGatewayPort {
  async inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    return {
      billAmount: request.requestedAmount ?? Money.of('100.00'),
      externalRef: `STUB-INQ-${request.billerCode}-${request.customerReference}`,
    };
  }

  async pay(request: BillerPayRequest): Promise<BillerPayResponse> {
    return {
      outcome: 'COMPLETED',
      billerReference: `STUB-${request.billerCode}-${request.referenceNo}`,
    };
  }

  async queryStatus(
    request: BillerStatusQueryRequest,
  ): Promise<BillerPayResponse> {
    return {
      outcome: 'TIMEOUT',
      billerReference: request.billerReference ?? undefined,
      reason: 'Stub status query',
    };
  }

  verifyAndParseCallback(): VerifiedBillerCallback {
    throw new Error('Callbacks are not supported by the stub gateway');
  }
}
