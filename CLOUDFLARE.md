# PrintCSS rendering on Cloudflare

This branch is for private staging. It defines a Worker named `printcss-render-staging` with no public URL, preview URL or route. The editor Worker reaches it over a service binding. The production AWS service and the original Dockerfile are independent.

## Renderer image

The local Docker image `printcss/backend:latest` includes all eight engines, including the three optional installers. The tested Linux amd64 image ID is `sha256:7c15a69dc2c947c77c9e030d5bfdb48e594dc35f23d37a07e494efec99898dcf`. Preserve the source image until a private, licensed build can be reproduced. A clean checkout alone does not include that image. Do not rely on Docker Hub for this local tag.

`Dockerfile.cloudflare` layers Gunicorn and the service on this image. The Docker context excludes other files. The deployed layers would still include the third-party software in the base. Verify redistribution and hosted evaluation rights before uploading. Keep installers, licence files, secrets and the local image out of Git. Do not run deployment in a public CI job.

## Local checks

With Node 22.12+ or 24+, Docker Desktop with Linux amd64 support and Wrangler 4.166.0, run from this directory. The smoke test uses 4 GiB and one CPU locally. Cloudflare standard-1 provides half a vCPU and 4 GiB, so remeasure cold start and latency before production.

```sh
npm ci --ignore-scripts
npm test
docker image inspect printcss/backend:latest --format '{{.Id}}'
# Verify the ID above before building.
docker build --platform linux/amd64 --pull=false -f Dockerfile.cloudflare -t printcss-cloudflare-local:prepared .
docker run --rm --init --pull=never --network none --platform linux/amd64 --memory=4g --cpus=1 \
  --entrypoint /opt/venv/bin/python -e PYTHONPATH=/app -v "$PWD/tests:/checks:ro" \
  printcss-cloudflare-local:prepared /checks/render.py
npx wrangler@4.166.0 deploy --dry-run
```

With the frontend's local Wrangler session running, `node tests/stack.mjs` posts synthetic documents through both Workers. The seventh request may hit the six-per-minute test limit. The check waits one minute and retries only a rejected rate-limited request. Set SAMPLE_DIR to an existing directory to save PDFs.

## Check external assets

Run `node tests/calendar.mjs calendar.pdf` from this checkout while the two Workers are running locally. This test requests the public Calendar photos and stylesheet. With pypdf and pypdfium2 installed, run `python3 tests/inspect_calendar.py calendar.pdf` to verify both pages have a large image and an embedded Gravitas One font. Optionally pass the linked stylesheet test PDFs from the browser checks as extra arguments.

The Durable Object prepares files in cloudflare/assets.js after the daily counter and busy check. The container stays offline. The Worker maps img src, link rel=stylesheet, style attributes and style blocks to job-local files. It tokenizes CSS imports and URLs, including references in approved stylesheets. Each unique URL is requested once per job. The staging image accepts only numbered asset filenames and deletes the temporary directory after the job.

- Approved HTTPS resources include Unsplash photo paths, specific sample image paths in SAP OpenUI5, azettl/printcss.examples and CSS-Paged-Media, Google Fonts stylesheets and font files, and the sample Font Awesome 4.7 stylesheet and font paths. Availability depends on each origin. New sources require review in allow() and matching tests.
- Downloads use GET with a type-specific Accept header. No client headers are forwarded. The approved URL and query go to the asset provider. Avoid private URLs and document data in query strings. The loader rejects redirects, credentials and nonstandard ports. It checks MIME types, binary signatures and byte limits.
- A render allows 24 files, 3 concurrent downloads, 12 seconds and 6 MiB combined. Individual limits are 3 MiB for photos, 1 MiB for fonts and 100 KiB for stylesheets. The container rejects fetched images over 16 megapixels. The public multipart limit stays at 2 MiB. The larger internal multipart allowance applies to the private staging image only.
- An incomplete download or rejected resource raises the X-PrintCSS-Assets warning on the PDF response. No script loading or open URL proxy is provided. Use absolute approved URLs or embedded assets. The PDF preparation step removes base href and responsive srcset, so provide an img src fallback. Large catalogs can exceed the limit. The warning cannot detect every renderer-specific failure.
- The allowlist governs Worker downloads only. It does not sandbox user HTML, browser previews or arbitrary native engine behavior. Continue to restrict staging to trusted testers.

## Service and spend controls

* GET /supported_tools returns a fixed list before any container is allocated. Verify it against /supported_tools in the image whenever engines change.
* POST /generate_pdf accepts one tool and one input_file in a multipart body up to 2 MiB. The frontend exposes these under /api. No uploaded filename becomes a file path.
* One named Durable Object serializes jobs. A busy service returns HTTP 429. A UTC counter persists only the date and job count. The initial budget is 100 accepted attempts per UTC day including failed starts. This is a staging limit, not a monetary cap.
* The inactivity timeout is 30 seconds after the Durable Object becomes inactive. Wall-clock time from the last PDF can be longer. Startup and readiness checks retry for up to 30 seconds. A document is sent only once. The Flask process limits the renderer to 45 seconds and returns PDFs up to 16 MiB. It removes temporary jobs, excludes renderer diagnostics and marks outputs private and non-cacheable.
* This staging setup is for trusted inputs. Separate job directories and network restrictions do not isolate untrusted native renderers from the filesystem or each other. Review per-job isolation and active document handling before enabling public use.

## Before live traffic

Deploy the private backend first only after image rights and cost review. Keep all routes disabled. Test from an access-controlled staging frontend in the same account. Verify all eight engines, actual usage and shutdown, default and large samples, concurrency, error handling, and output comparison with AWS. Confirm any external clients of the AWS API have their own migration plan. Keep the existing App Runner service until the cutover and rollback window are complete.

[Container lifecycle](https://developers.cloudflare.com/containers/api/durable-object-container/) · [Pricing](https://developers.cloudflare.com/containers/platform/pricing/)

## Staging updates

Connect printcss-render-staging to the backend repository in Cloudflare Workers Builds. Set its deployment branch to staging and disable other branch builds. Set the build command to `npm run build:staging` and the deploy command to `npm run deploy:staging`. It uses --containers-rollout none to keep the private image. A Worker deployment alone cannot update a renderer or Python service.

For Python or image changes on the authorized Docker machine run `bash scripts/stage-renderer.sh --test` or `bash scripts/stage-renderer.sh --deploy`. Both build from the local base specified by Dockerfile.cloudflare and run all engine tests with networking off. Only --deploy publishes to private staging. To change a native engine first build a new versioned local base with its installers, then update the FROM line. Keep licensed inputs and built layers private. Never pass the local login to a public CI job.
