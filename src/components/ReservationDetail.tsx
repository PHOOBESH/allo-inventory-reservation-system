'use client'

import { useEffect, useState, useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import type { Reservation } from '@/lib/schemas'
import { v4 as uuidv4 } from 'uuid'

type ActionState = {
  loading: boolean
  error: string | null
}

function useCountdown(expiresAt: string | null, status: string) {
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null)

  useEffect(() => {
    if (!expiresAt || status !== 'PENDING') return
    const compute = () => {
      const diff = Math.max(0, Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000))
      setSecondsLeft(diff)
    }
    compute()
    const interval = setInterval(compute, 1000)
    return () => clearInterval(interval)
  }, [expiresAt, status])

  return secondsLeft
}

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0')
  const s = (seconds % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

const STATUS_CONFIG = {
  PENDING: { label: 'Pending', color: 'text-amber-700 bg-amber-100 border-amber-200' },
  CONFIRMED: { label: 'Confirmed', color: 'text-green-700 bg-green-100 border-green-200' },
  RELEASED: { label: 'Released', color: 'text-gray-700 bg-gray-100 border-gray-200' },
  EXPIRED: { label: 'Expired', color: 'text-red-700 bg-red-100 border-red-200' },
} as const

export default function ReservationDetail({ reservationId }: { reservationId: string }) {
  const router = useRouter()
  const [reservation, setReservation] = useState<Reservation | null>(null)
  const [loading, setLoading] = useState(true)
  const [fetchError, setFetchError] = useState<string | null>(null)
  const [actionState, setActionState] = useState<ActionState>({ loading: false, error: null })
  // Stable idempotency key for confirm — survives re-renders, resets only when
  // a new reservation is loaded (component re-mounts with different reservationId)
  const confirmKeyRef = useRef<string>(uuidv4())

  const secondsLeft = useCountdown(
    reservation?.expiresAt ?? null,
    reservation?.status ?? ''
  )

  /**
   * Always fetch from the server. This means:
   *  - Hard refresh works
   *  - Copy-paste URL into new tab works
   *  - Server is the single source of truth
   * sessionStorage is used only as a write-through cache for instantaneous
   * first-paint — if the data is cached it renders immediately, then the
   * server fetch replaces it. Both paths show the same data.
   */
  const fetchReservation = useCallback(async () => {
    // Optimistic: paint instantly from cache if available (avoids loading spinner on normal flow)
    const cached = sessionStorage.getItem(`reservation:${reservationId}`)
    if (cached) {
      try {
        setReservation(JSON.parse(cached))
        setLoading(false)
      } catch {
        // ignore parse error — server fetch below will set state
      }
    }

    // Always fetch fresh state from the server (handles refresh, new tab, expiry)
    try {
      const res = await fetch(`/api/reservations/${reservationId}`, { cache: 'no-store' })
      if (res.status === 404) {
        setFetchError('Reservation not found.')
        setLoading(false)
        return
      }
      if (!res.ok) {
        throw new Error(`Server returned ${res.status}`)
      }
      const data: Reservation = await res.json()
      setReservation(data)
      // Keep cache in sync
      sessionStorage.setItem(`reservation:${reservationId}`, JSON.stringify(data))
    } catch (err) {
      // Only show error if we have nothing to show
      if (!reservation) {
        setFetchError(err instanceof Error ? err.message : 'Failed to load reservation.')
      }
    } finally {
      setLoading(false)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reservationId])

  useEffect(() => {
    fetchReservation()
  }, [fetchReservation])

  // Auto-mark expired in UI when timer hits 0 (so we don't need a refetch)
  useEffect(() => {
    if (secondsLeft === 0 && reservation?.status === 'PENDING') {
      setReservation((prev) => prev ? { ...prev, status: 'EXPIRED' } : prev)
    }
  }, [secondsLeft, reservation?.status])

  const handleConfirm = async () => {
    setActionState({ loading: true, error: null })
    try {
      const res = await fetch(`/api/reservations/${reservationId}/confirm`, {
        method: 'POST',
        headers: {
          // Same key on retries → idempotent; won't double-confirm
          'Idempotency-Key': confirmKeyRef.current,
        },
      })
      const data = await res.json()

      if (res.status === 410) {
        setReservation((prev) => prev ? { ...prev, status: 'EXPIRED' } : prev)
        setActionState({ loading: false, error: '⏱ Your reservation expired before payment could be confirmed.' })
        return
      }
      if (!res.ok) {
        setActionState({ loading: false, error: data.error ?? 'Confirmation failed.' })
        return
      }
      setReservation(data)
      sessionStorage.setItem(`reservation:${reservationId}`, JSON.stringify(data))
      setActionState({ loading: false, error: null })
    } catch {
      setActionState({ loading: false, error: 'Network error. Please try again.' })
    }
  }

  const handleCancel = async () => {
    setActionState({ loading: true, error: null })
    try {
      const res = await fetch(`/api/reservations/${reservationId}/release`, {
        method: 'POST',
      })
      const data = await res.json()

      if (!res.ok) {
        setActionState({ loading: false, error: data.error ?? 'Cancel failed.' })
        return
      }
      setReservation(data)
      sessionStorage.setItem(`reservation:${reservationId}`, JSON.stringify(data))
      setActionState({ loading: false, error: null })
    } catch {
      setActionState({ loading: false, error: 'Network error. Please try again.' })
    }
  }

  if (loading && !reservation) {
    return (
      <div className="flex flex-col items-center justify-center py-24 gap-4">
        <div className="w-10 h-10 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin" />
        <p className="text-gray-500">Loading reservation...</p>
      </div>
    )
  }

  if (fetchError && !reservation) {
    return (
      <div className="max-w-lg mx-auto text-center py-24">
        <p className="text-red-600 mb-4">{fetchError}</p>
        <button onClick={() => router.push('/')} className="text-indigo-600 underline text-sm">
          ← Back to products
        </button>
      </div>
    )
  }

  if (!reservation) return null

  const statusCfg = STATUS_CONFIG[reservation.status as keyof typeof STATUS_CONFIG]
  const isPending = reservation.status === 'PENDING'
  const isConfirmed = reservation.status === 'CONFIRMED'
  const isClosed = !isPending

  const isUrgent = secondsLeft !== null && secondsLeft < 60
  const totalSeconds = 10 * 60
  const progress = secondsLeft !== null ? (secondsLeft / totalSeconds) * 100 : 0

  return (
    <div className="max-w-2xl mx-auto">
      <button
        onClick={() => router.push('/')}
        className="flex items-center gap-1.5 text-sm text-gray-500 hover:text-gray-700 mb-6 transition-colors"
      >
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <polyline points="15 18 9 12 15 6" />
        </svg>
        Back to products
      </button>

      <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden shadow-sm">
        {/* Header */}
        <div className="p-6 border-b border-gray-100">
          <div className="flex items-start justify-between gap-4">
            <div>
              <h1 className="text-xl font-bold text-gray-900">Reservation</h1>
              <p className="text-xs font-mono text-gray-400 mt-0.5 select-all">{reservation.id}</p>
            </div>
            <span className={`px-3 py-1 rounded-full text-sm font-medium border ${statusCfg.color}`}>
              {statusCfg.label}
            </span>
          </div>
        </div>

        {/* Product info */}
        <div className="p-6 border-b border-gray-100">
          <div className="flex gap-4">
            {reservation.product.imageUrl && (
              <img
                src={reservation.product.imageUrl}
                alt={reservation.product.name}
                className="w-20 h-20 rounded-xl object-cover flex-shrink-0 bg-gray-100"
                onError={(e) => { (e.target as HTMLImageElement).style.display = 'none' }}
              />
            )}
            <div className="flex-1 min-w-0">
              <h2 className="font-semibold text-gray-900">{reservation.product.name}</h2>
              <p className="text-xs text-gray-400 font-mono mt-0.5">{reservation.product.sku}</p>
              <div className="flex items-center gap-4 mt-2 text-sm text-gray-600">
                <span>Qty: <span className="font-semibold">{reservation.quantity}</span></span>
                <span>·</span>
                <span className="font-semibold text-indigo-600">
                  ₹{(Number(reservation.product.price) * reservation.quantity).toLocaleString('en-IN')}
                </span>
              </div>
              <p className="text-xs text-gray-500 mt-1">
                📦 {reservation.warehouse.name} · {reservation.warehouse.location}
              </p>
            </div>
          </div>
        </div>

        {/* Countdown (only for PENDING) */}
        {isPending && secondsLeft !== null && (
          <div className="p-6 border-b border-gray-100">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-medium text-gray-700">Time remaining to complete purchase</span>
              <span className={`text-2xl font-mono font-bold tabular-nums ${isUrgent ? 'text-red-600 animate-pulse' : 'text-gray-900'}`}>
                {formatTime(secondsLeft)}
              </span>
            </div>
            <div className="w-full h-2 bg-gray-100 rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-1000 ${isUrgent ? 'bg-red-500' : 'bg-indigo-500'}`}
                style={{ width: `${progress}%` }}
              />
            </div>
            {isUrgent && (
              <p className="text-xs text-red-600 mt-2 font-medium">
                ⚠️ Hurry! Your reservation expires soon.
              </p>
            )}
          </div>
        )}

        {/* Success */}
        {isConfirmed && (
          <div className="p-6 border-b border-gray-100 bg-green-50">
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 bg-green-100 rounded-full flex items-center justify-center flex-shrink-0">
                <svg className="w-5 h-5 text-green-600" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
              <div>
                <h3 className="font-semibold text-green-800">Purchase Confirmed!</h3>
                <p className="text-sm text-green-700 mt-0.5">
                  Your order has been placed. Stock has been permanently allocated from {reservation.warehouse.name}.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Cancelled / Expired */}
        {(reservation.status === 'RELEASED' || reservation.status === 'EXPIRED') && (
          <div className="p-6 border-b border-gray-100 bg-gray-50">
            <p className="text-sm text-gray-600">
              {reservation.status === 'RELEASED'
                ? 'This reservation was cancelled. The units have been returned to available stock.'
                : 'This reservation expired. The units have been returned to available stock.'}
            </p>
          </div>
        )}

        {/* Error */}
        {actionState.error && (
          <div className="mx-6 mt-4 p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
            {actionState.error}
          </div>
        )}

        {/* Actions */}
        {!isClosed && (
          <div className="p-6 flex gap-3">
            <button
              onClick={handleConfirm}
              disabled={actionState.loading}
              className="flex-1 py-3 px-6 bg-indigo-600 text-white font-semibold rounded-xl hover:bg-indigo-700 active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2"
            >
              {actionState.loading ? (
                <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> Processing...</>
              ) : (
                '✓ Confirm Purchase'
              )}
            </button>
            <button
              onClick={handleCancel}
              disabled={actionState.loading}
              className="py-3 px-6 border border-gray-300 text-gray-700 font-semibold rounded-xl hover:bg-gray-50 active:scale-95 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
          </div>
        )}

        {isClosed && (
          <div className="p-6">
            <button
              onClick={() => router.push('/')}
              className="w-full py-3 px-6 border border-indigo-300 text-indigo-600 font-semibold rounded-xl hover:bg-indigo-50 transition-all"
            >
              ← Browse more products
            </button>
          </div>
        )}

        {/* Metadata */}
        <div className="px-6 pb-6 grid grid-cols-2 gap-3 text-xs text-gray-400">
          <div>
            <span className="block text-gray-500 font-medium mb-0.5">Created</span>
            {new Date(reservation.createdAt).toLocaleString()}
          </div>
          <div>
            <span className="block text-gray-500 font-medium mb-0.5">Expires</span>
            {new Date(reservation.expiresAt).toLocaleString()}
          </div>
        </div>
      </div>
    </div>
  )
}
