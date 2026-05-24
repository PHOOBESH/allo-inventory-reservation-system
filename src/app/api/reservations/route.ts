import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { CreateReservationSchema } from '@/lib/schemas'
import { withIdempotency } from '@/lib/idempotency'

export const dynamic = 'force-dynamic'

const RESERVATION_WINDOW_MINUTES = 10

/**
 * POST /api/reservations
 *
 * Creates a reservation for a product+warehouse, holding the specified
 * quantity for RESERVATION_WINDOW_MINUTES.
 *
 * --- Concurrency Safety ---
 * We use a single atomic SQL UPDATE with a row-level predicate:
 *
 *   UPDATE stock_levels
 *   SET    reserved = reserved + :qty
 *   WHERE  product_id   = :pid
 *     AND  warehouse_id = :wid
 *     AND  (total_units - reserved) >= :qty   <- predicate ensures enough stock
 *
 * Postgres evaluates the WHERE clause under the row's lock, so two concurrent
 * writers serialize. The first succeeds; the second finds the predicate false
 * and updates 0 rows — detected as InsufficientStockError -> 409.
 */
export async function POST(req: NextRequest) {
  return withIdempotency(req, async () => {
    let body: unknown
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const parsed = CreateReservationSchema.safeParse(body)
    if (!parsed.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: parsed.error.flatten() },
        { status: 422 }
      )
    }

    const { productId, warehouseId, quantity } = parsed.data

    try {
      const [product, warehouse, stockLevel] = await Promise.all([
        prisma.product.findUnique({ where: { id: productId } }),
        prisma.warehouse.findUnique({ where: { id: warehouseId } }),
        prisma.stockLevel.findUnique({ where: { productId_warehouseId: { productId, warehouseId } } }),
      ])

      if (!product) {
        return NextResponse.json({ error: 'Product not found' }, { status: 404 })
      }
      if (!warehouse) {
        return NextResponse.json({ error: 'Warehouse not found' }, { status: 404 })
      }
      if (!stockLevel) {
        return NextResponse.json({ error: 'No stock record for this product/warehouse combination' }, { status: 404 })
      }

      const expiresAt = new Date(Date.now() + RESERVATION_WINDOW_MINUTES * 60 * 1000)

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const reservation = await (prisma.$transaction as any)(async (tx: any) => {
        // Atomic conditional increment — the WHERE predicate is the concurrency lock
        const result = await tx.$executeRaw`
          UPDATE "StockLevel"
          SET    reserved = reserved + ${quantity}
          WHERE  "productId"   = ${productId}
            AND  "warehouseId" = ${warehouseId}
            AND  ("totalUnits" - reserved)  >= ${quantity}
        `

        if (result === 0) {
          throw new InsufficientStockError()
        }

        return tx.reservation.create({
          data: {
            productId,
            warehouseId,
            quantity,
            status: 'PENDING',
            expiresAt,
          },
          include: {
            product: { select: { id: true, name: true, sku: true, price: true, imageUrl: true } },
            warehouse: { select: { id: true, name: true, location: true } },
          },
        })
      })

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r = reservation as any
      const response = {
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

      return NextResponse.json(response, { status: 201 })
    } catch (error) {
      if (error instanceof InsufficientStockError) {
        return NextResponse.json(
          { error: 'Not enough stock available', code: 'INSUFFICIENT_STOCK' },
          { status: 409 }
        )
      }
      console.error('[POST /api/reservations]', error)
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
    }
  })
}

class InsufficientStockError extends Error {
  constructor() {
    super('Insufficient stock')
    this.name = 'InsufficientStockError'
  }
}
