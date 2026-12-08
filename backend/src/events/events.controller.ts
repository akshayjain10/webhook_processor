import {
  ConflictException,
  Controller,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { DatabaseService } from '../database/database.service';

const EVENT_COLUMNS = `
  event_id AS "eventId", type, payload, status, attempt_count AS "attemptCount",
  locked_by AS "lockedBy", last_error AS "lastError",
  received_at AS "receivedAt", updated_at AS "updatedAt"`;

@Controller()
export class EventsController {
  constructor(private readonly db: DatabaseService) {}

  @Get('health')
  async health() {
    await this.db.query('SELECT 1');
    return { ok: true };
  }

  @Get('stats')
  async stats() {
    const { rows } = await this.db.query(
      `SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
              count(*) FILTER (WHERE status = 'processing')::int AS processing,
              count(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              (SELECT count(*)::int FROM processed_orders) AS "processedOrders"
         FROM webhook_events`,
    );
    return rows[0];
  }

  @Get('events')
  async list(@Query('status') status?: string, @Query('limit') limit?: string) {
    const max = Math.min(Math.max(Math.trunc(Number(limit)) || 100, 1), 500);
    const { rows } = await this.db.query(
      `SELECT ${EVENT_COLUMNS} FROM webhook_events
        WHERE $1::text IS NULL OR status = $1
        ORDER BY received_at DESC
        LIMIT $2`,
      [status || null, max],
    );
    return rows;
  }

  @Get('events/:eventId')
  async detail(@Param('eventId') eventId: string) {
    const events = await this.db.query(
      `SELECT ${EVENT_COLUMNS} FROM webhook_events WHERE event_id = $1`,
      [eventId],
    );
    if (!events.rows[0]) throw new NotFoundException('Event not found');

    const attempts = await this.db.query(
      `SELECT attempt_number AS "attemptNumber", worker_id AS "workerId",
              started_at AS "startedAt", finished_at AS "finishedAt", result, error
         FROM event_attempts WHERE event_id = $1 ORDER BY attempt_number`,
      [eventId],
    );
    const orders = await this.db.query(
      `SELECT order_id AS "orderId", processed_at AS "processedAt"
         FROM processed_orders WHERE event_id = $1`,
      [eventId],
    );
    return { ...events.rows[0], attempts: attempts.rows, processedOrders: orders.rows };
  }

  @Post('events/:eventId/retry')
  @HttpCode(202)
  async retry(@Param('eventId') eventId: string) {
    // Fresh budget: move the offset up. attempt_count itself is never reset.
    const result = await this.db.query(
      `UPDATE webhook_events
          SET status = 'pending', attempt_offset = attempt_count,
              available_at = now(), updated_at = now()
        WHERE event_id = $1 AND status = 'failed'`,
      [eventId],
    );
    if (result.rowCount === 1) return { eventId, status: 'pending' };

    const exists = await this.db.query('SELECT 1 FROM webhook_events WHERE event_id = $1', [
      eventId,
    ]);
    if (!exists.rowCount) throw new NotFoundException('Event not found');
    throw new ConflictException('Only permanently failed events can be retried');
  }
}
