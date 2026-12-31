const units = { second: 1, minute: 60, hour: 3600, day: 86400 }
export type Duration = number | `${number} ${keyof typeof units}${'' | 's'}`

/** Fixed UTC intervals. Numeric widths and timestamps use Unix seconds. */
export function bucketSeconds(value: Duration) {
  const match = typeof value === 'string' && /^([1-9]\d*) (second|minute|hour|day)s?$/.exec(value)
  const seconds = match ? Number(match[1]) * units[match[2] as keyof typeof units] : value
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) {
    throw new RangeError('Expected positive integer seconds or a fixed duration such as "5 minutes"')
  }
  return seconds
}

// SQLite uses signed remainders. Map -1 to the bucket before the Unix epoch.
export function bucketSQL(field: string, seconds: number) {
  return `(${field} - ((${field} % ${seconds} + ${seconds}) % ${seconds}))`
}
