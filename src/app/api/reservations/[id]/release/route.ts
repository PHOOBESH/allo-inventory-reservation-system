import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'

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
 * POST /api/reservations/:id/release
 *
 * Manually releases a PENDING reservation (payment failed / user cancelled).
 * Idempotent: releasing an already-released or expired reservation returns 200.
 *
 * Uses the same atomic conditional UPDATE pattern as confirm:
 *
 *   UPDATE "Reservation"
 *   SET    status = 'RELEASED'
 *   WHERE  id = :id AND status = 'PENDING'
 *
 * Only the first concurrent release wins the row lock. If 0 rows updated,
 * we inspect current state: already released/expired = idempotent 200;
 * confirmed = 409 (cannot un-sell).
 */
export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  try {
    const reservation = await prisma.reservation.findUnique({
      where: { id },
      select: { productId: true, warehouseId: true, quantity: true, status: true },
    })

    if (!reservation) {
      return NextResponse.json({ error: 'Reservation not found' }, { status: 404 })
    }

    if (reservation.status === 'CONFIRMED') {
      return NextResponse.json(
        { error: 'Cannot release a confirmed reservation', code: 'ALREADY_CONFIRMED' },
        { status: 409 }
      )
    }

    // Idempotent: already released or expired
    if (reservation.status === 'RELEASED' || reservation.status === 'EXPIRED') {
      const full = await prisma.reservation.findUnique({
        where: { id },
        include: {
          product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
          warehouse: { select: { id: true, name: true, location: true } },
        },
      })
      return NextResponse.json(formatReservation(full))
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const released = await (prisma.$transaction as any)(async (tx: any) => {
      // Atomic conditional UPDATE — serializes concurrent releases
      const rowsUpdated: number = await tx.$executeRaw`
        UPDATE "Reservation"
        SET    status = 'RELEASED',
               "updatedAt" = NOW()
        WHERE  id = ${id}
          AND  status = 'PENDING'
      `

      if (rowsUpdated === 0) {
        // Lost the race — another concurrent request released it first
        // Idempotent: return null so we re-fetch outside the tx
        return null
      }

      // Return the reserved units to the available pool
      await tx.stockLevel.updateMany({
        where: {
          productId: reservation.productId,
          warehouseId: reservation.warehouseId,
          reserved: { gte: reservation.quantity }, // safety guard against going negative
        },
        data: { reserved: { decrement: reservation.quantity } },
      })

      return tx.reservation.findUnique({
        where: { id },
        include: {
          product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
          warehouse: { select: { id: true, name: true, location: true } },
        },
      })
    })

    // Concurrent release already handled it — re-fetch for response
    if (released === null) {
      const full = await prisma.reservation.findUnique({
        where: { id },
        include: {
          product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
          warehouse: { select: { id: true, name: true, location: true } },
        },
      })
      return NextResponse.json(formatReservation(full))
    }

    return NextResponse.json(formatReservation(released))
  } catch (error) {
    console.error(`[POST /api/reservations/${id}/release]`, error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}
