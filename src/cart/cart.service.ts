import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Database } from '../database/database.module';
import { TenantContext } from '../auth/tenant.guard';
import { ReserveDto } from './reserve.dto';

@Injectable()
export class CartService {
  constructor(private readonly db: Database) {}

  async reserve(ctx: TenantContext, dto: ReserveDto) {
    if (dto.userId.toLowerCase() !== ctx.userId) throw new ForbiddenException('userId does not match authenticated user');
    return this.db.withTenant(ctx.tenantId, async client => {
      // Single atomic conditional update. PostgreSQL locks the item row and rechecks stock
      // after a competing transaction commits. No separate read-before-decrement.
      const { rows } = await client.query<{ unit_price: number; currency: string }>(
        `UPDATE marketplace.items SET available = available - $3
         WHERE tenant_id = $1 AND id = $2 AND available >= $3
         RETURNING unit_price, currency`, [ctx.tenantId, dto.itemId, dto.quantity],
      );
      if (!rows.length) {
        const exists = await client.query('SELECT 1 FROM marketplace.items WHERE tenant_id=$1 AND id=$2', [ctx.tenantId, dto.itemId]);
        if (!exists.rowCount) throw new NotFoundException('Item not found');
        throw new ConflictException('Out of stock');
      }
      const id = randomUUID();
      const amount = rows[0].unit_price * dto.quantity;
      const reservation = await client.query<{expires_at: Date}>(
        `WITH t AS (SELECT clock_timestamp() AS now)
         INSERT INTO marketplace.reservations
          (tenant_id,id,item_id,user_id,quantity,amount,currency,status,created_at,expires_at)
         SELECT $1,$2,$3,$4,$5,$6,$7,'HELD',t.now,t.now + interval '3 minutes' FROM t
         RETURNING expires_at`,
        [ctx.tenantId, id, dto.itemId, ctx.userId, dto.quantity, amount, rows[0].currency],
      );
      return { reservationId: id, itemId: dto.itemId.toLowerCase(), quantity: dto.quantity,
        amount, currency: rows[0].currency, status: 'HELD', expiresAt: reservation.rows[0].expires_at.toISOString() };
    });
  }
}
