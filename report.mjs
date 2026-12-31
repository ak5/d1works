import { writeFileSync } from 'node:fs'

const escape = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
const fmt = (value) =>
  Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: 4 }) : '—'
const input = (id, label, value) =>
  `<label>${label}<input id="${id}" type="number" min="0" step="any" value="${value}" required></label>`

export function writeReport(results, filename, label = 'Unspecified environment', registryReads) {
  const peak = Math.max(0.001, ...results.map((r) => r.p95 ?? 0))
  const compatibility = results.some(r => Number.isFinite(r.workerMs))
  if (results.some(r => r.registryLookups) && !Number.isFinite(registryReads)) throw Error('Missing registry control')
  const overhead = r => r.registryLookups ? registryReads * r.registryLookups : 0
  const rates = [
    ['read', 'Rows read', 5e6, 25e9, 0.001],
    ['write', 'Rows written', 1e5, 5e7, 1],
    ['request', 'Worker requests', 1e5, 1e7, 0.3],
    ['cpu', 'Worker CPU ms', null, 3e7, 0.02],
    ['kvRead', 'KV reads', 1e5, 1e7, 0.5],
    ['kvWrite', 'KV writes', 1000, 1e6, 5],
    ['doReq', 'Object requests', 1e5, 1e6, 0.15],
    ['storage', 'Storage GB', 5, 5, 0.75],
  ]
  const metrics = results.map(r => ({
    path: r.path,
    reads: Number.isFinite(r.reads) ? r.reads + overhead(r) : null,
    writes: r.writes,
    cpuMs: r.cpuMs,
    sizeAfter: r.sizeAfter,
    errors: r.errors,
  }))
  writeFileSync(
    filename,
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>D1Works · ${escape(label)}</title>
<style>
*{box-sizing:border-box}body{margin:auto;max-width:1600px;padding:clamp(16px,4vw,54px);font:15px/1.55 system-ui;color:#182e37;background:#f4f7f6}
h1{font-size:clamp(28px,4vw,44px);letter-spacing:-.04em;margin:0}p{max-width:100ch;color:#49616c}small,summary,a{font-weight:650;color:#006b5a}
section,form{border:1px solid #d7e1df;background:white;border-radius:12px;margin:22px 0;overflow:auto}
form{padding:18px}.controls{display:flex;gap:14px;flex-wrap:wrap;align-items:end}label,th{font-size:13px;font-weight:600}
input,select,button{display:block;max-width:100%;padding:8px;border:1px solid #abbdc0;border-radius:6px;background:white;font:inherit;color:inherit}
input{width:135px}button,summary{cursor:pointer}details{margin-top:14px}button{background:#006b5a;color:white;border:0}
table{border-collapse:collapse;font-variant-numeric:tabular-nums;width:100%;font-size:13px;white-space:nowrap}
th,td{padding:11px 12px;text-align:right;border-bottom:1px solid #e2eae8}th{background:#e9f1ef;text-align:right}
tr>:first-child{text-align:left;position:sticky;left:0;background:#eff5f3}td small{display:block}tr:hover td{background-color:#e6f7f2}
td.good{color:#006b5a}td.bad{color:#ac3410;font-weight:bold}td.cost{font-weight:650;background:#eff9f6}
details table{width:auto;margin-top:12px}details label{font-size:0}details input{font-size:13px}
details td{padding:5px 10px}input:invalid{outline:2px solid #ac3410}
</style></head><body>
<small>D1Works / ${escape(label)} · ${new Date().toISOString().slice(0, 10)}</small>
<h1>Query performance and cost</h1>
<p>Each row models one workload in isolation. Local results are directional estimates. Confirm row counts and CPU on deployed D1 before budgeting.</p>
<form id="model">
<div class="controls">
<label>Workload<select id="filter"><option value="">All workloads</option>${[...new Set(results.map((r) => r.workload))].map((w) => `<option>${escape(w)}</option>`).join('')}</select></label>
${input('volume', 'Operations / day', 10000)}
${input('requests', 'Worker requests / op', 1)}
${input('fallback', 'Missing CPU ms / op', 2)}
${input('refresh', 'KV refreshes / day', 0)}
${input('storageFloor', 'Minimum projected GB', 0)}
<button type="reset">Reset defaults</button>
</div>
<details><summary>Adjust remaining allowances and prices</summary>
<table><thead><tr><th>Resource</th><th>Free remaining / day</th><th>Paid remaining / month</th><th>USD per M or GB-month</th></tr></thead>
<tbody>${rates
      .map(
        ([id, name, free, paid, price]) => `<tr><th>${name}</th>
<td>${free === null ? '10 ms / request' : input(id + 'Free', name + ' Free', free)}</td>
<td>${input(id + 'Paid', name + ' Paid', paid)}</td>
<td>${input(id + 'Rate', name + ' price', price)}</td></tr>`,
      )
      .join('')}</tbody></table>
<p>Storage allowances are total GB and the storage price is per GB-month. Enter remaining account capacity after other workloads. Paid shows additional monthly usage above that allowance, excluding the $5 subscription.</p>
</details></form>
<section aria-label="Results" tabindex="0"><table>
<thead><tr><th>Path / workload</th><th>Free limits</th><th>Paid / 30 days</th><th>p95 ms</th><th>p50 ms</th><th>p99 ms</th><th>Ops/s</th><th>${compatibility ? 'Worker' : 'Binding'} ms</th>${compatibility ? '<th>Gateway calls</th><th>Registry reads</th>' : ''}<th>SQL ms</th><th>Reads</th><th>Writes</th><th>CPU ms</th><th>Reply B</th><th>DB bytes</th><th>Samples</th><th>Errors</th></tr></thead>
<tbody id="results">${results
      .map(
        (
          r,
        ) => `<tr><td>${escape(r.path)}<small>${escape(r.workload)}</small></td><td></td><td class="cost"></td>
<td style="background-image:linear-gradient(to right,#bce6db ${(100 * r.p95) / peak}%,transparent 0)">${fmt(r.p95)}</td>
${[r.p50, r.p99, r.rps, ...(compatibility ? [r.workerMs, r.fetches, overhead(r)] : [r.bindingMs]), r.sqlMs, r.reads, r.writes, r.cpuMs, r.bytes, r.sizeAfter, r.n].map((v) => `<td>${fmt(v)}</td>`).join('')}
<td class="${r.errors ? 'bad' : 'good'}">${fmt(r.errors)}</td></tr>`,
      )
      .join('')}</tbody></table></section>
<p>${compatibility ? 'Client percentiles include transport. Worker time averages execution through the database response. The calculator adds the separate registry read control to query reads where applicable. Use matching raw rows for Drizzle calls without counters.' : 'Binding time includes request decode and dispatch through response headers.'} Edge clocks advance only with I/O. Bars compare p95 across all paths. Reads, writes, SQL time, CPU and response bytes are means per operation. DB bytes show the measured database footprint. A dash means unavailable. Pricing excludes rows with errors.</p>
<p>Monthly cost uses 30 identical days and the larger of measured database size and projected GB. Free checks average CPU against 10 ms per request and storage against 500 MB per database. Averages can hide CPU spikes. KV includes one lookup per operation plus configured writes. Excludes refresh SQL, KV storage and Object duration. Objects use $0.20/GB-month and a 1 GB Free limit.</p>
<p><a href="https://developers.cloudflare.com/d1/platform/pricing/">D1 pricing</a> · <a href="https://developers.cloudflare.com/workers/platform/pricing/">Workers pricing</a> · <a href="https://developers.cloudflare.com/d1/platform/limits/">D1 limits</a></p>
<script>
const metrics = ${JSON.stringify(metrics).replaceAll('<', '\\u003c')}
const model = document.getElementById('model')
const get = id => model.elements.namedItem(id).valueAsNumber
function refresh() {
  const valid = model.checkValidity()
  const volume = get('volume')
  const requests = get('requests')
  const filter = document.getElementById('filter').value
  for (const [i,row] of Array.from(document.getElementById('results').rows).entries()) {
    row.hidden = filter && filter !== row.querySelector('small').textContent
    const {path,reads,writes,cpuMs,sizeAfter,errors} = metrics[i]
    const [,status,cost] = row.cells
    status.className = ''
    if (errors) {
      status.className = 'bad'
      status.textContent = cost.textContent = 'Run failed'
      continue
    }
    if (!valid || !Number.isFinite(reads) || !Number.isFinite(writes)) {
      status.textContent = cost.textContent = valid ? 'No counts' : 'Check inputs'
      continue
    }
    const cpu = requests ? (cpuMs ?? get('fallback')) : 0
    const gb = Math.max(get('storageFloor'), (sizeAfter ?? 0) / 1e9)
    const limits = []
    const kv = path === 'kv' || path === 'miss'
    const object = path === 'object'
    let usd = Math.max(0,gb-get('storagePaid')) * (object ? 0.20 : get('storageRate'))
    if (gb > Math.min(object ? 1 : 0.5,get('storageFree'))) limits.push('storage')
    if (volume && cpu > 10*requests) limits.push('CPU')
    for (const [id,units] of Object.entries({read:reads,write:writes,request:requests,cpu})) {
      const daily = units * volume
      if (id !== 'cpu' && daily > get(id+'Free')) limits.push(id+'s')
      usd += Math.max(0,daily*30-get(id+'Paid')) * get(id+'Rate') / 1e6
    }
    for (const [id,daily] of [['kvRead',kv?volume:0],['kvWrite',kv?get('refresh'):0],['doReq',object?volume:0]]) {
      if(daily>get(id+'Free'))limits.push(id)
      usd += Math.max(0,daily*30-get(id+'Paid'))*get(id+'Rate')/1e6
    }
    status.textContent = limits.length ? limits.join(', ') : 'Within model'
    status.className = limits.length ? 'bad' : 'good'
    cost.textContent = gb > 10 ? 'Over 10 GB' : '$' + usd.toFixed(usd>0 && usd<0.01 ? 5 : 2)
  }
}
model.addEventListener('input',refresh)
model.addEventListener('reset',()=>queueMicrotask(refresh))
model.addEventListener('submit',e=>e.preventDefault())
refresh()
</script></body></html>`,
  )
}
