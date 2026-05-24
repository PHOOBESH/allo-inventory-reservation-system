import { NextRequest, NextResponse } from 'next/server'
import { releaseExpiredReservations } from '@/lib/expiry'
import { cleanupExpiredIdempotencyRecords } from '@/lib/idempotency'

export const dynamic = 'force-dynamic'

/**
 * GET /api/cron/expire
 *
 * Called by Vercel Cron every minute in production.
 * Also accepts a POST for manual triggering.
 *
 * Vercel validates requests using the CRON_SECRET environment variable.
 * In development, set CRON_SECRET to any value and pass it as a Bearer token.
 */
export async function GET(req: NextRequest) {
  // Validate cron secret if set
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    const authHeader = req.headers.get('authorization')
    if (authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }
  }

  try {
    const [released, cleaned] = await Promise.all([
      releaseExpiredReservations(),
      cleanupExpiredIdempotencyRecords(),
    ])

    return NextResponse.json({
      ok: true,
      releasedReservations: released,
      cleanedIdempotencyRecords: cleaned,
      timestamp: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[CRON /api/cron/expire]', error)
    return NextResponse.json({ error: 'Cron job failed' }, { status: 500 })
  }
}
