import { Injectable } from '@nestjs/common';
import { Database } from '../database/database.module';

@Injectable()
export class ExpiryService {
  constructor(private readonly db: Database) {}

  async releaseExpired(tenantId: string): Promise<{ released: number; oldestOverdueSeconds: number }> {
    return this.db.withTenant(tenantId, async client => {
      // A competing checkout or sweeper holding a reservation lock is skipped.
      // Locks are retained until both the state change and stock refund commit.
      const { rows } = await client.query<{id: string; item_id: string; quantity: number}>(
        `SELECT id,item_id,quantity FROM marketplace.reservations
         WHERE tenant_id=$1 AND status='HELD' AND expires_at <= statement_timestamp()
         ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED`, [tenantId],
      );
      if (rows.length) {
        const changed = await client.query(
          `UPDATE marketplace.reservations SET status='EXPIRED'
           WHERE tenant_id=$1 AND id=ANY($2::uuid[]) AND status='HELD'`, [tenantId, rows.map(r => r.id)],
        );
        if (changed.rowCount !== rows.length) throw new Error('Unexpected expiry transition count');
        const refunds = new Map<string, number>();
        for (const r of rows) refunds.set(r.item_id, (refunds.get(r.item_id) ?? 0) + r.quantity);
        // Consistent inventory row order avoids multi-item worker deadlocks.
        for (const [itemId, quantity] of [...refunds.entries()].sort(([a],[b]) => a.localeCompare(b))) {
          const updated = await client.query(
            'UPDATE marketplace.items SET available=available+$3 WHERE tenant_id=$1 AND id=$2',
            [tenantId, itemId, quantity],
          );
          if (updated.rowCount !== 1) throw new Error('Missing item for reservation refund');
        }
      }
      // Read the oldest remaining overdue reservation using the partial expiry
      // index; do not scan/count the entire queue or expose tenant labels.
      const lag = await client.query<{ seconds: string }>(
        `SELECT COALESCE((SELECT GREATEST(0, EXTRACT(EPOCH FROM statement_timestamp() - expires_at))
          FROM marketplace.reservations
          WHERE tenant_id=$1 AND status='HELD' AND expires_at <= statement_timestamp()
          ORDER BY expires_at,id LIMIT 1), 0) AS seconds`, [tenantId],
      );
      return { released: rows.length, oldestOverdueSeconds: Number(lag.rows[0].seconds) };
    });
  }
}
