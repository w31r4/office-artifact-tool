import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const packageRoot = path.resolve(import.meta.dirname, "..");
const verifier = path.join(import.meta.dirname, "verify-neutral-output.py");
const python = process.env.PYTHON ?? "python3";

function runPython(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stderr, stdout }));
  });
}

const current = await runPython([verifier, packageRoot]);
assert.equal(current.code, 0, current.stderr || current.stdout);
assert.equal(JSON.parse(current.stdout).valid, true);

const root = await fs.mkdtemp(path.join(os.tmpdir(), "office-artifact-neutral-output-"));
try {
  const buildFixture = String.raw`
import pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
identity = ''.join(chr(value) for value in [111, 112, 101, 110, 97, 105])
inner = root / 'inner.xlsx'
with zipfile.ZipFile(inner, 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('xl/workbook.xml', '<workbook>' + identity + '</workbook>')
with zipfile.ZipFile(root / 'outer.docx', 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', '<Types/>')
    archive.writestr('word/document.xml', '<document/>')
    archive.writestr('word/embeddings/book.xlsx', inner.read_bytes())
`;
  const fixture = await runPython(["-c", buildFixture, root]);
  assert.equal(fixture.code, 0, fixture.stderr || fixture.stdout);
  const rejected = await runPython([verifier, root]);
  assert.notEqual(rejected.code, 0, "nested compressed identity must fail the self-contained audit");
  assert.equal(JSON.parse(rejected.stdout).valid, false);

  const bomlessRoot = path.join(root, "bomless-utf16");
  const preambleRoot = path.join(root, "zip-preamble");
  const commentRoot = path.join(root, "zip-comment");
  const extraRoot = path.join(root, "zip-extra");
  const pngRoot = path.join(root, "compressed-png");
  const buildBoundaryFixtures = String.raw`
import pathlib, sys, zipfile, zlib
root = pathlib.Path(sys.argv[1])
identity = ''.join(chr(value) for value in [111, 112, 101, 110, 97, 105])
bomless = root / 'bomless-utf16'
preamble = root / 'zip-preamble'
comment = root / 'zip-comment'
extra = root / 'zip-extra'
png = root / 'compressed-png'
bomless.mkdir()
preamble.mkdir()
comment.mkdir()
extra.mkdir()
png.mkdir()
with zipfile.ZipFile(bomless / 'reference.docx', 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', '<Types/>')
    archive.writestr('word/document.xml', '<document/>')
    archive.writestr('word/payload.bin', ('汉' * 200 + ' ' + identity).encode('utf-16-le'))
archive_path = preamble / 'reference.docx'
with zipfile.ZipFile(archive_path, 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', '<Types/>')
    archive.writestr('word/document.xml', '<document/>')
archive_path.write_bytes(b'\xff\xfe' + ('neutral PK\x03\x04 preamble ' + identity).encode('utf-16-le') + archive_path.read_bytes())
with zipfile.ZipFile(comment / 'reference.docx', 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.comment = ('comment ' + identity).encode('utf-16-le')
    archive.writestr('[Content_Types].xml', '<Types/>')
    archive.writestr('word/document.xml', '<document/>')
with zipfile.ZipFile(extra / 'reference.docx', 'w', zipfile.ZIP_DEFLATED) as archive:
    archive.writestr('[Content_Types].xml', '<Types/>')
    entry = zipfile.ZipInfo('word/document.xml')
    payload = ('extra ' + identity).encode('utf-16-le')
    entry.extra = (1).to_bytes(2, 'little') + len(payload).to_bytes(2, 'little') + payload
    archive.writestr(entry, '<document/>')
def png_chunk(chunk_type, body):
    return len(body).to_bytes(4, 'big') + chunk_type + body + zlib.crc32(chunk_type + body).to_bytes(4, 'big')
ihdr = (1).to_bytes(4, 'big') + (1).to_bytes(4, 'big') + bytes([8, 6, 0, 0, 0])
metadata = b'identity\x00\x00' + zlib.compress(identity.encode('utf-16-le'))
icc = b'profile\x00\x00' + zlib.compress(identity.encode('utf-16-le'))
(png / 'preview.png').write_bytes(b'\x89PNG\r\n\x1a\n' + png_chunk(b'IHDR', ihdr) + png_chunk(b'zTXt', metadata) + png_chunk(b'iCCP', icc) + png_chunk(b'IEND', b''))
`;
  const boundaries = await runPython(["-c", buildBoundaryFixtures, root]);
  assert.equal(boundaries.code, 0, boundaries.stderr || boundaries.stdout);
  const bomlessRejected = await runPython([verifier, bomlessRoot]);
  assert.notEqual(bomlessRejected.code, 0, "BOM-less UTF-16 identity must fail the self-contained audit");
  assert(JSON.parse(bomlessRejected.stdout).findings.some((finding) => finding.marker != null));
  const preambleRejected = await runPython([verifier, preambleRoot]);
  const legacyMarker = String.fromCharCode(111, 112, 101, 110, 97, 105);
  assert.notEqual(preambleRejected.code, 0, "ZIP preamble identity must fail the self-contained audit");
  assert(
    JSON.parse(preambleRejected.stdout).findings.some(
      (finding) => finding.kind === "zip-preamble" && finding.marker === legacyMarker,
    ),
  );
  const commentRejected = await runPython([verifier, commentRoot]);
  assert.notEqual(commentRejected.code, 0, "ZIP comment identity must fail the self-contained audit");
  assert(
    JSON.parse(commentRejected.stdout).findings.some(
      (finding) => finding.kind === "zip-metadata" && finding.marker === legacyMarker,
    ),
  );
  const extraRejected = await runPython([verifier, extraRoot]);
  assert.notEqual(extraRejected.code, 0, "ZIP extra-field identity must fail the self-contained audit");
  assert(
    JSON.parse(extraRejected.stdout).findings.some(
      (finding) => finding.kind === "zip-metadata" && finding.marker === legacyMarker,
    ),
  );
  const pngRejected = await runPython([verifier, pngRoot]);
  assert.notEqual(pngRejected.code, 0, "compressed PNG metadata identity must fail the self-contained audit");
  assert(
    JSON.parse(pngRejected.stdout).findings.some(
      (finding) => finding.kind === "png-metadata" && finding.marker === legacyMarker,
    ),
  );
  const missingRejected = await runPython([verifier, path.join(root, "missing-root")]);
  assert.notEqual(missingRejected.code, 0, "a missing audit root must fail the self-contained audit");
  assert.equal(JSON.parse(missingRejected.stdout).findings[0].marker, "missing-root");
  console.log("neutral output smoke ok");
} finally {
  await fs.rm(root, { force: true, recursive: true });
}
