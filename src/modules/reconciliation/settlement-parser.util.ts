import { BadRequestException } from '@nestjs/common';
import { Money } from '../../common/money/money';

export interface ParsedSettlementItem {
  externalReference: string;
  paymentReference?: string;
  amount: Money;
  paymentStatus: string;
  settledAt?: string;
}

const SETTLED_STATUS_SET = new Set([
  'SETTLED',
  'SUCCESS',
  'SUCCEEDED',
  'PAID',
  'COMPLETED',
]);

export function normalizeSettlementStatus(rawStatus: string): string {
  const upper = rawStatus.trim().toUpperCase();
  if (!upper) {
    throw new BadRequestException('Settlement row is missing payment status');
  }
  return upper;
}

export function isSettlementSettledStatus(normalizedStatus: string): boolean {
  return SETTLED_STATUS_SET.has(normalizedStatus);
}

function splitCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  fields.push(current.trim());
  return fields;
}

export function parseCsvSettlement(csvText: string): ParsedSettlementItem[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new BadRequestException(
      'CSV settlement file must contain a header row and at least one data row',
    );
  }

  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const idxExt = headers.indexOf('external_reference');
  const idxPayRef = headers.indexOf('payment_reference');
  const idxAmount = headers.indexOf('amount');
  const idxStatus = headers.indexOf('status');
  const idxSettledAt = headers.indexOf('settled_at');

  if (idxExt === -1 || idxAmount === -1 || idxStatus === -1) {
    throw new BadRequestException(
      'CSV header must include external_reference, amount, and status columns',
    );
  }

  const items: ParsedSettlementItem[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = splitCsvLine(lines[i]);
    const externalReference = cols[idxExt] ?? '';
    if (!externalReference) {
      throw new BadRequestException(
        `CSV row ${i + 1} missing external_reference`,
      );
    }

    const rawAmount = cols[idxAmount] ?? '';
    let amount: Money;
    try {
      amount = Money.of(rawAmount);
    } catch {
      throw new BadRequestException(
        `CSV row ${i + 1} has invalid decimal amount: ${rawAmount}`,
      );
    }
    if (!amount.isPositive()) {
      throw new BadRequestException(
        `CSV row ${i + 1} amount must be positive`,
      );
    }

    const paymentStatus = normalizeSettlementStatus(cols[idxStatus] ?? '');
    const paymentReference =
      idxPayRef !== -1 && cols[idxPayRef] ? cols[idxPayRef] : undefined;
    const settledAt =
      idxSettledAt !== -1 && cols[idxSettledAt]
        ? cols[idxSettledAt]
        : undefined;

    items.push({
      externalReference,
      paymentReference,
      amount,
      paymentStatus,
      settledAt,
    });
  }

  return items;
}

export function parseJsonSettlement(
  rawJson: unknown,
): ParsedSettlementItem[] {
  let rows: unknown = rawJson;
  if (typeof rawJson === 'string') {
    try {
      rows = JSON.parse(rawJson);
    } catch {
      throw new BadRequestException('Invalid JSON settlement payload');
    }
  }
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new BadRequestException(
      'JSON settlement payload must be a non-empty array of records',
    );
  }

  return rows.map((entry, idx) => {
    if (!entry || typeof entry !== 'object') {
      throw new BadRequestException(`JSON settlement record ${idx} is invalid`);
    }
    const obj = entry as Record<string, unknown>;
    const extRaw = obj.externalReference ?? obj.external_reference;
    const payRefRaw = obj.paymentReference ?? obj.payment_reference;
    const statusRaw = obj.status ?? obj.paymentStatus;
    const amountRaw = obj.amount;
    const settledAtRaw = obj.settledAt ?? obj.settled_at;

    if (typeof extRaw !== 'string' || !extRaw.trim()) {
      throw new BadRequestException(
        `JSON settlement record ${idx} missing externalReference`,
      );
    }
    if (typeof statusRaw !== 'string') {
      throw new BadRequestException(
        `JSON settlement record ${idx} missing status`,
      );
    }
    if (typeof amountRaw !== 'string' && typeof amountRaw !== 'number') {
      throw new BadRequestException(
        `JSON settlement record ${idx} missing amount`,
      );
    }

    let amount: Money;
    try {
      amount = Money.of(String(amountRaw));
    } catch {
      throw new BadRequestException(
        `JSON settlement record ${idx} has invalid amount`,
      );
    }
    if (!amount.isPositive()) {
      throw new BadRequestException(
        `JSON settlement record ${idx} amount must be positive`,
      );
    }

    return {
      externalReference: extRaw.trim(),
      paymentReference:
        typeof payRefRaw === 'string' && payRefRaw.trim()
          ? payRefRaw.trim()
          : undefined,
      amount,
      paymentStatus: normalizeSettlementStatus(statusRaw),
      settledAt:
        typeof settledAtRaw === 'string' && settledAtRaw.trim()
          ? settledAtRaw.trim()
          : undefined,
    };
  });
}
