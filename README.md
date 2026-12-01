# Marketplace Inventory API

NestJS + PostgreSQL microservice for tenant-isolated, finite-stock reservations and retry-safe checkout. PostgreSQL is the consistency boundary; Redis enforces distributed request rate limits but is not the source of truth for inventory or idempotency. Prometheus metrics, health probes, alert rules, and structured logs support operational monitoring. No external payment provider is configured: a durable payment intent and an explicitly marked local simulator demonstrate exactly-once *local* payment processing. Real payment settlement requires a provider integration (see below).

## Quick start

Prerequisite: Docker with Compose v2. From this directory:

```sh
docker compose up --build -d
docker compose logs -f api
```

The API listens on `http://localhost:3000`. Compose first starts PostgreSQL 16 and Redis 7, applies versioned SQL migrations with a separate privileged role, seeds two demo vendors, then starts the API. Database and Redis ports are not exposed by default; API port 3000 and operations port 3001 bind to host loopback. **All Compose values are local development secrets**, not production credentials.

Wait for `docker compose ps` to show the API healthy. The migration container intentionally exits successfully after applying migrations. See [local setup instructions](docs/local-run.md) for Windows PowerShell, Docker-only operation, and running NestJS directly on your computer.

### Example requests (Bash)

```sh
TENANT=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa
ITEM=11111111-1111-4111-8111-111111111111
USER_ID=cccccccc-cccc-4ccc-8ccc-cccccccccccc
TOKEN=$(docker compose exec -T api node scripts/demo-token.cjs "$TENANT" "$USER_ID")

# Reserve a unit. Seed stock is 2 and unit price is USD 5.00.
curl -i http://localhost:3000/cart/reserve \
  -H "Authorization: Bearer $TOKEN" -H "x-tenant-id: $TENANT" \
  -H "Content-Type: application/json" \
  -d "{\"itemId\":\"$ITEM\",\"quantity\":1,\"userId\":\"$USER_ID\"}"

# Paste the reservationId from the response. Generate a key once per checkout.
RESERVATION_ID=REPLACE_WITH_RESERVATION_ID
KEY=$(docker compose exec -T api node -e 'console.log(require("node:crypto").randomUUID())')
BODY="{\"reservationId\":\"$RESERVATION_ID\",\"amount\":500}"
curl -i http://localhost:3000/orders/checkout \
  -H "Authorization: Bearer $TOKEN" -H "x-tenant-id: $TENANT" \
  -H "Idempotency-Key: $KEY" -H "Content-Type: application/json" -d "$BODY"
# Repeat the exact curl with the SAME key and body to receive the original response.
```

The demo token signer is disabled in production. In a deployed service, issue short-lived JWTs via your trusted identity service, not from the API. Required claims: `sub` (user UUID), `tenantId` (authorized tenant UUID), `iss`, `aud`, `iat`, `exp`. This implementation verifies HS256 and pins issuer/audience. Never issue a token based on the caller's unverified tenant header.

## API contract

Every **business API** endpoint (port 3000) requires `x-tenant-id` (UUID v4) and `Authorization: Bearer <JWT>`. IDs and idempotency keys are UUID v4; money is an integer in minor currency units, not decimal floats. A hold captures the item's server-side price and currency; clients cannot set the payable amount.

| Endpoint | Request JSON | Result |
|---|---|---|
| POST /cart/reserve | `{"itemId":"<uuid>","quantity":1,"userId":"<uuid>"}` | **201**: reservationId, itemId, quantity, amount, currency, status HELD, expiresAt (ISO timestamp); **409** if stock insufficient |
| POST /orders/checkout | `{"reservationId":"<uuid>","amount":500}` + `Idempotency-Key` | **201**: orderId, reservationId, amount, currency, status PENDING_PAYMENT, paymentStatus PENDING, createdAt; same key + body replays the original status/body |
| Errors | Missing/invalid headers/body | 400 validation, 401 authentication, 403 tenant/user mismatch, 404 resource absent or not owned, 409 expired/used hold or key mismatch, 422 incorrect amount, 429 rate limit, 503 Redis unavailable |

The original checkout response intentionally remains PENDING even if the simulator later updates the payment intent. A payment-status read API/webhook is a future integration boundary, not a second checkout. Business failures reached after key claim (404/409/422) are cached as well; fix the request using a fresh key. Authentication, rate limiting and validation precede the key claim. An over-limit retry receives 429 with Retry-After; retry the same key after the limit resets to recover the original response. Internal DB failures roll back; retry checkout with the original key. Reservation creation itself is **not** idempotent (a retry can create another hold if stock remains); optionally add a reserve-specific key if needed by mobile clients.

## Implementation choices

### Atomic stock update

```sql
UPDATE marketplace.items
SET available = available - $3
WHERE tenant_id = $1 AND id = $2 AND available >= $3
RETURNING unit_price, currency;
```

Under PostgreSQL READ COMMITTED, competing updates serialize on the item row. Each waiter rechecks the predicate on the new committed stock. Two units yield exactly two successful one-unit requests; the other eight see zero affected rows and receive 409. The decrement and hold insertion share a transaction, so an insertion failure restores stock.

### Tenant isolation

The global `TenantGuard` validates a signed JWT's tenant and subject against the header and user ID. All queries are parameterized and tenant-filtered, checkout checks user ownership, composite foreign keys prohibit cross-tenant relationships, and PostgreSQL enforces row-level security. The restricted non-owner role uses transaction-local tenant context on every pooled connection.

### Idempotency and expiry

The key is unique per tenant and customer. The initial checkout claims it with `INSERT ... ON CONFLICT DO NOTHING`; concurrent retries wait for its committed status and JSON response. A request hash rejects key reuse with changed data. Checkout locks its reservation, compares the stored price, and accepts only a HELD row before expiry. Its order, unique payment command, and cached response commit together. A second key cannot bypass the unique reservation-to-order constraint.

Two worker replicas can safely select expired HELD reservations using `FOR UPDATE SKIP LOCKED`. Changing the state to EXPIRED and refunding stock occur atomically. Deadline enforcement is exact; inventory restoration occurs on the next successful worker poll (default one second, longer under backlog).

**Payments:** checkout writes a durable PENDING intent. The local simulator processes it once with no real charge. Live PSP integration must use the order UUID as a permanent provider idempotency key, verified webhooks and reconciliation, and compensation for definitive payment failure. See [architecture and production considerations](docs/architecture.md) for the detailed design, operational caveats, and deployment checklist.

## Distributed rate limiting

The authenticated tenant/customer context is enforced before any stock mutation. A Redis Lua script checks and increments both counters atomically across API replicas. Fixed windows start at the first accepted request; denied requests do not extend them.

| Operation | Per customer / tenant | Per tenant (all customers) |
|---|---:|---:|
| Reserve | 30 requests/60s | 3,000 requests/60s |
| Checkout | 60 requests/60s | 6,000 requests/60s |

Defaults are adjustable via `RATE_LIMIT_WINDOW_MS`, `RESERVE_USER_LIMIT`, `RESERVE_TENANT_LIMIT`, `CHECKOUT_USER_LIMIT`, and `CHECKOUT_TENANT_LIMIT`. Set the same limits and `RATE_LIMIT_PREFIX` on every replica. A denied request returns HTTP 429 plus `Retry-After` seconds without reaching PostgreSQL. Redis outages return 503 (fail closed), without consuming stock. Rejected authentication never trusts a caller-supplied tenant; invalid DTOs and out-of-stock attempts still use authenticated quota. The rate limiter bounds request frequency, not units held; use separate purchase/hold quotas for anti-hoarding policies.

## Operational monitoring

A separate private HTTP listener on port 3001 keeps operational endpoints outside the tenant business API. It must not be publicly routed.

| URL | Purpose |
|---|---|
| `http://localhost:3001/health/live` | Liveness, independent of dependencies |
| `http://localhost:3001/health/ready` | PostgreSQL and Redis probes; 503 when unavailable |
| `http://localhost:3001/metrics` | Prometheus text metrics, even during dependency outages |

Start the optional Prometheus service:

```sh
docker compose --profile monitoring up --build -d
```

Visit `http://localhost:9090` for queries, **Status → Targets** for scrape health and **Alerts** for alert rules. Scrapes collect request counts, errors, latency, rate limits, checkout replays, worker timing and health, expiry backlog, pending payment age, DB pool usage, and Node.js runtime metrics. JSON request logs contain a generated correlation ID, bounded route, status, and duration; no tenant IDs, JWTs, body values, or idempotency keys.

Read [monitoring and deployment](docs/monitoring.md) for examples, alert tuning, and troubleshooting.

## Tests

```sh
docker compose --profile test run --build --rm tests
```

Tests use **real PostgreSQL and Redis**, not mocks, and two independent NestJS app instances. The core test uses `Promise.all` for 10 parallel requests and asserts exactly 2 x 201, 8 x 409, stock 0, two held units, a true three-minute TTL, and untouched Vendor B stock. Further checks cover ten simultaneous checkout retries, two different keys racing for one hold, expired stock restoration across two workers, rejection of expired checkout, checked-out stock never refunded, auth/tenant/user boundaries, tampered prices and RLS without explicit predicates. TTL tests backdate isolated test timestamps rather than sleeping for three minutes. Further tests cover shared per-user/per-tenant rate limits, checkout throttling, window expiry, metrics and internal-only health probes, and fail-closed Redis behavior. Tests create random tenants and a unique Redis prefix; they clean up only their own database rows, and Redis counters expire automatically. CI in `.github/workflows/ci.yml` runs the same Compose integration suite. **Verification:** Build, typecheck and 12 integration tests passed on real PostgreSQL 16.16 and Redis 7.4.2 (two NestJS instances). The compiled API recovered after a real Redis stop/restart. Prometheus 3.5.3 successfully scraped the live API; promtool validated the scrape config and all 10 alert rules. Compose YAML parsed; Docker itself was not available in the verification environment.

For existing local PostgreSQL and Redis instances: `npm ci`, set the environment shown in `.env.example` (export variables or use your dotenv tooling), provide `REDIS_URL`, run `npm run migrate` with migration credentials, then `npm run build`, `npm start` and `npm run test:integration`. The tests need both admin/runtime database URLs and a Redis URL for fixtures and assertions; never point integration tests at production. The runtime app requires DATABASE_URL, REDIS_URL and application settings; never grant it the migration credentials.

## Source layout

```text
src/
  auth/          global tenant guard and request context decorator
  config/        validated environment configuration / bootstrap
  database/      restricted pg pool and transaction helper
  cart/          reserve controller, service, validated DTO
  orders/        checkout controller, service, validated DTO
  payments/      durable payment intent and local simulator
  reservations/  expiry sweeper and multi-replica worker
  redis/         bounded-time Redis connection and probes
  rate-limit/    atomic shared quotas and route guard
  monitoring/   metrics, structured logs and private operations listener
migrations/      versioned schema, constraints, RLS, indexes, grants
scripts/         migration runner and local demo token helper
test/            Jest/Supertest integration suite
monitoring/      Prometheus scrape config and alert rules
.github/         CI workflow
```

## GitHub

This source tree is ready for a private GitHub repository (CI and .gitignore included). If you have GitHub CLI access, create/push your own remote after extracting:

```sh
git init -b main
git add .
git commit -m "Implement tenant-isolated inventory and checkout"
gh repo create marketplace-inventory-api --private --source=. --remote=origin --push
```
