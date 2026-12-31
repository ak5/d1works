export const writes = [
  [0, 2048],
  [5000, 5100],
]
let seed = 131
function random(max) {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return Math.floor((seed * max) / 2 ** 32)
}
for (let i = 0; i < 256; i++) {
  const start = random(4096)
  writes.push([start, start + 1 + random(256)])
}
export const values = []
while (values.length < 16387) values.push(...Array(1 + random(15)).fill(random(1024)))
values.length = 16387
