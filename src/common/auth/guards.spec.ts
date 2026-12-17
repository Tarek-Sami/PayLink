import { jest } from '@jest/globals';
import {
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { UserRole } from '../../../generated/prisma';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';

function makeHttpContext(
  headers: Record<string, string | undefined>,
  user?: { userId: string; email: string; role: UserRole },
): { ctx: ExecutionContext; request: Record<string, unknown> } {
  const request: Record<string, unknown> = { headers, user };
  const ctx = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => request,
    }),
  } as unknown as ExecutionContext;
  return { ctx, request };
}

describe('JwtAuthGuard & RolesGuard', () => {
  it('allows @Public routes without Authorization header', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(true),
    } as unknown as Reflector;
    const jwt = new JwtService({ secret: 'test-secret' });
    const guard = new JwtAuthGuard(jwt, reflector);
    const { ctx } = makeHttpContext({});

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
  });

  it('rejects missing bearer token with 401 Unauthorized', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const jwt = new JwtService({ secret: 'test-secret' });
    const guard = new JwtAuthGuard(jwt, reflector);
    const { ctx } = makeHttpContext({});

    await expect(guard.canActivate(ctx)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it('attaches authenticated user claims for a valid JWT', async () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue(false),
    } as unknown as Reflector;
    const jwt = new JwtService({ secret: 'test-secret' });
    const token = await jwt.signAsync({
      sub: '10',
      email: 'user@paylink.local',
      role: UserRole.CUSTOMER,
    });
    const guard = new JwtAuthGuard(jwt, reflector);
    const { ctx, request } = makeHttpContext({
      authorization: `Bearer ${token}`,
    });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(request.user).toEqual({
      userId: '10',
      email: 'user@paylink.local',
      role: UserRole.CUSTOMER,
    });
  });

  it('enforces role checks in RolesGuard (403 on mismatch, true on match)', () => {
    const reflector = {
      getAllAndOverride: jest.fn().mockReturnValue([UserRole.ADMIN]),
    } as unknown as Reflector;
    const rolesGuard = new RolesGuard(reflector);

    const customerCtx = makeHttpContext(
      {},
      { userId: '1', email: 'c@paylink.local', role: UserRole.CUSTOMER },
    ).ctx;
    expect(() => rolesGuard.canActivate(customerCtx)).toThrow(
      ForbiddenException,
    );

    const adminCtx = makeHttpContext(
      {},
      { userId: '2', email: 'a@paylink.local', role: UserRole.ADMIN },
    ).ctx;
    expect(rolesGuard.canActivate(adminCtx)).toBe(true);
  });
});
