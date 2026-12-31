import test from 'node:test'
import assert from 'node:assert/strict'
import { allow, createAssets, rewriteCss } from '../cloudflare/assets.js'

const photo = 'https://images.unsplash.com/photo-1611132179879-d7272621e424'
const sheet = 'https://fonts.googleapis.com/css2?family=Gravitas+One'
const font = 'https://fonts.gstatic.com/s/gravitasone/v21/example.ttf'
const jpeg = new Uint8Array([255,216,255,1])
const response = (bytes, type = 'image/jpeg') => new Response(bytes, {headers:{'content-type':type}})

test('allow only reviewed https paths for the right use', () => {
  for (const bad of ['http://images.unsplash.com/photo-1', 'https://images.unsplash.com.example.invalid/photo-1',
    'https://other@images.unsplash.com/photo-1', 'https://images.unsplash.com:8443/photo-1',
    'https://images.unsplash.com/other', 'https://example.invalid/a.jpg', 'file:///example',
    'https://raw.githubusercontent.com/example/unrelated/main/photo.jpg', sheet, font]) {
    assert.equal(allow(bad, 'image'), undefined)
  }
  assert.equal(allow(photo, 'css'), undefined)
  assert.equal(allow(sheet, 'css').ext, 'css')
  assert.equal(allow(font, 'resource').ext, 'ttf')
  assert.equal(allow('../fonts/fontawesome-webfont.woff2?v=4.7.0', 'resource',
    'https://stackpath.bootstrapcdn.com/font-awesome/4.7.0/css/font-awesome.min.css').ext, 'woff2')
})

test('CSS imports, quoted and bare URLs, nested fonts and duplicate assets', async () => {
  const calls = []
  const a = createAssets(async (url, opts) => {
    calls.push(url)
    assert.equal(opts.redirect,'manual')
    assert.deepEqual(Object.keys(opts.headers), ['Accept'])
    assert.equal(opts.method, 'GET')
    if (url === sheet) return response('@font-face{src:url(' + font + ')}', 'text/css')
    if (url === font) return response(new Uint8Array([0,1,0,0,5]), 'font/ttf')
    return response(jpeg)
  })
  const css = rewriteCss('@import /* keep */ "' + sheet + '"; @import url(' + sheet + ');' +
    'p{background:url("' + photo + '");content:"url(https://example.invalid)"}',a.register)
  assert.ok(css.includes('/* keep */ "asset-0.css"'))
  assert.ok(css.includes('url("asset-1.jpg")'))
  assert.equal(a.register(photo,'image'),'asset-1.jpg')
  const result = await a.collect()
  assert.equal(result.skipped,false)
  assert.equal(calls.length,3)
  assert.equal(await result.files.find(f=>f.name==='asset-0.css').blob.text(),'@font-face{src:url("asset-2.ttf")}')
})

test('do not follow redirects, allow HTML as an image, or accept oversized bodies', async () => {
  for (const make of [
    () => Response.redirect('https://example.invalid/elsewhere',302),
    () => response('<html>', 'text/html'), () => response('<html>'),
    () => response(new Uint8Array(3*1024*1024+1)),
    () => { throw new Error('timeout') }
  ]) {
    let calls = 0
    const a = createAssets(async () => { calls++; return make() })
    a.register(photo, 'image')
    const result = await a.collect()
    assert.equal(result.skipped,true)
    assert.equal(result.files.length,0)
    assert.equal(calls,1)
  }
})

test('unauthorized addresses make no requests and the request count is bounded', async () => {
  let calls = 0
  const a = createAssets(async () => { calls++; return response(jpeg) })
  assert.equal(a.register('https://example.invalid/a.png','image'), 'asset-unavailable')
  for (let n=0;n<28;n++) a.register(photo+n,'image')
  const result = await a.collect()
  assert.equal(calls,24)
  assert.equal(result.skipped,true)
})

test('combined downloads stay bounded across parallel fetches', async () => {
  const body = new Uint8Array(3*1024*1024)
  body.set(jpeg)
  const a = createAssets(async () => response(body))
  for (let n=0;n<3;n++) a.register(photo+n,'image')
  const result = await a.collect()
  assert.ok(result.files.reduce((sum,f)=>sum+f.blob.size,0)<=6*1024*1024)
  assert.equal(result.skipped,true)
})

test('catalogue JPEGs resolve locally without spending the external download budget', async () => {
  let calls = 0
  const a = createAssets(async () => { calls++; return response(jpeg) })
  for (let i=1000;i<1123;i++) {
    const path = 'catalogue/HT-' + i + '.jpg'
    assert.equal(a.register(path,'image'),path)
  }
  assert.deepEqual(await a.collect(), {files:[],skipped:false})
  assert.equal(calls,0)
  assert.equal(a.register('catalogue/other.jpg','image'),'asset-unavailable')
  assert.equal(a.register('catalogue/HT-1000.jpg','css'),'asset-unavailable')
})
