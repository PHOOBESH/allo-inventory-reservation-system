import Redis from 'ioredis'

const globalForRedis = globalThis as unknown as {
  redis: Redis | null | undefined
}

function createRedisClient(): Redis | null {
  const url = process.env.REDIS_URL
  if (!url) {
    console.warn('[redis] REDIS_URL not set — idempotency will use Postgres only')
    return null
  }
  const client = new Redis(url, {
    maxRetriesPerRequest: 2,
    connectTimeout: 2000,
    commandTimeout: 1000,
    lazyConnect: false,
    enableReadyCheck: true,
  })
  client.on('error', (err) => {
    // Log but don't crash — Postgres is the durable fallback
    console.error('[redis] Client error:', err.message)
  })
  client.on('connect', () => console.log('[redis] Connected'))
  return client
}

export const redis: Redis | null =
  globalForRedis.redis !== undefined
    ? globalForRedis.redis
    : (globalForRedis.redis = createRedisClient())

/**
 * Safe GET — returns null on any Redis error so callers fall back to Postgres.
 */
export async function redisGet(key: string): Promise<string | null> {
  if (!redis) return null
  try {
    return await redis.get(key)
  } catch (err) {
    console.error('[redis] GET failed:', err)
    return null
  }
}

/**
 * Safe SET with TTL in seconds — fire-and-forget on error.
 */
export async function redisSet(key: string, value: string, ttlSeconds: number): Promise<void> {
  if (!redis) return
  try {
    await redis.set(key, value, 'EX', ttlSeconds)
  } catch (err) {
    console.error('[redis] SET failed:', err)
  }
}

/**
 * Safe DEL — fire-and-forget on error.
 */
export async function redisDel(key: string): Promise<void> {
  if (!redis) return
  try {
    await redis.del(key)
  } catch (err) {
    console.error('[redis] DEL failed:', err)
  }
}
