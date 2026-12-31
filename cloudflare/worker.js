import { DurableObject } from 'cloudflare:workers'
import { handle, renderOnce, IDLE_MS } from './renderer.js'

export class Renderer extends DurableObject {
  busy = false
  constructor(ctx, env) {
    super(ctx, env)
    if (ctx.container.running) {
      ctx.blockConcurrencyWhile(() => ctx.container.setInactivityTimeout(IDLE_MS))
    }
  }

  async fetch(request) {
    if (this.busy) return new Response('Renderer busy. Try again shortly.', {
      status: 429, headers: { 'Retry-After': '5' }
    })
    this.busy = true
    try {
      return await renderOnce(request, this.ctx, this.env)
    } finally {
      this.busy = false
    }
  }
}

export default { fetch: handle }
