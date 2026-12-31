# Testing the rendering service locally

Use Node.js 22.12+ or 24+ for the Worker tests. These tests run without a cloud account or a renderer image.

```sh
npm ci --ignore-scripts
npm test
```

## Local PDF rendering

See [README.md](README.md) for the base image build options. The Worker integration needs Docker with Linux amd64 support and a locally built renderer base matching the tag in `Dockerfile.cloudflare`. Verify its provenance before building. Use only software you are licensed to run. Keep proprietary installers, license files and built images outside the repository and public registries.

The renderer runs offline. The Worker prepares approved external resources for each document. Keep the catalogue photos synchronized with the frontend and retain their OpenUI5 license. Run the paired editor locally before testing the full stack.

## Check external assets

Run `node tests/calendar.mjs calendar.pdf` from this checkout while the two Workers are running locally. This test requests the public Calendar photos and stylesheet. With pypdf and pypdfium2 installed, run `python3 tests/inspect_calendar.py calendar.pdf` to verify both pages have a large image and an embedded Gravitas One font. Optionally pass the linked stylesheet test PDFs from the browser checks as extra arguments.
