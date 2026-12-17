import { jest } from '@jest/globals';
import {
  BillerProtocol,
  CatalogStatus,
  FeeType,
  RuleScope,
  UserRole,
  VerificationLevel,
} from '../../../generated/prisma';
import type { AuthenticatedUser } from '../../common/auth/auth.types';
import { FeesController } from '../fees/fees.controller';
import { FeeService } from '../fees/fee.service';
import { FraudCheckService } from '../fraud/fraud-check.service';
import { FraudPolicyController } from '../fraud/fraud-policy.controller';
import { Money } from '../../common/money/money';
import { CatalogController } from './catalog.controller';
import { CatalogService } from './catalog.service';

describe('Catalog, Fees & Fraud Controllers', () => {
  const admin: AuthenticatedUser = {
    userId: '1',
    email: 'admin@paylink.test',
    role: UserRole.ADMIN,
  };

  it('CatalogController forwards catalog read and admin mutation requests', async () => {
    const listActiveMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const getServiceMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const listAllMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const createBillerMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const updateBillerMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const createServiceMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const updateServiceMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});

    const ctrl = new CatalogController({
      listActiveBillers: listActiveMock,
      getServiceById: getServiceMock,
      listAllBillers: listAllMock,
      createBiller: createBillerMock,
      updateBiller: updateBillerMock,
      createService: createServiceMock,
      updateService: updateServiceMock,
    } as unknown as CatalogService);

    await ctrl.listActiveBillers();
    await ctrl.getService(3);
    await ctrl.listAllBillers();
    await ctrl.createBiller(admin, {
      code: 'GASCO',
      name: 'GasCo',
      protocol: BillerProtocol.REST_JSON,
    });
    await ctrl.updateBiller(2, admin, { status: CatalogStatus.DISABLED });
    await ctrl.createService(admin, {
      billerId: '2',
      code: 'GAS_BILL',
      name: 'Gas Bill',
      minAmount: '10.00',
      maxAmount: '1000.00',
    });
    await ctrl.updateService(5, admin, { status: CatalogStatus.ACTIVE });

    expect(getServiceMock).toHaveBeenCalledWith(3n);
    expect(updateBillerMock).toHaveBeenCalledWith(2n, 1n, {
      status: CatalogStatus.DISABLED,
    });
    expect(updateServiceMock).toHaveBeenCalledWith(5n, 1n, {
      status: CatalogStatus.ACTIVE,
    });
  });

  it('FeesController calculates preview total and delegates admin rule CRUD', async () => {
    const getActiveMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      id: 1n,
      billerId: 2n,
    });
    const calcMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({
      fee: Money.of('3.00'),
      appliedRuleId: '9',
      ruleScope: RuleScope.SERVICE,
      feeType: FeeType.FIXED,
    });
    const listRulesMock = jest.fn<() => Promise<unknown[]>>().mockResolvedValue([]);
    const createRuleMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});
    const updateRuleMock = jest.fn<() => Promise<unknown>>().mockResolvedValue({});

    const ctrl = new FeesController(
      {
        calculateFee: calcMock,
        listFeeRules: listRulesMock,
        createFeeRule: createRuleMock,
        updateFeeRule: updateRuleMock,
      } as unknown as FeeService,
      { getActiveServiceOrThrow: getActiveMock } as unknown as CatalogService,
    );

    const preview = await ctrl.calculate({ serviceId: '1', amount: '100.00' });
    expect(preview.total).toBe('103.00');
    expect(preview.fee).toBe('3.00');

    await ctrl.listFeeRules();
    await ctrl.createFeeRule(admin, {
      ruleScope: RuleScope.DEFAULT,
      feeType: FeeType.FIXED,
      feeValue: '2.00',
    });
    await ctrl.updateFeeRule(9, admin, { isActive: false });
    expect(updateRuleMock).toHaveBeenCalledWith(9n, 1n, { isActive: false });
  });

  it('FraudPolicyController forwards policy updates', async () => {
    const updatePolicyMock = jest
      .fn<() => Promise<unknown>>()
      .mockResolvedValue({});
    const ctrl = new FraudPolicyController({
      updatePolicy: updatePolicyMock,
    } as unknown as FraudCheckService);

    await ctrl.updatePolicy(VerificationLevel.BASIC, admin, {
      dailyLimit: '3000.00',
    });
    expect(updatePolicyMock).toHaveBeenCalledWith(
      VerificationLevel.BASIC,
      1n,
      { dailyLimit: '3000.00' },
    );
  });
});
