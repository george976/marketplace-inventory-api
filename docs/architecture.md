# Architecture and deployment notes

## Architecture and invariants

```text
HTTP -> global TenantGuard -> Redis rate-limit guard -> DTO validation
                                             -> scoped module service
                                             -> PostgreSQL transaction
                                                | items (available)
                                                | reservations (HELD / CHECKED_OUT / EXPIRED)
                                                | orders (unique reservation)
                                                | payment_intents (unique order)
                                                | idempotency (tenant + customer + key)
Worker(s) -> per-tenant transaction -> expired holds + stock refunds
          -> local-only simulator -> payment intent status
Redis -----> atomic per-user/per-tenant rate limiting
Ops listener (private) -> PostgreSQL / Redis readiness + Prometheus metrics
```

### 1. No overselling: atomic conditional update

Within a single READ COMMITTED transaction:

```sql
UPDATE marketplace.items
SET available = available - $3
WHERE tenant_id = $1 AND id = $2 AND available >= $3
RETURNING unit_price, currency;
```

PostgreSQL serializes competing updates to the same row, re-evaluates the stock predicate after the first transaction commits, and returns zero rows when stock is insufficient. The two winning transactions each insert a reservation before committing. A failed insert rolls the decrement back. A database CHECK prevents negative available stock. Different items/tenants can proceed concurrently; there is no global lock. With 2 units and 10 simultaneous single-unit reservations, exactly two succeed and eight receive 409. This works across multiple NestJS replicas sharing the primary database.

### 2. Tenant and user isolation

- A global guard verifies the signed token, rejects mismatches between the authorized tenant and `x-tenant-id`, and injects normalized tenant/user context. Never trust header or body identity alone.
- Queries use bind parameters and explicit tenant predicates; checkout also requires reservation ownership by JWT subject. Composite primary/foreign keys prevent cross-tenant relationships.
- Row-level security (RLS) is forced on all business tables. Every operation runs with transaction-local `app.tenant_id`; no context returns no business rows. The application connects as a non-owner, non-superuser, non-BYPASSRLS role with limited grants. Connection pooling cannot carry the local context into another transaction.
- RLS protects against accidentally missing tenant predicates, not arbitrary SQL execution under stolen credentials. Keep SQL parameterized, do not expose DB credentials, and isolate the database network. The worker can enumerate only tenant IDs, never exposed via HTTP.

### 3. Idempotency and payment command

The idempotency primary key is `(tenant_id, user_id, key)`. An insert with ON CONFLICT DO NOTHING claims the key in the same transaction as checkout. Racing requests with the same key wait on the unique index; the loser reads the committed JSON response. A canonical SHA-256 request fingerprint rejects key reuse with different data.

Checkout locks the reservation row with FOR UPDATE, verifies ownership and the reserved price, and transitions it to CHECKED_OUT only before its database-clock expiry. Order creation, unique payment intent creation, and the cached status/body commit together. A unique (tenant, reservation) constraint prevents a duplicate order even with a different key. The payment intent has a globally unique provider idempotency key (order UUID) and one row per order. No network call happens inside this transaction.

In development, the worker atomically marks PENDING payment intents SIMULATED. It does not charge money. `APP_ENV=production` rejects the simulator and the demo JWT secret. To integrate a real PSP:
1. Consume the durable PENDING intents using a leased outbox worker; use `provider_key` unchanged on **every** provider attempt. Supply the provider's tokenized payment method; never store card data here.
2. Verify signed webhooks and deduplicate provider event IDs; reconcile ambiguous timeouts against the provider before retrying, especially after its idempotency window. Persist terminal outcomes and expose payment status.
3. On definitive failure/cancellation, run an idempotent compensating transaction under row locks to mark the order failed and refund stock. Until then pending orders retain their stock. Do not refund merely because a payment call timed out.
The unique local intent alone cannot guarantee external exactly-once charges without a provider that honors idempotency and a reconciliation protocol.

### 4. Expiry without lost or double refunds

Reservations use database-clock timestamps separated by exactly 3 minutes. Checkout will reject a hold at or after its deadline, regardless of worker lag. The worker polls every second (configurable), locks up to 100 expired HELD rows per tenant using FOR UPDATE SKIP LOCKED, marks them EXPIRED, and increments stock in the *same* transaction. Multiple replicas can sweep safely; a checked-out hold cannot be refunded. Crash before commit rolls everything back; restart finds overdue holds. Stock becomes available at the next successful worker pass, not necessarily at the exact millisecond of expiry. Under backlog, increase worker throughput and monitor oldest overdue hold.

## Before deploying

- Use managed PostgreSQL with TLS certificate verification, HA, migrations and backups/PITR; use private networking, verified HTTPS at ingress, secret rotation, strong unique JWT keys (prefer asymmetric issuer/JWKS for independent services), and current dependency/image patching. Set `APP_ENV=production`, `PAYMENT_MODE=pending`; integrate a real payment provider before accepting actual payments.
- Retain idempotency responses for at least the entire retry window; do not delete records casually. Archive with a safe policy; orders remain permanently unique per reservation.
- Redis-backed authenticated rate limits, JSON access/error logs, private health probes and Prometheus worker/payment/HTTP metrics are implemented. Add ingress IP/request-size limits for unauthenticated traffic, enforce hold/unit quotas as needed, tune pool sizing and alert thresholds, add audit logs and distributed traces, and split worker shards by tenant at scale. See [monitoring guidance](monitoring.md).
- The migration runner expects a privileged migration connection for role creation and seed operations. In production provision roles with infrastructure automation, use a dedicated migration identity, and never enable `SEED_DEMO`. Use private authenticated Redis with TLS, noeviction, monitored capacity and HA; protect the internal operations listener with a private network policy. The limiter is fail-closed during Redis failure. Load-test against expected peak traffic and rehearse recovery.
- Deadlocks, lock timeouts, transient DB failures and unknown commit outcomes should be retried with backoff and the same checkout key. Never switch to Redis-only stock without a durable inventory consistency design.

Technical references: [PostgreSQL Read Committed concurrency](https://www.postgresql.org/docs/16/transaction-iso.html), [PostgreSQL row-level security](https://www.postgresql.org/docs/16/ddl-rowsecurity.html), [locking and SKIP LOCKED](https://www.postgresql.org/docs/16/sql-select.html), [NestJS validation](https://docs.nestjs.com/techniques/validation).

