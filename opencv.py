"""Warm the public source archive used by the pinned Light OCR CMake build."""

from datetime import timezone
from email.utils import parsedate_to_datetime
import hashlib
from pathlib import Path
import random
import sys
from tempfile import NamedTemporaryFile
import time
from urllib.error import HTTPError
from urllib.request import urlopen


URL = "https://codeload.github.com/opencv/opencv/tar.gz/refs/tags/4.10.0"
ARCHIVE = "opencv-4.10.0.tar.gz"
SHA256 = "b2171af5be6b26f7a06b1229948bbb2bdaa74fcf5cd097e0af6378fce50a6eb9"
LIMIT = 128 * 1024 * 1024


def verify(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > LIMIT:
        raise ValueError("Invalid OpenCV archive")
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != SHA256:
            raise ValueError("OpenCV SHA-256 mismatch")


def retry_after(value):
    if value.isdecimal():
        return int(value)
    try:
        date = parsedate_to_datetime(value)
        return date.replace(tzinfo=date.tzinfo or timezone.utc).timestamp() - time.time()
    except (ValueError, TypeError, OverflowError):
        return 0


def prepare(directory):
    directory.mkdir(parents=True, exist_ok=True)
    archive = directory / ARCHIVE
    if archive.exists():
        verify(archive)
        print("Verified cached OpenCV archive")
        return
    deadline = time.monotonic() + 480
    for attempt in range(6):
        try:
            response = urlopen(URL, timeout=45)
        except HTTPError as error:
            error.close()
            if error.code != 429 or attempt == 5:
                raise
            wait = max(5 * 2**attempt, retry_after(error.headers.get("Retry-After", ""))) + random.random()
            if time.monotonic() + wait >= deadline:
                raise
            print(f"OpenCV HTTP 429, retrying in {wait:.1f}s", flush=True)
            time.sleep(wait)
            continue
        with response, NamedTemporaryFile(dir=directory, delete=False) as tmp:
            path = Path(tmp.name)
            try:
                while chunk := response.read(1024 * 1024):
                    if tmp.tell() + len(chunk) > LIMIT or time.monotonic() >= deadline:
                        raise ValueError("OpenCV download exceeded size or time budget")
                    tmp.write(chunk)
                tmp.close()
                verify(path)
                path.replace(archive)
                return
            finally:
                path.unlink(missing_ok=True)


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
