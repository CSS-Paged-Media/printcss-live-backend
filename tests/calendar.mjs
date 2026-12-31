// From the backend checkout, run against local Wrangler and the public sample only.
import { readFile, writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
const origin = 'http://127.0.0.1:8793'
const sample = new URL('../../printcss-live-frontend/public/assets/templates/calendar.json', import.meta.url)
const { css, html, javascript } = JSON.parse(await readFile(sample))
const data = new FormData()
data.set('tool', 'weasyprint')
data.set('input_file', new Blob(['<!doctype html><html><head><style>', css,
  '</style></head><body>', html, '<script>', javascript, '</script></body></html>'],
  { type: 'text/html' }), 'index.html')
const response = await fetch(origin + '/api/generate_pdf', {
  method: 'POST', headers: { Authorization: 'Basic ' + btoa('printcss:local-only'), Origin: origin }, body: data, signal: AbortSignal.timeout(105000)
})
if (!response.ok) throw new Error(response.status + ' ' + (await response.text()).slice(0,120))
const bytes = Buffer.from(await response.arrayBuffer())
const filename = process.argv[2] || 'calendar.pdf'
await writeFile(filename, bytes)
console.log(filename, bytes.length, response.headers.get('x-printcss-assets') || 'no skipped assets')
assert.equal(bytes.toString('ascii', 0, 5), '%PDF-')
assert.equal(response.headers.get('x-printcss-assets'), null)
