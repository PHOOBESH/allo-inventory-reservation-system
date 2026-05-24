# Allo Inventory — Multi-Warehouse Reservation System

A Next.js application implementing race-condition-free inventory reservations across multiple warehouses.

**Stack:** Next.js 15 (App Router) · TypeScript · Prisma · PostgreSQL · Redis · Zod · Tailwind CSS

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [Concurrency Design](#concurrency-design)
3. [Redis Usage](#redis-usage)
4. [Running Locally](#running-locally)
5. [API Reference](#api-reference)
6. [Reservation Expiry](#reservation-expiry)
7. [Idempotency (Bonus)](#idempotency-bonus)
8. [Concurrency Tests](#concurrency-tests)
9. [Deployment](#deployment)
10. [Trade-offs and Future Work](#trade-offs-and-future-work)

---

## Architecture Overview

```
Browser
  |
  +-- GET  /                              -> Product listing (client component)
  +-- GET  /reservations/:id              -> Reservation checkout (server-loaded)
  |
  +-- API Routes
        +-- GET  /api/products             -> List products + stock (lazy expiry)
        +-- GET  /api/warehouses           -> List warehouses
        +-- GET  /api/reservations/:id     -> Fetch single reservation (server source of truth)
        +-- POST /api/reservations         -> Create reservation (ATOMIC, idempotent)
        +-- POST /api/reservations/:id/confirm  -> Confirm (ATOMIC, idempotent)
        +-- POST /api/reservations/:id/release  -> Release (ATOMIC, idempotent)
        +-- GET  /api/cron/expire          -> Vercel Cron: sweep expired reservations

PostgreSQL
  +-- Product, Warehouse, StockLevel, Reservation, IdempotencyRecord

Redis (Upstash)
  +-- L1 idempotency cache (sub-ms lookups)
  +-- Gracefully degrades to Postgres-only if unavailable
```

### Data Model

| Table | Key fields |
|---|---|
| `Product` | id, name, sku, price |
| `Warehouse` | id, name, location |
| `StockLevel` | productId, warehouseId, **totalUnits**, **reserved** |
| `Reservation` | productId, warehouseId, quantity, **status**, **expiresAt** |
| `IdempotencyRecord` | key (PK), statusCode, responseBody, expiresAt |

**Available stock** = `totalUnits - reserved`.

---

## Concurrency Design

### Reservation creation (POST /api/reservations)

The core race condition: two requests for the last unit must not both succeed.

**Solution: atomic conditional UPDATE with a predicate**

```sql
UPDATE "StockLevel"
SET    reserved = reserved + $quantity
WHERE  "productId"   = $productId
  AND  "warehouseId" = $warehouseId
  AND  ("totalUnits" - reserved) >= $quantity
```

Postgres acquires a row-level write lock before evaluating WHERE. Two concurrent writers serialize:

1. Writer A acquires lock, predicate passes (5-3 >= 1), updates reserved=4, commits.
2. Writer B acquires lock after A, re-reads reserved=4, predicate fails (5-4 >= 2 is false), updates **0 rows**.

We detect 0 rows and return HTTP 409. This is a single round-trip with no SELECT before UPDATE (no TOCTOU gap), and works correctly across multiple serverless instances at READ COMMITTED isolation.

### Confirm and Release — also atomic

A naive confirm does `findUnique()` then `update()` — a TOCTOU race where two simultaneous confirms can both read `status='PENDING'` and both proceed, double-decrementing stock.

**Our fix: the same predicate lock pattern**

```sql
UPDATE "Reservation"
SET    status = 'CONFIRMED', "updatedAt" = NOW()
WHERE  id = $id
  AND  status = 'PENDING'        <- only one writer wins the row lock
  AND  "expiresAt" > NOW()       <- expiry check in the same atomic operation
```

If 0 rows updated: the reservation was already confirmed (idempotent → return current state), released, or expired. Stock decrement runs in the same transaction as the status update — impossible to have one without the other.

The same pattern is applied to release:

```sql
UPDATE "Reservation"
SET    status = 'RELEASED', "updatedAt" = NOW()
WHERE  id = $id AND status = 'PENDING'
```

---

## Redis Usage

Redis serves as the **L1 idempotency cache**, with Postgres as the durable L2.

```
Incoming request with Idempotency-Key
  |
  +-- Redis GET (< 1ms)
  |     HIT  → return cached response immediately (header: Idempotent-Storage: redis)
  |     MISS ↓
  |
  +-- Postgres SELECT (~5-10ms)
  |     HIT  → back-fill Redis, return cached response (header: Idempotent-Storage: postgres)
  |     MISS ↓
  |
  +-- Execute handler
        |
        +-- Persist to Postgres (durable)
        +-- Persist to Redis with TTL (concurrent, non-blocking)
        |
        +-- Return response
```

**Why both?**

- Postgres alone works but adds 5–10ms per idempotency lookup. For hot retry paths (rapid retries on network flap), Redis brings this to under 1ms.
- Redis alone would lose history on restart or Redis failover. Postgres is the durable source of truth.
- Redis is optional: if `REDIS_URL` is not set, the system falls back to Postgres-only transparently. All Redis calls are wrapped in try/catch and never throw.

---

## Running Locally

### Prerequisites

- Node.js 18+
- PostgreSQL database (Supabase, Neon, Railway, or local)
- Redis (Upstash or local) — optional

### 1. Clone and install

```bash
git clone https://github.com/YOUR_USERNAME/allo-inventory
cd allo-inventory
npm install
```

### 2. Configure environment

```bash
cp .env.example .env.local
```

Edit `.env.local`:

```env
DATABASE_URL="postgresql://user:pass@host:5432/allo_inventory?schema=public"
REDIS_URL="redis://localhost:6379"     # optional
CRON_SECRET="any-random-string"        # optional for local dev
```

### 3. Migrate and seed

```bash
npx prisma db push     # create tables
npm run db:seed        # seed 3 warehouses, 6 products, varied stock levels
```

### 4. Start the dev server

```bash
npm run dev
# Open http://localhost:3000
```

---

## API Reference

### GET /api/products

Returns all products with real-time stock levels per warehouse. Triggers lazy expiry before responding.

### GET /api/warehouses

Returns all warehouses.

### GET /api/reservations/:id

Returns a single reservation with product and warehouse details.

Used by the checkout page on hard refresh and copy-paste URL — the server is always the source of truth. Applies lazy expiry: if the reservation is PENDING but past `expiresAt`, it is released and returned as EXPIRED in the same call.

```json
{
  "id": "clx...",
  "status": "PENDING",
  "quantity": 2,
  "expiresAt": "2024-01-01T12:10:00.000Z",
  "product": { "id": "...", "name": "Wireless Headphones", "sku": "...", "price": "8999" },
  "warehouse": { "id": "...", "name": "Mumbai Central", "location": "Mumbai, Maharashtra" }
}
```

### POST /api/reservations

Creates a reservation. Supports `Idempotency-Key` header.

**Request:** `{ "productId": "...", "warehouseId": "...", "quantity": 2 }`

**Responses:**
- `201` — Reservation created, expires in 10 minutes
- `409` — Insufficient stock (`code: "INSUFFICIENT_STOCK"`)
- `404` — Product or warehouse not found
- `422` — Validation error

### POST /api/reservations/:id/confirm

Confirms a pending reservation. Supports `Idempotency-Key`.

**Responses:** `200` ok · `410` expired · `409` already released · `404` not found

### POST /api/reservations/:id/release

Releases a pending reservation. Idempotent.

**Responses:** `200` ok · `409` already confirmed · `404` not found

---

## Reservation Expiry

Two complementary mechanisms ensure expired reservations release stock:

### 1. Vercel Cron (production)

`vercel.json` schedules `GET /api/cron/expire` every minute. Also garbage-collects expired `IdempotencyRecord` rows.

### 2. Lazy cleanup on read

`GET /api/products` and `GET /api/reservations/:id` both call `releaseExpiredReservations()` before responding. Works without a cron job (local dev, free tier).

---

## Idempotency (Bonus)

Add an `Idempotency-Key: <uuid>` header to any POST request. Supported on:

- `POST /api/reservations`
- `POST /api/reservations/:id/confirm`

On retry with the same key, the server returns the stored response without re-executing the handler. Response headers indicate:

```
Idempotent-Replayed: true
Idempotent-Storage: redis | postgres
```

TTL is 24 hours. See [Redis Usage](#redis-usage) for the two-tier storage design.

---

## Concurrency Tests

### Node.js test (no extra dependencies)

Run against a local or deployed server:

```bash
# Start the server first
npm run dev

# In another terminal:
npm run test:concurrency
# or: BASE_URL=https://your-app.vercel.app npm run test:concurrency
```

**What it tests:**

1. **Stock exhaustion race** — fires 50 concurrent requests at a product with limited stock. Asserts exactly the right number succeed (201) and the rest get 409. Verifies available stock via API afterwards.

2. **Idempotency under concurrent retries** — sends 10 concurrent POSTs with the same `Idempotency-Key`. Asserts all 10 responses reference the same single reservation ID.

3. **Concurrent confirms** — fires 10 simultaneous confirms of the same reservation. Asserts stock is decremented exactly once (not 10 times).

### k6 load test (install k6 separately)

```bash
npm install -g k6   # or: brew install k6

PRODUCT_ID=clx... WAREHOUSE_ID=clx... k6 run tests/concurrency/reserve-race.k6.js
```

Runs 200 VUs simultaneously against `POST /api/reservations`, measuring P95 latency and asserting zero 5xx errors.

---

## Deployment

### Vercel + Supabase

1. Create a Supabase project; copy the direct (non-pooled) connection string
2. Create an Upstash Redis instance; copy the Redis URL
3. Push to GitHub; import to Vercel
4. Set environment variables:
   ```
   DATABASE_URL=postgresql://...
   REDIS_URL=redis://...
   CRON_SECRET=<random, at least 32 chars>
   ```
5. Run migrations from local with the prod DATABASE_URL:
   ```bash
   DATABASE_URL="..." npx prisma db push
   DATABASE_URL="..." npm run db:seed
   ```
6. Vercel reads `vercel.json` and provisions the cron job automatically.

### Alternative providers

| Role | Options |
|---|---|
| Postgres | Neon, Railway, Supabase, Fly.io |
| Redis | Upstash (pay-per-request, free tier), Redis Labs, Railway |
| Deploy | Vercel, Railway, Fly.io |

---

## Trade-offs and Future Work

### What was fixed vs v1

| Issue | Fix |
|---|---|
| No GET /api/reservations/:id | Added — checkout page fetches from server; hard refresh and copy-paste URL both work |
| findUnique() before confirm/release = TOCTOU race | Replaced with atomic `UPDATE WHERE status='PENDING'`; 0-rows = appropriate error |
| Redis defined but unused | Redis is now the L1 idempotency cache; falls back to Postgres if unavailable |
| No concurrency test evidence | Node.js test suite + k6 script in `tests/concurrency/` |

### Remaining limitations (noted)

**Distributed lock for idempotency**
Two requests with the same key arriving before either stores a result may both execute. A `Redis SET NX PX` lock before executing would close this window. Omitted because: (a) the reservation itself is protected by the atomic stock UPDATE, (b) Postgres upsert makes the stored result consistent regardless.

**Authentication**
No auth in scope. Production would tie reservations to a user session; only the creating user could confirm/release.

**Pagination**
`GET /api/products` returns all products. At scale: cursor-based pagination.

**Test coverage**
The concurrency scripts test the critical race paths. Unit tests for individual functions (expiry, idempotency) and integration tests for full request cycles would round out coverage.
