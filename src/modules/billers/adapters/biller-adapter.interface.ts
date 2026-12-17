import {
  BillerInquiryRequest,
  BillerInquiryResponse,
  BillerPayRequest,
  BillerPayResponse,
  BillerStatusQueryRequest,
  VerifiedBillerCallback,
} from '../../payments/ports/biller-gateway.port';

export interface BillerAdapter {
  readonly billerCode: string;
  inquire(request: BillerInquiryRequest): Promise<BillerInquiryResponse>;
  pay(request: BillerPayRequest): Promise<BillerPayResponse>;
  queryStatus(request: BillerStatusQueryRequest): Promise<BillerPayResponse>;
  verifyCallback?(
    headers: Record<string, string | string[] | undefined>,
    rawBody: string,
    parsedBody: unknown,
  ): VerifiedBillerCallback;
}
