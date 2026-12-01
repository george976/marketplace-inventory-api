import { Global, Inject, Injectable, Logger, Module, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';
import { SETTINGS, Settings } from '../config/config.module';

@Injectable()
export class Database implements OnModuleInit, OnApplicationShutdown {
  private readonly pool: Pool;
  private readonly logger = new Logger(Database.name);
  constructor(@Inject(SETTINGS) settings: Settings) {
    this.pool = new Pool({
      connectionString: settings.databaseUrl, max: settings.poolMax,
      connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000,
      statement_timeout: 10000, lock_timeout: 8000, idle_in_transaction_session_timeout: 15000,
    });
    this.pool.on('error', (_error: Error) => this.logger.error({ event: 'postgres_idle_client_error' }));
  }
  async onModuleInit() {
    const { rows } = await this.pool.query('SELECT current_user AS role, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit, (SELECT count(*)::int FROM pg_auth_members WHERE member = p.oid) AS memberships FROM pg_roles p WHERE rolname = current_user');
    if (rows[0]?.role !== 'marketplace_app' || rows[0].rolsuper || rows[0].rolbypassrls || rows[0].rolcreaterole || rows[0].rolcreatedb || rows[0].rolinherit || rows[0].memberships) {
      throw new Error('HTTP application must use the restricted marketplace_app role');
    }
    await this.pool.query('SELECT id FROM marketplace.tenants LIMIT 1');
  }
  poolStats() {
    return { total: this.pool.totalCount, idle: this.pool.idleCount, waiting: this.pool.waitingCount };
  }
  async ping(): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
      // Bound the HTTP probe even if the pool is saturated. pg also enforces
      // its own connection and statement timeouts for the underlying query.
      return await Promise.race([
        this.pool.query('SELECT 1').then(() => true, () => false),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 1500); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  async onApplicationShutdown() { await this.pool.end(); }
  async withTenant<T>(tenantId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let broken = false;
    try {
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // Third argument true = transaction-local; pooled connections cannot leak tenant context.
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { broken = true; }
      throw err;
    } finally { client.release(broken); }
  }
  async listTenantIds(after: string | null, limit = 100): Promise<string[]> {
    const result = await this.pool.query<{id: string}>(
      'SELECT id FROM marketplace.tenants WHERE ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT $2', [after, limit],
    );
    return result.rows.map(row => row.id);
  }
}
@Global()
@Module({ providers: [Database], exports: [Database] })
export class DatabaseModule {}
