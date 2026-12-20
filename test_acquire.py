"""Offline regression fixtures. Run with python3 -B test_acquire.py."""
import gzip
from pathlib import Path
import tarfile
import tempfile
import unittest

from acquire import extract


def entry(name, kind=tarfile.REGTYPE, data=b'', mode=0o644, size=None):
    info = tarfile.TarInfo(name)
    info.type = kind
    info.mode = mode
    info.size = len(data) if size is None else size
    if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
        info.linkname = 'package/a'
    # Oversize fixtures declare a size without allocating the rejected payload.
    return info.tobuf() + data + b'\0' * (-len(data) % 512)


ROOT = entry('package/', tarfile.DIRTYPE, mode=0o755)
FILE = entry('package/a', data=b'original')


class Extraction(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.archive = self.base / 'test.tgz'

    def unpack(self, name, *records):
        with gzip.open(self.archive, 'wb', compresslevel=1) as stream:
            for record in records:
                stream.write(record)
            stream.write(b'\0' * 1024)
        extract(self.archive, self.base / name)

    def test_root_optional(self):
        for name, prefix in [('implicit', b''), ('explicit', ROOT)]:
            self.unpack(name, prefix, FILE, entry('package/sub/', tarfile.DIRTYPE),
                        entry('package/sub/b', data=b'contents'))
            dest = self.base / name
            self.assertEqual((dest / 'a').read_bytes(), b'original')
            self.assertEqual((dest / 'sub/b').read_bytes(), b'contents')
            self.assertFalse((dest / 'package').exists())

    def test_invalid_entries(self):
        cases = {
            'traversal': entry('package/../escape'),
            'nested': entry('package/sub/../../escape'),
            'absolute': entry(str(self.base / 'escape')),
            'empty-part': entry('package//file'),
            'dot': entry('package/./file'),
            'dependency': entry('package/node_modules/file'),
            'symlink': entry('package/link', tarfile.SYMTYPE),
            'hardlink': entry('package/link', tarfile.LNKTYPE),
            'fifo': entry('package/fifo', tarfile.FIFOTYPE),
            'duplicate': entry('package/a', data=b'replaced'),
            'wrong-root': entry('other/a'),
            'other-directory': entry('other/', tarfile.DIRTYPE),
            'root-file': entry('package'),
            'root-link': entry('package', tarfile.SYMTYPE),
            'root-hardlink': entry('package', tarfile.LNKTYPE),
            'duplicate-root': ROOT + ROOT,
            'nonempty-root': entry('package/', tarfile.DIRTYPE, data=b'x'),
            'special-root': entry('package/', tarfile.DIRTYPE, mode=0o4755),
            'special-file': entry('package/b', mode=0o4755),
            'oversize': entry('package/b', size=268435457),
            'cumulative': entry('package/b', size=268435456),
        }
        for name, bad in cases.items():
            with self.subTest(case=name):
                with self.assertRaisesRegex(ValueError, 'Dependency policy mismatch'):
                    self.unpack(name, FILE, bad)
                self.assertEqual((self.base / name / 'a').read_bytes(), b'original')
                self.assertFalse((self.base / 'escape').exists())

    def test_member_limit_counts_root(self):
        # The marker consumes one slot. Only 19,999 additional entries fit.
        with self.assertRaisesRegex(ValueError, 'Dependency policy mismatch'):
            self.unpack('limit', ROOT, *(entry(f'package/f{i}') for i in range(20000)))
        self.assertTrue((self.base / 'limit/f19998').is_file())
        self.assertFalse((self.base / 'limit/f19999').exists())


if __name__ == '__main__':
    unittest.main()
