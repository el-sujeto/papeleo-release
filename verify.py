"""Read-only, bounded Docker/OCI archive and static payload verification."""
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import sys
import tarfile

REV = '547a630cd02f69b2bd497b8f69faf605b47189af'
KIT = Path(__file__).resolve().parent
LIMIT = 160 * 1024**2


def check(ok, why):
    if not ok:
        raise ValueError(why)


def digest(data):
    return 'sha256:' + hashlib.sha256(data).hexdigest()


def unique(items):
    result = dict(items)
    check(len(items) == len(result), 'duplicate JSON key')
    return result


def parse(data):
    check(len(data) <= 1024**2, 'oversize metadata')
    return json.loads(data, object_pairs_hook=unique)


def members(tar, layer=False):
    for i, item in enumerate(tar):
        name = item.name.removeprefix('./') if layer else item.name
        if layer and name == '.' and item.isdir():
            continue
        check(i < 1000 and not set(name.split('/')) & {'', '.', '..'}, 'unsafe path')
        check(not item.issparse() and 0 <= item.size <= LIMIT, 'oversize file')
        if item.isdir():
            continue
        check(item.isfile() and not item.mode & 0o7000, 'special entry')
        yield name, tar.extractfile(item).read(), item


def verify(file, base_ids, assets, release, expected_id):
    check(file.is_file() and not file.is_symlink() and file.stat().st_size <= LIMIT, 'archive size')
    raw = file.read_bytes()
    files = {}
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as tar:
        for name, data, item in members(tar):
            check(name not in files, 'duplicate archive member')
            files[name] = data
    check(parse(files.pop('oci-layout')) == {'imageLayoutVersion':'1.0.0'}, 'layout')
    legacy, = parse(files.pop('manifest.json'))
    index = parse(files.pop('index.json'))
    check(index['schemaVersion'] == 2, 'bad index')
    used = set()

    def blob(desc):
        typ, sha = desc['digest'].split(':')
        check(typ == 'sha256' and re.fullmatch('[a-f0-9]{64}', sha), 'digest')
        key = 'blobs/sha256/' + sha
        data = files[key]
        check(len(data) == desc['size'] and digest(data) == desc['digest'], 'corrupt blob')
        used.add(key)
        return data

    descriptor, = index['manifests']
    check(descriptor['mediaType'] in ('application/vnd.oci.image.manifest.v1+json',
          'application/vnd.docker.distribution.manifest.v2+json'), 'manifest type')
    tag = 'papeleo-candidate:' + REV
    for key, value in descriptor.get('annotations', {}).items():
        if key in ('org.opencontainers.image.ref.name', 'io.containerd.image.name'):
            check(value in (tag, 'docker.io/library/' + tag, REV), 'unexpected tag')
    manifest = parse(blob(descriptor))
    check(manifest['schemaVersion'] == 2 and 'subject' not in manifest, 'manifest schema')
    conf = parse(blob(manifest['config']))
    check(manifest['config']['digest'] == expected_id, 'image ID')
    check((conf['os'], conf['architecture']) == ('linux','amd64'), 'platform')
    cfg = conf['config']
    check(cfg['User'] == '10001:10001' and cfg['Entrypoint'] == ['/usr/sbin/nginx']
          and cfg['Cmd'] == ['-g','daemon off;'] and not cfg.get('Volumes')
          and cfg['Healthcheck']['Test'] == ['CMD','/usr/local/bin/check-release'], 'runtime')
    layers = manifest['layers']
    ids = conf['rootfs']['diff_ids']
    check(base_ids and ids[:-4] == base_ids and len(layers) == len(ids), 'base layers')
    check(legacy['RepoTags'] == [tag] and legacy['Config'] == 'blobs/sha256/' + expected_id[7:]
          and legacy['Layers'] == ['blobs/sha256/' + x['digest'][7:] for x in layers], 'legacy view')
    check(parse(release) == {'revision':REV, 'assets':digest(assets)[7:]}, 'release')
    site = {'srv/site/release.json': digest(release)}
    for line in assets.decode('ascii').splitlines():
        sha, path = line.split('  ')
        key = 'srv/site/' + path
        check(key not in site and re.fullmatch('[a-f0-9]{64}',sha), 'asset list')
        site[key] = 'sha256:' + sha
    check(len(site) == 41 and 'srv/site/index.html' in site, 'asset count')
    additions = [{'etc/nginx/nginx.conf':digest((KIT/'nginx.conf').read_bytes())},
                 {'usr/local/bin/check-release':digest((KIT/'check-release').read_bytes())},
                 {'opt/assets.sha256':digest(assets),'opt/release.json':digest(release)}, site]
    budget = 384 * 1024**2
    for i, desc in enumerate(layers):
        check('urls' not in desc and 'data' not in desc, 'external layer')
        data = blob(desc)
        if data.startswith(b'\x1f\x8b'):
            data = gzip.GzipFile(fileobj=io.BytesIO(data)).read(budget+1)
        budget -= len(data)
        check(budget >= 0 and digest(data) == ids[i], 'diff ID')
        if i >= len(base_ids):
            found = {}
            with tarfile.open(fileobj=io.BytesIO(data), mode='r:') as tar:
                for name, payload, item in members(tar, True):
                    check(name not in found and item.uid == 0 and item.gid == 0
                          and not item.mode & 0o022, 'layer ownership or duplicate')
                    found[name] = digest(payload)
            check(found == additions[i-len(base_ids)], 'added files')
    check(used == files.keys(), 'extra blobs')
    return {'archive':digest(raw),'manifest':descriptor['digest'],'config':expected_id,
            'assets':digest(assets),'release':digest(release),'source':REV}


if __name__ == '__main__':
    folder, trusted_base, image_id = sys.argv[1:]
    folder = Path(folder)
    print(json.dumps(verify(folder/'candidate.tar', parse(Path(trusted_base).read_bytes()),
                            (folder/'assets.sha256').read_bytes(),
                            (folder/'release.json').read_bytes(), image_id),sort_keys=True))
