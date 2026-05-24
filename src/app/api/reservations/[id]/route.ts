import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'

export const dynamic = 'force-dynamic'

/**
 * GET /api/reservations/:id
 *
 * Fetches a single reservation by ID.
 * This enables the checkout page to load correctly on:
 *   - Hard refresh
 *   - Copy-paste URL into new tab
 *   - Server-side rendering
 *
 * If the reservation is PENDING and expired, we release it lazily
 * before returning so the caller always sees an accurate status.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  try {
    const reservation = await prisma.reservation.findUnique({
      where: { id },
      include: {
        product: {
          select: { id: true, name: true, sku: true, price: true, imageUrl: true },
        },
        warehouse: {
          select: { id: true, name: true, location: true },
        },
      },
    })

    if (!reservation) {
      return NextResponse.json({ error: 'Reservation not found' }, { status: 404 })
    }

    // Lazy expiry: if still marked PENDING but past expiresAt, release it now
    if (reservation.status === 'PENDING' && reservation.expiresAt < new Date()) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await (prisma.$transaction as any)(async (tx: any) => {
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
      })
      // Return the updated status
      return NextResponse.json(formatReservation({ ...reservation, status: 'EXPIRED' }))
    }

    return NextResponse.json(formatReservation(reservation))
  } catch (error) {
    console.error(`[GET /api/reservations/${id}]`, error)
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
}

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
    product: {
      ...r.product,
      price: r.product.price.toString(),
    },
    warehouse: r.warehouse,
  }
}
