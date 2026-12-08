import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import { Config, loadConfig } from '../src/config';
import { DatabaseService } from '../src/database/database.service';
import { QueueService } from '../src/queue/queue.service';
import { WebhooksController } from '../src/webhooks/webhooks.controller';
import { WorkerService } from '../src/worker/worker.service';

// Keep the test output readable. Set DEBUG_LOGS=1 to see worker logs.
if (!process.env.DEBUG_LOGS) Logger.overrideLogger(false);

const TEST_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://postgres:postgres@localhost:5433/webhooks_test';

/** Creates the test database if needed. Tests run against real PostgreSQL. */
export async function setupDatabase(): Promise<DatabaseService> {
  const name = new URL(TEST_URL).pathname.slice(1);
  if (!name.endsWith('_test')) {
    throw new Error('Tests delete data, so the database name must end with _test');
  }

  const adminUrl = new URL(TEST_URL);
  adminUrl.pathname = '/postgres';
  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  if (!found.rowCount) await admin.query(`CREATE DATABASE "${name}"`);
  await admin.end();

  process.env.DATABASE_URL = TEST_URL;
  const db = new DatabaseService();
  await db.onModuleInit();
  return db;
}

export async function clearTables(db: DatabaseService): Promise<void> {
  await db.query('TRUNCATE processed_orders, event_attempts, webhook_events');
}

/** Short timings so the tests finish quickly. */
export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    ...loadConfig(),
    workerId: 'worker-a',
    leaseMs: 1_000,
    pollIntervalMs: 20,
    maxAttempts: 3,
    retryBaseDelayMs: 100,
    retryMaxDelayMs: 1_000,
    ...overrides,
  };
}

const workers: WorkerService[] = [];

export function createWorker(db: DatabaseService, overrides: Partial<Config> = {}) {
  const worker = new WorkerService(new QueueService(db), testConfig(overrides));
  workers.push(worker);
  return worker;
}

/** Called after every test so a failed assertion cannot leave workers running. */
export async function stopWorkers(): Promise<void> {
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
}

export async function sendEvent(db: DatabaseService, eventId: string, simulate?: string) {
  return new WebhooksController(db).receive({
    eventId,
    type: 'order.created',
    data: { orderId: `ORD-${eventId}`, simulate },
  });
}

export async function getEvent(db: DatabaseService, eventId: string) {
  const { rows } = await db.query('SELECT * FROM webhook_events WHERE event_id = $1', [eventId]);
  return rows[0];
}

export async function getAttempts(db: DatabaseService, eventId: string) {
  const { rows } = await db.query(
    'SELECT * FROM event_attempts WHERE event_id = $1 ORDER BY attempt_number',
    [eventId],
  );
  return rows;
}

export async function countOrders(db: DatabaseService, eventId?: string): Promise<number> {
  const { rows } = await db.query(
    'SELECT count(*)::int AS total FROM processed_orders WHERE $1::text IS NULL OR event_id = $1',
    [eventId ?? null],
  );
  return rows[0].total;
}

export const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await wait(25);
  }
}

export async function waitForStatus(db: DatabaseService, eventId: string, status: string) {
  await waitFor(async () => (await getEvent(db, eventId))?.status === status);
}
