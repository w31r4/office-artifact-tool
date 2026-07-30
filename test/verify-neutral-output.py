#!/usr/bin/env python3
"""Self-contained strict output audit for the Office Artifact working tree."""

from __future__ import annotations

import io
import json
import re
import struct
import sys
import zlib
import zipfile
from pathlib import Path

MAX_DEPTH = 8
MAX_MEMBER_BYTES = 64 * 1024 * 1024
MAX_PNG_METADATA_BYTES = 64 * 1024 * 1024
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
ZIP_ARCHIVE_EXTRA_SIGNATURE = b"PK\x06\x08"
TOKEN_CODEPOINTS = (
    (111, 112, 101, 110, 97, 105),
    (99, 111, 100, 101, 120),
    (99, 104, 97, 116, 103, 112, 116),
    (64, 111, 97, 105),
    (111, 97, 105, 95),
    (111, 97, 105, 112, 114, 111, 116, 111),
)
TOKENS = tuple("".join(chr(point) for point in codepoints) for codepoints in TOKEN_CODEPOINTS)


def utf16_token_pattern(token: str, byte_order: str) -> bytes:
    if byte_order == "le":
        alphanumeric = rb"[A-Za-z0-9]\x00"
    elif byte_order == "be":
        alphanumeric = rb"\x00[A-Za-z0-9]"
    else:
        raise ValueError(f"Unsupported UTF-16 byte order: {byte_order}")
    prefix = b"" if token.startswith("@") else rb"(?<!" + alphanumeric + rb")"
    suffix = b"" if token.endswith("_") else rb"(?!" + alphanumeric + rb")"
    return prefix + re.escape(token.encode(f"utf-16-{byte_order}")) + suffix


UTF16_TOKEN_PATTERNS = tuple(
    (token, re.compile(utf16_token_pattern(token, byte_order), re.IGNORECASE))
    for token in TOKENS
    for byte_order in ("le", "be")
)


def is_ascii_alphanumeric(value: str) -> bool:
    return len(value) == 1 and value.isascii() and value.isalnum()


def marker(text: str) -> str | None:
    lowered = text.lower()
    for token in TOKENS:
        token_lowered = token.lower()
        start = 0
        while True:
            offset = lowered.find(token_lowered, start)
            if offset < 0:
                break
            before = lowered[offset - 1] if offset else ""
            after_index = offset + len(token_lowered)
            after = lowered[after_index] if after_index < len(lowered) else ""
            starts_with_symbol = token_lowered.startswith("@")
            trailing_underscore = token_lowered.endswith("_")
            if (starts_with_symbol or not is_ascii_alphanumeric(before)) and (trailing_underscore or not is_ascii_alphanumeric(after)):
                return token
            start = offset + len(token_lowered)
    return None


def marker_bytes(data: bytes) -> str | None:
    found = marker(data.decode("latin1"))
    if found is not None:
        return found
    for token, pattern in UTF16_TOKEN_PATTERNS:
        if pattern.search(data):
            return token
    return None


def zip_preamble(data: bytes, archive: zipfile.ZipFile) -> bytes:
    offsets = [info.header_offset for info in archive.infolist()]
    if not offsets:
        return b""
    first_header_offset = min(offsets)
    if first_header_offset < 0 or first_header_offset > len(data):
        raise ValueError("ZIP local-header offset is outside the archive")
    return data[:first_header_offset]


def local_zip_extra(data: bytes, info: zipfile.ZipInfo) -> bytes | None:
    offset = info.header_offset
    if offset < 0 or offset + 30 > len(data) or data[offset:offset + 4] != b"PK\x03\x04":
        return None
    filename_length = int.from_bytes(data[offset + 26:offset + 28], "little")
    extra_length = int.from_bytes(data[offset + 28:offset + 30], "little")
    extra_start = offset + 30 + filename_length
    extra_end = extra_start + extra_length
    if extra_start < 0 or extra_end > len(data):
        return None
    return data[extra_start:extra_end]


def archive_extra_data(data: bytes, archive: zipfile.ZipFile) -> tuple[bool, bytes] | None:
    central_directory_offset = getattr(archive, "start_dir", None)
    if not isinstance(central_directory_offset, int) or not 0 <= central_directory_offset <= len(data):
        return None
    search_end = central_directory_offset
    while True:
        offset = data.rfind(ZIP_ARCHIVE_EXTRA_SIGNATURE, 0, search_end)
        if offset < 0:
            return False, b""
        if offset + 8 <= central_directory_offset:
            length = int.from_bytes(data[offset + 4:offset + 8], "little")
            record_end = offset + 8 + length
            if record_end == central_directory_offset:
                return True, data[offset + 8:record_end]
        search_end = offset


def valid_zip(data: bytes) -> bool:
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos = archive.infolist()
            if not infos:
                return False
            for info in infos:
                with archive.open(info):
                    pass
        return True
    except (OSError, RuntimeError, zipfile.BadZipFile):
        return False


def png_chunks(data: bytes) -> list[tuple[bytes, bytes]]:
    if not data.startswith(PNG_SIGNATURE):
        raise ValueError("invalid PNG signature")
    chunks: list[tuple[bytes, bytes]] = []
    offset = len(PNG_SIGNATURE)
    saw_iend = False
    while offset + 12 <= len(data):
        length = struct.unpack(">I", data[offset:offset + 4])[0]
        end = offset + 12 + length
        if end > len(data):
            raise ValueError("invalid PNG chunk length")
        chunk_type = data[offset + 4:offset + 8]
        body = data[offset + 8:offset + 8 + length]
        expected_crc = struct.unpack(">I", data[offset + 8 + length:end])[0]
        if (zlib.crc32(chunk_type + body) & 0xFFFFFFFF) != expected_crc:
            raise ValueError("invalid PNG CRC")
        chunks.append((chunk_type, body))
        offset = end
        if chunk_type == b"IEND":
            saw_iend = True
            break
    if not saw_iend or offset != len(data):
        raise ValueError("invalid PNG termination")
    return chunks


def inflate_png_text(data: bytes) -> bytes:
    decompressor = zlib.decompressobj()
    result = decompressor.decompress(data, MAX_PNG_METADATA_BYTES + 1)
    if len(result) > MAX_PNG_METADATA_BYTES or decompressor.unconsumed_tail:
        raise ValueError("oversized PNG metadata")
    result += decompressor.flush()
    if not decompressor.eof or len(result) > MAX_PNG_METADATA_BYTES:
        raise ValueError("invalid compressed PNG metadata")
    return result


def png_text_payloads(chunk_type: bytes, body: bytes) -> tuple[bytes, ...]:
    if chunk_type == b"zTXt":
        keyword, separator, remainder = body.partition(b"\x00")
        if not separator or len(remainder) < 2 or remainder[0] != 0:
            raise ValueError("malformed zTXt metadata")
        return keyword, inflate_png_text(remainder[1:])
    if chunk_type == b"iCCP":
        profile_name, separator, remainder = body.partition(b"\x00")
        if not separator or len(remainder) < 2 or remainder[0] != 0:
            raise ValueError("malformed iCCP metadata")
        return profile_name, inflate_png_text(remainder[1:])
    if chunk_type != b"iTXt":
        return ()
    keyword, separator, remainder = body.partition(b"\x00")
    if not separator or len(remainder) < 2:
        raise ValueError("malformed iTXt metadata")
    compression_flag, compression_method = remainder[:2]
    language, separator, remainder = remainder[2:].partition(b"\x00")
    if not separator:
        raise ValueError("malformed iTXt language field")
    translated, separator, text = remainder.partition(b"\x00")
    if not separator or compression_flag not in {0, 1} or compression_method != 0:
        raise ValueError("malformed iTXt metadata")
    if compression_flag == 1:
        text = inflate_png_text(text)
    return keyword, language, translated, text


def scan_png(data: bytes, location: str) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    try:
        chunks = png_chunks(data)
    except ValueError as error:
        return [{"location": location, "kind": "invalid-png", "marker": str(error)}]
    for chunk_type, body in chunks:
        chunk_location = f"{location}#{chunk_type.decode('latin1')}"
        raw_marker = marker_bytes(chunk_type + body)
        if raw_marker:
            findings.append({"location": chunk_location, "kind": "png-metadata", "marker": raw_marker})
        try:
            payloads = png_text_payloads(chunk_type, body)
        except ValueError as error:
            findings.append({"location": chunk_location, "kind": "invalid-png-metadata", "marker": str(error)})
            continue
        for index, payload in enumerate(payloads):
            payload_marker = marker_bytes(payload)
            if payload_marker:
                findings.append({"location": f"{chunk_location}:payload-{index}", "kind": "png-metadata", "marker": payload_marker})
    return findings


def scan_bytes(data: bytes, location: str, depth: int = 0) -> list[dict[str, str]]:
    if depth > MAX_DEPTH:
        return [{"location": location, "kind": "archive-depth"}]
    if data.startswith(PNG_SIGNATURE):
        return scan_png(data, location)
    if valid_zip(data):
        findings: list[dict[str, str]] = []
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            try:
                preamble = zip_preamble(data, archive)
            except ValueError as error:
                return [{"location": location, "kind": "invalid-zip", "detail": str(error)}]
            if preamble:
                findings.append({"location": location, "kind": "zip-preamble", "marker": "unsupported-preamble"})
                preamble_marker = marker_bytes(preamble)
                if preamble_marker:
                    findings.append({"location": location, "kind": "zip-preamble", "marker": preamble_marker})
            archive_extra = archive_extra_data(data, archive)
            if archive_extra is None:
                findings.append({"location": f"{location}#archive-extra", "kind": "zip-metadata", "marker": "invalid-archive-extra-offset"})
            else:
                has_archive_extra, archive_extra_bytes = archive_extra
                archive_extra_marker = marker_bytes(archive_extra_bytes) if has_archive_extra else None
                if archive_extra_marker:
                    findings.append({"location": f"{location}#archive-extra", "kind": "zip-metadata", "marker": archive_extra_marker})
            archive_comment_marker = marker_bytes(archive.comment)
            if archive_comment_marker:
                findings.append({"location": f"{location}#archive-comment", "kind": "zip-metadata", "marker": archive_comment_marker})
            for info in archive.infolist():
                member_location = f"{location}!{info.filename}"
                name_marker = marker(info.filename)
                if name_marker:
                    findings.append({"location": member_location, "kind": "path", "marker": name_marker})
                for label, metadata in (("central-extra", info.extra), ("member-comment", info.comment)):
                    metadata_marker = marker_bytes(metadata)
                    if metadata_marker:
                        findings.append({"location": f"{member_location}#{label}", "kind": "zip-metadata", "marker": metadata_marker})
                local_extra = local_zip_extra(data, info)
                if local_extra is None:
                    findings.append({"location": f"{member_location}#local-extra", "kind": "zip-metadata", "marker": "invalid-local-header"})
                    continue
                local_extra_marker = marker_bytes(local_extra)
                if local_extra_marker:
                    findings.append({"location": f"{member_location}#local-extra", "kind": "zip-metadata", "marker": local_extra_marker})
                if info.is_dir():
                    continue
                if info.file_size > MAX_MEMBER_BYTES:
                    findings.append({"location": member_location, "kind": "oversized-member"})
                    continue
                findings.extend(scan_bytes(archive.read(info), member_location, depth + 1))
        return findings

    found = marker_bytes(data)
    return [] if found is None else [{"location": location, "kind": "identity", "marker": found}]


def audit(root: Path) -> dict[str, object]:
    if not root.is_dir():
        return {
            "root": str(root.resolve()),
            "files": 0,
            "valid": False,
            "findings": [{"location": str(root.resolve()), "kind": "root", "marker": "missing-root"}],
        }
    findings: list[dict[str, str]] = []
    files = 0
    for file_path in sorted(root.rglob("*")):
        if not file_path.is_file() or ".git" in file_path.parts:
            continue
        files += 1
        relative = file_path.relative_to(root).as_posix()
        path_marker = marker(relative)
        if path_marker:
            findings.append({"location": relative, "kind": "path", "marker": path_marker})
        findings.extend(scan_bytes(file_path.read_bytes(), relative))
    return {"root": str(root.resolve()), "files": files, "valid": not findings, "findings": findings}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: verify-neutral-output.py <root>")
    result = audit(Path(sys.argv[1]))
    print(json.dumps(result, indent=2, sort_keys=True))
    raise SystemExit(0 if result["valid"] else 1)
