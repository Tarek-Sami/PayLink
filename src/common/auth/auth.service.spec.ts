import { jest } from '@jest/globals';
import {
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  AccountStatus,
  Prisma,
  UserRole,
  VerificationLevel,
} from '../../../generated/prisma';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { AuthService } from './auth.service';

describe('AuthService', () => {
  const jwtService = new JwtService({ secret: 'unit-test-secret' });

  it('registers a new customer with BASIC verification, wallet, and audit record', async () => {
    const userCreate = jest.fn().mockResolvedValue({
      id: 1n,
      fullName: 'Tarek Sami',
      email: 'tarek@paylink.local',
      phone: '01012345678',
      role: UserRole.CUSTOMER,
      verificationLevel: VerificationLevel.BASIC,
    });
    const walletCreate = jest.fn().mockResolvedValue({ id: 11n });
    const prismaMock = {
      runInTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
        fn({
          user: { create: userCreate },
          wallet: { create: walletCreate },
        }),
      ),
    } as unknown as PrismaService;
    const recordMock = jest.fn<() => Promise<void>>().mockResolvedValue(undefined);
    const auditMock = {
      record: recordMock,
    } as unknown as AuditService;

    const service = new AuthService(prismaMock, jwtService, auditMock);
    const result = await service.register({
      fullName: 'Tarek Sami',
      email: 'Tarek@paylink.local',
      phone: '01012345678',
      password: 'Password123!',
    });

    expect(result.accessToken).toBeTruthy();
    expect(result.user.email).toBe('tarek@paylink.local');
    expect(result.user.verificationLevel).toBe(VerificationLevel.BASIC);
    expect(walletCreate).toHaveBeenCalledTimes(1);
    expect(recordMock).toHaveBeenCalledTimes(1);
  });

  it('maps P2002 duplicate email/phone to ConflictException', async () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint', {
      code: 'P2002',
      clientVersion: '6.19.0',
    });
    const prismaMock = {
      runInTransaction: jest.fn().mockRejectedValue(p2002),
    } as unknown as PrismaService;
    const auditMock = { record: jest.fn() } as unknown as AuditService;

    const service = new AuthService(prismaMock, jwtService, auditMock);
    await expect(
      service.register({
        fullName: 'Dup User',
        email: 'dup@paylink.local',
        phone: '01012345678',
        password: 'Password123!',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('rejects invalid password with UnauthorizedException and active block with ForbiddenException', async () => {
    const service = new AuthService(
      {} as PrismaService,
      jwtService,
      {} as AuditService,
    );
    const hash = await service.hashPassword('Password123!');

    const findUnique = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({
        id: 2n,
        fullName: 'Blocked User',
        email: 'b@paylink.local',
        passwordHash: hash,
        role: UserRole.CUSTOMER,
        verificationLevel: VerificationLevel.BASIC,
        accountStatus: AccountStatus.BLOCKED,
        blockedUntil: new Date(Date.now() + 60_000),
        blockReason: 'Velocity limit exceeded',
      })
      .mockResolvedValueOnce({
        id: 2n,
        email: 'b@paylink.local',
        passwordHash: hash,
      });

    const auth = new AuthService(
      { user: { findUnique } } as unknown as PrismaService,
      jwtService,
      {} as AuditService,
    );

    await expect(
      auth.login({ email: 'b@paylink.local', password: 'Password123!' }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      auth.login({ email: 'b@paylink.local', password: 'WrongPassword!' }),
    ).rejects.toThrow(UnauthorizedException);
  });
});
