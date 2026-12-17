import { Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { ConfigService } from '@nestjs/config';
import express from 'express';
import { BillerProtocol } from '../../../../generated/prisma';
import { Money } from '../../../common/money/money';
import { AquaCoAdapter } from './aquaco.adapter';

describe('AquaCoAdapter (TDD SOAP/XML)', () => {
  let server: Server;
  let baseUrl: string;
  let mode: 'OK' | 'OVERPAYMENT' | 'MALFORMED' | 'DELAY' = 'OK';

  beforeAll(async () => {
    const app = express();
    app.use(express.text({ type: ['text/xml', 'application/xml', '*/*'] }));

    app.post('/soap/water', async (req, res) => {
      const action = req.header('soapaction') ?? '';
      if (mode === 'DELAY') {
        await new Promise((r) => setTimeout(r, 250));
      }
      if (mode === 'MALFORMED') {
        res.status(200).type('text/xml').send('<soap:Broken><unclosed>');
        return;
      }

      if (action.includes('InquireWaterBill')) {
        res.type('text/xml').send(`
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
            <soap:Body>
              <aq:InquireWaterBillResponse>
                <aq:Status>OK</aq:Status>
                <aq:DueAmount>85.00</aq:DueAmount>
                <aq:BillRef>AQUA-BILL-1</aq:BillRef>
              </aq:InquireWaterBillResponse>
            </soap:Body>
          </soap:Envelope>
        `);
        return;
      }

      if (action.includes('PayWaterBill')) {
        if (mode === 'OVERPAYMENT') {
          res.status(422).type('text/xml').send(`
            <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
              <soap:Body>
                <aq:PayWaterBillResponse>
                  <aq:Status>REFUSED</aq:Status>
                  <aq:ErrorCode>AQUA_ERR_OVERPAYMENT</aq:ErrorCode>
                  <aq:ErrorMessage>Paid amount exceeds outstanding water bill</aq:ErrorMessage>
                </aq:PayWaterBillResponse>
              </soap:Body>
            </soap:Envelope>
          `);
          return;
        }
        res.type('text/xml').send(`
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
            <soap:Body>
              <aq:PayWaterBillResponse>
                <aq:Status>SETTLED</aq:Status>
                <aq:ReceiptNo>AQUA-RCP-1</aq:ReceiptNo>
              </aq:PayWaterBillResponse>
            </soap:Body>
          </soap:Envelope>
        `);
        return;
      }

      res.type('text/xml').send(`
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
          <soap:Body>
            <aq:GetWaterPaymentStatusResponse>
              <aq:Status>REFUSED</aq:Status>
              <aq:ErrorCode>AQUA_ERR_NOT_FOUND</aq:ErrorCode>
              <aq:ErrorMessage>No payment found</aq:ErrorMessage>
            </aq:GetWaterPaymentStatusResponse>
          </soap:Body>
        </soap:Envelope>
      `);
    });

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    mode = 'OK';
  });

  function makeAdapter(timeoutMs = 1500) {
    return new AquaCoAdapter({
      get: <T>(key: string) =>
        ({
          AQUACO_BASE_URL: baseUrl,
          BILLER_TIMEOUT_MS: `${timeoutMs}`,
        })[key] as unknown as T,
    } as ConfigService);
  }

  it('translates SOAP/XML inquiry and settlement responses', async () => {
    const adapter = makeAdapter();
    const inq = await adapter.inquire({
      billerCode: 'AQUACO',
      protocol: BillerProtocol.SOAP_XML,
      serviceCode: 'WATER_BILL',
      customerReference: 'WTR-1001',
    });
    expect(inq.billAmount.toString()).toBe('85.00');
    expect(inq.externalRef).toBe('AQUA-BILL-1');

    const pay = await adapter.pay({
      paymentId: 1n,
      referenceNo: 'PAY-W-1',
      billerCode: 'AQUACO',
      protocol: BillerProtocol.SOAP_XML,
      serviceCode: 'WATER_BILL',
      customerReference: 'WTR-1001',
      amount: Money.of('85.00'),
    });
    expect(pay.outcome).toBe('COMPLETED');
    expect(pay.billerReference).toBe('AQUA-RCP-1');
  });

  it('normalizes AQUA_ERR_OVERPAYMENT refusal, timeout, and malformed XML safely', async () => {
    const adapter = makeAdapter(80);

    mode = 'OVERPAYMENT';
    const refused = await adapter.pay({
      paymentId: 2n,
      referenceNo: 'PAY-W-2',
      billerCode: 'AQUACO',
      protocol: BillerProtocol.SOAP_XML,
      serviceCode: 'WATER_BILL',
      customerReference: 'WTR-1001',
      amount: Money.of('200.00'),
    });
    expect(refused.outcome).toBe('FAILED');
    expect(refused.reason).toContain('AQUA_ERR_OVERPAYMENT');

    mode = 'DELAY';
    const timedOut = await adapter.pay({
      paymentId: 3n,
      referenceNo: 'PAY-W-3',
      billerCode: 'AQUACO',
      protocol: BillerProtocol.SOAP_XML,
      serviceCode: 'WATER_BILL',
      customerReference: 'WTR-1001',
      amount: Money.of('85.00'),
    });
    expect(timedOut.outcome).toBe('TIMEOUT');

    mode = 'MALFORMED';
    const malformed = await adapter.pay({
      paymentId: 4n,
      referenceNo: 'PAY-W-4',
      billerCode: 'AQUACO',
      protocol: BillerProtocol.SOAP_XML,
      serviceCode: 'WATER_BILL',
      customerReference: 'WTR-1001',
      amount: Money.of('85.00'),
    });
    expect(malformed.outcome).toBe('TIMEOUT');

    mode = 'OK';
    const status = await adapter.queryStatus({
      paymentId: 3n,
      referenceNo: 'PAY-W-3',
      billerCode: 'AQUACO',
    });
    expect(status.outcome).toBe('FAILED');
  });
});
