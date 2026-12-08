import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { WebhookDto } from './webhook.dto';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly db: DatabaseService) {}

  @Post()
  @HttpCode(202)
  async receive(@Body() body: WebhookDto) {
    // One atomic statement, so simultaneous duplicates cannot both insert.
    // The first payload wins. The insert is committed before we answer.
    const result = await this.db.query(
      `INSERT INTO webhook_events (event_id, type, payload) VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [body.eventId, body.type, JSON.stringify(body)],
    );
    return { eventId: body.eventId, duplicate: result.rowCount === 0 };
  }
}
