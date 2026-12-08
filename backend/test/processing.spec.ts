import { DatabaseService } from '../src/database/database.service';
import { EventsController } from '../src/events/events.controller';
import { QueueService } from '../src/queue/queue.service';
import {
  clearTables,
  countOrders,
  createWorker,
  getAttempts,
  getEvent,
  sendEvent,
  setupDatabase,
  stopWorkers,
  testConfig,
  wait,
  waitFor,
  waitForStatus,
} from './helpers';

describe('background processing', () => {
  let db: DatabaseService;
  let queue: QueueService;
  const config = testConfig();

  beforeAll(async () => {
    db = await setupDatabase();
    queue = new QueueService(db);
  });
  beforeEach(() => clearTables(db));
  afterEach(() => stopWorkers());
  afterAll(() => db.onApplicationShutdown());

  describe('concurrency', () => {
    it('gives one event to only one of many simultaneous claimers', async () => {
      await sendEvent(db, 'evt-1');

      const jobs = await Promise.all(
        Array.from({ length: 8 }, (_, i) => queue.claim(`w${i}`, 5_000, config)),
      );

      expect(jobs.filter(Boolean)).toHaveLength(1);
    });

    it('processes 60 events exactly once with three workers', async () => {
      for (let i = 0; i < 60; i++) await sendEvent(db, `evt-${i}`);
      const workers = ['a', 'b', 'c'].map((id) =>
        createWorker(db, { workerId: id, workerConcurrency: 3 }),
      );

      workers.forEach((w) => w.start());
      await waitFor(async () => (await countOrders(db)) === 60);
      await stopWorkers();

      const { rows } = await db.query('SELECT count(*)::int AS total FROM event_attempts');
      expect(rows[0].total).toBe(60);
    });
  });

  describe('retries', () => {
    beforeEach(() => createWorker(db).start());

    it('retries with growing delays until it succeeds', async () => {
      await sendEvent(db, 'evt-1', 'fail_then_succeed:2');
      await waitForStatus(db, 'evt-1', 'succeeded');

      const attempts = await getAttempts(db, 'evt-1');
      expect(attempts.map((a) => a.result)).toEqual(['failure', 'failure', 'success']);
      expect(attempts[1].started_at - attempts[0].finished_at).toBeGreaterThanOrEqual(99);
      expect(attempts[2].started_at - attempts[1].finished_at).toBeGreaterThanOrEqual(199);
      expect(await countOrders(db, 'evt-1')).toBe(1);
    });

    it('stops at the maximum, and a manual retry continues the numbering', async () => {
      // Needs 4 failures but the budget is only 3.
      await sendEvent(db, 'evt-1', 'fail_then_succeed:4');
      await waitForStatus(db, 'evt-1', 'failed');
      await wait(500);

      expect((await getEvent(db, 'evt-1')).attempt_count).toBe(3);
      expect(await countOrders(db, 'evt-1')).toBe(0);

      await new EventsController(db).retry('evt-1');
      await waitForStatus(db, 'evt-1', 'succeeded');

      const attempts = await getAttempts(db, 'evt-1');
      expect(attempts.map((a) => a.attempt_number)).toEqual([1, 2, 3, 4, 5]);
      expect(await countOrders(db, 'evt-1')).toBe(1);
    });

    it('marks an always failing event as permanently failed', async () => {
      await sendEvent(db, 'evt-1', 'always_fail');
      await waitForStatus(db, 'evt-1', 'failed');

      const event = await getEvent(db, 'evt-1');
      expect(event.attempt_count).toBe(3);
      expect(event.last_error).toContain('always_fail');
    });
  });

  describe('leases and crash recovery', () => {
    it('keeps the lease alive when the work takes longer than the lease', async () => {
      await sendEvent(db, 'evt-1', 'slow:2.5');
      const workers = [
        createWorker(db, { workerId: 'a', leaseMs: 600 }),
        createWorker(db, { workerId: 'b', leaseMs: 600 }),
      ];

      workers.forEach((w) => w.start());
      await waitForStatus(db, 'evt-1', 'succeeded');
      await stopWorkers();

      expect(await getAttempts(db, 'evt-1')).toHaveLength(1);
      expect(await countOrders(db, 'evt-1')).toBe(1);
    });

    it('lets another worker recover, and blocks the old one from writing', async () => {
      await sendEvent(db, 'evt-1');

      // worker-a claims and then goes silent, like a crashed process.
      const stale = (await queue.claim('worker-a', 200, config))!;
      expect(await queue.claim('worker-b', 200, config)).toBeNull();
      await wait(300);
      const fresh = (await queue.claim('worker-b', 5_000, config))!;
      expect(fresh.attempt).toBe(2);

      // worker-a wakes up late. None of its writes may take effect.
      expect(await queue.renewLease(stale, 5_000)).toBe(false);
      expect(await queue.complete(stale)).toBe(false);
      expect(await queue.fail(stale, 'late error', config)).toBe('lost');
      expect(await countOrders(db, 'evt-1')).toBe(0);

      expect(await queue.complete(fresh)).toBe(true);
      expect(await countOrders(db, 'evt-1')).toBe(1);
      const attempts = await getAttempts(db, 'evt-1');
      expect(attempts.map((a) => a.result)).toEqual(['abandoned', 'success']);
    });

    it('does not add a second order if the row was already written before a crash', async () => {
      await sendEvent(db, 'evt-1');
      await queue.claim('worker-a', 100, config);
      // Cannot happen with the single transaction, but the constraint must still hold.
      await db.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ('ORD-evt-1', 'evt-1')`,
      );
      await wait(200);

      await createWorker(db, { workerId: 'worker-b' }).runOnce();

      expect((await getEvent(db, 'evt-1')).status).toBe('succeeded');
      expect(await countOrders(db, 'evt-1')).toBe(1);
    });

    it('fails the event, not leaves it stuck, if the last attempt crashes', async () => {
      await sendEvent(db, 'evt-1');
      await queue.claim('worker-a', 100, { ...config, maxAttempts: 1 });
      await wait(200);

      const next = await queue.claim('worker-b', 100, { ...config, maxAttempts: 1 });

      expect(next).toBeNull();
      expect((await getEvent(db, 'evt-1')).status).toBe('failed');
      expect((await getAttempts(db, 'evt-1'))[0].result).toBe('abandoned');
    });
  });
});
