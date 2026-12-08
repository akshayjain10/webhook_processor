import { Inject, Injectable, Logger } from '@nestjs/common';
import { Config } from '../config';
import { Job, QueueService } from '../queue/queue.service';
import { runSimulation, sleep } from './simulate';

export const WORKER_CONFIG = 'WORKER_CONFIG';

@Injectable()
export class WorkerService {
  private readonly logger = new Logger(WorkerService.name);
  private readonly stopping = new AbortController();
  private loops: Promise<void>[] = [];

  constructor(
    private readonly queue: QueueService,
    @Inject(WORKER_CONFIG) private readonly config: Config,
  ) {}

  start(): void {
    const { workerId, workerConcurrency } = this.config;
    this.logger.log(`${workerId} started with concurrency ${workerConcurrency}`);
    this.loops = Array.from({ length: workerConcurrency }, () => this.loop());
  }

  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.loops);
  }

  private async loop(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      try {
        if (await this.runOnce()) continue;
      } catch (err) {
        // For example the database is restarting. Any claimed event is recovered
        // when its lease expires.
        this.logger.error(`Worker loop error: ${(err as Error).message}`);
      }
      await sleep(this.config.pollIntervalMs, this.stopping.signal).catch(() => undefined);
    }
  }

  /** Claims and processes one event. Returns false if there was nothing to do. */
  async runOnce(): Promise<boolean> {
    const job = await this.queue.claim(this.config.workerId, this.config.leaseMs, this.config);
    if (!job) return false;
    await this.process(job);
    return true;
  }

  async process(job: Job): Promise<void> {
    const label = `${job.eventId} attempt ${job.attempt}`;
    const { leaseMs } = this.config;
    const lost = new AbortController();

    // If the lease cannot be renewed in time, stop working before it expires.
    const deadline = setTimeout(() => lost.abort(), leaseMs * 0.8);
    const heartbeat = setInterval(async () => {
      try {
        if (await this.queue.renewLease(job, leaseMs)) deadline.refresh();
        else lost.abort();
      } catch (err) {
        this.logger.warn(`${label}: heartbeat failed: ${(err as Error).message}`);
      }
    }, leaseMs / 3);

    this.logger.log(`${label}: started by ${this.config.workerId}`);
    try {
      await runSimulation(job.simulate, job.attempt, lost.signal);
      const saved = await this.queue.complete(job);
      this.logger.log(`${label}: ${saved ? 'succeeded' : 'result discarded, lease lost'}`);
    } catch (err) {
      if (lost.signal.aborted) {
        this.logger.warn(`${label}: stopped, lease lost`);
        return;
      }
      const message = (err as Error).message;
      const outcome = await this.queue.fail(job, message, this.config);
      this.logger.warn(`${label}: ${message} -> ${outcome}`);
    } finally {
      clearInterval(heartbeat);
      clearTimeout(deadline);
    }
  }
}
