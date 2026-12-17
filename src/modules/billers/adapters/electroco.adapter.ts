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
} from '../../payments/ports/biller-gateway.port';
import {
  asOptionalString,
  asString,
  fetchWithTimeout,
  signHmacSha256,
  verifyHmacSha256,
} from '../utils/biller-http.util';
import { BillerAdapter } from './biller-adapter.interface';

const DEFAULT_TIMEOUT_MS = 10_000;

@Injectable()
export class ElectroCoAdapter implements BillerAdapter {
  readonly billerCode = 'ELECTROCO';

  constructor(private readonly config: ConfigService) {}

  private get baseUrl(): string {
    return (
      this.config.get<string>('ELECTROCO_BASE_URL') ?? 'http://127.0.0.1:4001'
    ).replace(/\/$/, '');
  }

  private get apiVersion(): 'v1' | 'v2' {
    const raw = (
      this.config.get<string>('ELECTROCO_API_VERSION') ?? 'v2'
    ).toLowerCase();
    return raw === 'v1' ? 'v1' : 'v2';
  }

  private get v2Secret(): string {
    return (
      this.config.get<string>('ELECTROCO_V2_SECRET') ??
      'dev-electroco-v2-secret'
    );
  }

  private get timeoutMs(): number {
    const raw = Number(this.config.get<string>('BILLER_TIMEOUT_MS'));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
  }

  async inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    if (this.apiVersion === 'v1') {
      const res = await this.postJson('/v1/inquire', {
        meterNumber: request.customerReference,
      });
      if (res.status === 400 || res.status === 422) {
        throw new BadRequestException(
          asString(res.body.message, 'Invalid ElectroCo inquiry'),
        );
      }
      if (res.status >= 400 || typeof res.body.amount !== 'number') {
        throw new BadGatewayException('ElectroCo v1 inquiry failed');
      }
      return {
        billAmount: Money.of(res.body.amount),
        externalRef:
          typeof res.body.inquiryRef === 'string'
            ? res.body.inquiryRef
            : undefined,
      };
    }

    const res = await this.postSignedV2('/v2/electricity/inquiry', {
      meter_no: request.customerReference,
    });
    if (res.status === 401) {
      throw new UnauthorizedException('ElectroCo v2 signature rejected');
    }
    if (res.status === 400 || res.status === 422) {
      throw new BadRequestException(
        asString(res.body.message, 'Invalid ElectroCo v2 inquiry'),
      );
    }
    if (res.status >= 400 || typeof res.body.amount_piasters !== 'number') {
      throw new BadGatewayException('ElectroCo v2 inquiry failed');
    }

    return {
      billAmount: Money.fromPiasters(res.body.amount_piasters),
      externalRef:
        typeof res.body.inquiry_ref === 'string'
          ? res.body.inquiry_ref
          : undefined,
    };
  }

  async pay(request: BillerPayRequest): Promise<BillerPayResponse> {
    if (this.apiVersion === 'v1') {
      try {
        const res = await this.postJson('/v1/pay', {
          meterNumber: request.customerReference,
          amount: Number(request.amount.toString()),
          reference: request.referenceNo,
        });
        return this.normalizeV1Status(res.status, res.body);
      } catch {
        return {
          outcome: 'TIMEOUT',
          reason: 'ElectroCo v1 request timed out or returned malformed payload',
        };
      }
    }

    try {
      const path = '/v2/electricity/charge';
      const res = await this.postSignedV2(path, {
        meter_no: request.customerReference,
        amount_piasters: request.amount.toPiasters(),
        client_ref: request.referenceNo,
      });

      if (!this.verifyResponseSignatureIfPresent('POST', path, res)) {
        return {
          outcome: 'TIMEOUT',
          reason: 'ElectroCo v2 response signature verification failed',
        };
      }

      return this.normalizeV2Status(res.status, res.body);
    } catch {
      return {
        outcome: 'TIMEOUT',
        reason: 'ElectroCo v2 request timed out or returned malformed payload',
      };
    }
  }

  async queryStatus(
    request: BillerStatusQueryRequest,
  ): Promise<BillerPayResponse> {
    if (this.apiVersion === 'v1') {
      try {
        const path = `/v1/status/${encodeURIComponent(request.referenceNo)}`;
        const raw = await fetchWithTimeout(
          `${this.baseUrl}${path}`,
          { method: 'GET' },
          this.timeoutMs,
        );
        const body = JSON.parse(raw.text) as Record<string, unknown>;
        return this.normalizeV1Status(raw.status, body);
      } catch {
        return {
          outcome: 'TIMEOUT',
          reason: 'ElectroCo v1 status query timed out or malformed',
        };
      }
    }

    try {
      const path = `/v2/electricity/transactions/${encodeURIComponent(request.referenceNo)}`;
      const ts = `${Date.now()}`;
      const sig = signHmacSha256(this.v2Secret, ts, 'GET', path, '');
      const raw = await fetchWithTimeout(
        `${this.baseUrl}${path}`,
        {
          method: 'GET',
          headers: {
            'X-Timestamp': ts,
            'X-Signature': sig,
          },
        },
        this.timeoutMs,
      );
      const body = JSON.parse(raw.text) as Record<string, unknown>;
      return this.normalizeV2Status(raw.status, body);
    } catch {
      return {
        outcome: 'TIMEOUT',
        reason: 'ElectroCo v2 status query timed out or malformed',
      };
    }
  }

  private async postJson(path: string, payload: Record<string, unknown>) {
    const raw = await fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      this.timeoutMs,
    );
    const body = JSON.parse(raw.text) as Record<string, unknown>;
    return { status: raw.status, text: raw.text, headers: raw.headers, body };
  }

  private async postSignedV2(path: string, payload: Record<string, unknown>) {
    const rawBody = JSON.stringify(payload);
    const ts = `${Date.now()}`;
    const sig = signHmacSha256(this.v2Secret, ts, 'POST', path, rawBody);
    const raw = await fetchWithTimeout(
      `${this.baseUrl}${path}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Timestamp': ts,
          'X-Signature': sig,
        },
        body: rawBody,
      },
      this.timeoutMs,
    );
    const body = JSON.parse(raw.text) as Record<string, unknown>;
    return { status: raw.status, text: raw.text, headers: raw.headers, body };
  }

  private verifyResponseSignatureIfPresent(
    method: string,
    path: string,
    res: { headers: Headers; text: string },
  ): boolean {
    const sig = res.headers.get('x-response-signature');
    const ts = res.headers.get('x-response-timestamp');
    if (!sig && !ts) {
      return true;
    }
    return verifyHmacSha256(
      this.v2Secret,
      ts ?? '',
      method,
      path,
      res.text,
      sig ?? '',
    );
  }

  private normalizeV1Status(
    status: number,
    body: Record<string, unknown>,
  ): BillerPayResponse {
    if (status === 401) {
      return { outcome: 'FAILED', reason: 'ElectroCo authentication failed' };
    }
    if (status === 400 || status === 422 || body.status === 'FAILED') {
      return {
        outcome: 'FAILED',
        billerReference: asOptionalString(body.transactionId),
        reason: asString(
          body.message ?? body.error,
          'ElectroCo payment failed',
        ),
      };
    }
    if (body.status === 'PENDING') {
      return { outcome: 'TIMEOUT', reason: 'ElectroCo payment pending' };
    }
    if (status >= 500) {
      return { outcome: 'TIMEOUT', reason: 'ElectroCo temporary server error' };
    }
    if (body.status === 'PAID') {
      return {
        outcome: 'COMPLETED',
        billerReference:
          typeof body.transactionId === 'string'
            ? body.transactionId
            : undefined,
      };
    }
    return { outcome: 'TIMEOUT', reason: 'Unrecognized ElectroCo v1 response' };
  }

  private normalizeV2Status(
    status: number,
    body: Record<string, unknown>,
  ): BillerPayResponse {
    if (status === 401) {
      return {
        outcome: 'FAILED',
        reason: 'ElectroCo v2 signature authentication failed',
      };
    }
    if (status === 400 || status === 422 || body.state === 'DECLINED') {
      return {
        outcome: 'FAILED',
        billerReference: asOptionalString(body.tx_ref),
        reason: asString(
          body.message ?? body.error_code,
          'ElectroCo v2 payment declined',
        ),
      };
    }
    if (body.state === 'PROCESSING') {
      return { outcome: 'TIMEOUT', reason: 'ElectroCo v2 payment processing' };
    }
    if (status >= 500) {
      return {
        outcome: 'TIMEOUT',
        reason: 'ElectroCo v2 temporary server error',
      };
    }
    if (body.state === 'CONFIRMED') {
      return {
        outcome: 'COMPLETED',
        billerReference:
          typeof body.tx_ref === 'string' ? body.tx_ref : undefined,
      };
    }
    return { outcome: 'TIMEOUT', reason: 'Unrecognized ElectroCo v2 response' };
  }
}
