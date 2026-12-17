import { jest } from '@jest/globals';
import { AuditService } from './audit.service';
import { PrismaService } from '../prisma/prisma.service';

describe('AuditService', () => {
  it('writes an audit entry with actor, entity, action, and reason', async () => {
    const createMock = jest.fn().mockResolvedValue({ id: 1n });
    const prismaMock = {
      auditLog: { create: createMock, findMany: jest.fn() },
    } as unknown as PrismaService;

    const service = new AuditService(prismaMock);
    await service.record({
      actorUserId: 42n,
      action: 'WALLET_TOPUP',
      entityType: 'WALLET',
      entityReference: '7',
      reason: 'Card top-up',
      metadata: { amount: '100.00' },
    });

    expect(createMock).toHaveBeenCalledWith({
      data: {
        actorUserId: 42n,
        action: 'WALLET_TOPUP',
        entityType: 'WALLET',
        entityReference: '7',
        reason: 'Card top-up',
        metadata: { amount: '100.00' },
      },
    });
  });
});
