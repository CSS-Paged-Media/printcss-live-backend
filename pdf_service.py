from flask import Flask, request, send_file, jsonify
from flask_cors import CORS
import subprocess
import os
import re
import argparse
import ssl
import signal
from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Lock


MAX_PDF_BYTES = 16 * 1024 * 1024
RENDER_SECONDS = 45


def render(command, directory):
    # Some tools launch browsers. Kill the whole group on timeout, and reap it
    # before allowing the next job to use the container.
    env = dict(os.environ, HOME=directory, TMPDIR=directory)
    process = subprocess.Popen(command, cwd=directory, env=env,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        return process.wait(timeout=RENDER_SECONDS)
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()



def create_app(allowed_origin=None):
    app = Flask(__name__)
    bundled = os.environ.get('PRINTCSS_JOB_ASSETS') == '1'
    app.config.update(MAX_CONTENT_LENGTH=(9 if bundled else 2) * 1024 * 1024,
                      MAX_FORM_PARTS=26 if bundled else 4)
    slot = Lock()

    @app.get('/health')
    def health():
        # A non-secret startup nonce lets the private Worker reject stale
        # instances before it sends a document. Never returned to browsers.
        return 'ready', 200, {'X-PrintCSS-Boot': os.environ.get('PRINTCSS_BOOT', '')}

    
    if allowed_origin:
        CORS(app, resources={r"/*": {"origins": allowed_origin}})
    else:
        CORS(app, resources={r"/*": {"origins": "http://localhost:*"}})

    # HTML template for the root endpoint
    HTML_TEMPLATE = """
    <!DOCTYPE html>
    <html lang="en">
    <head>
        <meta charset="UTF-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <title>PDF Generation Service</title>
        <style>
            body {{ font-family: Arial, sans-serif; line-height: 1.6; padding: 20px; max-width: 800px; margin: 0 auto; }}
            h1 {{ color: #333; }}
            h2 {{ color: #666; }}
            code {{ background-color: #f4f4f4; padding: 2px 5px; border-radius: 3px; }}
            pre {{ background-color: #f4f4f4; padding: 10px; border-radius: 5px; overflow-x: auto; }}
        </style>
    </head>
    <body>
        <h1>PDF Generation Service</h1>
        <p>This service provides an API to generate PDFs using various tools.</p>
        
        <h2>API Usage</h2>
        <h3>Endpoint: <code>/generate_pdf</code></h3>
        <p>Method: POST</p>
        
        <h4>Parameters:</h4>
        <ul>
            <li><strong>tool</strong> (string, required): The PDF generation tool to use. Options: {tools}</li>
            <li><strong>input_file</strong> (file, required): The input HTML file to convert to PDF</li>
        </ul>
        
        <h4>Response:</h4>
        <ul>
            <li>Success: Returns the generated PDF file</li>
            <li>Error: Returns an error message with status code 400 or 500</li>
        </ul>

        <h4>Example cURL command:</h4>
        <pre><code>curl -X POST -F 'tool=weasyprint' -F 'input_file=@/path/to/your/input.html' http://localhost:5000/generate_pdf --output output.pdf</code></pre>

        <h3>Endpoint <code>/supported_tools</code></h3>
        <p>Method: GET</p>
        
        <h4>Response:</h4>
        <p>Returns a list of supported tools.</p>
        
        <h4>Example cURL command:</h4>
        <pre><code>curl http://localhost:5000/supported_tools</code></pre>

        <h2>API Documentation</h2>
        <p>For detailed API documentation in JSON format, send a GET request to the <code>/generate_pdf</code> endpoint.</p>
    </body>
    </html>
    """

    def get_available_tools():
        tools = ["pdfreactor", "prince", "vivliostyle", "pagedjs", "weasyprint"]
        
        # Check for AH Formatter
        if os.path.exists('/opt/AHFormatter'):
            tools.append("ahformatter")
        
        # Check for BFO Publisher
        if os.path.exists('/opt/bfopublisher.jar'):
            tools.append("bfopublisher")

        # Check for Typeset.sh
        if os.path.exists('/opt/typesetsh.phar'):
            tools.append("typesetsh")
        
        return ", ".join(tools)

    @app.route('/')
    def root():
        return HTML_TEMPLATE.format(tools=get_available_tools())

    @app.route('/supported_tools', methods=['GET'])
    def supported_tools():
        return get_available_tools().split(", ")

    @app.route('/generate_pdf', methods=['GET'])
    def describe_usage():
        usage = {
            "endpoint": "/generate_pdf",
            "method": "POST",
            "parameters": {
                "tool": {
                    "type": "string",
                    "description": "The PDF generation tool to use",
                    "required": True,
                    "options": get_available_tools().split(", ")
                },
                "input_file": {
                    "type": "file",
                    "description": "The input HTML file to convert to PDF",
                    "required": True
                }
            },
            "response": {
                "success": "Returns the generated PDF file",
                "error": "Returns an error message with status code 400 or 500"
            },
            "example_curl": "curl -X POST -F 'tool=weasyprint' -F 'input_file=@/path/to/your/input.html' http://localhost:5000/generate_pdf --output output.pdf"
        }
        return jsonify(usage)

    @app.route('/generate_pdf', methods=['POST'])
    def generate_pdf():
        tool = request.form.get('tool')
        upload = request.files.get('input_file')
        if tool not in supported_tools() or upload is None:
            return 'Unsupported tool or missing document', 400
        if not slot.acquire(blocking=False):
            return 'Renderer busy', 429, {'Retry-After': '5'}
        try:
            with TemporaryDirectory(prefix='printcss-') as directory:
                if bundled:
                    # Only image-baked examples are shared. The renderer runs as
                    # pdfuser and cannot write to this root-owned directory.
                    Path(directory, 'catalogue').symlink_to('/opt/printcss-catalogue', target_is_directory=True)
                assets = request.files.getlist('asset')
                if assets and (not bundled or len(assets) > 24):
                    return 'Unexpected assets', 400
                total = 0
                for item in assets:
                    name = item.filename or ''
                    if not re.fullmatch(r'asset-(?:[0-9]|1[0-9]|2[0-3])\.(?:png|jpg|css|woff2?|ttf|otf)', name):
                        return 'Invalid asset', 400
                    destination = Path(directory) / name
                    if destination.exists():
                        return 'Duplicate asset', 400
                    item.save(destination)
                    total += destination.stat().st_size
                    if total > 6 * 1024 * 1024:
                        return 'Assets exceed 6 MiB', 413
                    if destination.suffix in ('.jpg', '.png'):
                        from PIL import Image
                        try:
                            with Image.open(destination, formats=['JPEG', 'PNG']) as image:
                                if image.width * image.height > 16_000_000:
                                    return 'Image exceeds 16 megapixels', 413
                        except (OSError, ValueError, Image.DecompressionBombError):
                            return 'Invalid image', 422
                return convert(tool, upload, directory)
        except subprocess.TimeoutExpired:
            return 'Rendering timed out', 504
        except OSError:
            return 'Renderer unavailable', 503
        finally:
            slot.release()

    def convert(tool, upload, directory):
        input_path = os.path.join(directory, 'input.html')
        output_path = os.path.join(directory, 'output.pdf')
        upload.save(input_path)
        if os.path.getsize(input_path) > 2 * 1024 * 1024:
            return 'Document exceeds 2 MiB', 413
        if not os.path.getsize(input_path):
            return 'Empty document', 400

        if tool == 'pdfreactor':
            cmd = ['java', '-jar', '/opt/PDFreactor/pdfreactor-uber.jar', '-i', input_path, '-o', output_path]
        elif tool == 'prince':
            cmd = ['prince', input_path, '-o', output_path]
        elif tool == 'vivliostyle':
            cmd = ['vivliostyle', 'build', input_path, '-o', output_path]
            browser = os.environ.get('PUPPETEER_EXECUTABLE_PATH')
            if browser:
                cmd.extend(['--executable-browser', browser])
        elif tool == 'pagedjs':
            cmd = ['pagedjs-cli', input_path, '-o', output_path, '--browserArgs', '--no-sandbox,--disable-setuid-sandbox']
        elif tool == 'weasyprint':
            cmd = ['weasyprint', input_path, output_path]
        elif tool == 'ahformatter':
            cmd = ['/opt/AHFormatter/run.sh', '-x', '4', '-d', input_path, '-o', output_path]
        elif tool == 'bfopublisher':
            cmd = ['java', '-jar', '/opt/bfopublisher.jar', '--format', 'pdf', '--output', output_path, input_path]
        elif tool == 'typesetsh':
            cmd = ['php8.3' if os.path.isfile('/usr/bin/php8.3') else 'php', '/opt/typesetsh.phar', 'render:html', input_path, output_path]

        else:
            return 'Unsupported tool', 400
        output = Path(output_path)
        if render(cmd, directory) or output.is_symlink() or not output.is_file():
            return 'Unable to render this document', 422
        if output.stat().st_size > MAX_PDF_BYTES:
            return 'PDF exceeds the 16 MiB limit', 413
        data = output.read_bytes()
        if not data.startswith(b'%PDF-'):
            return 'Invalid PDF output', 422
        # The temporary directory is deleted before Flask starts streaming.
        response = send_file(BytesIO(data), mimetype='application/pdf',
                             as_attachment=True, download_name='output.pdf')
        response.headers['Cache-Control'] = 'private, no-store'
        return response

    return app

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Run the PDF Generation Service')
    parser.add_argument('--allowed-origin', type=str, help='Allowed origin for CORS')
    args = parser.parse_args()

    app = create_app(args.allowed_origin)

    # SSL certificate paths
    cert_file = '/opt/ssl/certs/fullchain.pem'
    key_file = '/opt/ssl/private/privkey.pem'
    
    # Check if both certificate files exist
    ssl_files_exist = os.path.isfile(cert_file) and os.path.isfile(key_file)
    
    if ssl_files_exist:
        try:
            # Set up the SSL context
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(certfile=cert_file, keyfile=key_file)
            # Run the app with SSL
            print("Starting server with SSL enabled")
            app.run(host='0.0.0.0', port=5000, ssl_context=context)
        except Exception as e:
            print(f"Failed to start with SSL: {e}")
            print("Falling back to non-SSL mode")
            app.run(host='0.0.0.0', port=5000)
    else:
        # Run the app without SSL
        print("Certificate files not found. Starting without SSL")
        app.run(host='0.0.0.0', port=5000)