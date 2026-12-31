import test from 'node:test'
import assert from 'node:assert/strict'
import {handle, renderOnce, readyPort} from '../cloudflare/renderer.js'

function upload(tool, size = 32) {
  const body = new FormData()
  body.set('input_file', new Blob([new Uint8Array(size)]), 'index.html')
  body.set('tool', tool)
  return new Request('https://renderer/generate_pdf', {method:'POST', body})
}

test('discovery and invalid documents never touch the Durable Object', async () => {
  const tools = await handle(new Request('https://renderer/supported_tools'), {})
  assert.equal((await tools.json()).length, 8)
  for (const [req, status] of [[upload('unknown'),400], [upload('prince',0),400],
    [upload('prince',2 * 1024 * 1024),413]]) {
    assert.equal((await handle(req, {})).status, status)
  }
})

test('one slot, one render, network off, idle timeout, daily stop before starting', async () => {
  let usage, starts = 0, renders = 0
  const ctx = {
    storage: {
      get: async () => usage,
      put: async (key, value) => { assert.equal(key, 'usage'); usage = value }
    },
    container: {
      start({ enableInternet }) {
        assert.equal(enableInternet, false)
        this.running = true
        starts++
      },
      setInactivityTimeout(ms) { assert.equal(ms, 30000) },
      getTcpPort(number) {
        assert.equal(number, 5000)
        return { async fetch(input) {
          if (typeof input === 'string') return new Response('ready')
          const form = await input.formData()
          assert.equal(form.get('tool'), 'weasyprint')
          renders++
          return new Response('%PDF-test')
        }}
      }
    }
  }
  const env = {
    DAILY_RENDER_LIMIT:'1',
    RENDERER: {getByName(name) {
      assert.equal(name, 'shared')
      return {fetch: (...args) => renderOnce(new Request(...args), ctx, env, async request => ({request}))}
    }}
  }
  const res = await handle(upload('weasyprint'),env)
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(await res.text(), '%PDF-test')
  ctx.container.running = false
  assert.equal((await handle(upload('weasyprint'),env)).status,429)
  assert.equal(starts, 1)
  assert.equal(renders, 1)
  assert.deepEqual(Object.keys(usage).sort(), ['count','day'])
})

test('waits for allocation before checking readiness, never replays a document', async () => {
  const waits = []
  let timers = 0, checks = 0
  const port = { fetch(url) {
    assert.equal(url, 'http://renderer/health')
    return new Response('status', {status: ++checks === 1 ? 503 : 200})
  }}
  const container = {
    start(opts) { assert.equal(opts.enableInternet, false); this.running = true },
    async setInactivityTimeout() {
      if (++timers === 1) {
        this.running = false
        throw new Error('There is no container instance that can be provided')
      }
    },
    getTcpPort() { return port }
  }
  assert.equal(await readyPort(container, async ms => waits.push(ms)),port)
  assert.deepEqual(waits,[500,1000])
  assert.equal(checks,2)
})
