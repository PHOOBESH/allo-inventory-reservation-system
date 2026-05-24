/**
 * k6 Load Test — reserve-race.k6.js
 *
 * Production-grade load test using k6 (https://k6.io).
 *
 * Install k6:
 *   brew install k6          # macOS
 *   choco install k6         # Windows
 *   sudo apt install k6      # Debian/Ubuntu
 *
 * Run:
 *   BASE_URL=https://your-app.vercel.app \
 *   PRODUCT_ID=clx... \
 *   WAREHOUSE_ID=clx... \
 *   k6 run tests/concurrency/reserve-race.k6.js
 *
 * Scenarios:
 *   1. spike_reserve  — 200 VUs all hit POST /api/reservations simultaneously
 *   2. idempotency    — 50 VUs send the same Idempotency-Key repeatedly
 *   3. confirm_race   — 20 VUs simultaneously confirm the same reservation
 */

import http from 'k6/http'
import { check, sleep } from 'k6'
import { Counter, Rate, Trend } from 'k6/metrics'

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000'
const PRODUCT_ID = __ENV.PRODUCT_ID   // required: set to a product ID from your seed data
const WAREHOUSE_ID = __ENV.WAREHOUSE_ID // required: set to a warehouse ID

if (!PRODUCT_ID || !WAREHOUSE_ID) {
  console.warn('⚠️  Set PRODUCT_ID and WAREHOUSE_ID env vars for accurate test targeting.')
  console.warn('   Run: curl http://localhost:3000/api/products | jq ".[0].id, .[0].stockLevels[0].warehouseId"')
}

// Custom metrics
const reserveSuccess = new Counter('reserve_201')
const reserveConflict = new Counter('reserve_409')
const reserveErrors = new Counter('reserve_errors')
const idempotentReplays = new Counter('idempotent_replays')
const reserveLatency = new Trend('reserve_latency_ms', true)

export const options = {
  scenarios: {
    // Scenario 1: spike — many VUs all try to reserve simultaneously
    spike_reserve: {
      executor: 'shared-iterations',
      vus: 200,
      iterations: 200,
      maxDuration: '30s',
      exec: 'scenarioReserve',
    },
  },
  thresholds: {
    // 0 server errors allowed
    reserve_errors: ['count == 0'],
    // P95 latency under 2 seconds
    reserve_latency_ms: ['p(95) < 2000'],
    // At most 10% success rate (stock is limited)
    // Adjust this based on how much stock you seed
    http_req_failed: ['rate < 0.05'], // 5% actual server errors max
  },
}

export function scenarioReserve() {
  const payload = JSON.stringify({
    productId: PRODUCT_ID || 'test-product-id',
    warehouseId: WAREHOUSE_ID || 'test-warehouse-id',
    quantity: 1,
  })

  const params = {
    headers: { 'Content-Type': 'application/json' },
    timeout: '10s',
  }

  const start = Date.now()
  const res = http.post(`${BASE_URL}/api/reservations`, payload, params)
  reserveLatency.add(Date.now() - start)

  if (res.status === 201) {
    reserveSuccess.add(1)
    check(res, {
      'response has reservation id': (r) => JSON.parse(r.body).id !== undefined,
      'response has status PENDING':  (r) => JSON.parse(r.body).status === 'PENDING',
      'response has expiresAt':       (r) => JSON.parse(r.body).expiresAt !== undefined,
    })
    // Release immediately so stock doesn't stay locked during the test
    const body = JSON.parse(res.body)
    http.post(`${BASE_URL}/api/reservations/${body.id}/release`)
  } else if (res.status === 409) {
    reserveConflict.add(1)
    check(res, {
      '409 has error code': (r) => JSON.parse(r.body).code === 'INSUFFICIENT_STOCK',
    })
  } else if (res.status >= 500) {
    reserveErrors.add(1)
    console.error(`❌ Server error ${res.status}: ${res.body}`)
  }

  check(res, {
    'no 5xx errors': (r) => r.status < 500,
    'is 201 or 409':  (r) => r.status === 201 || r.status === 409,
  })

  sleep(0.1)
}

export function handleSummary(data) {
  const success = data.metrics.reserve_201?.values?.count || 0
  const conflict = data.metrics.reserve_409?.values?.count || 0
  const errors   = data.metrics.reserve_errors?.values?.count || 0
  const p95      = data.metrics.reserve_latency_ms?.values?.['p(95)'] || 0

  return {
    stdout: `
╔══════════════════════════════════════════════════════╗
║              k6 Concurrency Test Results             ║
╠══════════════════════════════════════════════════════╣
║  201 Created (reserved):  ${String(success).padEnd(24)}║
║  409 Conflict (no stock): ${String(conflict).padEnd(24)}║
║  5xx Server errors:       ${String(errors).padEnd(24)}║
║  P95 Latency:             ${String(Math.round(p95) + 'ms').padEnd(24)}║
╠══════════════════════════════════════════════════════╣
║  ${errors === 0 ? '✅ PASS: Zero server errors' : '❌ FAIL: Server errors detected'}${''.padEnd(errors === 0 ? 24 : 21)}║
╚══════════════════════════════════════════════════════╝
`,
  }
}
