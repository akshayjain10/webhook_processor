import { Injectable, Logger, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import { loadConfig } from '../config';
import { SCHEMA } from './schema';

@Injectable()
export class DatabaseService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: Pool;

  constructor() {
    const config = loadConfig();
    this.pool = new Pool({
      connectionString: config.databaseUrl,
      max: config.workerConcurrency + 5,
    });
    // Without this handler a dropped idle connection would crash the process.
    this.pool.on('error', (err) => this.logger.error(`Idle connection error: ${err.message}`));
  }

  async onModuleInit(): Promise<void> {
    // The API and both workers start together. The advisory lock makes sure
    // only one of them creates the tables at a time.
    await this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(727001)');
      await client.query(SCHEMA);
    });
  }

  async query<T extends QueryResultRow = any>(sql: string, params: unknown[] = []) {
    return this.pool.query<T>(sql, params);
  }

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      client.release();
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release(true); // throw the connection away, it may be broken
      throw err;
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
