"""Offline Docker-save inventory regressions. No daemon or image import."""
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest

import verify as v


def archive(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as tar:
        for name, data in entries.items():
            item = tarfile.TarInfo(name)
            item.size = len(data)
            tar.addfile(item, io.BytesIO(data))
    return buf.getvalue()


def candidate(site, base):
    """Wrap an inert base and four COPY layers in a single-image Docker save."""
    files = {'oci-layout':b'{"imageLayoutVersion":"1.0.0"}'}
    tag = 'papeleo-candidate:' + v.REV

    def add(data):
        sha = v.digest(data)
        files['blobs/sha256/' + sha[7:]] = data
        return {'digest':sha, 'size':len(data)}

    assets = ''.join(v.digest(data)[7:]+'  '+name+'\n'
                     for name, data in sorted(site.items())).encode()
    release = v.docker_json({'revision':v.REV, 'assets':v.digest(assets)[7:]}) + b'\n'
    layers = [base, archive({'etc/nginx/nginx.conf':(v.KIT/'nginx.conf').read_bytes()}),
              archive({'usr/local/bin/check-release':(v.KIT/'check-release').read_bytes()}),
              archive({'opt/assets.sha256':assets, 'opt/release.json':release}),
              archive({'srv/site/'+k:data for k,data in (site | {'release.json':release}).items()})]
    ids = list(map(v.digest, layers))
    conf = {'architecture':'amd64', 'os':'linux', 'created':'2026-01-01T00:00:00Z',
            'rootfs':{'type':'layers', 'diff_ids':ids},
            'config':{'User':'10001:10001', 'Entrypoint':['/usr/sbin/nginx'],
                      'Cmd':['-g','daemon off;'], 'ExposedPorts':{'8080/tcp':{}},
                      'Healthcheck':{'Test':['CMD','/usr/local/bin/check-release']}}}
    cfg = add(v.docker_json(conf))
    manifest = add(v.docker_json({'schemaVersion':2,'config':cfg,'layers':list(map(add,layers))}))
    manifest['mediaType'] = 'application/vnd.oci.image.manifest.v1+json'
    files['index.json'] = v.docker_json({'schemaVersion':2,'manifests':[manifest]})
    files['manifest.json'] = v.docker_json([{'Config':'blobs/sha256/'+cfg['digest'][7:],
        'RepoTags':[tag], 'Layers':['blobs/sha256/'+sha[7:] for sha in ids]}])
    classic = {'repositories':v.docker_json({'papeleo-candidate':{v.REV:ids[-1][7:]}})+b'\n'}
    for data in v.v1_records(conf):
        classic['blobs/sha256/'+v.digest(data)[7:]] = data
    return files, classic, ([ids[0]], assets, release, cfg['digest'])


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        site = {'index.html':b'fixture', **{str(i):b'x' for i in range(39)}}
        self.files, self.classic, self.args = candidate(site, archive({'base':b'x'}))
        self.path = Path(self.enterContext(tempfile.TemporaryDirectory()))/'candidate.tar'

    def verify(self, extra):
        self.path.write_bytes(archive(self.files | extra))
        return v.verify(self.path, *self.args)

    def test_both_formats(self):
        self.assertEqual(self.verify({})['manifest'],self.verify(self.classic)['manifest'])

    def test_real_docker_save_vector(self):
        # google/go-containerregistry pkg/v1/tarball/testdata/hello-world-v25.tar
        conf = {'architecture':'arm64','os':'linux','created':'2023-05-02T16:49:27Z',
                'config':{'Env':['PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'],
                          'Cmd':['/hello'],'WorkingDir':'/','ArgsEscaped':True,'OnBuild':None},
                'rootfs':{'diff_ids':['sha256:12660636fe55438cc3ae7424da7ac56e845cdb52493ff9cf949c47a7f57f8b43']}}
        record, = v.v1_records(conf)
        self.assertEqual(v.digest(record),'sha256:ac09ed77c1b58dc3f93528f17515cb1c5487fa8f304ba2ed54d0f14686f1136e')

    def test_v1_chain(self):
        # Independent three-layer vector using Moby's CreateID and chain-ID rules.
        conf = {'architecture':'amd64','os':'linux','created':'2026-01-01T00:00:00Z',
                'config':{'User':'10001:10001','Cmd':['-g','daemon off;'],
                          'Entrypoint':['/usr/sbin/nginx'],'StopSignal':'SIGQUIT'},
                'rootfs':{'diff_ids':['sha256:'+c*64 for c in '123']}}
        self.assertEqual([v.digest(x)[7:] for x in v.v1_records(conf)], [
            '0732d4482c7a2dab0bcd39432f91c2c408f0bbb35df61b1d9f3d8c98857aa1ac',
            '5b4c4f214794a2becc9787fbe57f87f1ed01a6588cd29a26523ef7a6fe45e8ec',
            'ca7e2b4205915fe74d2ee9340deb9628b56d5cd7fc7cec32f78e50f6e8114898'])

    def test_missing_and_unrelated(self):
        for name in self.classic:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.verify({k:x for k,x in self.classic.items() if k != name})
        for name in ('unexpected','blobs/sha256/'+v.digest(b'{}')[7:]):
            for extra in ({},self.classic):
                with self.subTest(name=name), self.assertRaises(ValueError):
                    self.verify(extra | {name:b'{}'})

    def test_repositories(self):
        for wrong in (b'{}',self.classic['repositories'].replace(v.REV.encode(),b'other'),
                      self.classic['repositories'].replace(b'papeleo-candidate',b'other')):
            with self.assertRaisesRegex(ValueError,'repositories mismatch'):
                self.verify(self.classic | {'repositories':wrong})

    def test_v1_substitution_even_with_correct_blob_name(self):
        for name, raw in self.classic.items():
            if name == 'repositories':
                continue
            for key in ('id','parent','config','os'):
                with self.subTest(key=key), self.assertRaisesRegex(ValueError,'record mismatch'):
                    changed = dict(self.classic)
                    data = v.docker_json(json.loads(changed.pop(name)) | {key:'wrong'})
                    changed['blobs/sha256/'+v.digest(data)[7:]] = data
                    self.verify(changed)

    def test_wrong_blob_bytes(self):
        key = next(k for k in self.classic if k.startswith('blobs/'))
        with self.assertRaisesRegex(ValueError,'record mismatch'):
            self.verify(self.classic | {key:b'{}'})

    def test_referenced_layer_still_checked(self):
        key = 'blobs/sha256/'+self.args[0][0][7:]
        with self.assertRaisesRegex(ValueError,'corrupt blob'):
            self.verify(self.classic | {key:b'changed'})


if __name__ == '__main__':
    unittest.main()
