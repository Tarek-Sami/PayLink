import { Injectable } from '@nestjs/common';
import { Prisma } from '../../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';

export interface RecordAuditInput {
  actorUserId?: bigint | null;
  action: string;
  entityType: string;
  entityReference: string;
  reason: string;
  metadata?: Prisma.InputJsonValue;
}

@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    input: RecordAuditInput,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const client = tx ?? this.prisma;
    await client.auditLog.create({
      data: {
        actorUserId: input.actorUserId ?? null,
        action: input.action,
        entityType: input.entityType,
        entityReference: input.entityReference,
        reason: input.reason,
        metadata: input.metadata,
      },
    });
  }

  async findByEntity(entityType: string, entityReference: string) {
    return this.prisma.auditLog.findMany({
      where: { entityType, entityReference },
      orderBy: { createdAt: 'asc' },
    });
  }
}
