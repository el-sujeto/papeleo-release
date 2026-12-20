"""Check actual loopback responses against the independent byte map."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.client import HTTPConnection
from pathlib import Path
import sys
import time


def request(path, status=200, method='GET', body=None):
    con = HTTPConnection('127.0.0.1', 18080, timeout=5)
    try:
        con.request(method, path, body)
        response = con.getresponse()
        data = response.read(67108865)
        if response.status != status or len(data)>67108864:
            raise ValueError('status or size')
        headers = dict((k.lower(),v) for k,v in response.getheaders())
        if ('set-cookie' in headers or headers.get('cache-control') != 'no-store'
                or headers.get('x-content-type-options') != 'nosniff'
                or headers.get('referrer-policy') != 'no-referrer'
                or "default-src 'none'" not in headers.get('content-security-policy','')):
            raise ValueError('security headers')
        mime = {'.js':'text/javascript','.css':'text/css','.html':'text/html',
                '.ttf':'font/ttf','.webmanifest':'application/manifest+json','.json':'application/json'}
        want = 'text/html' if path=='/' else mime.get(Path(path).suffix)
        if status==200 and want and headers['content-type'].split(';')[0]!=want:
            raise ValueError('MIME')
        return data
    finally:
        con.close()


def validate(_):
    start = time.monotonic()
    if request('/release.json') != Path('context/release.json').read_bytes():
        raise ValueError('wrong release')
    for line in Path('assets.sha256').read_text().splitlines():
        expected, name = line.split('  ')
        if sha256(request('/'+name)).hexdigest() != expected:
            raise ValueError('served hash')
    if request('/') != Path('out/index.html').read_bytes() or request('/healthz') != b'ok\n':
        raise ValueError('index or health')
    return round(time.monotonic()-start,3)


if sys.argv[1:] == ['broken']:
    if request('/') != b'broken\n':
        raise ValueError('failure injection absent')
else:
    request('/',method='HEAD')
    request('/missing',404)
    request('/?probe=synthetic',400)
    request('/',405,'POST',b'x')
    request('/',400,'GET',b'x')
    with ThreadPoolExecutor(4) as pool:
        print('Four full asset reads in seconds',list(pool.map(validate, range(4))))
