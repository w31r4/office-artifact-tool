#!/usr/bin/env python3
"""Strict emitted-target auditor for the presentation-artifact-tool.

This scans the *emitted deliverables* of the local extraction/rebrand pipeline
(the extracted runtime payload, the host-neutral Skill tree, and any packaged
archives) and fails if it finds any residual identity marker that belongs to
the proprietary source product, its host agent, or its infrastructure.

The tool intentionally errs on the side of over-detection: it looks inside path
names, plain UTF-8/UTF-16 text, printable strings inside binaries, PNG textual
metadata (including zlib-compressed tEXt/iTXt/zTXt), ZIP and TAR archive member
names/comments/extra fields/contents, and nested OOXML/archives (a .pptx is a
ZIP) up to a bounded decompression depth and byte budget.

Targets are provided with repeatable flags:

    --runtime PATH   an extracted runtime file or directory (repeatable)
    --skill   PATH   a host-neutral skill file or directory (repeatable)
    --archive PATH   a packaged archive file, e.g. .zip/.tar/.tgz (repeatable)

All three are scanned identically; the flag only changes the reported label.

Exit status:
    0  no source markers found (targets are clean)
    1  at least one source marker found
    2  usage error or a target path was missing / unreadable

IMPORTANT: The marker list below describes the SOURCE product that emitted
targets must never reference. It lives here for *detection only*. These marker
strings must never be written into emitted deliverables (runtime/, the neutral
Skill, or packaged archives); doing so is exactly what this auditor rejects.
"""

from __future__ import annotations

import argparse
import io
import re
import sys
import zlib
from dataclasses import dataclass, field
from pathlib import Path

# --------------------------------------------------------------------------- #
# Internally clear source-marker list.
#
# Each marker maps one of the required rejection categories to a compiled,
# case-insensitive pattern. Patterns are deliberately scoped with word-ish
# boundaries so that generic vocabulary the neutral product legitimately uses
# ("presentation", "artifact", "local", "PPTD", "slides", "fonts", "enter",
# "presentation-artifact-tool", ...) is never flagged.
# --------------------------------------------------------------------------- #

# Categories (kept as constants so reports and tests can reference them).
CAT_PRODUCT = "source-product-or-company-identity"
CAT_OLD_CLI = "old-cli-name"
CAT_HOME_DIR = "source-home-directory-marker"
CAT_HOST_AGENT = "host-agent-name"
CAT_SPECIAL_TAG = "special-host-reference-tag"
CAT_SOURCE_URL = "source-url-or-domain"


@dataclass(frozen=True)
class Marker:
    category: str
    label: str
    pattern: "re.Pattern[str]"


def _marker(category: str, label: str, expr: str) -> Marker:
    return Marker(category, label, re.compile(expr, re.IGNORECASE))


# The source product is the proprietary "Kimi" presentation stack (Moonshot AI):
# engine `kimi-slides`, home `~/.kimi-work`, macOS `Kimi.app`, internal codename
# `daimon`, and the kimi.com / moonshot.{cn,ai} domains. The neutral product is
# `presentation-artifact-tool` installed under `~/.enter`, none of which match.
MARKERS: tuple[Marker, ...] = (
    # 1. Source product / company identities.
    _marker(CAT_PRODUCT, "Kimi product name", r"\bkimi\b"),
    _marker(CAT_PRODUCT, "Moonshot company name", r"\bmoonshot(?:\s*ai)?\b"),
    _marker(CAT_PRODUCT, "kimi-tools source bundle", r"\bkimi-tools\b"),
    _marker(CAT_PRODUCT, "kimi-desktop source app", r"\bkimi-desktop\b"),
    # 2. Old CLI / engine binary name.
    _marker(CAT_OLD_CLI, "kimi-slides source engine/CLI", r"\bkimi-slides\b"),
    # 3. Source home directory markers.
    _marker(CAT_HOME_DIR, "Kimi home directory", r"(?<![\w.])\.kimi(?:-[a-z0-9]+)?\b"),
    # 4. Host agent name.
    _marker(CAT_HOST_AGENT, "Kimi host agent", r"\bkimi(?:[\s-]?code)?\b"),
    _marker(CAT_HOST_AGENT, "Kimi.app host bundle", r"\bKimi\.app\b"),
    # 5. Special host reference tag / internal codename.
    _marker(CAT_SPECIAL_TAG, "daimon internal codename", r"\bdaimon(?:-[a-z0-9]+)?\b"),
    # 6. Source URLs / domains.
    _marker(CAT_SOURCE_URL, "Kimi/Moonshot domains",
            r"\b(?:[a-z0-9-]+\.)*(?:kimi\.com|moonshot\.(?:cn|ai))\b"),
)


# --------------------------------------------------------------------------- #
# Scan machinery
# --------------------------------------------------------------------------- #

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
ZIP_SIGNATURES = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")
GZIP_MAGIC = b"\x1f\x8b"

DEFAULT_MAX_DEPTH = 16
DEFAULT_MAX_FILE_BYTES = 256 * 1024 * 1024
DEFAULT_MAX_TOTAL_BYTES = 1024 * 1024 * 1024
DEFAULT_STREAM_CAP = 128 * 1024 * 1024


@dataclass
class Finding:
    origin: str
    category: str
    label: str
    encoding: str
    match: str
    context: str


@dataclass
class ScanContext:
    max_depth: int = DEFAULT_MAX_DEPTH
    max_file_bytes: int = DEFAULT_MAX_FILE_BYTES
    stream_cap: int = DEFAULT_STREAM_CAP
    budget: int = DEFAULT_MAX_TOTAL_BYTES
    findings: list[Finding] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    incomplete: bool = False
    _seen: set = field(default_factory=set)

    def spend(self, requested: int) -> int:
        """Return how many bytes may be consumed, decrementing the budget."""
        if self.budget <= 0:
            return 0
        allowed = min(requested, self.budget)
        self.budget -= allowed
        return allowed

    def add(self, finding: Finding) -> None:
        key = (finding.origin, finding.category, finding.encoding, finding.match.lower())
        if key in self._seen:
            return
        self._seen.add(key)
        self.findings.append(finding)


def _context_snippet(text: str, start: int, end: int, width: int = 24) -> str:
    left = max(0, start - width)
    right = min(len(text), end + width)
    fragment = text[left:right]
    printable = "".join(ch if 32 <= ord(ch) < 127 else "." for ch in fragment)
    return printable.strip()


def scan_str(text: str, origin: str, ctx: ScanContext, encoding: str) -> None:
    if not text:
        return
    for marker in MARKERS:
        for m in marker.pattern.finditer(text):
            ctx.add(Finding(
                origin=origin,
                category=marker.category,
                label=marker.label,
                encoding=encoding,
                match=m.group(0),
                context=_context_snippet(text, m.start(), m.end()),
            ))


def scan_bytes(data: bytes, origin: str, ctx: ScanContext) -> None:
    """Scan raw bytes as ASCII/UTF-8 (via latin-1) and as UTF-16 LE/BE."""
    if not data:
        return
    # latin-1 is a total decoding: every byte maps to a code point, so ASCII
    # and UTF-8 markers survive verbatim.
    scan_str(data.decode("latin-1", errors="ignore"), origin, ctx, "bytes:latin-1")
    if len(data) >= 4:
        scan_str(data.decode("utf-16-le", errors="ignore"), origin, ctx, "bytes:utf-16-le")
        scan_str(data.decode("utf-16-be", errors="ignore"), origin, ctx, "bytes:utf-16-be")


def _bounded_decompress(comp: bytes, ctx: ScanContext, wbits: int) -> bytes | None:
    try:
        dobj = zlib.decompressobj(wbits)
    except Exception:  # noqa: BLE001
        return None
    out = bytearray()
    try:
        chunk = dobj.decompress(comp, ctx.stream_cap)
        out.extend(chunk)
        while dobj.unconsumed_tail and len(out) < ctx.stream_cap:
            chunk = dobj.decompress(dobj.unconsumed_tail, ctx.stream_cap - len(out))
            if not chunk:
                break
            out.extend(chunk)
    except Exception as exc:  # noqa: BLE001
        ctx.notes.append(f"decompress failed: {exc}")
        ctx.incomplete = True
        return bytes(out) if out else None
    if dobj.unconsumed_tail:
        ctx.notes.append("decompress truncated at stream cap")
        ctx.incomplete = True
    spent = ctx.spend(len(out))
    return bytes(out[:spent]) if spent < len(out) else bytes(out)


def scan_png(data: bytes, origin: str, ctx: ScanContext) -> None:
    pos = len(PNG_SIGNATURE)
    total = len(data)
    while pos + 8 <= total:
        length = int.from_bytes(data[pos:pos + 4], "big")
        ctype = data[pos + 4:pos + 8]
        cdata = data[pos + 8:pos + 8 + length]
        if len(cdata) < length:
            ctx.notes.append(f"{origin}: truncated PNG chunk {ctype!r}")
            ctx.incomplete = True
            break
        try:
            if ctype == b"tEXt":
                keyword, _, text = cdata.partition(b"\x00")
                scan_bytes(keyword, f"{origin}:png-tEXt-keyword", ctx)
                scan_bytes(text, f"{origin}:png-tEXt-text", ctx)
            elif ctype == b"zTXt":
                keyword, _, rest = cdata.partition(b"\x00")
                scan_bytes(keyword, f"{origin}:png-zTXt-keyword", ctx)
                # rest = compression-method (1 byte) + compressed text
                comp = rest[1:] if rest else b""
                text = _bounded_decompress(comp, ctx, zlib.MAX_WBITS)
                if text is not None:
                    scan_bytes(text, f"{origin}:png-zTXt-text", ctx)
            elif ctype == b"iTXt":
                # keyword \0 comp-flag comp-method lang \0 translated \0 text
                keyword, _, rest = cdata.partition(b"\x00")
                scan_bytes(keyword, f"{origin}:png-iTXt-keyword", ctx)
                if len(rest) >= 2:
                    comp_flag = rest[0]
                    body = rest[2:]
                    lang, _, after_lang = body.partition(b"\x00")
                    translated, _, text = after_lang.partition(b"\x00")
                    scan_bytes(lang, f"{origin}:png-iTXt-lang", ctx)
                    scan_bytes(translated, f"{origin}:png-iTXt-translated", ctx)
                    if comp_flag == 1:
                        text = _bounded_decompress(text, ctx, zlib.MAX_WBITS) or b""
                    scan_bytes(text, f"{origin}:png-iTXt-text", ctx)
        except Exception as exc:  # noqa: BLE001
            ctx.notes.append(f"{origin}: PNG chunk {ctype!r} scan error: {exc}")
            ctx.incomplete = True
        pos += 12 + length  # 4 len + 4 type + length + 4 crc
        if ctype == b"IEND":
            break


def _read_member(fileobj, ctx: ScanContext) -> bytes:
    allowed = min(ctx.max_file_bytes, max(ctx.budget, 0))
    if allowed <= 0:
        ctx.notes.append("byte budget exhausted; skipped nested content")
        ctx.incomplete = True
        return b""
    data = fileobj.read(allowed + 1)
    if len(data) > allowed:
        ctx.notes.append("nested member truncated at byte budget")
        ctx.incomplete = True
        data = data[:allowed]
    ctx.spend(len(data))
    return data


def scan_zip_local_headers(data: bytes, origin: str, ctx: ScanContext) -> None:
    """Scan local ZIP names/extra fields, which may differ from central records."""
    signature = b"PK\x03\x04"
    pos = 0
    while True:
        start = data.find(signature, pos)
        if start < 0 or start + 30 > len(data):
            return
        flags = int.from_bytes(data[start + 6:start + 8], "little")
        compressed_size = int.from_bytes(data[start + 18:start + 22], "little")
        name_length = int.from_bytes(data[start + 26:start + 28], "little")
        extra_length = int.from_bytes(data[start + 28:start + 30], "little")
        fields_end = start + 30 + name_length + extra_length
        if fields_end > len(data):
            ctx.notes.append(f"{origin}: truncated ZIP local header")
            ctx.incomplete = True
            return
        name = data[start + 30:start + 30 + name_length]
        extra = data[start + 30 + name_length:fields_end]
        scan_bytes(name, f"{origin}:zip-local-entry-name", ctx)
        if extra:
            scan_bytes(extra, f"{origin}:zip-local-entry-extra", ctx)
        # With a data descriptor the local compressed-size field can be zero;
        # advance past header fields and search for the next signature. Without
        # one, skip payload bytes to avoid false header matches in compressed data.
        if flags & 0x08:
            pos = fields_end
        else:
            pos = fields_end + compressed_size


def scan_zip(data: bytes, origin: str, ctx: ScanContext, depth: int) -> bool:
    import zipfile
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except Exception:  # noqa: BLE001
        return False
    scan_zip_local_headers(data, origin, ctx)
    with zf:
        if zf.comment:
            scan_bytes(zf.comment, f"{origin}:zip-archive-comment", ctx)
        for info in zf.infolist():
            scan_str(info.filename, f"{origin}:zip-entry-name", ctx, "path")
            if getattr(info, "comment", b""):
                scan_bytes(info.comment, f"{origin}:zip-entry-comment", ctx)
            if getattr(info, "extra", b""):
                scan_bytes(info.extra, f"{origin}:zip-entry-extra", ctx)
            if info.is_dir() or depth >= ctx.max_depth or ctx.budget <= 0:
                continue
            try:
                with zf.open(info) as member:
                    inner = _read_member(member, ctx)
            except Exception as exc:  # noqa: BLE001
                ctx.notes.append(f"{origin}: zip member {info.filename!r} unreadable: {exc}")
                ctx.incomplete = True
                continue
            scan_blob(inner, f"{origin}:zip::{info.filename}", ctx, depth + 1)
    return True


def scan_tar(data: bytes, origin: str, ctx: ScanContext, depth: int) -> bool:
    import tarfile
    try:
        tf = tarfile.open(fileobj=io.BytesIO(data), mode="r:*")
    except Exception:  # noqa: BLE001
        return False
    with tf:
        try:
            members = tf.getmembers()
        except Exception as exc:  # noqa: BLE001
            ctx.notes.append(f"{origin}: tar listing failed: {exc}")
            ctx.incomplete = True
            return True
        for member in members:
            scan_str(member.name, f"{origin}:tar-entry-name", ctx, "path")
            if member.linkname:
                scan_str(member.linkname, f"{origin}:tar-entry-link", ctx, "path")
            for key, value in (member.pax_headers or {}).items():
                scan_str(str(key), f"{origin}:tar-pax-key", ctx, "path")
                scan_str(str(value), f"{origin}:tar-pax-value", ctx, "path")
            if not member.isfile() or depth >= ctx.max_depth or ctx.budget <= 0:
                continue
            try:
                extracted = tf.extractfile(member)
                if extracted is None:
                    continue
                with extracted as member_file:
                    inner = _read_member(member_file, ctx)
            except Exception as exc:  # noqa: BLE001
                ctx.notes.append(f"{origin}: tar member {member.name!r} unreadable: {exc}")
                ctx.incomplete = True
                continue
            scan_blob(inner, f"{origin}:tar::{member.name}", ctx, depth + 1)
    return True


def scan_blob(data: bytes, origin: str, ctx: ScanContext, depth: int) -> None:
    """Scan a byte blob: raw strings plus structured/compressed formats."""
    if not data:
        return
    # Always scan raw printable strings (catches stored / uncompressed content).
    scan_bytes(data, origin, ctx)

    if depth >= ctx.max_depth or ctx.budget <= 0:
        if depth >= ctx.max_depth:
            ctx.notes.append(f"{origin}: max nesting depth reached")
            ctx.incomplete = True
        return

    if data.startswith(PNG_SIGNATURE):
        scan_png(data, origin, ctx)
        return
    if data[:4] in ZIP_SIGNATURES:
        if scan_zip(data, origin, ctx, depth):
            return
    # tarfile.open(mode="r:*") transparently handles tar, tar.gz, tgz, .bz2, .xz
    if scan_tar(data, origin, ctx, depth):
        return
    if data.startswith(GZIP_MAGIC):
        inner = _bounded_decompress(data, ctx, 16 + zlib.MAX_WBITS)
        # Fall back to the standard gzip reader for headers we don't hand-parse.
        if inner is None:
            try:
                import gzip
                with gzip.GzipFile(fileobj=io.BytesIO(data)) as gz:
                    inner = gz.read(min(ctx.stream_cap, max(ctx.budget, 0)) + 1)
                    ctx.spend(len(inner))
            except Exception as exc:  # noqa: BLE001
                ctx.notes.append(f"{origin}: gzip decode failed: {exc}")
                ctx.incomplete = True
                inner = None
        if inner:
            scan_blob(inner, f"{origin}:gunzip", ctx, depth + 1)


# --------------------------------------------------------------------------- #
# Target walking
# --------------------------------------------------------------------------- #

def scan_file(path: Path, label: str, rel: str, ctx: ScanContext) -> None:
    origin = f"{label}:{rel}"
    # Always scan the (relative) path name itself.
    scan_str(rel, f"{origin}#path", ctx, "path")
    try:
        allowed = min(ctx.max_file_bytes, max(ctx.budget, 0))
        if allowed <= 0:
            ctx.notes.append(f"{origin}: byte budget exhausted before read")
            ctx.incomplete = True
            return
        with path.open("rb") as handle:
            data = handle.read(allowed + 1)
        if len(data) > allowed:
            ctx.notes.append(f"{origin}: file truncated at byte budget")
            ctx.incomplete = True
            data = data[:allowed]
        ctx.spend(len(data))
    except Exception as exc:  # noqa: BLE001
        ctx.notes.append(f"{origin}: unreadable: {exc}")
        ctx.incomplete = True
        return
    scan_blob(data, origin, ctx, depth=0)


def scan_target(raw: str, label: str, ctx: ScanContext) -> bool:
    path = Path(raw)
    if not path.exists():
        ctx.notes.append(f"MISSING {label} target: {raw}")
        return False
    if path.is_symlink():
        scan_str(path.name, f"{label}:{path.name}#symlink", ctx, "path")
        ctx.notes.append(f"{label} target is a symlink: {raw}")
        ctx.incomplete = True
        return True
    if path.is_file():
        scan_file(path, label, path.name, ctx)
        return True
    if path.is_dir():
        base = path
        for child in sorted(base.rglob("*")):
            if child.is_symlink():
                rel = str(child.relative_to(base))
                scan_str(rel, f"{label}:{rel}#symlink", ctx, "path")
                ctx.notes.append(f"{label} contains a symlink: {rel}")
                ctx.incomplete = True
                continue
            if child.is_file():
                rel = str(child.relative_to(base))
                scan_file(child, label, rel, ctx)
        return True
    ctx.notes.append(f"{label} target is not a regular file/dir: {raw}")
    ctx.incomplete = True
    return False


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="audit-neutral-output.py",
        description="Reject residual source-product identity markers in emitted targets.",
    )
    parser.add_argument("--runtime", action="append", default=[], metavar="PATH",
                        help="extracted runtime file or directory (repeatable)")
    parser.add_argument("--skill", action="append", default=[], metavar="PATH",
                        help="host-neutral skill file or directory (repeatable)")
    parser.add_argument("--archive", action="append", default=[], metavar="PATH",
                        help="packaged archive file (repeatable)")
    parser.add_argument("--json", action="store_true", help="emit a JSON report")
    parser.add_argument("--max-depth", type=int, default=DEFAULT_MAX_DEPTH,
                        help="maximum nested archive/decompression depth")
    parser.add_argument("--max-file-bytes", type=int, default=DEFAULT_MAX_FILE_BYTES,
                        help="maximum bytes read per file/member")
    parser.add_argument("--max-total-bytes", type=int, default=DEFAULT_MAX_TOTAL_BYTES,
                        help="global decompression byte budget")
    return parser


def main(argv: list[str]) -> int:
    parser = build_parser()
    ns = parser.parse_args(argv)

    targets: list[tuple[str, str]] = []
    targets += [(p, "runtime") for p in ns.runtime]
    targets += [(p, "skill") for p in ns.skill]
    targets += [(p, "archive") for p in ns.archive]

    if not targets:
        parser.error("at least one --runtime/--skill/--archive target is required")

    ctx = ScanContext(
        max_depth=ns.max_depth,
        max_file_bytes=ns.max_file_bytes,
        budget=ns.max_total_bytes,
    )

    missing = False
    for raw, label in targets:
        ok = scan_target(raw, label, ctx)
        missing = missing or not ok

    ok = not ctx.findings and not missing and not ctx.incomplete

    if ns.json:
        import json
        report = {
            "ok": ok,
            "targetCount": len(targets),
            "findingCount": len(ctx.findings),
            "incomplete": ctx.incomplete,
            "findings": [f.__dict__ for f in ctx.findings],
            "notes": ctx.notes,
        }
        print(json.dumps(report, indent=2, sort_keys=True))
    else:
        for note in ctx.notes:
            print(f"note: {note}", file=sys.stderr)
        if ctx.findings:
            print(f"FAIL: {len(ctx.findings)} source marker(s) found in emitted targets:")
            for f in ctx.findings:
                print(f"  [{f.category}] {f.label} :: {f.origin} ({f.encoding})")
                print(f"      match={f.match!r} context={f.context!r}")
        elif missing or ctx.incomplete:
            print("FAIL: one or more targets were missing, unreadable, or not fully scanned (see notes).")
        else:
            print(f"OK: {len(targets)} target(s) scanned; no source markers found.")

    if missing or ctx.incomplete:
        return 2
    return 1 if ctx.findings else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
