"""Run in the offline renderer image with PYTHONPATH=/app."""
from io import BytesIO
from pathlib import Path
import os
import tempfile
import time
import sys
import pdf_service


def post(tool, html):
    return client.post('/generate_pdf', data={
        'tool': tool, 'input_file': (BytesIO(html), 'index.html')
    })


client = pdf_service.create_app().test_client()
os.environ['PRINTCSS_BOOT'] = 'offline-test'
assert client.get('/health').headers['X-PrintCSS-Boot'] == 'offline-test'
tools = client.get('/supported_tools').json
assert set(tools) == {'prince', 'weasyprint', 'pdfreactor', 'pagedjs',
                      'vivliostyle', 'ahformatter', 'typesetsh', 'bfopublisher'}
assert post('missing', b'hello').status_code == 400
assert post('weasyprint', b'').status_code == 400
# The Worker enforces the original 2 MiB limit on public multipart bodies.
# The internal envelope now also carries files. Test the HTML part independently.
assert post('weasyprint', b'x' * (2 * 1024 * 1024 + 1)).status_code == 413
for bad_name in ['../bad.jpg', 'input.html', 'asset-24.css', 'asset-0.js']:
    response = client.post('/generate_pdf', data={
        'tool': 'weasyprint', 'input_file': (BytesIO(b'hello'), 'index.html'),
        'asset': (BytesIO(b'invalid'), bad_name)
    })
    assert response.status_code == 400
catalogue = Path('/opt/printcss-catalogue')
assert len(list(catalogue.glob('*.jpg'))) == 82
assert not os.access(catalogue, os.W_OK)
assert all(not os.access(f, os.W_OK) for f in catalogue.iterdir())
before = set(Path(tempfile.gettempdir()).glob('printcss-*'))
failed = []
for tool in sys.argv[1:] or tools:
    start = time.monotonic()
    response = post(tool, b'<!doctype html><html><head><title>PrintCSS test</title>'
                    b'<style>@page {size:A4} h1 {color: navy}</style></head>'
                    b'<body><h1>PrintCSS test</h1><p>Sample page</p></body></html>')
    print(tool, response.status_code, len(response.data), round(time.monotonic() - start, 2), flush=True)
    if response.status_code != 200 or not response.data.startswith(b'%PDF-') or b'%%EOF' not in response.data[-2048:]:
        failed.append(tool)
    else:
        assert 'no-store' in response.headers['Cache-Control']
    assert not set(Path(tempfile.gettempdir()).glob('printcss-*')) - before
assert not failed, failed
