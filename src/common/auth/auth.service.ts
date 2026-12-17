import {
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import {
  AccountStatus,
  Prisma,
  UserRole,
  VerificationLevel,
  WalletStatus,
} from '../../../generated/prisma';
import { AuditService } from '../audit/audit.service';
import { PrismaService } from '../prisma/prisma.service';
import { JwtPayload } from './auth.types';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

const BCRYPT_ROUNDS = 10;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwtService: JwtService,
    private readonly auditService: AuditService,
  ) {}

  async hashPassword(plainText: string): Promise<string> {
    return bcrypt.hash(plainText, BCRYPT_ROUNDS);
  }

  async verifyPassword(plainText: string, hash: string): Promise<boolean> {
    return bcrypt.compare(plainText, hash);
  }

  async register(dto: RegisterDto) {
    const email = dto.email.trim().toLowerCase();
    const passwordHash = await this.hashPassword(dto.password);

    try {
      const created = await this.prisma.runInTransaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            fullName: dto.fullName.trim(),
            email,
            phone: dto.phone.trim(),
            passwordHash,
            role: UserRole.CUSTOMER,
            verificationLevel: VerificationLevel.BASIC,
            accountStatus: AccountStatus.ACTIVE,
          },
        });

        const wallet = await tx.wallet.create({
          data: {
            userId: user.id,
            currency: 'EGP',
            status: WalletStatus.ACTIVE,
          },
        });

        await this.auditService.record(
          {
            actorUserId: user.id,
            action: 'ACCOUNT_REGISTERED',
            entityType: 'USER',
            entityReference: user.id.toString(),
            reason: 'Customer self-registration with BASIC verification',
            metadata: {
              role: user.role,
              verificationLevel: user.verificationLevel,
              walletId: wallet.id.toString(),
            },
          },
          tx,
        );

        return { user, wallet };
      });

      const accessToken = await this.signAccessToken({
        sub: created.user.id.toString(),
        email: created.user.email,
        role: created.user.role,
      });

      return {
        accessToken,
        user: {
          id: created.user.id.toString(),
          fullName: created.user.fullName,
          email: created.user.email,
          phone: created.user.phone,
          role: created.user.role,
          verificationLevel: created.user.verificationLevel,
          walletId: created.wallet.id.toString(),
        },
      };
    } catch (error: unknown) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Email or phone is already registered');
      }
      throw error;
    }
  }

  async login(dto: LoginDto) {
    const email = dto.email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const passwordValid = await this.verifyPassword(
      dto.password,
      user.passwordHash,
    );
    if (!passwordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (user.accountStatus === AccountStatus.BLOCKED) {
      const stillBlocked =
        !user.blockedUntil || user.blockedUntil.getTime() > Date.now();
      if (stillBlocked) {
        throw new ForbiddenException(
          user.blockReason ?? 'Account is currently blocked',
        );
      }
    }

    const accessToken = await this.signAccessToken({
      sub: user.id.toString(),
      email: user.email,
      role: user.role,
    });

    return {
      accessToken,
      user: {
        id: user.id.toString(),
        fullName: user.fullName,
        email: user.email,
        role: user.role,
        verificationLevel: user.verificationLevel,
      },
    };
  }

  private signAccessToken(payload: JwtPayload): Promise<string> {
    return this.jwtService.signAsync(payload);
  }
}
