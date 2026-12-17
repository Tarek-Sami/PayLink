import { createHmac, timingSafeEqual } from 'node:crypto';
import express, { Express } from 'express';

export interface MockFaultState {
  electroCoMode:
    | 'OK'
    | 'DECLINED'
    | 'TIMEOUT'
    | 'MALFORMED'
    | 'DELAYED_CONFIRM'
    | 'BAD_RESPONSE_SIG';
  electroCoDelayMs: number;
  aquaCoMode: 'OK' | 'NOT_FOUND' | 'ALREADY_PAID' | 'TIMEOUT' | 'MALFORMED';
  aquaCoDelayMs: number;
  aquaCoBillAmount: string;
  topUpNetMode: 'ACCEPTED_SUCCESS' | 'ACCEPTED_FAILED' | 'REJECTED' | 'TIMEOUT';
  topUpNetDelayMs: number;
  topUpNetAutoCallback: boolean;
  topUpNetCallbackDelayMs: number;
  topUpNetSendDuplicateCallback: boolean;
}

export function createDefaultMockFaultState(): MockFaultState {
  return {
    electroCoMode: 'OK',
    electroCoDelayMs: 0,
    aquaCoMode: 'OK',
    aquaCoDelayMs: 0,
    aquaCoBillAmount: '85.00',
    topUpNetMode: 'ACCEPTED_SUCCESS',
    topUpNetDelayMs: 0,
    topUpNetAutoCallback: false,
    topUpNetCallbackDelayMs: 50,
    topUpNetSendDuplicateCallback: false,
  };
}

function signHmac(
  secret: string,
  ts: string,
  method: string,
  path: string,
  body: string,
): string {
  return createHmac('sha256', secret)
    .update(`${ts}.${method.toUpperCase()}.${path}.${body}`)
    .digest('hex');
}

function verifyHexHmac(expected: string, provided: string): boolean {
  const normalized = provided.trim().toLowerCase();
  if (!/^[0-9a-f]+$/.test(normalized) || normalized.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(expected, 'hex'),
    Buffer.from(normalized, 'hex'),
  );
}

export function createElectroCoMockApp(
  secret: string,
  state: MockFaultState = createDefaultMockFaultState(),
): { app: Express; state: MockFaultState } {
  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody: string }).rawBody = buf.toString('utf8');
      },
    }),
  );

  const txRecords = new Map<
    string,
    { state: string; tx_ref: string; amount_piasters: number }
  >();

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', biller: 'ELECTROCO' });
  });

  app.post('/_mock/faults', (req, res) => {
    Object.assign(state, req.body);
    res.json(state);
  });

  // v1 Mock Endpoints
  app.post('/v1/inquire', (req, res) => {
    const body = req.body as { meterNumber?: string };
    if (!body.meterNumber || !/^[0-9]{6,14}$/.test(body.meterNumber)) {
      res
        .status(400)
        .json({ error: 'VALIDATION_ERROR', message: 'Invalid meterNumber' });
      return;
    }
    res.json({
      meterNumber: body.meterNumber,
      amount: 125.5,
      currency: 'EGP',
      inquiryRef: `ELC1-INQ-${body.meterNumber}`,
    });
  });

  app.post('/v1/pay', async (req, res) => {
    if (state.electroCoDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.electroCoDelayMs));
    }
    const body = req.body as {
      meterNumber: string;
      amount: number;
      reference: string;
    };
    if (state.electroCoMode === 'DECLINED') {
      res
        .status(422)
        .json({ status: 'FAILED', message: 'Meter account suspended' });
      return;
    }
    res.json({
      status: 'PAID',
      transactionId: `ELC1-TX-${body.reference}`,
      amount: body.amount,
    });
  });

  // v2 Signed Endpoints (Piasters)
  app.use('/v2', (req, res, next) => {
    const ts = req.header('x-timestamp') ?? '';
    const sig = req.header('x-signature') ?? '';
    const raw = (req as unknown as { rawBody?: string }).rawBody ?? '';
    const expected = signHmac(secret, ts, req.method, req.originalUrl, raw);
    if (!ts || !verifyHexHmac(expected, sig)) {
      res.status(401).json({
        error: 'INVALID_SIGNATURE',
        message: 'HMAC signature verification failed',
      });
      return;
    }
    next();
  });

  app.post('/v2/electricity/inquiry', (req, res) => {
    const body = req.body as { meter_no?: string };
    if (!body.meter_no || !/^[0-9]{6,14}$/.test(body.meter_no)) {
      res
        .status(400)
        .json({ error: 'VALIDATION_ERROR', message: 'Invalid meter_no' });
      return;
    }
    res.json({
      meter_no: body.meter_no,
      amount_piasters: 12550,
      currency: 'EGP',
      inquiry_ref: `ELC2-INQ-${body.meter_no}`,
    });
  });

  app.post('/v2/electricity/charge', async (req, res) => {
    const body = req.body as {
      meter_no: string;
      amount_piasters: number;
      client_ref: string;
    };

    if (state.electroCoDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.electroCoDelayMs));
    }

    if (state.electroCoMode === 'TIMEOUT') {
      txRecords.set(body.client_ref, {
        state: 'PROCESSING',
        tx_ref: `ELC2-TX-${body.client_ref}`,
        amount_piasters: body.amount_piasters,
      });
      await new Promise((r) => setTimeout(r, 12_000));
      return;
    }

    if (state.electroCoMode === 'DELAYED_CONFIRM') {
      txRecords.set(body.client_ref, {
        state: 'CONFIRMED',
        tx_ref: `ELC2-TX-${body.client_ref}`,
        amount_piasters: body.amount_piasters,
      });
      res.json({
        state: 'PROCESSING',
        tx_ref: `ELC2-TX-${body.client_ref}`,
      });
      return;
    }

    if (state.electroCoMode === 'MALFORMED') {
      res.status(200).type('application/json').send('{malformed');
      return;
    }

    if (state.electroCoMode === 'DECLINED') {
      res.status(422).json({
        state: 'DECLINED',
        error_code: 'METER_SUSPENDED',
        message: 'Meter account suspended',
      });
      return;
    }

    const txRef = `ELC2-TX-${body.client_ref}`;
    txRecords.set(body.client_ref, {
      state: 'CONFIRMED',
      tx_ref: txRef,
      amount_piasters: body.amount_piasters,
    });

    const responseText = JSON.stringify({
      state: 'CONFIRMED',
      tx_ref: txRef,
      charged_piasters: body.amount_piasters,
    });
    const resTs = `${Date.now()}`;
    const resSig =
      state.electroCoMode === 'BAD_RESPONSE_SIG'
        ? '0'.repeat(64)
        : signHmac(
            secret,
            resTs,
            'POST',
            '/v2/electricity/charge',
            responseText,
          );

    res
      .setHeader('X-Response-Timestamp', resTs)
      .setHeader('X-Response-Signature', resSig)
      .type('application/json')
      .send(responseText);
  });

  app.get('/v2/electricity/transactions/:client_ref', (req, res) => {
    const rec = txRecords.get(req.params.client_ref);
    if (!rec) {
      res.json({
        client_ref: req.params.client_ref,
        state: 'DECLINED',
        error_code: 'NOT_FOUND',
        message: 'Transaction not found',
      });
      return;
    }
    res.json({
      client_ref: req.params.client_ref,
      state: rec.state,
      tx_ref: rec.tx_ref,
    });
  });

  return { app, state };
}

export function createAquaCoMockApp(
  state: MockFaultState = createDefaultMockFaultState(),
): { app: Express; state: MockFaultState } {
  const app = express();
  app.use(express.text({ type: ['text/xml', 'application/xml', '*/*'] }));
  app.use(express.json());

  const settledRefs = new Map<string, string>();

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', biller: 'AQUACO' });
  });

  app.post('/_mock/faults', (req, res) => {
    Object.assign(state, req.body);
    res.json(state);
  });

  app.post('/soap/water', async (req, res) => {
    if (state.aquaCoDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.aquaCoDelayMs));
    }
    if (state.aquaCoMode === 'MALFORMED') {
      res.status(200).type('text/xml').send('<soap:Broken><unclosed>');
      return;
    }
    if (state.aquaCoMode === 'TIMEOUT') {
      await new Promise((r) => setTimeout(r, 12_000));
      return;
    }

    const action = req.header('soapaction') ?? '';
    const xmlBody = typeof req.body === 'string' ? req.body : '';

    if (action.includes('InquireWaterBill')) {
      if (state.aquaCoMode === 'NOT_FOUND') {
        res.status(400).type('text/xml').send(`
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
            <soap:Body>
              <aq:InquireWaterBillResponse>
                <aq:Status>REFUSED</aq:Status>
                <aq:ErrorCode>AQUA_ERR_NOT_FOUND</aq:ErrorCode>
                <aq:ErrorMessage>Subscriber account not found</aq:ErrorMessage>
              </aq:InquireWaterBillResponse>
            </soap:Body>
          </soap:Envelope>`);
        return;
      }
      res.type('text/xml').send(`
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
          <soap:Body>
            <aq:InquireWaterBillResponse>
              <aq:Status>OK</aq:Status>
              <aq:DueAmount>${state.aquaCoBillAmount}</aq:DueAmount>
              <aq:BillRef>AQUA-BILL-1001</aq:BillRef>
            </aq:InquireWaterBillResponse>
          </soap:Body>
        </soap:Envelope>`);
      return;
    }

    if (action.includes('PayWaterBill')) {
      const amountMatch = /<aq:PaidAmount>([^<]+)<\/aq:PaidAmount>/.exec(
        xmlBody,
      );
      const refMatch =
        /<aq:PayLinkReference>([^<]+)<\/aq:PayLinkReference>/.exec(xmlBody);
      const paid = Number(amountMatch?.[1] ?? '0');
      const bill = Number(state.aquaCoBillAmount);
      const refNo = refMatch?.[1] ?? 'UNKNOWN';

      if (state.aquaCoMode === 'ALREADY_PAID') {
        res.status(422).type('text/xml').send(`
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
            <soap:Body>
              <aq:PayWaterBillResponse>
                <aq:Status>REFUSED</aq:Status>
                <aq:ErrorCode>AQUA_ERR_ALREADY_PAID</aq:ErrorCode>
                <aq:ErrorMessage>Water bill has already been paid</aq:ErrorMessage>
              </aq:PayWaterBillResponse>
            </soap:Body>
          </soap:Envelope>`);
        return;
      }

      if (paid > bill) {
        res.status(422).type('text/xml').send(`
          <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
            <soap:Body>
              <aq:PayWaterBillResponse>
                <aq:Status>REFUSED</aq:Status>
                <aq:ErrorCode>AQUA_ERR_OVERPAYMENT</aq:ErrorCode>
                <aq:ErrorMessage>Paid amount exceeds outstanding water bill</aq:ErrorMessage>
              </aq:PayWaterBillResponse>
            </soap:Body>
          </soap:Envelope>`);
        return;
      }

      const receipt = `AQUA-RCP-${refNo}`;
      settledRefs.set(refNo, receipt);
      res.type('text/xml').send(`
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
          <soap:Body>
            <aq:PayWaterBillResponse>
              <aq:Status>SETTLED</aq:Status>
              <aq:ReceiptNo>${receipt}</aq:ReceiptNo>
            </aq:PayWaterBillResponse>
          </soap:Body>
        </soap:Envelope>`);
      return;
    }

    const refMatch =
      /<aq:PayLinkReference>([^<]+)<\/aq:PayLinkReference>/.exec(xmlBody);
    const receipt = refMatch?.[1] ? settledRefs.get(refMatch[1]) : undefined;
    if (receipt) {
      res.type('text/xml').send(`
        <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
          <soap:Body>
            <aq:GetWaterPaymentStatusResponse>
              <aq:Status>SETTLED</aq:Status>
              <aq:ReceiptNo>${receipt}</aq:ReceiptNo>
            </aq:GetWaterPaymentStatusResponse>
          </soap:Body>
        </soap:Envelope>`);
      return;
    }

    res.type('text/xml').send(`
      <soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" xmlns:aq="http://aquaco.mock/water">
        <soap:Body>
          <aq:GetWaterPaymentStatusResponse>
            <aq:Status>REFUSED</aq:Status>
            <aq:ErrorCode>AQUA_ERR_NOT_FOUND</aq:ErrorCode>
            <aq:ErrorMessage>Payment reference not found</aq:ErrorMessage>
          </aq:GetWaterPaymentStatusResponse>
        </soap:Body>
      </soap:Envelope>`);
  });

  return { app, state };
}

export function createTopUpNetMockApp(
  callbackSecret: string,
  state: MockFaultState = createDefaultMockFaultState(),
): {
  app: Express;
  state: MockFaultState;
  signCallback: (rawBody: string, ts?: string) => { ts: string; sig: string };
} {
  const app = express();
  app.use(express.json());

  const records = new Map<
    string,
    { providerRef: string; status: 'ACCEPTED' | 'SUCCESS' | 'FAILED'; reason?: string }
  >();

  function signCallback(rawBody: string, ts = `${Date.now()}`) {
    const sig = createHmac('sha256', callbackSecret)
      .update(`${ts}.${rawBody}`)
      .digest('hex');
    return { ts, sig };
  }

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', biller: 'TOPUPNET' });
  });

  app.post('/_mock/faults', (req, res) => {
    Object.assign(state, req.body);
    res.json(state);
  });

  app.post('/api/validate', (req, res) => {
    const body = req.body as { phoneNumber?: string; amount?: number };
    if (!body.phoneNumber || !/^01[0125][0-9]{8}$/.test(body.phoneNumber)) {
      res
        .status(400)
        .json({ valid: false, message: 'Invalid mobile phone number' });
      return;
    }
    res.json({
      valid: true,
      amount: body.amount ?? 50,
      quoteRef: `TOP-Q-${body.phoneNumber}`,
    });
  });

  app.post('/api/topup', async (req, res) => {
    if (state.topUpNetDelayMs > 0) {
      await new Promise((r) => setTimeout(r, state.topUpNetDelayMs));
    }
    if (state.topUpNetMode === 'TIMEOUT') {
      await new Promise((r) => setTimeout(r, 12_000));
      return;
    }
    const body = req.body as {
      referenceNo: string;
      callbackUrl?: string;
    };
    if (state.topUpNetMode === 'REJECTED') {
      res
        .status(422)
        .json({ status: 'FAILED', message: 'Subscriber line deactivated' });
      return;
    }

    const providerRef = `TOP-PROV-${body.referenceNo}`;
    const finalStatus =
      state.topUpNetMode === 'ACCEPTED_FAILED' ? 'FAILED' : 'SUCCESS';
    records.set(body.referenceNo, {
      providerRef,
      status: 'ACCEPTED',
    });

    if (state.topUpNetAutoCallback && body.callbackUrl) {
      const cbUrl = body.callbackUrl;
      const eventId = `evt-${body.referenceNo}`;
      const dispatch = async () => {
        records.set(body.referenceNo, {
          providerRef,
          status: finalStatus,
          reason:
            finalStatus === 'FAILED' ? 'Carrier rejected recharge' : undefined,
        });
        const payload = JSON.stringify({
          eventId,
          providerRef,
          referenceNo: body.referenceNo,
          status: finalStatus,
          reason:
            finalStatus === 'FAILED' ? 'Carrier rejected recharge' : null,
          occurredAt: new Date().toISOString(),
        });
        const { ts, sig } = signCallback(payload);
        await fetch(cbUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-TopUpNet-Timestamp': ts,
            'X-TopUpNet-Signature': sig,
          },
          body: payload,
        }).catch(() => undefined);

        if (state.topUpNetSendDuplicateCallback) {
          await fetch(cbUrl, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-TopUpNet-Timestamp': ts,
              'X-TopUpNet-Signature': sig,
            },
            body: payload,
          }).catch(() => undefined);
        }
      };

      setTimeout(() => void dispatch(), state.topUpNetCallbackDelayMs);
    } else {
      // Allow status query to reflect target outcome
      records.set(body.referenceNo, {
        providerRef,
        status: finalStatus,
        reason:
          finalStatus === 'FAILED' ? 'Carrier rejected recharge' : undefined,
      });
    }

    res.status(202).json({ status: 'ACCEPTED', providerRef });
  });

  app.get('/api/status/:referenceNo', (req, res) => {
    const rec = records.get(req.params.referenceNo);
    if (!rec) {
      res.json({
        referenceNo: req.params.referenceNo,
        status: 'FAILED',
        reason: 'Reference not found',
      });
      return;
    }
    res.json({
      referenceNo: req.params.referenceNo,
      providerRef: rec.providerRef,
      status: rec.status,
      reason: rec.reason,
    });
  });

  return { app, state, signCallback };
}
