"""One reviewed lock graph, no general npm resolver or lifecycle scripts."""
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tarfile

root = Path('source/apps/web')
direct = {'fflate': '0.8.4', 'pdf-lib': '1.17.1', 'pdfjs-dist': '4.10.38'}
pins = {**direct, '@pdf-lib/standard-fonts': '1.0.0', '@pdf-lib/upng': '1.0.1',
        'pako': '1.0.11', 'tslib': '1.14.1'}
edges = {'pdf-lib': {'pako': '^1.0.11', 'tslib': '^1.11.1',
                     '@pdf-lib/standard-fonts': '^1.0.0', '@pdf-lib/upng': '^1.0.1'},
         '@pdf-lib/standard-fonts': {'pako': '^1.0.6'},
         '@pdf-lib/upng': {'pako': '^1.0.10'}}
pw = 'sha512-lP5efAl+gYWinAxY57w9Nmrx84KG5xTxwNkMp+wygEFVXHLLjSIoVqRqW0DgJlLcTdr4qOKjyiyMb3tLHxJBAg=='


def require(ok):
    if not ok:
        raise ValueError('Dependency policy mismatch')


def extract(archive, dest):
    dest.mkdir(parents=True)
    total = 0
    seen = set()
    with tarfile.open(archive, 'r|gz') as tar:
        for i, member in enumerate(tar):
            parts = member.name.split('/')
            require(i < 20000 and parts[0] == 'package')
            require(not set(parts) & {'', '.', '..', 'node_modules'} and member.name not in seen)
            seen.add(member.name)
            require(not member.mode & 0o7000 and not member.issparse())
            if member.name == 'package':
                # Optional npm root marker. Never materialize it as a file.
                require(member.isdir() and member.size == 0)
                continue
            require(len(parts) > 1)
            path = dest.joinpath(*parts[1:])
            if member.isdir():
                path.mkdir(parents=True, exist_ok=True)
                continue
            total += member.size
            require(member.isfile() and 0 <= member.size and total <= 268435456)
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open('xb') as f:
                shutil.copyfileobj(tar.extractfile(member), f)


def unpack(name, version, sri, dest):
    url = f'https://registry.npmjs.org/{name}/-/{name.split("/")[-1]}-{version}.tgz'
    if name in pins:
        require(packages['node_modules/' + name]['resolved'] == url)
    archive = Path('inputs') / (name.replace('/', '-') + '.tgz')
    subprocess.run(['curl', '-q', '-fsS', '--proto', '=https', '--max-time', '90',
                    '--max-filesize', '67108864', '-o', str(archive), url], check=True)
    require('sha512-' + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode() == sri)
    extract(archive, dest)
    meta = json.loads((dest / 'package.json').read_bytes())
    require((meta['name'], meta['version']) == (name, version))
    require(meta.get('dependencies', {}) == edges.get(name, {}))
    require(not any(meta.get(k) for k in ('peerDependencies','bundledDependencies','bundleDependencies')))
    optional = {'@napi-rs/canvas': '^0.1.65'} if name == 'pdfjs-dist' else {}
    require(meta.get('optionalDependencies', {}) == optional)


if __name__ == '__main__':
    lock = json.loads((root / 'package-lock.json').read_bytes())
    packages = lock['packages']
    require(lock['lockfileVersion'] == 3 and packages['']['dependencies'] == direct)
    require(json.loads((root / 'package.json').read_bytes())['dependencies'] == direct)
    require({k for k, v in packages.items() if k and not v.get('optional')} ==
            {'node_modules/' + k for k in pins})
    require(all(k.startswith('node_modules/@napi-rs/canvas') for k,v in packages.items() if v.get('optional')))
    Path('inputs').mkdir()
    for name, version in pins.items():
        record = packages['node_modules/' + name]
        require(record['version'] == version and record.get('dependencies', {}) == edges.get(name, {}))
        for dep, spec in edges.get(name, {}).items():
            floor = tuple(map(int, spec.removeprefix('^').split('.')))
            target = tuple(map(int, pins[dep].split('.')))
            require(spec.startswith('^') and target[0] == floor[0] == 1 and target >= floor)
        unpack(name, version, record['integrity'], Path('deps/node_modules') / name)
    unpack('playwright-core', '1.66.1', pw, Path('browser/node_modules/playwright-core'))
