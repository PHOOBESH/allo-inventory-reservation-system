import { prisma } from './prisma'

/**
 * Releases all PENDING reservations whose expiresAt has passed.
 *
 * Strategy: update stock levels and mark reservations as EXPIRED in a
 * per-reservation transaction. If the process crashes mid-sweep, a
 * subsequent run will retry only the un-processed reservations.
 *
 * Called from:
 *  - /api/cron/expire (Vercel Cron, every 1 min in production)
 *  - Lazily on GET /api/products (so expiry works even without a cron job)
 */
export async function releaseExpiredReservations(): Promise<number> {
  const now = new Date()

  const expired = await prisma.reservation.findMany({
    where: {
      status: 'PENDING',
      expiresAt: { lt: now },
    },
    select: {
      id: true,
      productId: true,
      warehouseId: true,
      quantity: true,
    },
  })

  if (expired.length === 0) return 0

  let released = 0

  for (const reservation of expired) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (prisma.$transaction as any)(async (tx: any) => {
        await tx.stockLevel.updateMany({
          where: {
            productId: reservation.productId,
            warehouseId: reservation.warehouseId,
            reserved: { gte: reservation.quantity },
          },
          data: {
            reserved: { decrement: reservation.quantity },
          },
        })

        await tx.reservation.update({
          where: { id: reservation.id },
          data: { status: 'EXPIRED' },
        })
      })
      released++
    } catch (err) {
      console.error(`[expiry] Failed to release reservation ${reservation.id}:`, err)
    }
  }

  if (released > 0) {
    console.log(`[expiry] Released ${released} expired reservation(s)`)
  }

  return released
}
