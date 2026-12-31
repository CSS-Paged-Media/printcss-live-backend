import assert from 'node:assert/strict'
import fs from 'node:fs'
const cfg = JSON.parse(fs.readFileSync('wrangler.jsonc'))
assert.equal(cfg.name, 'printcss-render-staging')
assert.equal(cfg.workers_dev, false)
assert.equal(cfg.preview_urls, false)
assert.equal(cfg.containers[0].max_instances, 1)
assert.equal(cfg.route, undefined)
assert.deepEqual(cfg.routes || [], [])
assert.equal(process.env.WORKERS_CI_BRANCH, 'staging', 'Only the Cloudflare staging branch can auto-deploy')
