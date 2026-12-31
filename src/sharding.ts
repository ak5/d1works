type Selector = { key: string, tenant?: never } | { tenant: string, key?: never }

// Rendezvous hashing. Each binding has its own score so adding one can
// only move keys to that binding. Keep these scores stable across releases.
function score(key: string, name: string) {
  let hash = 2166136261
  const input = name + '\0' + key
  for (let i = 0; i < input.length; i++) {
    hash = Math.imul(hash ^ input.charCodeAt(i), 16777619)
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35)
  return (hash ^ (hash >>> 16)) >>> 0
}

/** Select a physical binding. The caller owns authorization and all row filters. */
export function sharding<Name extends string>(
  databases: Record<Name, D1Database>,
  options?: { tenants: Record<string, NoInfer<Name>> },
) {
  const names = (Object.keys(databases) as Name[]).sort()
  if (!names.length) throw new Error('Expected at least one D1 binding')
  const bindings = new Map(names.map(name => {
    const db = databases[name]
    if (!name || name.includes('\0') || typeof db?.prepare !== 'function') {
      throw new Error(`Invalid D1 binding: ${name}`)
    }
    return [name, db] as const
  }))
  const tenants = new Map(Object.entries(options?.tenants ?? {}))
  for (const [tenant, name] of tenants) {
    if (!tenant || !bindings.has(name)) throw new Error(`Invalid shard for tenant: ${tenant}`)
  }
  return (selector: Selector): D1Database => {
    if ('tenant' in selector && !('key' in selector)) {
      const name = tenants.get(selector.tenant!)
      if (name === undefined) throw new Error('Unknown tenant')
      return bindings.get(name)!
    }
    if ('tenant' in selector || typeof selector.key !== 'string' || !selector.key) {
      throw new TypeError('Expected a single tenant or nonempty shard key')
    }
    let highest = -1
    let winner: D1Database | undefined
    for (const [name, db] of bindings) {
      const rank = score(selector.key, name)
      if (rank > highest) {
        highest = rank
        winner = db
      }
    }
    return winner!
  }
}
