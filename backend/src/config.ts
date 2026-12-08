import { hostname } from 'node:os';

export interface Config {
  databaseUrl: string;
  port: number;
  workerId: string;
  workerConcurrency: number;
  pollIntervalMs: number;
  leaseMs: number;
  maxAttempts: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
}

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function loadConfig(): Config {
  return {
    databaseUrl:
      process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/webhooks',
    port: positiveInt('PORT', 3001),
    workerId: process.env.WORKER_ID ?? `${hostname()}-${process.pid}`,
    workerConcurrency: positiveInt('WORKER_CONCURRENCY', 5),
    pollIntervalMs: positiveInt('POLL_INTERVAL_MS', 500),
    leaseMs: positiveInt('LEASE_MS', 10_000),
    maxAttempts: positiveInt('MAX_ATTEMPTS', 5),
    retryBaseDelayMs: positiveInt('RETRY_BASE_DELAY_MS', 1_000),
    retryMaxDelayMs: positiveInt('RETRY_MAX_DELAY_MS', 30_000),
  };
}
