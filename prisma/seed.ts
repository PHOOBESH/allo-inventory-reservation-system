import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  console.log('Seeding database...')

  // Clear existing data in order
  await prisma.reservation.deleteMany()
  await prisma.idempotencyRecord.deleteMany()
  await prisma.stockLevel.deleteMany()
  await prisma.product.deleteMany()
  await prisma.warehouse.deleteMany()

  // Create warehouses
  const warehouseMumbai = await prisma.warehouse.create({
    data: {
      name: 'Mumbai Central',
      location: 'Mumbai, Maharashtra',
    },
  })

  const warehouseDelhi = await prisma.warehouse.create({
    data: {
      name: 'Delhi North',
      location: 'New Delhi, Delhi',
    },
  })

  const warehouseBengaluru = await prisma.warehouse.create({
    data: {
      name: 'Bengaluru Hub',
      location: 'Bengaluru, Karnataka',
    },
  })

  // Create products
  const products = [
    {
      name: 'Wireless Noise-Cancelling Headphones',
      sku: 'HEADPH-WNC-001',
      description: 'Premium over-ear wireless headphones with active noise cancellation, 30hr battery life.',
      price: 8999.00,
      imageUrl: 'https://images.unsplash.com/photo-1505740420928-5e560c06d30e?w=400',
    },
    {
      name: 'Mechanical Gaming Keyboard',
      sku: 'KBD-MECH-RGB-002',
      description: 'TKL mechanical keyboard with Cherry MX switches, per-key RGB backlight.',
      price: 6499.00,
      imageUrl: 'https://images.unsplash.com/photo-1595225476474-87563907a212?w=400',
    },
    {
      name: 'Ergonomic Office Chair',
      sku: 'CHR-ERGO-003',
      description: 'Lumbar support mesh chair with adjustable armrests and height. Ideal for long work sessions.',
      price: 22999.00,
      imageUrl: 'https://images.unsplash.com/photo-1561069934-eee225952461?w=400',
    },
    {
      name: '4K UHD Monitor 27"',
      sku: 'MON-4K-27-004',
      description: 'IPS panel, 144Hz refresh rate, HDR400 support, USB-C and HDMI inputs.',
      price: 34999.00,
      imageUrl: 'https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=400',
    },
    {
      name: 'USB-C Docking Station',
      sku: 'DOCK-USBC-005',
      description: '12-in-1 hub with dual 4K HDMI, Gigabit Ethernet, 100W PD charging.',
      price: 5999.00,
      imageUrl: 'https://images.unsplash.com/photo-1588872657578-7efd1f1555ed?w=400',
    },
    {
      name: 'Standing Desk Converter',
      sku: 'DESK-STND-006',
      description: 'Pneumatic sit-stand desk riser with dual monitor support. Height adjustable 15-50cm.',
      price: 12499.00,
      imageUrl: 'https://images.unsplash.com/photo-1593642632559-0c6d3fc62b89?w=400',
    },
  ]

  const stockConfig = [
    // [mumbai, delhi, bengaluru]
    [12, 8, 5],
    [3, 2, 1],  // low stock product
    [20, 15, 10],
    [7, 4, 9],
    [25, 18, 22],
    [1, 0, 2],  // very low stock
  ]

  for (let i = 0; i < products.length; i++) {
    const p = products[i]
    const created = await prisma.product.create({ data: p })
    const [m, d, b] = stockConfig[i]

    await prisma.stockLevel.createMany({
      data: [
        { productId: created.id, warehouseId: warehouseMumbai.id, totalUnits: m, reserved: 0 },
        { productId: created.id, warehouseId: warehouseDelhi.id, totalUnits: d, reserved: 0 },
        { productId: created.id, warehouseId: warehouseBengaluru.id, totalUnits: b, reserved: 0 },
      ],
    })
  }

  console.log('Seeding complete ✓')
  console.log(`Created: 3 warehouses, ${products.length} products, ${products.length * 3} stock levels`)
}

main()
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
