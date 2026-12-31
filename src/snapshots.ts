import { checkIdentifier } from './identifier.js'

/** Immutable JSON reports. Callers keep the generation with the trusted source revision. */
export function snapshots<T>(kv: Pick<KVNamespace, 'get' | 'put'>, { tenant, view }: { tenant: string, view: string }) {
  checkIdentifier(tenant)
  checkIdentifier(view)
  const prefix = `d1works/${tenant}/${view}/`
  return {
    async publish(value: T, ttlSeconds: number) {
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 60) throw new RangeError('KV TTL must be at least 60 seconds')
      const generation = crypto.randomUUID()
      const data = JSON.stringify({ created: Date.now(), value })
      await kv.put(prefix + generation, data, { expirationTtl: ttlSeconds })
      return generation
    },
    async read(generation: string, maxAgeMs: number) {
      checkIdentifier(generation)
      if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0) throw new RangeError('Expected nonnegative maxAgeMs')
      const entry = await kv.get<{ created: number, value: T }>(prefix + generation, 'json')
      if (!entry) return null
      const age = Date.now() - entry.created
      return age >= 0 && age <= maxAgeMs ? entry.value ?? null : null
    },
  }
}
