'use client'

import { useEffect, useState, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import type { Product } from '@/lib/schemas'
import { v4 as uuidv4 } from 'uuid'

type ReserveState = {
  loading: boolean
  error: string | null
}

export default function ProductListing() {
  const router = useRouter()
  const [products, setProducts] = useState<Product[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [selectedWarehouse, setSelectedWarehouse] = useState<Record<string, string>>({})
  const [quantities, setQuantities] = useState<Record<string, number>>({})
  const [reserveState, setReserveState] = useState<Record<string, ReserveState>>({})

  const fetchProducts = useCallback(async () => {
    try {
      const res = await fetch('/api/products', { cache: 'no-store' })
      if (!res.ok) throw new Error('Failed to load products')
      const data: Product[] = await res.json()
      setProducts(data)
      // Set default warehouse selection
      const defaults: Record<string, string> = {}
      const qtys: Record<string, number> = {}
      data.forEach((p) => {
        const firstAvailable = p.stockLevels.find((sl) => sl.available > 0)
        if (firstAvailable) defaults[p.id] = firstAvailable.warehouseId
        else if (p.stockLevels[0]) defaults[p.id] = p.stockLevels[0].warehouseId
        qtys[p.id] = 1
      })
      setSelectedWarehouse((prev) => ({ ...defaults, ...prev }))
      setQuantities((prev) => ({ ...qtys, ...prev }))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Unknown error')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchProducts()
  }, [fetchProducts])

  const handleReserve = async (product: Product) => {
    const warehouseId = selectedWarehouse[product.id]
    const quantity = quantities[product.id] ?? 1
    if (!warehouseId) return

    const idempotencyKey = uuidv4()

    setReserveState((prev) => ({
      ...prev,
      [product.id]: { loading: true, error: null },
    }))

    try {
      const res = await fetch('/api/reservations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ productId: product.id, warehouseId, quantity }),
      })

      const data = await res.json()

      if (res.status === 409) {
        setReserveState((prev) => ({
          ...prev,
          [product.id]: { loading: false, error: 'Not enough stock available — someone else may have just reserved the last unit.' },
        }))
        await fetchProducts() // refresh stock
        return
      }

      if (!res.ok) {
        setReserveState((prev) => ({
          ...prev,
          [product.id]: { loading: false, error: data.error ?? 'Reservation failed' },
        }))
        return
      }

      setReserveState((prev) => ({
        ...prev,
        [product.id]: { loading: false, error: null },
      }))

      // Cache reservation in sessionStorage for the detail page
      sessionStorage.setItem(`reservation:${data.id}`, JSON.stringify(data))

      router.push(`/reservations/${data.id}`)
    } catch {
      setReserveState((prev) => ({
        ...prev,
        [product.id]: { loading: false, error: 'Network error. Please try again.' },
      }))
    }
  }

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-4">
        <div className="w-10 h-10 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin" />
        <p className="text-gray-500">Loading products...</p>
      </div>
    )
  }

  if (error) {
    return (
      <div className="text-center py-24">
        <p className="text-red-600 font-medium">{error}</p>
        <button onClick={fetchProducts} className="mt-4 text-indigo-600 underline text-sm">Try again</button>
      </div>
    )
  }

  return (
    <div>
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-gray-900">Products</h1>
        <p className="text-gray-500 mt-1">Reserve items across our warehouse network. Holdings last 10 minutes.</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
        {products.map((product) => {
          const selectedWid = selectedWarehouse[product.id]
          const selectedStock = product.stockLevels.find((sl) => sl.warehouseId === selectedWid)
          const available = selectedStock?.available ?? 0
          const quantity = quantities[product.id] ?? 1
          const rs = reserveState[product.id]

          return (
            <div key={product.id} className="bg-white rounded-2xl border border-gray-200 overflow-hidden flex flex-col shadow-sm hover:shadow-md transition-shadow">
              {product.imageUrl && (
                <div className="h-48 overflow-hidden bg-gray-100">
                  <img
                    src={product.imageUrl}
                    alt={product.name}
                    className="w-full h-full object-cover"
                    onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
                  />
                </div>
              )}

              <div className="p-5 flex flex-col flex-1">
                <div className="flex items-start justify-between gap-2 mb-1">
                  <h2 className="font-semibold text-gray-900 text-base leading-tight">{product.name}</h2>
                  <span className="text-lg font-bold text-indigo-600 whitespace-nowrap">
                    ₹{Number(product.price).toLocaleString('en-IN')}
                  </span>
                </div>
                <span className="text-xs text-gray-400 font-mono mb-2">{product.sku}</span>
                {product.description && (
                  <p className="text-sm text-gray-500 mb-4 line-clamp-2">{product.description}</p>
                )}

                {/* Warehouse selector */}
                <div className="mb-4">
                  <label className="block text-xs font-medium text-gray-700 mb-1">Warehouse</label>
                  <div className="flex flex-col gap-1.5">
                    {product.stockLevels.map((sl) => (
                      <button
                        key={sl.warehouseId}
                        onClick={() => setSelectedWarehouse((prev) => ({ ...prev, [product.id]: sl.warehouseId }))}
                        className={`flex items-center justify-between px-3 py-2 rounded-lg border text-sm transition-all ${
                          selectedWid === sl.warehouseId
                            ? 'border-indigo-500 bg-indigo-50 text-indigo-700'
                            : 'border-gray-200 text-gray-600 hover:border-gray-300'
                        }`}
                      >
                        <span className="font-medium">{sl.warehouse.name}</span>
                        <span className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          sl.available === 0
                            ? 'bg-red-100 text-red-600'
                            : sl.available <= 3
                            ? 'bg-amber-100 text-amber-700'
                            : 'bg-green-100 text-green-700'
                        }`}>
                          {sl.available === 0 ? 'Out of stock' : `${sl.available} available`}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* Quantity */}
                <div className="flex items-center gap-3 mb-4">
                  <label className="text-xs font-medium text-gray-700">Qty</label>
                  <div className="flex items-center border border-gray-300 rounded-lg overflow-hidden">
                    <button
                      onClick={() => setQuantities((prev) => ({ ...prev, [product.id]: Math.max(1, (prev[product.id] ?? 1) - 1) }))}
                      className="w-8 h-8 flex items-center justify-center text-gray-600 hover:bg-gray-100 transition-colors"
                    >−</button>
                    <span className="w-10 text-center text-sm font-medium">{quantity}</span>
                    <button
                      onClick={() => setQuantities((prev) => ({ ...prev, [product.id]: Math.min(available, (prev[product.id] ?? 1) + 1) }))}
                      className="w-8 h-8 flex items-center justify-center text-gray-600 hover:bg-gray-100 transition-colors"
                    >+</button>
                  </div>
                </div>

                {rs?.error && (
                  <div className="mb-3 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                    ⚠️ {rs.error}
                  </div>
                )}

                <button
                  onClick={() => handleReserve(product)}
                  disabled={available === 0 || rs?.loading || quantity > available}
                  className="mt-auto w-full py-2.5 px-4 rounded-xl font-medium text-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed bg-indigo-600 text-white hover:bg-indigo-700 active:scale-95 flex items-center justify-center gap-2"
                >
                  {rs?.loading ? (
                    <>
                      <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                      Reserving...
                    </>
                  ) : available === 0 ? (
                    'Out of Stock'
                  ) : (
                    `Reserve ${quantity} unit${quantity > 1 ? 's' : ''}`
                  )}
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
