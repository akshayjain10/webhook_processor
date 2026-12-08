import { Module, ValidationPipe } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { DatabaseModule } from './database/database.module';
import { EventsController } from './events/events.controller';
import { WebhooksController } from './webhooks/webhooks.controller';

@Module({
  imports: [DatabaseModule],
  controllers: [WebhooksController, EventsController],
  providers: [{ provide: APP_PIPE, useValue: new ValidationPipe() }],
})
export class AppModule {}
