import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { releaseExpiredReservations } from '@/lib/expiry'

export const dynamic = 'force-dynamic'

export async function GET() {
  try {
    // Lazy expiry: release any expired reservations before returning stock levels.
    // This ensures the UI always sees up-to-date available stock even without a cron job.
    await releaseExpiredReservations()

    const products = await prisma.product.findMany({
      include: {
        stockLevels: {
          include: {
            warehouse: {
              select: { id: true, name: true, location: true },
            },
          },
          orderBy: { warehouse: { name: 'asc' } },
        },
      },
      orderBy: { name: 'asc' },
    })

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = products.map((product: any) => ({
      id: product.id,
      name: product.name,
      sku: product.sku,
      description: product.description,
      price: product.price.toString(),
      imageUrl: product.imageUrl,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stockLevels: product.stockLevels.map((sl: any) => ({
        warehouseId: sl.warehouseId,
        totalUnits: sl.totalUnits,
        reserved: sl.reserved,
        available: sl.totalUnits - sl.reserved,
        warehouse: sl.warehouse,
      })),
    }))

    return NextResponse.json(response)
  } catch (error) {
    console.error('[GET /api/products]', error)
    return NextResponse.json({ error: 'Failed to fetch products' }, { status: 500 })
  }
}
