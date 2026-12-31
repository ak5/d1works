export function compute({ compute: op, writes, values }) {
  const js = {
    reconcile() {
      const edges = [...new Set(writes.flat())].sort((a, b) => a - b)
      const rows = []
      for (let i = 0; i + 1 < edges.length; i++) {
        const start = edges[i],
          end = edges[i + 1]
        for (let id = writes.length - 1; id >= 0; id--) {
          const [a, b] = writes[id]
          if (a > start || start >= b) continue
          const prev = rows.at(-1)
          if (prev?.[1] === start && prev[2] === id) prev[1] = end
          else rows.push([start, end, id])
          break
        }
      }
      return rows
    },
    downsample() {
      const rows = []
      for (let i = 0; i < values.length; i += 64) {
        const chunk = values.slice(i, i + 64)
        rows.push([Math.min(...chunk), Math.max(...chunk)])
      }
      return rows
    },
    percentiles() {
      const bins = new Uint32Array(64)
      for (const v of values) bins[v >> 4]++
      return [50, 95, 99].map((p) => {
        let count = 0
        const bin = bins.findIndex((n) => (count += n) * 100 >= p * values.length)
        return [p, bin * 16 + 15]
      })
    },
    compress() {
      const rows = []
      for (const v of values) {
        const prev = rows.at(-1)
        if (prev?.[0] === v) prev[1]++
        else rows.push([v, 1])
      }
      return rows
    },
  }

  if (!Object.hasOwn(js, op)) throw Error('unknown operation')
  return js[op]()
}
