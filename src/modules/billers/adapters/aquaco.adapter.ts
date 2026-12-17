import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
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
  escapeXml,
  fetchWithTimeout,
} from '../utils/biller-http.util';
import { BillerAdapter } from './biller-adapter.interface';

const DEFAULT_TIMEOUT_MS = 10_000;

@Injectable()
export class AquaCoAdapter implements BillerAdapter {
  readonly billerCode = 'AQUACO';
  private readonly xmlParser = new XMLParser({
    ignoreAttributes: true,
    removeNSPrefix: true,
    parseTagValue: false,
  });

  constructor(private readonly config: ConfigService) {}

  private get baseUrl(): string {
    return (
      this.config.get<string>('AQUACO_BASE_URL') ?? 'http://127.0.0.1:4002'
    ).replace(/\/$/, '');
  }

  private get timeoutMs(): number {
    const raw = Number(this.config.get<string>('BILLER_TIMEOUT_MS'));
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_TIMEOUT_MS;
  }

  async inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    const account = escapeXml(request.customerReference);
    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:InquireWaterBillRequest>
      <aq:SubscriberAccount>${account}</aq:SubscriberAccount>
    </aq:InquireWaterBillRequest>
  </soap:Body>
</soap:Envelope>`;

    let raw: { status: number; text: string };
    try {
      raw = await fetchWithTimeout(
        `${this.baseUrl}/soap/water`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'InquireWaterBill',
          },
          body: envelope,
        },
        this.timeoutMs,
      );
    } catch {
      throw new BadGatewayException('AquaCo SOAP inquiry timed out');
    }

    const body = this.parseSoapBody(raw.text, 'InquireWaterBillResponse');
    if (!body) {
      throw new BadGatewayException('AquaCo returned malformed SOAP XML');
    }
    const dueAmount = asOptionalString(body.DueAmount);
    if (body.Status !== 'OK' || !dueAmount) {
      throw new BadRequestException(
        `${asString(body.ErrorCode, 'AQUA_ERR')}: ${asString(body.ErrorMessage, 'Water bill inquiry failed')}`,
      );
    }

    return {
      billAmount: Money.of(dueAmount),
      externalRef: asOptionalString(body.BillRef),
    };
  }

  async pay(request: BillerPayRequest): Promise<BillerPayResponse> {
    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:PayWaterBillRequest>
      <aq:SubscriberAccount>${escapeXml(request.customerReference)}</aq:SubscriberAccount>
      <aq:PaidAmount>${escapeXml(request.amount.toString())}</aq:PaidAmount>
      <aq:PayLinkReference>${escapeXml(request.referenceNo)}</aq:PayLinkReference>
    </aq:PayWaterBillRequest>
  </soap:Body>
</soap:Envelope>`;

    try {
      const raw = await fetchWithTimeout(
        `${this.baseUrl}/soap/water`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'PayWaterBill',
          },
          body: envelope,
        },
        this.timeoutMs,
      );

      const body = this.parseSoapBody(raw.text, 'PayWaterBillResponse');
      if (!body) {
        return {
          outcome: 'TIMEOUT',
          reason: 'AquaCo returned malformed SOAP XML',
        };
      }
      return this.normalizeSoapStatus(raw.status, body);
    } catch {
      return {
        outcome: 'TIMEOUT',
        reason: 'AquaCo SOAP request timed out',
      };
    }
  }

  async queryStatus(
    request: BillerStatusQueryRequest,
  ): Promise<BillerPayResponse> {
    const envelope = `<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
  <soap:Body>
    <aq:GetWaterPaymentStatusRequest>
      <aq:PayLinkReference>${escapeXml(request.referenceNo)}</aq:PayLinkReference>
    </aq:GetWaterPaymentStatusRequest>
  </soap:Body>
</soap:Envelope>`;

    try {
      const raw = await fetchWithTimeout(
        `${this.baseUrl}/soap/water`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'text/xml; charset=utf-8',
            SOAPAction: 'GetWaterPaymentStatus',
          },
          body: envelope,
        },
        this.timeoutMs,
      );

      const body = this.parseSoapBody(
        raw.text,
        'GetWaterPaymentStatusResponse',
      );
      if (!body) {
        return {
          outcome: 'TIMEOUT',
          reason: 'AquaCo status query returned malformed SOAP XML',
        };
      }
      return this.normalizeSoapStatus(raw.status, body);
    } catch {
      return {
        outcome: 'TIMEOUT',
        reason: 'AquaCo status query timed out',
      };
    }
  }

  private parseSoapBody(
    xml: string,
    responseTag: string,
  ): Record<string, unknown> | null {
    if (XMLValidator.validate(xml) !== true) {
      return null;
    }
    try {
      const parsed = this.xmlParser.parse(xml) as {
        Envelope?: { Body?: Record<string, Record<string, unknown>> };
      };
      const payload = parsed?.Envelope?.Body?.[responseTag];
      return payload && typeof payload === 'object' ? payload : null;
    } catch {
      return null;
    }
  }

  private normalizeSoapStatus(
    httpStatus: number,
    body: Record<string, unknown>,
  ): BillerPayResponse {
    if (httpStatus >= 500 || body.Status === 'PENDING') {
      return {
        outcome: 'TIMEOUT',
        reason: asString(
          body.ErrorMessage,
          'AquaCo payment pending or unavailable',
        ),
      };
    }
    if (body.Status === 'REFUSED' || httpStatus === 400 || httpStatus === 422) {
      const code = asString(body.ErrorCode, 'AQUA_ERR_REFUSED');
      const msg = asString(body.ErrorMessage, 'AquaCo refused payment');
      return {
        outcome: 'FAILED',
        reason: `${code}: ${msg}`,
      };
    }
    if (body.Status === 'SETTLED') {
      return {
        outcome: 'COMPLETED',
        billerReference: asOptionalString(body.ReceiptNo),
      };
    }
    return { outcome: 'TIMEOUT', reason: 'Unrecognized AquaCo SOAP status' };
  }
}
