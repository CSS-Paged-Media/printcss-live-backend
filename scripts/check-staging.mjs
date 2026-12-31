import assert from 'node:assert/strict'
import fs from 'node:fs'
const cfg = JSON.parse(fs.readFileSync('wrangler.staging.jsonc'))
assert.equal(cfg.name, 'printcss-render-staging')
assert.equal(cfg.workers_dev, false)
assert.equal(cfg.preview_urls, false)
assert.equal(cfg.containers[0].max_instances, 1)
assert.equal(cfg.route, undefined)
assert.deepEqual(cfg.routes || [], [])
assert.equal(process.env.WORKERS_CI_BRANCH, 'staging', 'Only the Cloudflare staging branch can auto-deploy')
assert.equal(cfg.containers.length, 1)
assert.equal(cfg.containers[0].class_name, 'Renderer')
assert.equal(cfg.containers[0].image, './Dockerfile.cloudflare')
assert.equal(cfg.vars.DAILY_RENDER_LIMIT, '100', 'Review the staging budget before raising the daily cap')

assert.equal(cfg.vars.DAILY_RENDER_SECONDS, '1800')
assert.equal(cfg.limits.cpu_ms, 2000)
assert.equal(cfg.containers[0].instance_type, 'standard-1')
