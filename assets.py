"""Independent output map, including the complete notices byte stream."""
import hashlib
import json
from pathlib import Path

src = Path('source')
deps = Path('deps/node_modules')
out = Path('out')
paths = {n: src / 'apps/web/src' / n for n in
         'icon-192.png icon-512.png index.html main.js manifest.webmanifest pdf.js renderer.js samples.js style.css'.split()}
for stem in ('credit', 'thumbnails', 'watermark'):
    for ext in ('.js', '.css'):
        paths[stem + ext] = src / 'static' / (stem + ext)
paths['core.js'] = src / 'core/PaperworkCore.js'
vendor = {'pdf-lib.js': 'pdf-lib/dist/pdf-lib.min.js', 'LICENSE-pdf-lib.txt': 'pdf-lib/LICENSE.md',
          'zip.js': 'fflate/umd/index.js', 'LICENSE-fflate.txt': 'fflate/LICENSE',
          'reader.js': 'pdfjs-dist/legacy/build/pdf.min.mjs',
          'reader.worker.js': 'pdfjs-dist/legacy/build/pdf.worker.min.mjs',
          'LICENSE-pdfjs.txt': 'pdfjs-dist/LICENSE'}
fonts = ['LICENSE_FOXIT', 'LICENSE_LIBERATION', 'FoxitDingbats.pfb', 'FoxitSymbol.pfb']
fonts += ['Foxit' + f + s + '.pfb' for f in ('Fixed','Serif') for s in ('','Bold','BoldItalic','Italic')]
fonts += ['LiberationSans-' + s + '.ttf' for s in ('Regular','Bold','BoldItalic','Italic')]
for font in fonts:
    vendor['standard_fonts/' + font] = 'pdfjs-dist/standard_fonts/' + font
paths.update({k: deps / v for k,v in vendor.items()})
notices = [b'Papeleo', (src / 'LICENSE').read_bytes(), b'Third-party notices']
for name, file in [('pdf-lib','LICENSE.md'),('@pdf-lib/standard-fonts','LICENSE.md'),
                   ('@pdf-lib/upng','LICENSE'),('pako','LICENSE'),('tslib','LICENSE.txt'),
                   ('fflate','LICENSE'),('pdfjs-dist','LICENSE'),
                   ('pdfjs-dist','standard_fonts/LICENSE_FOXIT'),
                   ('pdfjs-dist','standard_fonts/LICENSE_LIBERATION')]:
    version = json.loads((deps / name / 'package.json').read_bytes())['version']
    notices.append(f'{name} {version} / {file}\n\n'.encode() + (deps / name / file).read_bytes())
expected = {k: v.read_bytes() for k,v in paths.items()}
expected['licenses.txt'] = (b'\n\n' + b'='*60 + b'\n\n').join(notices)
total = 0
seen = set()
for p in out.rglob('*'):
    n = p.relative_to(out).as_posix()
    if p.is_symlink():
        raise ValueError('link')
    if n == 'standard_fonts' and p.is_dir():
        continue
    st = p.stat()
    total += st.st_size
    if (not p.is_file() or st.st_nlink != 1 or st.st_mode & 0o7111 or total > 64*1024**2
            or n not in expected or p.read_bytes() != expected[n]):
        raise ValueError('unexpected build output')
    seen.add(n)
if seen != expected.keys():
    raise ValueError('missing files')
Path('browser/expected').write_text(''.join(n+'\n' for n in sorted(expected)))
Path('assets.sha256').write_text(''.join(hashlib.sha256(expected[n]).hexdigest()+'  '+n+'\n'
                                        for n in sorted(expected)))
