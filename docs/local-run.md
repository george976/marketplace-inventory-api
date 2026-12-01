# Run the marketplace API locally

## Option A — Docker (recommended, Windows/macOS/Linux)

Install Docker Desktop (Windows/macOS) or Docker Engine with Compose v2 (Linux). On Windows, start Docker Desktop and make sure the Linux container engine is running. Open a terminal or PowerShell **inside the extracted marketplace-inventory-api folder**, where docker-compose.yml is located.

1. Verify Docker:

   ```sh
   docker --version
   docker compose version
   ```

2. Build and start PostgreSQL, Redis, migrations, and NestJS:

   ```sh
   docker compose up --build -d
   docker compose ps
   docker compose logs -f api
   ```

   Wait for the API to be healthy. The migrate service exits with code 0 on success; this is expected. Ctrl+C stops following logs, not the containers. If startup fails, run `docker compose logs postgres redis migrate api`.

3. Check health in your browser:

   - [http://localhost:3001/health/live](http://localhost:3001/health/live)
   - [http://localhost:3001/health/ready](http://localhost:3001/health/ready)

   Readiness returns `{"status":"ready","checks":{"postgres":"up","redis":"up"}}` when both dependencies work. The business API is on `http://localhost:3000`; a GET at its root returning 404 is normal because the business routes are POST routes. Health and metrics intentionally live on a separate operations port.

4. Send the demo requests below. No external credentials or payment provider are required for the demo. The database is seeded with two vendors, each with the same item UUID but independent inventories. Vendor A starts with two units priced at 500 minor units (USD 5.00); Vendor B has separate stock. The demo seed is idempotent and does not replenish previously consumed items.

### Example in Windows PowerShell

Run the following commands from the project folder while the API is running.

```powershell
$tenant = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
$item = "11111111-1111-4111-8111-111111111111"
$customer = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
$token = (docker compose exec -T api node scripts/demo-token.cjs $tenant $customer).Trim()

$headers = @{
  "x-tenant-id" = $tenant
  "Authorization" = "Bearer $token"
}

$hold = Invoke-RestMethod -Method Post -Uri "http://localhost:3000/cart/reserve" `
  -Headers $headers -ContentType "application/json" `
  -Body (@{itemId=$item; quantity=1; userId=$customer} | ConvertTo-Json -Compress)
$hold

$key = [guid]::NewGuid().ToString()
$checkoutHeaders = $headers.Clone()
$checkoutHeaders["Idempotency-Key"] = $key
$checkoutBody = @{reservationId=$hold.reservationId; amount=$hold.amount} | ConvertTo-Json -Compress

$order = Invoke-RestMethod -Method Post -Uri "http://localhost:3000/orders/checkout" `
  -Headers $checkoutHeaders -ContentType "application/json" -Body $checkoutBody
$order

# Repeat the same checkout; the orderId and response are unchanged.
$retry = Invoke-RestMethod -Method Post -Uri "http://localhost:3000/orders/checkout" `
  -Headers $checkoutHeaders -ContentType "application/json" -Body $checkoutBody
$retry
$order.orderId -eq $retry.orderId
```

For Bash/macOS/Linux see the examples in the main [README](../README.md). In Postman, use the same Bearer token, tenant header, JSON body and checkout Idempotency-Key. Use **integer minor units** for amounts. A hold is valid for three minutes, so check out before the deadline. A 409 when demo stock is exhausted is expected; wait for unused holds to expire or use a fresh test item/database.

### Test the project

```sh
docker compose --profile test run --build --rm tests
```

The suite uses real PostgreSQL and Redis, creates isolated random test tenants, and tests the 10-way stock race as well as rate limiting and monitoring. It never requires your demo item to have stock.

### Enable monitoring

```sh
docker compose --profile monitoring up --build -d
```

- Metrics: [http://localhost:3001/metrics](http://localhost:3001/metrics)
- Prometheus UI: [http://localhost:9090](http://localhost:9090)
- Scrape status: [http://localhost:9090/targets](http://localhost:9090/targets)
- Alerts: [http://localhost:9090/alerts](http://localhost:9090/alerts)

See [monitoring.md](monitoring.md) for PromQL and alert setup. To stop containers without deleting data:

```sh
docker compose --profile monitoring down
```

**Do not use `down -v` unless you intentionally want to erase local database, rate-limit and monitoring volumes.**

## Option B — Run NestJS outside Docker

Use Node.js 22+ and npm. Either use existing local PostgreSQL 16 and Redis 7 instances, or start just the dependencies using the optional loopback-port override.

```sh
docker compose -f docker-compose.yml -f docker-compose.local.yml up -d postgres redis
docker compose -f docker-compose.yml -f docker-compose.local.yml ps
npm ci
```

Copy the local environment template (PowerShell: `Copy-Item .env.example .env`; Bash: `cp .env.example .env`). The defaults match these Docker dependencies. If using your own PostgreSQL and Redis, edit `.env` to use their real local addresses/credentials; create a dedicated empty PostgreSQL database first. The admin URL is needed only for migrations and tests. Do not load the local admin credentials into a production API process.

Wait for PostgreSQL and Redis to be healthy, then initialize the schema and start NestJS:

```sh
node --env-file=.env scripts/migrate.cjs
npm run build
node --env-file=.env dist/main.js
```

For development with ts-node:

```sh
node --env-file=.env -r ts-node/register src/main.ts
```

Generate a local demo token without the API container:

```sh
node --env-file=.env scripts/demo-token.cjs aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa cccccccc-cccc-4ccc-8ccc-cccccccccccc
```

Use this token in the same request examples. Run direct integration tests against **local, non-production** services:

```sh
node --env-file=.env node_modules/jest/bin/jest.js --runInBand --config test/jest-integration.json
```

Use Ctrl+C to stop NestJS. If you started dependency containers with the override, stop them using the same Compose file pair.

## Troubleshooting

| Problem | What to check |
|---|---|
| Port 3000, 3001, 5432, 6379 or 9090 in use | Stop the conflicting local process/container or adjust the published port and matching configuration. |
| API not healthy | Inspect `docker compose logs migrate api redis postgres` and open the readiness endpoint. |
| 400 | Include valid UUID v4 tenant/idempotency headers and JSON body; amount and quantity must be integers. |
| 401/403 | Generate a fresh token for the specific tenant and customer (the demo token expires). |
| 409 | No available stock, expired/consumed hold, or reused key with a different payload. |
| 429 | Wait for the number of seconds in the Retry-After header. Then retry with the same checkout key. |
| 503 | Redis limiter is unavailable, or an internal readiness dependency is down. Check Redis and PostgreSQL and retry with backoff. |
| Checkout says PENDING_PAYMENT | Expected. This version has a local simulator only. Real payment integration remains outside this update. |
