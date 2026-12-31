import { prepareDocument } from './assets.js'

export const IDLE_MS = 30_000
const MAX_BYTES = 2 * 1024 * 1024
const engines = ['pdfreactor', 'prince', 'vivliostyle', 'pagedjs',
  'weasyprint', 'ahformatter', 'bfopublisher', 'typesetsh']

// Validate before waking the single container. Do not retain documents in storage.
export async function handle(request, env) {
  const { pathname } = new URL(request.url)
  if (pathname === '/supported_tools' && request.method === 'GET') {
    return Response.json(engines)
  }
  if (pathname !== '/generate_pdf' || request.method !== 'POST') {
    return new Response('Not found', { status: 404 })
  }
  const type = request.headers.get('Content-Type') || ''
  if (!/^multipart\/form-data;/i.test(type) || !request.body) {
    return new Response('Expected a multipart document.', { status: 400 })
  }
  const chunks = []
  let length = 0
  for await (const chunk of request.body) {
    length += chunk.byteLength
    if (length > MAX_BYTES) return new Response('Upload exceeds 2 MiB.', { status: 413 })
    chunks.push(chunk)
  }
  const blob = new Blob(chunks)
  const headers = { 'Content-Type': type }
  const form = await new Response(blob, { headers }).formData().catch(() => null)
  const file = form?.get('input_file')
  if (!(file instanceof File) || !file.size || !engines.includes(form.get('tool')) ||
      Array.from(form.keys()).length !== 2) {
    return new Response('Invalid document or renderer.', { status: 400 })
  }
  return env.RENDERER.getByName('shared').fetch('http://renderer/generate_pdf', {
    method: 'POST', headers, body: blob,
  })
}

// Reserve the preparation, startup and render windows before starting work.
// A disconnect or Worker reset leaves the full reservation charged to the day.
const RESERVE_SECONDS = 100

// Cold starts may need longer than 30s. Share one reservation between
// preparation, provisioning and the PDF request, with time left for cleanup.
export function renderTimeout(elapsedMs) {
  const available = RESERVE_SECONDS * 1000 - 5000 - elapsedMs
  if (available <= 0) throw Error('Render window exhausted')
  return Math.min(55_000, available)
}

export async function renderOnce(request, ctx, env, prepare = prepareDocument) {
  const started = Date.now()
  const day = new Date(started).toISOString().slice(0, 10)
  const previous = await ctx.storage.get('usage')
  const today = previous?.day === day
  const count = today ? previous.count : 0
  const seconds = today ? (previous.seconds ?? 0) : 0
  const limit = Number(env.DAILY_RENDER_LIMIT)
  const budget = Number(env.DAILY_RENDER_SECONDS)
  if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(budget) ||
      !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(seconds) || seconds < 0 ||
      count >= limit || seconds + RESERVE_SECONDS > budget) {
    return new Response('Daily PDF budget reached. Try again after midnight UTC.', {
      status: 429, headers: {
        'X-PrintCSS-Limit': 'daily',
        'Retry-After': String(86400 - Math.floor(started / 1000) % 86400),
        'Cache-Control': 'private, no-store'
      }
    })
  }
  const record = used => ctx.storage.put('usage', {day, count: count + 1, seconds: seconds + used})
  await record(RESERVE_SECONDS)
  const container = ctx.container
  try {
    try {
      // A prior interrupted request can leave its instance alive. Never reuse it.
      if (container.running) await container.destroy()
      let prepared
      try {
        prepared = await prepare(request)
      } catch {
        return new Response('Unable to prepare this document.', { status: 422 })
      }
      const port = await readyPort(container)
      const response = await port.fetch(prepared.request, { signal: AbortSignal.timeout(renderTimeout(Date.now() - started)) })
      // Buffer the bounded PDF before destroying the instance and releasing the slot.
      const body = await response.arrayBuffer()
      return new Response(body, {
        status: response.status,
        headers: {
          'Cache-Control': 'private, no-store',
          'Content-Type': response.ok ? 'application/pdf' : 'text/plain; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          ...(prepared.skipped ? { 'X-PrintCSS-Assets': 'incomplete' } : {}),
        }
      })
    } finally {
      if (container.running) await container.destroy()
      await record(Math.max(1, Math.ceil((Date.now() - started) / 1000)))
    }
  } catch {
    return new Response('Renderer unavailable. Please try again later.', {
      status: 503, headers: { 'Retry-After': '30' }
    })
  }
}

// A first deployment can still be provisioning when the inactivity timer is set.
// Retry only idempotent startup and health checks within the editor timeout.
export async function readyPort(container, wait = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const boot = crypto.randomUUID()
  const deadline = Date.now() + 50_000
  let delay = 500
  while (Date.now() < deadline) {
    let mismatchedBoot
    try {
      if (!container.running) container.start({ enableInternet: false, env: { PRINTCSS_BOOT: boot } })
      await container.setInactivityTimeout(IDLE_MS)
      const port = container.getTcpPort(5000)
      const ready = await port.fetch('http://renderer/health', { signal: AbortSignal.timeout(2000) })
      await ready.body?.cancel()
      if (ready.ok) {
        if (ready.headers.get('X-PrintCSS-Boot') === boot) return port
        mismatchedBoot = true
      }
    } catch (error) {
      // Do not repeatedly restart a broken image.
      if (!container.running && !/no container instance|not listening|too many containers/i.test(error.message))
        throw error
    }
    if (mismatchedBoot) throw new Error('Unexpected renderer instance')
    await wait(Math.min(delay, Math.max(0, deadline - Date.now())))
    delay = Math.min(delay * 2, 4000)
  }
  throw new Error('Renderer startup timed out')
}
