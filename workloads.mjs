import { asc, eq, gte } from 'drizzle-orm'
import { integer, QueryBuilder, sqliteTable, text } from 'drizzle-orm/sqlite-core'

const devices = sqliteTable('devices', { id: integer('id'), name: text('name') })
const readings = sqliteTable('readings', {
  seq: integer('seq'),
  device: integer('device'),
  observed: integer('observed'),
  value: integer('value'),
})
const qb = new QueryBuilder()
const statement = (sql, ...params) => ({ sql, params })

export function fixtures(n) {
  if (!Number.isSafeInteger(n) || n < 32 || n > 1_000_000)
    throw new RangeError('Expected 32 to 1,000,000 readings')

  // One arrival per second. Every 29th reading arrives 20 seconds late.
  const setup = [
    statement('CREATE TABLE devices(id INTEGER PRIMARY KEY, name TEXT NOT NULL)'),
    statement(`CREATE TABLE readings(
      seq INTEGER PRIMARY KEY, device INTEGER NOT NULL REFERENCES devices(id),
      observed INTEGER NOT NULL, value INTEGER NOT NULL)`),
    statement('CREATE INDEX readings_history ON readings(device, observed DESC, seq DESC)'),
    statement(
      'CREATE TABLE hourly(hour INTEGER PRIMARY KEY, samples INTEGER NOT NULL, total INTEGER NOT NULL)',
    ),
    statement(`CREATE TRIGGER rollup_insert AFTER INSERT ON readings BEGIN
      INSERT INTO hourly VALUES (NEW.observed / 3600, 1, NEW.value)
      ON CONFLICT(hour) DO UPDATE SET samples = samples + 1, total = total + NEW.value;
    END`),
    statement(`CREATE TRIGGER rollup_correct AFTER UPDATE OF value ON readings BEGIN
      UPDATE hourly SET total = total + NEW.value - OLD.value WHERE hour = NEW.observed / 3600;
    END`),
    statement(`WITH RECURSIVE d(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM d WHERE i < 16)
      INSERT INTO devices SELECT i, 'device-' || i FROM d`),
    statement(
      `WITH RECURSIVE r(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM r WHERE i < ?)
      INSERT INTO readings SELECT i, 1 + (i-1) % 16,
        i - 1 - CASE WHEN i % 29 = 0 THEN 20 ELSE 0 END, (i * 37) % 1000 FROM r`,
      n,
    ),
    statement('CREATE TABLE write_probe(id INTEGER PRIMARY KEY, value INTEGER NOT NULL)'),
  ]

  const midpoint = Math.floor(n / 2)
  const page = (size) => [
    qb
      .select()
      .from(readings)
      .where(gte(readings.seq, Math.max(1, Math.min(midpoint, n - size + 1))))
      .orderBy(asc(readings.seq))
      .limit(size)
      .toSQL(),
  ]
  const asOf = `SELECT seq FROM readings WHERE device = devices.id
    AND observed <= ? AND seq <= ? ORDER BY observed DESC, seq DESC LIMIT 1`
  const validAt = Math.floor(n * 0.75)
  const snapshot = `SELECT devices.id, readings.seq, readings.value FROM devices
    JOIN readings ON readings.seq = (${asOf})`

  // Keep repeated write probes isolated from the read fixtures.
  const writes = (count) =>
    Array.from({ length: count }, (_, i) =>
      statement(
        `INSERT INTO write_probe VALUES (?, ?) ON CONFLICT(id)
      DO UPDATE SET value = excluded.value RETURNING id, value`,
        i,
        i * 37,
      ),
    )
  const cases = {
    point: [qb.select().from(readings).where(eq(readings.seq, midpoint)).toSQL()],
    page10: page(10),
    page100: page(100),
    page1000: page(1000),
    join: [
      qb
        .select({ seq: readings.seq, name: devices.name, value: readings.value })
        .from(readings)
        .innerJoin(devices, eq(readings.device, devices.id))
        .orderBy(asc(readings.seq))
        .limit(100)
        .toSQL(),
    ],
    temporal: [statement(`${snapshot} WHERE devices.id = 1`, validAt, midpoint)],
    snapshot: [statement(`${snapshot} ORDER BY devices.id`, validAt, midpoint)],
    hourly: [
      statement(`SELECT observed / 3600 AS hour, count(*) AS samples, sum(value) AS total
      FROM readings GROUP BY 1 ORDER BY 1`),
    ],
    daily: [
      statement(`SELECT observed / 86400 AS day, count(*) AS samples, sum(value) AS total
      FROM readings GROUP BY 1 ORDER BY 1`),
    ],
    moving: [
      statement(`SELECT seq, avg(value) OVER (ORDER BY seq ROWS BETWEEN 59 PRECEDING AND CURRENT ROW) AS moving
      FROM readings ORDER BY seq DESC LIMIT 100`),
    ],
    insert: writes(1),
    batch10: writes(10),
    batch100: writes(100),
    correction: [1, -1].map((delta) =>
      statement('UPDATE readings SET value = value + ? WHERE seq = 1 RETURNING seq, value', delta),
    ),
  }
  const report = statement('SELECT hour, samples, total FROM hourly ORDER BY hour')
  return { setup, cases, report }
}
