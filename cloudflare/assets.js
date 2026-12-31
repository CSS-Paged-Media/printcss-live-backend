import { tokenizer } from '@csstools/css-tokenizer'

// Only this Worker has outbound access. Never relay browser headers, credentials,
// redirects or arbitrary origin hosts. Only the approved resource URL is requested.
const KiB = 1024
const limits = { css: 100 * KiB, image: 3072 * KiB, font: 1024 * KiB }
const maxBytes = 6144 * KiB
const maxFiles = 24
const fontAwesome = '/font-awesome/4.7.0/'
const sap = '/SAP/openui5/master/src/sap.m/test/sap/m/demokit/cart/webapp/localService/mockdata/images/'
const barcode = '/azettl/printcss.examples/main/HTML%20Examples/E-Commerce%20Examples/Shelf%20Cards/Basic%20Shelf%20Card/gs1barcode.png'

export function allow(raw, context, base) {
  if (raw.length > 2048) return
  let url
  try { url = new URL(raw, base) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  url.hash = ''
  const { hostname, pathname: path } = url
  const result = (kind, ext) => ({ kind, ext, url: url.href })
  if (context === 'css') {
    if (hostname === 'fonts.googleapis.com' && /^\/css2?$/.test(path) && url.searchParams.has('family'))
      return result('css', 'css')
    if (hostname === 'stackpath.bootstrapcdn.com' && path === fontAwesome + 'css/font-awesome.min.css')
      return result('css', 'css')
    return
  }
  if (context === 'resource') {
    const font = path.match(/\.(woff2?|ttf|otf)$/i)
    if (font && ((hostname === 'fonts.gstatic.com' && /^\/s\/[\w./-]+$/.test(path)) ||
        (hostname === 'stackpath.bootstrapcdn.com' && path.startsWith(fontAwesome + 'fonts/fontawesome-webfont.'))))
      return result('font', font[1].toLowerCase())
  }
  if (hostname === 'images.unsplash.com' && /^\/photo-[\w-]+$/.test(path))
    return result('image', 'jpg')
  if (hostname === 'raw.githubusercontent.com') {
    if (path === barcode) return result('image', 'png')
    if (path.startsWith(sap) && /^[\w-]+\.jpg$/i.test(path.slice(sap.length))) return result('image', 'jpg')
  }
  if (hostname === 'css-paged-media.github.io' && path === '/html2pdf-tool-comparison/assets/img/html2pdf.guru.png')
    return result('image', 'png')
}

const formats = {
  jpg: ['image/jpeg', [255, 216, 255]],
  png: ['image/png', [137, 80, 78, 71, 13, 10, 26, 10]],
  woff: ['font/woff', [119, 79, 70, 70]],
  woff2: ['font/woff2', [119, 79, 70, 50]],
  ttf: ['font/ttf', [0, 1, 0, 0]],
  otf: ['font/otf', [79, 84, 84, 79]],
  css: ['text/css', []],
}

export function rewriteCss(css, register, base) {
  const tokens = tokenizer({ css })
  let importing = false, inUrl = false, from = 0, output = ''
  while (!tokens.endOfFile()) {
    const [type, , start, end, data] = tokens.nextToken()
    if (type === 'whitespace-token' || type === 'comment') continue
    if (type === 'function-token' && data.value.toLowerCase() === 'url') {
      inUrl = true
      continue
    }
    const bare = type === 'url-token'
    if (bare || (type === 'string-token' && (inUrl || importing))) {
      const file = register(data.value, importing ? 'css' : 'resource', base)
      if (file) {
        output += css.slice(from, start) + (bare ? 'url("' + file + '")' : '"' + file + '"')
        from = end + 1
      }
    }
    importing = type === 'at-keyword-token' && data.value.toLowerCase() === 'import'
    inUrl = false
  }
  return output + css.slice(from)
}

export function createAssets(fetcher = fetch) {
  const jobs = new Map()
  const queue = []
  const files = []
  let skipped = false, remaining = maxBytes, references = 0
  function register(value, context, base) {
    const raw = value.trim()
    if (!raw || /^(#|data:)/i.test(raw)) return
    if (++references > 4096) { skipped = true; return 'asset-unavailable' }
    // Bundled photos resolve via the read-only catalogue beside input.html.
    if (context === 'image' && /^catalogue\/(?:HT|PF)-[0-9]{4}\.jpg$/.test(raw)) return raw
    const asset = allow(raw, context, base)
    if (!asset) { skipped = true; return 'asset-unavailable' }
    if (jobs.has(asset.url)) return jobs.get(asset.url).name
    if (jobs.size >= maxFiles) { skipped = true; return 'asset-unavailable' }
    asset.name = 'asset-' + jobs.size + '.' + asset.ext
    jobs.set(asset.url, asset)
    queue.push(asset)
    return asset.name
  }

  async function load(asset, signal) {
    const { url, kind, ext, name } = asset
    if (signal.aborted || remaining <= 0) { skipped = true; return }
    const [mime, signature] = formats[ext]
    const res = await fetcher(url, { method: 'GET', redirect: 'manual', signal,
      headers: { Accept: mime } })
    const type = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim()
    const length = Number(res.headers.get('content-length'))
    const binaryFont = kind === 'font' && ['application/octet-stream', 'application/font-woff', 'font/sfnt', 'application/x-font-ttf'].includes(type)
    if (res.status !== 200 || !res.body || (type !== mime && !binaryFont) ||
        length > Math.min(remaining, limits[kind])) {
      await res.body?.cancel()
      skipped = true
      return
    }
    let size = 0
    const chunks = []
    for await (const chunk of res.body) {
      size += chunk.length
      remaining -= chunk.length
      if (size > limits[kind] || remaining < 0 || signal.aborted) { skipped = true; return }
      chunks.push(chunk)
    }
    let blob = new Blob(chunks, { type: mime })
    const prefix = new Uint8Array(await blob.slice(0, signature.length).arrayBuffer())
    if (!size || !signature.every((byte, i) => byte === prefix[i])) { skipped = true; return }
    if (kind === 'css') {
      const css = rewriteCss(await blob.text(), register, url)
      blob = new Blob([css], { type: mime })
      if (blob.size > size) remaining -= blob.size - size
      if (remaining < 0 || blob.size > limits.css) { skipped = true; return }
    }
    files.push({ name, blob })
  }

  async function collect() {
    const signal = AbortSignal.timeout(12_000)
    // A stylesheet can enqueue more work even after the initial queue empties.
    async function consume() {
      while (queue.length) {
        const asset = queue.shift()
        try { await load(asset, signal) } catch { skipped = true }
      }
    }
    await Promise.all([consume(), consume(), consume()])
    return { files, skipped }
  }
  return { register, collect }
}

export async function prepareDocument(request) {
  const form = await request.formData()
  const file = form.get('input_file')
  const assets = createAssets()
  let style = ''
  function rewriteAttr(el, key, context) {
    const raw = el.getAttribute(key)
    if (!raw) return
    const name = assets.register(raw.replace(/&amp;/gi, '&'), context)
    if (name) el.setAttribute(key, name)
  }
  const rewriter = new HTMLRewriter()
    // Job-local filenames must resolve beside the generated HTML.
    .on('base[href]', { element(el) { el.removeAttribute('href') } })
    .on('img[srcset], source[srcset]', { element(el) { el.removeAttribute('srcset') } })
    .on('img[src]', { element(el) { rewriteAttr(el, 'src', 'image') } })
    .on('link[href]', { element(el) {
      if (el.getAttribute('rel')?.toLowerCase().split(/\s+/).includes('stylesheet'))
        rewriteAttr(el, 'href', 'css')
    } })
    .on('[style]', { element(el) {
      const original = el.getAttribute('style')
      const next = rewriteCss(original, assets.register)
      if (next !== original) el.setAttribute('style', next)
    } })
    .on('style', { text(chunk) {
      style += chunk.text
      if (chunk.lastInTextNode) {
        chunk.replace(rewriteCss(style, assets.register), {html: true})
        style = ''
      } else chunk.remove()
    } })
  const html = await rewriter.transform(new Response(file, {
    headers: { 'Content-Type': 'text/html;charset=utf-8' }
  })).blob()
  if (html.size > 2 * 1024 * KiB) throw new RangeError('Document too large')
  const { files, skipped } = await assets.collect()
  form.set('input_file', html, 'index.html')
  for (const { name, blob } of files) form.append('asset', blob, name)
  return { request: new Request(request.url, {method: 'POST', body: form}), skipped }
}
