import 'dotenv/config';
import { PrismaClient } from '../../generated/prisma';

export function resolveTestDatabaseUrl(): string {
  const configured = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!configured) {
    throw new Error('DATABASE_URL or TEST_DATABASE_URL must be set for DB tests');
  }
  const url = new URL(configured);
  if (url.pathname === '/paylink_db' || url.pathname === '/paylink_dev') {
    url.pathname = '/paylink_test';
  }
  return url.toString();
}

export function createTestPrismaClient(): PrismaClient {
  return new PrismaClient({
    datasources: {
      db: {
        url: resolveTestDatabaseUrl(),
      },
    },
  });
}
