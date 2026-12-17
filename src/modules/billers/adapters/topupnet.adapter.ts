import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Money } from '../../../common/money/money';
import {
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerPayResponse,
  BillerStatusQueryRequest,
  VerifiedBillerCallback,
} from '../../payments/ports/biller-gateway.port';
import {
  asString,
  fetchWithTimeout,
  readHeaderCaseInsensitive,
  verifyRawBodyHmac,
} from '../utils/biller-http.util';
import { BillerAdapter } from './biller-adapter.interface';

const DEFAULT_TIMEOUT_MS = 10_000;

@Injectable()
export class TopUpNetAdapter implements BillerAdapter {
  readonly billerCode = 'TOPUPNET';

  constructor(private readonly config: ConfigService) {}

  private get baseUrl(): string {
    return (
      this.config.get<string>('TOPUPNET_BASE_URL') ?? 'http://127.0.0.1:4003'
    ).replace(/\/$/, '');
  }

  private get callbackSecret(): string {
    return (
      this.config.get<string>('TOPUPNET_CALLBACK_SECRET') ??
      'dev-topupnet-callback-secret'
    );
  }

  private get callbackBaseUrl(): string {
    return (
      this.config.get<string>('PAYLINK_CALLBACK_BASE_URL') ??
      'http://127.0.0.1:3000'
    ).replace(/\/$/, '');
  }

  private get timeoutMs(): number {
    const raw = Number(this.config.get<string>('BILLER_TIMEOUT_MS'));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
  }

  async inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    const amount = request.requestedAmount ?? Money.of('50.00');
    let raw: { status: number; text: string };
    try {
      raw = await fetchWithTimeout(
        `${this.baseUrl}/api/validate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            phoneNumber: request.customerReference,
            amount: Number(amount.toString()),
          }),
        },
        this.timeoutMs,
      );
    } catch {
      throw new BadGatewayException('TopUpNet inquiry timed out');
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw.text) as Record<string, unknown>;
    } catch {
      throw new BadGatewayException('TopUpNet returned malformed JSON');
    }

    if (raw.status >= 400 || body.valid === false) {
      throw new BadRequestException(
        asString(body.message, 'TopUpNet validation failed'),
      );
    }

    return {
      billAmount:
        typeof body.amount === 'number' ? Money.of(body.amount) : amount,
      externalRef:
        typeof body.quoteRef === 'string' ? body.quoteRef : undefined,
    };
  }

  async pay(request: BillerPayRequest): Promise<BillerPayResponse> {
    try {
      const raw = await fetchWithTimeout(
        `${this.baseUrl}/api/topup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            phoneNumber: request.customerReference,
            amount: Number(request.amount.toString()),
            referenceNo: request.referenceNo,
            callbackUrl:
              request.callbackUrl ??
              `${this.callbackBaseUrl}/api/v1/callbacks/topupnet`,
          }),
        },
        this.timeoutMs,
      );

      const body = JSON.parse(raw.text) as Record<string, unknown>;
      if (raw.status === 400 || raw.status === 422 || body.status === 'FAILED') {
        return {
          outcome: 'FAILED',
          reason: asString(body.message, 'TopUpNet rejected top-up'),
        };
      }
      if (raw.status >= 500) {
        return { outcome: 'TIMEOUT', reason: 'TopUpNet server error' };
      }
      if (body.status === 'ACCEPTED') {
        return {
          outcome: 'ACCEPTED',
          billerReference:
            typeof body.providerRef === 'string' ? body.providerRef : undefined,
        };
      }
      return { outcome: 'TIMEOUT', reason: 'Unexpected TopUpNet response' };
    } catch {
      return {
        outcome: 'TIMEOUT',
        reason: 'TopUpNet submission timed out or returned malformed response',
      };
    }
  }

  async queryStatus(
    request: BillerStatusQueryRequest,
  ): Promise<BillerPayResponse> {
    try {
      const raw = await fetchWithTimeout(
        `${this.baseUrl}/api/status/${encodeURIComponent(request.referenceNo)}`,
        { method: 'GET' },
        this.timeoutMs,
      );
      const body = JSON.parse(raw.text) as Record<string, unknown>;
      if (body.status === 'SUCCESS') {
        return {
          outcome: 'COMPLETED',
          billerReference:
            typeof body.providerRef === 'string' ? body.providerRef : undefined,
        };
      }
      if (body.status === 'FAILED') {
        return {
          outcome: 'FAILED',
          billerReference:
            typeof body.providerRef === 'string' ? body.providerRef : undefined,
          reason: asString(body.reason, 'TopUpNet reported failure'),
        };
      }
      return { outcome: 'TIMEOUT', reason: 'TopUpNet payment still accepted/pending' };
    } catch {
      return { outcome: 'TIMEOUT', reason: 'TopUpNet status query timed out' };
    }
  }

  verifyCallback(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: unknown,
  ): VerifiedBillerCallback {
    const ts = readHeaderCaseInsensitive(headers, 'x-topupnet-timestamp') ?? '';
    const sig =
      readHeaderCaseInsensitive(headers, 'x-topupnet-signature') ?? '';

    if (!verifyRawBodyHmac(this.callbackSecret, ts, rawBody, sig)) {
      throw new UnauthorizedException('Invalid TopUpNet callback signature');
    }

    if (!parsedBody || typeof parsedBody !== 'object') {
      throw new BadRequestException('Malformed callback payload');
    }

    const payload = parsedBody as Record<string, unknown>;
    const eventKey = payload.eventId;
    const referenceNo = payload.referenceNo;
    const status = payload.status;

    if (
      typeof eventKey !== 'string' ||
      !eventKey.trim() ||
      typeof referenceNo !== 'string' ||
      !referenceNo.trim() ||
      (status !== 'SUCCESS' && status !== 'FAILED')
    ) {
      throw new BadRequestException(
        'Callback payload missing required eventId, referenceNo, or valid status',
      );
    }

    return {
      eventKey: eventKey.trim(),
      referenceNo: referenceNo.trim(),
      billerReference:
        typeof payload.providerRef === 'string'
          ? payload.providerRef
          : undefined,
      outcome: status === 'SUCCESS' ? 'COMPLETED' : 'FAILED',
      reason:
        typeof payload.reason === 'string' ? payload.reason : undefined,
      payload,
    };
  }
}
