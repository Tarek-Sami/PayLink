import { BadRequestException, Injectable } from '@nestjs/common';
import {
  BillerGatewayPort,
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerPayResponse,
  BillerStatusQueryRequest,
  VerifiedBillerCallback,
} from '../payments/ports/biller-gateway.port';
import { BillerAdapterFactory } from './biller-adapter.factory';

@Injectable()
export class BillerGatewayService implements BillerGatewayPort {
  constructor(private readonly adapterFactory: BillerAdapterFactory) {}

  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse> {
    return this.adapterFactory.getAdapter(request.billerCode).inquire(request);
  }

  pay(request: BillerPayRequest): Promise<BillerPayResponse> {
    return this.adapterFactory.getAdapter(request.billerCode).pay(request);
  }

  queryStatus(request: BillerStatusQueryRequest): Promise<BillerPayResponse> {
    return this.adapterFactory
      .getAdapter(request.billerCode)
      .queryStatus(request);
  }

  verifyAndParseCallback(
    billerCode: string,
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: unknown,
  ): VerifiedBillerCallback {
    const adapter = this.adapterFactory.getAdapter(billerCode);
    if (!adapter.verifyCallback) {
      throw new BadRequestException(
        `Biller ${billerCode} does not support asynchronous callbacks`,
      );
    }
    return adapter.verifyCallback(headers, rawBody, parsedBody);
  }
}
