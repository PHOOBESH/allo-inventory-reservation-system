import { z } from 'zod'

export const CreateReservationSchema = z.object({
  productId: z.string().min(1, 'Product ID is required'),
  warehouseId: z.string().min(1, 'Warehouse ID is required'),
  quantity: z.number().int().positive('Quantity must be a positive integer'),
})

export type CreateReservationInput = z.infer<typeof CreateReservationSchema>

export const ReservationStatusSchema = z.enum(['PENDING', 'CONFIRMED', 'RELEASED', 'EXPIRED'])
export type ReservationStatus = z.infer<typeof ReservationStatusSchema>

export const ProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  sku: z.string(),
  description: z.string().nullable(),
  price: z.string(),
  imageUrl: z.string().nullable(),
  stockLevels: z.array(
    z.object({
      warehouseId: z.string(),
      totalUnits: z.number(),
      reserved: z.number(),
      available: z.number(),
      warehouse: z.object({
        id: z.string(),
        name: z.string(),
        location: z.string(),
      }),
    })
  ),
})

export type Product = z.infer<typeof ProductSchema>

export const WarehouseSchema = z.object({
  id: z.string(),
  name: z.string(),
  location: z.string(),
})

export type Warehouse = z.infer<typeof WarehouseSchema>

export const ReservationSchema = z.object({
  id: z.string(),
  productId: z.string(),
  warehouseId: z.string(),
  quantity: z.number(),
  status: ReservationStatusSchema,
  expiresAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  product: z.object({
    id: z.string(),
    name: z.string(),
    sku: z.string(),
    price: z.string(),
    imageUrl: z.string().nullable(),
  }),
  warehouse: z.object({
    id: z.string(),
    name: z.string(),
    location: z.string(),
  }),
})

export type Reservation = z.infer<typeof ReservationSchema>
