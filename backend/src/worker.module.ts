import { Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { loadConfig } from './config';
import { DatabaseModule } from './database/database.module';
import { QueueService } from './queue/queue.service';
import { WORKER_CONFIG, WorkerService } from './worker/worker.service';

@Module({
  imports: [DatabaseModule],
  providers: [QueueService, WorkerService, { provide: WORKER_CONFIG, useFactory: loadConfig }],
})
export class WorkerModule implements OnApplicationBootstrap, OnModuleDestroy {
  constructor(private readonly worker: WorkerService) {}

  onApplicationBootstrap(): void {
    this.worker.start();
  }

  // Runs before the database pool is closed.
  async onModuleDestroy(): Promise<void> {
    await this.worker.stop();
  }
}
