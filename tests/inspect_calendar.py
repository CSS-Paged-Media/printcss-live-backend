"""Check WeasyPrint output with pypdf and pypdfium2. Pass linked-sheet PDFs after Calendar."""
import sys
import pypdfium2 as pdf
from pypdf import PdfReader


def check_font(page):
    fonts = page['/Resources']['/Font'].get_object()
    for ref in fonts.values():
        font = ref.get_object()
        if 'Gravitas-One' in str(font['/BaseFont']):
            descriptor = font['/DescendantFonts'][0].get_object()['/FontDescriptor']
            assert any(k in descriptor for k in ('/FontFile', '/FontFile2', '/FontFile3'))
            return
    raise AssertionError('Gravitas One font missing')


document = pdf.PdfDocument(sys.argv[1])
pages = PdfReader(sys.argv[1]).pages
assert len(document) == len(pages) == 2
for i, month in enumerate(['March', 'April']):
    assert month in pages[i].extract_text()
    check_font(pages[i])
    images = [image.get_px_size() for image in document[i].get_objects(filter=[pdf.raw.FPDF_PAGEOBJ_IMAGE])]
    assert len(images) == 1 and min(images[0]) > 1000
    print(month, images[0], 'Gravitas One embedded')
for name in sys.argv[2:]:
    check_font(PdfReader(name).pages[0])
    print(name, 'linked stylesheet embedded Gravitas One')
