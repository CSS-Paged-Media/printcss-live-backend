#!/usr/bin/env bash
# Run from a trusted checkout on the private build machine (never in a public CI job).
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:---test}
case "$mode" in
  --test|--deploy) ;;
  *) echo "Use --test or --deploy" >&2; exit 2 ;;
esac
config=wrangler.staging.jsonc
target=printcss-render-staging
if [[ "${2:-}" == production ]]; then
  config=wrangler.jsonc
  target=printcss-render
  test "$(git branch --show-current)" = main
  test -z "$(git status --porcelain)"
elif [[ -n "${2:-}" ]]; then
  exit 2
fi
echo "Renderer target $target"
base=$(awk '$1 == "FROM" { print $2; exit }' Dockerfile.cloudflare)
docker image inspect "$base" --format 'Using local {{.Id}} {{.Os}}/{{.Architecture}}'
test "$(docker image inspect "$base" --format '{{.Os}}/{{.Architecture}}')" = linux/amd64
CONFIG=$config TARGET=$target node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const cfg = JSON.parse(fs.readFileSync(process.env.CONFIG))
assert.equal(cfg.name,process.env.TARGET)
assert.equal(cfg.workers_dev,false)
assert.equal(cfg.preview_urls,false)
assert.equal(cfg.route,undefined)
assert.deepEqual(cfg.routes || [],[])
assert.equal(cfg.containers.length,1)
assert.equal(cfg.limits.cpu_ms,2000)
assert.equal(cfg.vars.DAILY_RENDER_SECONDS,process.env.TARGET === 'printcss-render' ? '3600' : '1800')
assert.equal(cfg.vars.DAILY_RENDER_LIMIT,process.env.TARGET === 'printcss-render' ? '250' : '100')
assert.equal(cfg.containers[0].instance_type,'standard-1')
assert.equal(cfg.containers[0].image,'./Dockerfile.cloudflare')
assert.equal(cfg.containers[0].max_instances,1)
JS
npm ci --ignore-scripts --no-audit --no-fund
npm test
image=printcss-cloudflare-local:staging-check
docker build --platform linux/amd64 --pull=false -f Dockerfile.cloudflare -t "$image" .
docker run --rm --init --pull=never --network none --platform linux/amd64 --memory=4g --cpus=1 \
  --entrypoint /opt/venv/bin/python -e PYTHONPATH=/app -v "$PWD/tests:/checks:ro" \
  "$image" /checks/render.py
if [[ "$mode" == --deploy ]]; then
  npx --yes wrangler@4.166.0 deploy --config "$config" --containers-rollout immediate
else
  echo "Tests passed. No cloud changes. Use --deploy with the same target to publish."
fi
