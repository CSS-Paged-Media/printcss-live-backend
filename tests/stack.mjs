// Calls the local frontend Worker, which forwards to the private backend.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
const site = 'http://127.0.0.1:8793'
const tools = await (await fetch(site + '/api/supported_tools')).json()
assert.equal(tools.length, 8)
const html = '<!doctype html><html><head><title>PrintCSS test</title><style>@page{size:A4} h1{color:#154334}</style></head><body><h1>PrintCSS sample</h1><p>One local test page</p></body></html>'
const errors = []
for (const tool of tools) {
  const data = new FormData()
  data.set('tool', tool)
  data.set('input_file', new Blob([html], { type: 'text/html' }), 'index.html')
  const start = Date.now()
  const run = () => fetch(site + '/api/generate_pdf', {
    method: 'POST', headers: { Authorization: 'Basic ' + btoa('printcss:local-only'), Origin: site }, body: data, signal: AbortSignal.timeout(90000)
  })
  let res = await run()
  if (res.status === 429 && res.headers.get('retry-after') === '60') {
    await res.body.cancel()
    await new Promise(resolve => setTimeout(resolve, 61000))
    res = await run()
  }
  const bytes = Buffer.from(await res.arrayBuffer())
  const ok = res.status === 200 && res.headers.get('content-type') === 'application/pdf'
    && bytes.toString('ascii', 0, 5) === '%PDF-' && bytes.subarray(-2048).includes('%%EOF')
  if (!ok) errors.push(tool)
  console.log(tool, res.status, bytes.length, Date.now() - start, ok ? 'PASS' : 'FAIL')
  if (ok && process.env.SAMPLE_DIR) await writeFile(process.env.SAMPLE_DIR + '/' + tool + '.pdf', bytes)
}
assert.deepEqual(errors, [])
