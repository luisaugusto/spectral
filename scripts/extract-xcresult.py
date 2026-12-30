"""Extract one bounded XCResult bundle only; never extract other artifact files."""
import pathlib
import re
import shutil
import stat
import sys
import unicodedata
import zipfile

MAX_ARCHIVE = 320 * 1024 * 1024
MAX_EXPANDED = 512 * 1024 * 1024
MAX_ENTRIES = 20000
MAX_FILE = 128 * 1024 * 1024


def extract(archive, output):
    if archive.stat().st_size > MAX_ARCHIVE:
        raise ValueError("archive exceeds limit")
    with zipfile.ZipFile(archive) as z:
        infos = z.infolist()
        if len(infos) > MAX_ENTRIES:
            raise ValueError("too many entries")
        seen = set()
        roots = set()
        selected = []
        total = 0
        for info in infos:
            name = info.filename.rstrip("/")
            parts = name.split("/")
            mode = stat.S_IFMT(info.external_attr >> 16)
            if (info.orig_filename != info.filename or not name or len(name) > 1024 or "\\" in name or
                    any(not p or p in (".", "..") or ":" in p or
                        any(ord(c) < 32 or ord(c) == 127 for c in p)
                        for p in parts) or
                    mode not in (0, stat.S_IFREG, stat.S_IFDIR) or
                    info.flag_bits & 1 or info.compress_type not in
                    (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise ValueError("unsafe archive member")
            key = unicodedata.normalize("NFC", name).casefold()
            if key in seen:
                raise ValueError("duplicate member")
            seen.add(key)
            total += info.file_size
            if info.file_size > MAX_FILE or total > MAX_EXPANDED:
                raise ValueError("archive exceeds expanded limits")
            matches = [i for i, p in enumerate(parts) if p.endswith(".xcresult")]
            if not matches:
                continue
            if len(matches) != 1:
                raise ValueError("nested bundle")
            index = matches[0]
            root = tuple(parts[:index + 1])
            roots.add(root)
            relative = parts[index:]
            if not all(re.fullmatch(r"[A-Za-z0-9._~+=-]{1,180}", p) for p in relative):
                raise ValueError("unsafe bundle member")
            selected.append((info, relative))
        if len(roots) != 1:
            raise ValueError("missing or ambiguous result bundle")
        root = next(iter(roots))
        bundle_name = root[-1]
        if not re.fullmatch(r"[A-Za-z0-9_.-]{1,100}\.xcresult", bundle_name):
            raise ValueError("unsafe bundle name")
        for info, relative in selected:
            target = output.joinpath(*relative)
            if info.is_dir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info) as src, target.open("xb") as dest:
                # zipfile validates member CRC and size; do not use extractall.
                shutil.copyfileobj(src, dest, 64 * 1024)
        bundle = output / bundle_name
        if not (bundle / "Info.plist").is_file():
            raise ValueError("invalid bundle")
        return bundle_name


if __name__ == "__main__":
    try:
        print(extract(pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])))
    except (OSError, ValueError, zipfile.BadZipFile, RuntimeError):
        sys.exit("Unsafe or unavailable XCResult archive")
