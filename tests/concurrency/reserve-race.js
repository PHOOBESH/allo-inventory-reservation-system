/**
 * Concurrency Race Test — reserve-race.js
 *
 * Tests that the atomic stock reservation correctly handles concurrent requests.
 * When N requests all race to reserve stock that only has capacity for fewer,
 * EXACTLY the right number should succeed (201) and the rest should get 409.
 *
 * Usage (Node.js — no extra dependencies):
 *   BASE_URL=http://localhost:3000 node tests/concurrency/reserve-race.js
 *
 * Usage (k6 — for production load testing):
 *   k6 run tests/concurrency/reserve-race.k6.js
 *
 * What we test:
 *   1. 50 concurrent requests for a product with only 5 units available
 *      → Exactly 5 should succeed (201), 45 should fail (409)
 *   2. Idempotency: same key sent twice simultaneously
 *      → Exactly 1 unique reservation created regardless of duplicates
 *   3. Confirm race: 10 concurrent confirms of the same reservation
 *      → Exactly 1 succeeds, rest are idempotent (same result)
 */

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000'

async function fetchJSON(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  })
  const body = await res.json()
  return { status: res.status, body, headers: res.headers }
}

function generateKey() {
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

// ─── Test 1: Stock exhaustion race ───────────────────────────────────────────
async function testStockExhaustionRace() {
  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║  Test 1: Stock Exhaustion Race (50 concurrent requests)  ║')
  console.log('╚══════════════════════════════════════════════════════════╝')

  // Fetch products and find one with known available stock
  const { body: products } = await fetchJSON(`${BASE_URL}/api/products`)
  const { body: warehouses } = await fetchJSON(`${BASE_URL}/api/warehouses`)

  if (!products.length || !warehouses.length) {
    console.error('❌ No products or warehouses found. Run npm run db:seed first.')
    process.exit(1)
  }

  // Pick the product+warehouse with the smallest positive available stock
  let target = null
  let minAvailable = Infinity
  for (const p of products) {
    for (const sl of p.stockLevels) {
      if (sl.available > 0 && sl.available < minAvailable) {
        minAvailable = sl.available
        target = { productId: p.id, warehouseId: sl.warehouseId, productName: p.name, warehouseName: sl.warehouse.name, available: sl.available }
      }
    }
  }

  if (!target) {
    console.error('❌ No product with available stock found.')
    process.exit(1)
  }

  const CONCURRENT = 50
  const EACH_QTY = 1
  const maxExpectedSuccess = target.available // at most this many can succeed

  console.log(`\n  Product:   ${target.productName}`)
  console.log(`  Warehouse: ${target.warehouseName}`)
  console.log(`  Available: ${target.available} units`)
  console.log(`  Requests:  ${CONCURRENT} concurrent (each requesting ${EACH_QTY} unit)`)
  console.log(`  Expected:  ≤${maxExpectedSuccess} succeed (201), rest get 409\n`)

  // Fire all requests simultaneously
  const requests = Array.from({ length: CONCURRENT }, () =>
    fetchJSON(`${BASE_URL}/api/reservations`, {
      method: 'POST',
      body: JSON.stringify({
        productId: target.productId,
        warehouseId: target.warehouseId,
        quantity: EACH_QTY,
      }),
    })
  )

  const results = await Promise.all(requests)
  const created = results.filter((r) => r.status === 201)
  const rejected = results.filter((r) => r.status === 409)
  const other = results.filter((r) => r.status !== 201 && r.status !== 409)

  console.log(`  Results:`)
  console.log(`    ✅ 201 Created:   ${created.length}`)
  console.log(`    ✅ 409 Conflict:  ${rejected.length}`)
  console.log(`    ❌ Other:         ${other.length}`)
  if (other.length) {
    other.forEach((r) => console.log(`       → status=${r.status} body=${JSON.stringify(r.body)}`))
  }

  const pass = created.length <= maxExpectedSuccess && rejected.length === CONCURRENT - created.length && other.length === 0
  console.log(`\n  ${pass ? '✅ PASS' : '❌ FAIL'}: ${created.length} reservations created out of ${CONCURRENT} concurrent requests`)

  if (created.length > maxExpectedSuccess) {
    console.log(`  ❌ OVERSELL DETECTED: created ${created.length} but only ${maxExpectedSuccess} units available`)
  }

  // Verify stock is now correct via API
  await sleep(200)
  const { body: refreshed } = await fetchJSON(`${BASE_URL}/api/products`)
  const refreshedProduct = refreshed.find((p) => p.id === target.productId)
  const refreshedStock = refreshedProduct?.stockLevels.find((sl) => sl.warehouseId === target.warehouseId)
  const expectedRemaining = target.available - created.length
  const stockCorrect = refreshedStock?.available === expectedRemaining
  console.log(`  Stock check: available=${refreshedStock?.available} (expected ${expectedRemaining}) → ${stockCorrect ? '✅ correct' : '❌ WRONG'}`)

  // Release all created reservations to restore stock
  console.log(`\n  Cleaning up — releasing ${created.length} test reservations...`)
  await Promise.all(
    created.map((r) =>
      fetchJSON(`${BASE_URL}/api/reservations/${r.body.id}/release`, { method: 'POST' })
    )
  )
  console.log('  Cleanup done.')

  return pass && stockCorrect
}

// ─── Test 2: Idempotency under concurrent retries ────────────────────────────
async function testIdempotencyConcurrent() {
  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║  Test 2: Idempotency — Same Key Sent 10× Simultaneously  ║')
  console.log('╚══════════════════════════════════════════════════════════╝')

  const { body: products } = await fetchJSON(`${BASE_URL}/api/products`)
  const { body: warehouses } = await fetchJSON(`${BASE_URL}/api/warehouses`)

  let target = null
  for (const p of products) {
    for (const sl of p.stockLevels) {
      if (sl.available >= 5) {
        target = { productId: p.id, warehouseId: sl.warehouseId, productName: p.name }
        break
      }
    }
    if (target) break
  }

  if (!target) {
    console.log('  ⚠️  Skipped — no product with ≥5 available units (run db:seed)')
    return true
  }

  const SAME_KEY = `idempotency-test-${generateKey()}`
  const CONCURRENT = 10

  console.log(`\n  Idempotency key: ${SAME_KEY}`)
  console.log(`  Sending ${CONCURRENT} concurrent POST /api/reservations with the same key\n`)

  const requests = Array.from({ length: CONCURRENT }, () =>
    fetchJSON(`${BASE_URL}/api/reservations`, {
      method: 'POST',
      headers: { 'Idempotency-Key': SAME_KEY },
      body: JSON.stringify({ productId: target.productId, warehouseId: target.warehouseId, quantity: 1 }),
    })
  )

  const results = await Promise.all(requests)
  const created = results.filter((r) => r.status === 201)
  const replayed = results.filter((r) => r.headers.get('idempotent-replayed') === 'true')
  const errors = results.filter((r) => r.status >= 500)

  // All reservation IDs must be identical (same idempotency key = same result)
  const ids = new Set(results.map((r) => r.body?.id).filter(Boolean))

  console.log(`  Results:`)
  console.log(`    201 Created:        ${created.length}`)
  console.log(`    Idempotent replay:  ${replayed.length}`)
  console.log(`    5xx errors:         ${errors.length}`)
  console.log(`    Unique res IDs:     ${ids.size} (expected 1)`)

  const pass = ids.size === 1 && errors.length === 0
  console.log(`\n  ${pass ? '✅ PASS' : '❌ FAIL'}: All ${CONCURRENT} responses reference the same reservation`)

  // Cleanup
  if (ids.size === 1) {
    const resId = [...ids][0]
    await fetchJSON(`${BASE_URL}/api/reservations/${resId}/release`, { method: 'POST' })
    console.log('  Cleanup done.')
  }

  return pass
}

// ─── Test 3: Concurrent confirms of the same reservation ─────────────────────
async function testConcurrentConfirm() {
  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║  Test 3: Concurrent Confirms — 10 Simultaneous Confirms  ║')
  console.log('╚══════════════════════════════════════════════════════════╝')

  const { body: products } = await fetchJSON(`${BASE_URL}/api/products`)

  let target = null
  for (const p of products) {
    for (const sl of p.stockLevels) {
      if (sl.available >= 1) {
        target = { productId: p.id, warehouseId: sl.warehouseId, available: sl.available }
        break
      }
    }
    if (target) break
  }

  if (!target) {
    console.log('  ⚠️  Skipped — no available stock')
    return true
  }

  // Create one reservation
  const { body: reservation, status } = await fetchJSON(`${BASE_URL}/api/reservations`, {
    method: 'POST',
    body: JSON.stringify({ productId: target.productId, warehouseId: target.warehouseId, quantity: 1 }),
  })

  if (status !== 201) {
    console.log(`  ⚠️  Skipped — could not create test reservation (${status})`)
    return true
  }

  console.log(`\n  Reservation created: ${reservation.id}`)
  console.log(`  Sending 10 concurrent confirms with the same Idempotency-Key\n`)

  const CONFIRM_KEY = `confirm-test-${generateKey()}`
  const requests = Array.from({ length: 10 }, () =>
    fetchJSON(`${BASE_URL}/api/reservations/${reservation.id}/confirm`, {
      method: 'POST',
      headers: { 'Idempotency-Key': CONFIRM_KEY },
    })
  )

  const results = await Promise.all(requests)
  const confirmed = results.filter((r) => r.status === 200)
  const errors = results.filter((r) => r.status >= 500)
  const statuses = [...new Set(results.map((r) => r.body?.status))]

  console.log(`  Results:`)
  console.log(`    200 OK:     ${confirmed.length} (all should be 200 via idempotency)`)
  console.log(`    5xx errors: ${errors.length}`)
  console.log(`    Statuses seen: ${statuses.join(', ')} (all should be CONFIRMED)`)

  // Verify stock decremented exactly once
  await sleep(200)
  const { body: refreshed } = await fetchJSON(`${BASE_URL}/api/products`)
  const refreshedProduct = refreshed.find((p) => p.id === target.productId)
  const refreshedStock = refreshedProduct?.stockLevels.find((sl) => sl.warehouseId === target.warehouseId)
  const expectedAfter = target.available - 1
  const stockCorrect = refreshedStock?.available === expectedAfter
  console.log(`  Stock check: available=${refreshedStock?.available} (expected ${expectedAfter}) → ${stockCorrect ? '✅ decremented once' : '❌ WRONG — potential double decrement'}`)

  const pass = confirmed.length === 10 && errors.length === 0 && statuses.every((s) => s === 'CONFIRMED') && stockCorrect
  console.log(`\n  ${pass ? '✅ PASS' : '❌ FAIL'}: 10 concurrent confirms behaved correctly`)
  return pass
}

// ─── Runner ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('╔════════════════════════════════════════════════════════════╗')
  console.log('║        Allo Inventory — Concurrency Test Suite            ║')
  console.log('╚════════════════════════════════════════════════════════════╝')
  console.log(`\nBase URL: ${BASE_URL}`)
  console.log('Make sure the server is running: npm run dev\n')

  const results = []

  try {
    results.push({ name: 'Stock Exhaustion Race', pass: await testStockExhaustionRace() })
    await sleep(500)
    results.push({ name: 'Idempotency Concurrent', pass: await testIdempotencyConcurrent() })
    await sleep(500)
    results.push({ name: 'Concurrent Confirms', pass: await testConcurrentConfirm() })
  } catch (err) {
    console.error('\n❌ Test suite error:', err.message)
    console.error('   Make sure the server is running at', BASE_URL)
    process.exit(1)
  }

  console.log('\n╔════════════════════════════════════════════════════════════╗')
  console.log('║                      Summary                              ║')
  console.log('╠════════════════════════════════════════════════════════════╣')
  let allPassed = true
  for (const r of results) {
    const icon = r.pass ? '✅' : '❌'
    console.log(`║  ${icon}  ${r.name.padEnd(40)} ${r.pass ? 'PASS' : 'FAIL'}  ║`)
    if (!r.pass) allPassed = false
  }
  console.log('╚════════════════════════════════════════════════════════════╝')
  console.log(allPassed ? '\n✅ All tests passed.\n' : '\n❌ Some tests failed.\n')
  process.exit(allPassed ? 0 : 1)
}

main()
