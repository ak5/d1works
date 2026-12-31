import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { getPlatformProxy } from 'wrangler'

// A remote session can keep reporting "Worker not found." after a fresh deploy.
// Reopen the session before any SQL. Never retry an operation on the returned binding.
export async function remoteBindings(configPath, open = getPlatformProxy) {
  for (let attempt = 1; ; attempt++) {
    const proxy = await open({ configPath, remoteBindings: true, persist: false })
    const { GATEWAY, CALLER } = proxy.env
    if (!GATEWAY && !CALLER) return proxy
    try {
      const response = GATEWAY
        ? await GATEWAY.fetch('https://gateway.internal/d1', { headers: { 'x-d1works-version': '1' } })
        : await CALLER.fetch('https://bench.internal/ready')
      const version = response.headers.get('x-d1works-version')
      const body = await response.text()
      const pending = !version && ([404, 502, 503, 504].includes(response.status)
        || (response.status === 500 && body.trim() === 'Worker not found.'))
      if (!pending || attempt === 5) {
        assert.equal(response.status, GATEWAY ? 405 : 204, 'Service probe returned HTTP ' + response.status)
        if (GATEWAY) {
          assert.equal(version, '1')
          assert.equal(JSON.parse(body).code, 'INVALID_REQUEST')
        }
        return proxy
      }
      console.log('Reconnecting after service probe, HTTP', response.status)
    } catch (error) {
      await proxy.dispose()
      throw error
    }
    await proxy.dispose()
    await delay(800 * attempt)
  }
}
