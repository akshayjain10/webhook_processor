import { Injectable } from '@nestjs/common';
import { PoolClient } from 'pg';
import { DatabaseService } from '../database/database.service';

export interface Job {
  eventId: string;
  orderId: string;
  simulate?: string;
  attempt: number;
}

export interface RetryPolicy {
  maxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
}

export type FailOutcome = 'retry' | 'failed' | 'lost';

export function retryDelayMs(attemptsUsed: number, policy: RetryPolicy): number {
  return Math.min(policy.retryBaseDelayMs * 2 ** (attemptsUsed - 1), policy.retryMaxDelayMs);
}

/**
 * PostgreSQL backed job queue.
 *
 * Every write made after a claim checks "status = processing AND attempt_count = my
 * attempt". If another worker has taken the event over, attempt_count has moved on and
 * the old worker's write changes nothing.
 */
@Injectable()
export class QueueService {
  constructor(private readonly db: DatabaseService) {}

  /** Claims one due event. Returns null when there is nothing to do. */
  async claim(workerId: string, leaseMs: number, policy: RetryPolicy): Promise<Job | null> {
    for (;;) {
      const result = await this.db.transaction((client) =>
        this.tryClaim(client, workerId, leaseMs, policy),
      );
      // 'gave-up' means we closed a dead event; look for the next one.
      if (result !== 'gave-up') return result;
    }
  }

  private async tryClaim(
    client: PoolClient,
    workerId: string,
    leaseMs: number,
    policy: RetryPolicy,
  ): Promise<Job | null | 'gave-up'> {
    // SKIP LOCKED: two workers asking at the same moment get different rows.
    const { rows } = await client.query(
      `SELECT event_id, status, attempt_count, attempt_offset, payload
         FROM webhook_events
        WHERE status IN ('pending', 'processing') AND available_at <= now()
        ORDER BY available_at
        LIMIT 1
          FOR UPDATE SKIP LOCKED`,
    );
    const event = rows[0];
    if (!event) return null;

    // A due row that is still 'processing' means its worker died or stalled.
    if (event.status === 'processing') {
      const error = 'Lease expired: worker crashed or stalled';
      await this.finishAttempt(client, event.event_id, event.attempt_count, 'abandoned', error);

      // The lost attempt counts, otherwise an event that crashes workers loops forever.
      if (event.attempt_count - event.attempt_offset >= policy.maxAttempts) {
        await client.query(
          `UPDATE webhook_events
              SET status = 'failed', locked_by = NULL, last_error = $2, updated_at = now()
            WHERE event_id = $1`,
          [event.event_id, error],
        );
        return 'gave-up';
      }
    }

    const attempt: number = event.attempt_count + 1;
    await client.query(
      `UPDATE webhook_events
          SET status = 'processing', attempt_count = $2, locked_by = $3,
              available_at = now() + $4 * interval '1 millisecond', updated_at = now()
        WHERE event_id = $1`,
      [event.event_id, attempt, workerId, leaseMs],
    );
    await client.query(
      `INSERT INTO event_attempts (event_id, attempt_number, worker_id) VALUES ($1, $2, $3)`,
      [event.event_id, attempt, workerId],
    );

    return {
      eventId: event.event_id,
      orderId: event.payload.data.orderId,
      simulate: event.payload.data.simulate ?? undefined,
      attempt,
    };
  }

  /** Heartbeat. Returns false if this worker no longer owns the event. */
  async renewLease(job: Job, leaseMs: number): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE webhook_events
          SET available_at = now() + $3 * interval '1 millisecond'
        WHERE event_id = $1 AND status = 'processing' AND attempt_count = $2`,
      [job.eventId, job.attempt, leaseMs],
    );
    return result.rowCount === 1;
  }

  /**
   * Does the business action and marks the event succeeded in ONE transaction, so a
   * crash leaves either both or neither. Returns false if the event was taken over.
   */
  async complete(job: Job): Promise<boolean> {
    return this.db.transaction(async (client) => {
      const owned = await client.query(
        `UPDATE webhook_events
            SET status = 'succeeded', locked_by = NULL, last_error = NULL, updated_at = now()
          WHERE event_id = $1 AND status = 'processing' AND attempt_count = $2`,
        [job.eventId, job.attempt],
      );
      if (owned.rowCount !== 1) return false;

      // The UNIQUE constraint on event_id is the last line of defence against duplicates.
      await client.query(
        `INSERT INTO processed_orders (order_id, event_id) VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING`,
        [job.orderId, job.eventId],
      );
      await this.finishAttempt(client, job.eventId, job.attempt, 'success', null);
      return true;
    });
  }

  /** Schedules a retry with backoff, or marks the event permanently failed. */
  async fail(job: Job, error: string, policy: RetryPolicy): Promise<FailOutcome> {
    return this.db.transaction(async (client) => {
      const { rows } = await client.query(
        `SELECT attempt_offset FROM webhook_events
          WHERE event_id = $1 AND status = 'processing' AND attempt_count = $2
            FOR UPDATE`,
        [job.eventId, job.attempt],
      );
      if (!rows[0]) return 'lost';

      const used = job.attempt - rows[0].attempt_offset;
      const outcome: FailOutcome = used >= policy.maxAttempts ? 'failed' : 'retry';
      const delay = outcome === 'retry' ? retryDelayMs(used, policy) : 0;

      await client.query(
        `UPDATE webhook_events
            SET status = $2, locked_by = NULL, last_error = $3,
                available_at = now() + $4 * interval '1 millisecond', updated_at = now()
          WHERE event_id = $1`,
        [job.eventId, outcome === 'retry' ? 'pending' : 'failed', error, delay],
      );
      await this.finishAttempt(client, job.eventId, job.attempt, 'failure', error);
      return outcome;
    });
  }

  private async finishAttempt(
    client: PoolClient,
    eventId: string,
    attempt: number,
    result: 'success' | 'failure' | 'abandoned',
    error: string | null,
  ): Promise<void> {
    await client.query(
      `UPDATE event_attempts SET finished_at = now(), result = $3, error = $4
        WHERE event_id = $1 AND attempt_number = $2`,
      [eventId, attempt, result, error],
    );
  }
}
