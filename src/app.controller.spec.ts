import { jest } from '@jest/globals';
import { ServiceUnavailableException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { PrismaService } from './common/prisma/prisma.service';
import { RabbitMqBrokerService } from './modules/messaging/rabbitmq-broker.service';

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  describe('root', () => {
    it('should return "Hello World!"', () => {
      expect(appController.getHello()).toBe('Hello World!');
    });
  });

  describe('health', () => {
    const origRabbit = process.env.RABBITMQ_ENABLED;

    afterEach(() => {
      process.env.RABBITMQ_ENABLED = origRabbit;
    });

    it('reports ok when database responds and RabbitMQ is disabled or connected', async () => {
      process.env.RABBITMQ_ENABLED = 'true';
      const ctrl = new AppController(
        new AppService(),
        {
          $queryRaw: jest.fn<() => Promise<unknown>>().mockResolvedValue([1]),
        } as unknown as PrismaService,
        {
          isConnected: () => true,
        } as unknown as RabbitMqBrokerService,
      );

      const res = await ctrl.getHealth();
      expect(res).toEqual({
        status: 'ok',
        checks: { database: 'up', rabbitmq: 'up' },
      });
    });

    it('throws 503 ServiceUnavailableException when database or enabled RabbitMQ is down', async () => {
      process.env.RABBITMQ_ENABLED = 'true';
      const dbDownCtrl = new AppController(
        new AppService(),
        {
          $queryRaw: jest
            .fn<() => Promise<unknown>>()
            .mockRejectedValue(new Error('DB connection refused')),
        } as unknown as PrismaService,
        {
          isConnected: () => false,
        } as unknown as RabbitMqBrokerService,
      );

      await expect(dbDownCtrl.getHealth()).rejects.toThrow(
        ServiceUnavailableException,
      );
    });
  });
});
