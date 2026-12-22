import hashlib
import io
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from urllib.error import HTTPError

import opencv


class OpenCVTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.archive = self.root / opencv.ARCHIVE
        self.enterContext(patch.object(opencv, "SHA256", hashlib.sha256(b"source").hexdigest()))
        self.download = self.enterContext(patch.object(opencv, "urlopen"))
        self.sleep = self.enterContext(patch.object(opencv.time, "sleep"))
        self.enterContext(patch.object(opencv.random, "random", return_value=0))

    def test_retry_and_warm_cache(self):
        self.download.side_effect = [
            HTTPError(opencv.URL, 429, "", {}, None),
            HTTPError(opencv.URL, 429, "", {"Retry-After": "17"}, None),
            HTTPError(opencv.URL, 429, "", {"Retry-After": "invalid"}, None),
            io.BytesIO(b"source"),
        ]
        opencv.prepare(self.root)
        opencv.prepare(self.root)
        self.assertEqual(self.archive.read_bytes(), b"source")
        self.assertEqual(self.download.call_count, 4)
        self.assertEqual([c.args[0] for c in self.sleep.call_args_list], [5, 17, 20])

    def test_corrupt_cache_or_download(self):
        self.download.return_value = io.BytesIO(b"bad")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            opencv.prepare(self.root)
        self.assertEqual(list(self.root.iterdir()), [])
        self.archive.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            opencv.prepare(self.root)
        self.download.assert_called_once()

    def test_bounded_retries(self):
        for code, header, attempts in [(403, "", 1), (429, "600", 1), (429, "", 6)]:
            self.download.reset_mock()
            self.download.side_effect = HTTPError(opencv.URL, code, "", {"Retry-After": header}, None)
            with self.assertRaises(HTTPError):
                opencv.prepare(self.root)
            self.assertEqual(self.download.call_count, attempts)
            self.assertFalse(self.archive.exists())

    def test_http_date(self):
        with patch.object(opencv.time, "time", return_value=100):
            self.assertEqual(opencv.retry_after("Thu, 01 Jan 1970 00:02:00 GMT"), 20)
