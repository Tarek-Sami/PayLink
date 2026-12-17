import { jest } from '@jest/globals';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import {
  TopUpMethod,
  UserRole,
  VerificationLevel,
} from '../../../generated/prisma';
import { AuthController } from '../../common/auth/auth.controller';
import { AuthService } from '../../common/auth/auth.service';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { RegisterDto } from '../../common/auth/dto/register.dto';
import { AccountsController } from './accounts.controller';
import { AccountsService } from './accounts.service';
import { TopUpWalletDto } from './dto/accounts.dto';
import { WalletService } from './wallet.service';
import { WalletsController } from './wallets.controller';

describe('AccountsController, WalletsController & AuthController', () => {
  const customer: AuthenticatedUser = {
    userId: '10',
    email: 'cust@paylink.test',
    role: UserRole.CUSTOMER,
  };
  const admin: AuthenticatedUser = {
    userId: '1',
    email: 'admin@paylink.test',
    role: UserRole.ADMIN,
  };

  it('AccountsController and WalletsController convert identifiers and delegate properly', async () => {
    const getProfileMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ id: '10' });
    const upgradeMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ verificationLevel: VerificationLevel.VERIFIED });
    const blockMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: 'BLOCKED' });
    const unblockMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ status: 'ACTIVE' });
    const topUpMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ availableBalance: '200.00' });
    const ledgerMock = jest
      .fn<() => Promise<unknown[]>>()
      .mockResolvedValue([]);
    const accountsSvc = {
      getProfile: getProfileMock,
      upgradeVerification: upgradeMock,
      blockAccount: blockMock,
      unblockAccount: unblockMock,
      topUpWallet: topUpMock,
      getSerializedLedger: ledgerMock,
    } as unknown as AccountsService;

    const accountsCtrl = new AccountsController(accountsSvc);
    await accountsCtrl.getProfile(customer);
    expect(getProfileMock).toHaveBeenCalledWith(10n);

    await accountsCtrl.upgradeVerification(customer, {
      verificationLevel: VerificationLevel.VERIFIED,
    });
    expect(upgradeMock).toHaveBeenCalledWith(10n, {
      verificationLevel: VerificationLevel.VERIFIED,
    });

    await accountsCtrl.blockAccount(10, admin, { reason: 'AML review' });
    expect(blockMock).toHaveBeenCalledWith(10n, 1n, { reason: 'AML review' });

    await accountsCtrl.unblockAccount(10, admin, { reason: 'Cleared' });
    expect(unblockMock).toHaveBeenCalledWith(10n, 1n, { reason: 'Cleared' });

    const getSummaryMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ availableBalance: '100.00' });
    const walletsCtrl = new WalletsController(
      { getWalletSummary: getSummaryMock } as unknown as WalletService,
      accountsSvc,
    );

    await walletsCtrl.getMyWallet(customer);
    expect(getSummaryMock).toHaveBeenCalledWith(10n);

    await walletsCtrl.topUp(customer, {
      method: TopUpMethod.CARD_SIMULATED,
      amount: '100.00',
    });
    expect(topUpMock).toHaveBeenCalledWith(10n, UserRole.CUSTOMER, {
      method: TopUpMethod.CARD_SIMULATED,
      amount: '100.00',
    });

    await walletsCtrl.getMyLedger(customer);
    expect(ledgerMock).toHaveBeenCalledWith(10n);
  });

  it('AuthController delegates register, login, and me and validates RegisterDto / TopUpWalletDto', async () => {
    const registerMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ accessToken: 'jwt' });
    const loginMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({ accessToken: 'jwt' });

    const authCtrl = new AuthController({
      register: registerMock,
      login: loginMock,
    } as unknown as AuthService);

    await authCtrl.register({
      fullName: 'Tarek',
      email: 'tarek@paylink.test',
      phone: '01012345678',
      password: 'Password123!',
    });
    expect(registerMock).toHaveBeenCalledTimes(1);

    await authCtrl.login({
      email: 'tarek@paylink.test',
      password: 'Password123!',
    });
    expect(loginMock).toHaveBeenCalledTimes(1);

    expect(authCtrl.me(customer)).toEqual(customer);

    const pipe = new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    });
    await expect(
      pipe.transform(
        { email: 'bad-email', password: '123' },
        { type: 'body', metatype: RegisterDto },
      ),
    ).rejects.toThrow(BadRequestException);

    await expect(
      pipe.transform(
        { method: 'CRYPTO', amount: '10.00' },
        { type: 'body', metatype: TopUpWalletDto },
      ),
    ).rejects.toThrow(BadRequestException);
  });
});
