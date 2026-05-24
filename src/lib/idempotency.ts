import { NextRequest, NextResponse } from 'next/server'
import { prisma } from './prisma'
import { redisGet, redisSet } from './redis'

const IDEMPOTENCY_TTL_SECONDS = 86400 // 24 hours
const REDIS_KEY_PREFIX = 'idempotency:'

/**
 * Idempotency handler for POST endpoints.
 *
 * If the request carries an `Idempotency-Key` header:
 *   1. Check Redis (L1, sub-ms) for a cached response.
 *   2. Check Postgres (L2, durable) if Redis misses.
 *   3. If still not found: run the handler, persist to both stores.
 *
 * ─── Storage Architecture ────────────────────────────────────────────────────
 *
 *   Redis (L1) — fast lookup, optional
 *     • Sub-millisecond reads for repeat requests
 *     • Not durable across Redis restarts (acceptable — Postgres is the truth)
 *     • Falls back gracefully if Redis is unavailable (connection errors logged,
 *       never thrown)
 *
 *   Postgres (L2) — durable, always-on
 *     • IdempotencyRecord table with expiresAt index
 *     • Works across all serverless instances without any in-memory state
 *     • The single source of truth if Redis is cold/absent
 *
 * ─── Why Both? ───────────────────────────────────────────────────────────────
 * Postgres alone is ~5–10ms per lookup. For hot retry paths (e.g. network blip
 * causes 3 rapid retries of the same confirm), Redis brings this to <1ms and
 * removes load from Postgres. Redis without Postgres would lose history on
 * restarts or across Redis failover.
 *
 * ─── Limitations ─────────────────────────────────────────────────────────────
 * Two simultaneous requests with the same key, both arriving before either
 * stores a result, may both execute (no distributed lock). Adding a Redis
 * SET NX lock would close this window but adds latency and complexity.
 * For the reservation use-case this is acceptable because:
 *   a) The reservation itself is protected by the atomic stock UPDATE
 *   b) Postgres upsert means the stored response is consistent
 * ─────────────────────────────────────────────────────────────────────────────
 */
export async function withIdempotency(
  req: NextRequest,
  handler: () => Promise<NextResponse>
): Promise<NextResponse> {
  const idempotencyKey = req.headers.get('Idempotency-Key')

  if (!idempotencyKey) {
    return handler()
  }

  if (idempotencyKey.length > 255) {
    return NextResponse.json(
      { error: 'Idempotency-Key must be 255 characters or fewer' },
      { status: 400 }
    )
  }

  const redisKey = `${REDIS_KEY_PREFIX}${idempotencyKey}`

  // ── L1: Redis lookup ──────────────────────────────────────────────────────
  const cached = await redisGet(redisKey)
  if (cached) {
    try {
      const { statusCode, responseBody } = JSON.parse(cached) as {
        statusCode: number
        responseBody: unknown
      }
      return NextResponse.json(responseBody, {
        status: statusCode,
        headers: {
          'Idempotent-Replayed': 'true',
          'Idempotent-Storage': 'redis',
        },
      })
    } catch {
      // Corrupted cache entry — fall through to Postgres
    }
  }

  // ── L2: Postgres lookup ───────────────────────────────────────────────────
  try {
    const existing = await prisma.idempotencyRecord.findUnique({
      where: { key: idempotencyKey },
    })

    if (existing && existing.expiresAt > new Date()) {
      // Back-fill Redis so subsequent hits are fast
      await redisSet(
        redisKey,
        JSON.stringify({ statusCode: existing.statusCode, responseBody: existing.responseBody }),
        Math.floor((existing.expiresAt.getTime() - Date.now()) / 1000)
      )
      return NextResponse.json(existing.responseBody, {
        status: existing.statusCode,
        headers: {
          'Idempotent-Replayed': 'true',
          'Idempotent-Storage': 'postgres',
        },
      })
    }
  } catch (err) {
    console.error('[idempotency] Postgres lookup failed:', err)
    // Non-fatal: proceed to execute handler
  }

  // ── Execute handler ───────────────────────────────────────────────────────
  const response = await handler()

  // ── Persist result to both stores ─────────────────────────────────────────
  try {
    const cloned = response.clone()
    const body = await cloned.json()
    const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_SECONDS * 1000)
    const payload = JSON.stringify({ statusCode: response.status, responseBody: body })

    // Postgres (durable, async — don't await both serially)
    const pgWrite = prisma.idempotencyRecord.upsert({
      where: { key: idempotencyKey },
      create: { key: idempotencyKey, statusCode: response.status, responseBody: body, expiresAt },
      update: { statusCode: response.status, responseBody: body, expiresAt },
    })

    // Redis (fast cache)
    const redisWrite = redisSet(redisKey, payload, IDEMPOTENCY_TTL_SECONDS)

    // Run both concurrently
    await Promise.all([pgWrite, redisWrite]).catch((err) => {
      console.error('[idempotency] Failed to persist response:', err)
      // Non-fatal: the handler already ran successfully
    })
  } catch (err) {
    console.error('[idempotency] Persistence error:', err)
  }

  return response
}

/**
 * Cleans up expired idempotency records from Postgres.
 * Redis entries expire automatically via their TTL.
 */
export async function cleanupExpiredIdempotencyRecords() {
  const result = await prisma.idempotencyRecord.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  })
  return result.count
}
