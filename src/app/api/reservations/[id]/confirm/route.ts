import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { withIdempotency } from '@/lib/idempotency'

export const dynamic = 'force-dynamic'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatReservation(r: any) {
  return {
    id: r.id,
    productId: r.productId,
    warehouseId: r.warehouseId,
    quantity: r.quantity,
    status: r.status,
    expiresAt: r.expiresAt.toISOString(),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    product: { ...r.product, price: r.product.price.toString() },
    warehouse: r.warehouse,
  }
}

/**
 * POST /api/reservations/:id/confirm
 *
 * Confirms a PENDING reservation (payment succeeded).
 *
 * ─── Concurrency Safety ──────────────────────────────────────────────────────
 * Naive approach: findUnique() → check status → update()
 * Problem: TOCTOU race — two concurrent confirms both read PENDING, both proceed.
 * Result: double stock decrement.
 *
 * Our fix: atomic conditional UPDATE with a row-level predicate:
 *
 *   UPDATE "Reservation"
 *   SET    status = 'CONFIRMED'
 *   WHERE  id = :id
 *     AND  status = 'PENDING'         ← only one writer acquires this row lock
 *     AND  "expiresAt" > NOW()        ← rejects expired in the same operation
 *
 * Postgres acquires the row lock before evaluating WHERE. Two concurrent writers
 * serialize: the first updates 1 row; the second finds status already 'CONFIRMED'
 * and updates 0 rows. We check the affected row count and branch accordingly.
 *
 * Stock decrement (totalUnits and reserved) runs in the same transaction,
 * so a crash between the two writes is impossible.
 * ─────────────────────────────────────────────────────────────────────────────
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  return withIdempotency(req, async () => {
    try {
      // First, fetch reservation metadata needed for stock update
      const reservation = await prisma.reservation.findUnique({
        where: { id },
        select: { productId: true, warehouseId: true, quantity: true, status: true, expiresAt: true },
      })

      if (!reservation) {
        return NextResponse.json({ error: 'Reservation not found' }, { status: 404 })
      }

      // Idempotent re-confirm
      if (reservation.status === 'CONFIRMED') {
        const full = await prisma.reservation.findUnique({
          where: { id },
          include: {
            product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
            warehouse: { select: { id: true, name: true, location: true } },
          },
        })
        return NextResponse.json(formatReservation(full))
      }

      if (reservation.status === 'RELEASED') {
        return NextResponse.json(
          { error: 'Reservation has already been released', code: 'RESERVATION_RELEASED' },
          { status: 409 }
        )
      }

      if (reservation.status === 'EXPIRED') {
        return NextResponse.json(
          { error: 'Reservation has expired', code: 'RESERVATION_EXPIRED' },
          { status: 410 }
        )
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const confirmed = await (prisma.$transaction as any)(async (tx: any) => {
        // Atomic conditional UPDATE — the predicate is the concurrency guard.
        // Two concurrent confirms serialize on the row lock; only the first sees
        // status='PENDING' AND expiresAt > NOW(), so only one can succeed.
        const rowsUpdated: number = await tx.$executeRaw`
          UPDATE "Reservation"
          SET    status = 'CONFIRMED',
                 "updatedAt" = NOW()
          WHERE  id = ${id}
            AND  status = 'PENDING'
            AND  "expiresAt" > NOW()
        `

        if (rowsUpdated === 0) {
          // Lost the race OR expired between our pre-check and here.
          // Re-read the current status to return the right error.
          const current = await tx.reservation.findUnique({
            where: { id },
            select: { status: true, expiresAt: true },
          })

          if (current?.status === 'CONFIRMED') {
            // Another concurrent request just confirmed it — idempotent, OK
            return null // signal: re-fetch outside transaction
          }

          // Expired (expiresAt <= NOW even though status was PENDING moments ago)
          // Release the reserved stock before returning the error
          await tx.stockLevel.updateMany({
            where: {
              productId: reservation.productId,
              warehouseId: reservation.warehouseId,
              reserved: { gte: reservation.quantity },
            },
            data: { reserved: { decrement: reservation.quantity } },
          })
          await tx.reservation.update({
            where: { id },
            data: { status: 'EXPIRED' },
          })
          throw new ReservationExpiredError()
        }

        // Decrement totalUnits and reserved atomically (stock is permanently sold)
        await tx.stockLevel.updateMany({
          where: {
            productId: reservation.productId,
            warehouseId: reservation.warehouseId,
          },
          data: {
            totalUnits: { decrement: reservation.quantity },
            reserved: { decrement: reservation.quantity },
          },
        })

        return tx.reservation.findUnique({
          where: { id },
          include: {
            product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
            warehouse: { select: { id: true, name: true, location: true } },
          },
        })
      })

      // null means a concurrent request already confirmed it — idempotent response
      if (confirmed === null) {
        const full = await prisma.reservation.findUnique({
          where: { id },
          include: {
            product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
            warehouse: { select: { id: true, name: true, location: true } },
          },
        })
        return NextResponse.json(formatReservation(full))
      }

      return NextResponse.json(formatReservation(confirmed))
    } catch (error) {
      if (error instanceof ReservationExpiredError) {
        return NextResponse.json(
          { error: 'Reservation has expired', code: 'RESERVATION_EXPIRED' },
          { status: 410 }
        )
      }
      console.error(`[POST /api/reservations/${id}/confirm]`, error)
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
  })
}

class ReservationExpiredError extends Error {
  constructor() {
    super('Reservation expired')
    this.name = 'ReservationExpiredError'
  }
}
