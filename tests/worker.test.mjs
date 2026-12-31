import test from 'node:test'
import assert from 'node:assert/strict'
import {handle, renderOnce, readyPort, renderTimeout} from '../cloudflare/renderer.js'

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
  let usage, starts = 0, renders = 0, boot
  const ctx = {
    storage: {
      get: async () => usage,
      put: async (key, value) => { assert.equal(key, 'usage'); usage = value }
    },
    container: {
      start({ enableInternet, env }) {
        boot = env.PRINTCSS_BOOT
        assert.equal(enableInternet, false)
        this.running = true
        starts++
      },
      destroy() { this.running = false },
      setInactivityTimeout(ms) { assert.equal(ms, 30000) },
      getTcpPort(number) {
        assert.equal(number, 5000)
        return { async fetch(input) {
          if (typeof input === 'string') return new Response('ready', {headers:{'X-PrintCSS-Boot':boot}})
          const form = await input.formData()
          assert.equal(form.get('tool'), 'weasyprint')
          renders++
          return new Response('%PDF-test')
        }}
      }
    }
  }
  const env = {
    DAILY_RENDER_LIMIT:'1', DAILY_RENDER_SECONDS:'1800',
    RENDERER: {getByName(name) {
      assert.equal(name, 'shared')
      return {fetch: (...args) => renderOnce(new Request(...args), ctx, env, async request => ({request}))}
    }}
  }
  const first = upload('weasyprint')
  first.headers.set('CF-Connecting-IP', '192.0.2.1')
  const res = await handle(first,env)
  assert.equal(res.headers.get('Cache-Control'), 'private, no-store')
  assert.equal(await res.text(), '%PDF-test')
  assert.equal(ctx.container.running,false)
  const other = upload('prince')
  other.headers.set('CF-Connecting-IP', '198.51.100.1')
  assert.equal((await handle(other,env)).status,429)
  assert.equal(starts, 1)
  assert.equal(renders, 1)
  assert.deepEqual(Object.keys(usage).sort(), ['count','day','seconds'])
})

test('waits for allocation before checking readiness, never replays a document', async () => {
  const waits = []
  let timers = 0, checks = 0, boot
  const port = { fetch(url) {
    assert.equal(url, 'http://renderer/health')
    return new Response('status', {status: ++checks === 1 ? 503 : 200, headers:{'X-PrintCSS-Boot':boot}})
  }}
  const container = {
    start(opts) { boot = opts.env.PRINTCSS_BOOT; assert.equal(opts.enableInternet, false); this.running = true },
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

const budget = { DAILY_RENDER_LIMIT:'100', DAILY_RENDER_SECONDS:'1800' }
const prepare = async request => ({request})

test('fresh boots, failed renders, and stale health checks never share an instance', async () => {
  let usage, destroys = 0, renders = 0
  const boots = []
  const ctx = {
    storage: { get: async () => usage, put: async (_, v) => { usage = v } },
    container: {
      running: true,
      async destroy() { this.running = false; destroys++ },
      start(options) {
        assert.equal(this.running,false)
        assert.equal(options.enableInternet,false)
        this.running = true
        boots.push(options.env.PRINTCSS_BOOT)
      },
      setInactivityTimeout() {},
      getTcpPort() {
        return {async fetch(input) {
          if (typeof input === 'string') {
            return new Response('ready',{headers:{'X-PrintCSS-Boot':boots.length === 3 ? boots[0] : boots.at(-1)}})
          }
          if (++renders === 2) throw Error('timeout')
          return new Response('%PDF-test')
        }}
      }
    }
  }
  for (const status of [200,503,503,200]) {
    const res = await renderOnce(upload('prince'),ctx,budget,prepare)
    assert.equal(res.status,status)
    assert.equal(ctx.container.running,false)
  }
  assert.equal(new Set(boots).size,4)
  assert.equal(destroys,5)
  assert.equal(renders,3)
  assert.equal(usage.count,4)
})

test('strict daily time budget, existing count, fail closed config and UTC reset', async () => {
  const day = new Date().toISOString().slice(0,10)
  let usage = {day, count:5, seconds:1701}, calls = 0
  const ctx = {storage:{get:async()=>usage,put:async (_,v)=>{usage=v}},container:{running:false}}
  const submit = env => renderOnce(upload('prince'),ctx,env, async () => {
    calls++
    assert.equal(usage.seconds,100)
    throw Error('preparation failed')
  })
  assert.equal((await submit(budget)).status,429)
  usage = {day,count:5}
  assert.equal((await submit({DAILY_RENDER_LIMIT:'100'})).status,429)
  assert.equal(calls,0)
  assert.equal((await submit(budget)).status,422)
  assert.equal(usage.count,6)
  assert.ok(usage.seconds >= 1)
  usage = {day:'2020-01-01',count:100,seconds:1800}
  assert.equal((await submit(budget)).status,422)
  assert.equal(usage.day,day)
  assert.equal(usage.count,1)
  assert.equal(calls,2)
})

test('a slower boot borrows from the same reservation and cannot extend the job', () => {
  assert.equal(renderTimeout(10_000), 55_000)
  assert.equal(renderTimeout(52_000), 43_000)
  assert.throws(() => renderTimeout(95_000))
})

test('an invalid daily counter blocks work before any container starts', async () => {
  const day = new Date().toISOString().slice(0,10)
  const ctx = {storage:{get:async()=>({day,count:0,seconds:-1})}}
  assert.equal((await renderOnce(upload('prince'),ctx,budget)).status,429)
})

test('the production attempt and time cutoffs both stop admission across IPs and tools', async () => {
  const day = new Date().toISOString().slice(0,10)
  const limits = {DAILY_RENDER_LIMIT:'250', DAILY_RENDER_SECONDS:'3600'}
  let usage
  const ctx = {storage:{get:async()=>usage,put:async (_,v)=>{usage=v}},container:{running:false}}
  const submit = () => renderOnce(upload('prince'),ctx,limits,async()=>{throw Error('rejected asset')})
  usage = {day,count:249,seconds:1000}
  assert.equal((await submit()).status,422)
  assert.equal(usage.count,250)
  const blocked = await submit()
  assert.equal(blocked.status,429)
  assert.equal(blocked.headers.get('X-PrintCSS-Limit'),'daily')
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0)
  usage = {day,count:130,seconds:3500}
  assert.equal((await submit()).status,422)
  assert.equal((await submit()).status,429)
})
