import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { DatabaseService } from '../src/database/database.service';
import {
  clearTables,
  countOrders,
  createWorker,
  getEvent,
  setupDatabase,
  stopWorkers,
  waitForStatus,
} from './helpers';

describe('POST /webhooks', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    db = await setupDatabase();
    // Imported after setupDatabase so the app connects to the test database.
    const { AppModule } = await import('../src/app.module');
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = module.createNestApplication();
    await app.listen(0);
  });

  beforeEach(() => clearTables(db));
  afterEach(() => stopWorkers());

  afterAll(async () => {
    await app.close();
    await db.onApplicationShutdown();
  });

  const post = (body: object) => request(app.getHttpServer()).post('/webhooks').send(body);

  const event = (eventId: string, orderId = 'ORD-1') => ({
    eventId,
    type: 'order.created',
    data: { orderId, customerId: 'CUS-1' },
  });

  it('creates one processed order for 25 simultaneous deliveries', async () => {
    const responses = await Promise.all(
      Array.from({ length: 25 }, () => post(event('evt-dup'))),
    );

    expect(responses.every((r) => r.status === 202)).toBe(true);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);

    const workers = [createWorker(db), createWorker(db, { workerId: 'worker-b' })];
    workers.forEach((w) => w.start());
    await waitForStatus(db, 'evt-dup', 'succeeded');

    // A late redelivery must not start the work again.
    await post(event('evt-dup')).expect(202);
    await stopWorkers();

    expect((await getEvent(db, 'evt-dup')).attempt_count).toBe(1);
    expect(await countOrders(db, 'evt-dup')).toBe(1);
  });

  it('keeps the first payload when the same eventId arrives with a different one', async () => {
    await post(event('evt-1', 'ORD-FIRST')).expect(202);
    await post(event('evt-1', 'ORD-SECOND')).expect(202);

    const row = await getEvent(db, 'evt-1');
    expect(row.payload.data.orderId).toBe('ORD-FIRST');
    expect(row.payload.data.customerId).toBe('CUS-1');
  });

  it.each([
    ['missing eventId', { type: 'order.created', data: { orderId: 'ORD-1' } }],
    ['missing data', { eventId: 'e', type: 'order.created' }],
    ['array as data', { eventId: 'e', type: 'order.created', data: [] }],
    ['unknown simulate', { eventId: 'e', type: 't', data: { orderId: 'o', simulate: 'boom' } }],
    ['array body', [] as object],
  ])('rejects an invalid request: %s', async (_name, body) => {
    await post(body).expect(400);
  });

  it('only allows a manual retry for permanently failed events', async () => {
    await post(event('evt-new')).expect(202);

    await request(app.getHttpServer()).post('/events/evt-new/retry').expect(409);
    await request(app.getHttpServer()).post('/events/nope/retry').expect(404);
  });
});
