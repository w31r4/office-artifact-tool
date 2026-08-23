import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const repoRoot = path.resolve(import.meta.dirname, "..");
const auditor = path.join(repoRoot, "scripts", "audit-neutral-output.py");

// --------------------------------------------------------------------------- //
// Source markers are assembled from fragments so this test file itself holds no
// contiguous source-identity string. They are written only into throwaway temp
// trees below, never into the repo's emitted deliverables (runtime/, the
// neutral Skill, or packaged archives).
// --------------------------------------------------------------------------- //
const KIMI = "ki" + "mi";
const KIMI_SLIDES = KIMI + "-slides";
const KIMI_HOME = "." + KIMI + "-work";
const DAIMON = "dai" + "mon";
const DOMAIN = KIMI + ".com";
const MOONSHOT = "moon" + "shot";

const tmpRoots = [];
function mkTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpRoots.push(dir);
  return dir;
}
process.on("exit", () => {
  for (const dir of tmpRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

function runAudit(args) {
  const result = spawnSync("python3", [auditor, ...args, "--json"], {
    encoding: "utf8",
  });
  assert.equal(result.error, undefined, `auditor spawn error: ${result.error}`);
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    /* leave report null; assertions below surface the raw output */
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, report };
}

// --------------------------------------------------------------------------- //
// CRC-32 (used by both PNG chunks and ZIP records).
// --------------------------------------------------------------------------- //
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// --------------------------------------------------------------------------- //
// Minimal PNG writer with tEXt / zTXt textual metadata chunks.
// --------------------------------------------------------------------------- //
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "latin1");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function makePng(textChunks = []) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor
  const idat = zlib.deflateSync(Buffer.from([0, 0, 0, 0])); // one filtered RGB pixel
  const parts = [signature, pngChunk("IHDR", ihdr)];
  for (const chunk of textChunks) {
    const keyword = Buffer.from(chunk.keyword, "latin1");
    if (chunk.type === "zTXt") {
      const compressed = zlib.deflateSync(Buffer.from(chunk.text, "latin1"));
      parts.push(pngChunk("zTXt", Buffer.concat([keyword, Buffer.from([0, 0]), compressed])));
    } else {
      const text = Buffer.from(chunk.text, "latin1");
      parts.push(pngChunk("tEXt", Buffer.concat([keyword, Buffer.from([0]), text])));
    }
  }
  parts.push(pngChunk("IDAT", idat));
  parts.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

// --------------------------------------------------------------------------- //
// Minimal ZIP writer (deflate entries, per-entry comment, archive comment).
// --------------------------------------------------------------------------- //
function zipExtra(text) {
  const payload = Buffer.from(text, "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt16LE(0xcafe, 0);
  header.writeUInt16LE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function makeZip(entries, archiveComment = "") {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const comp = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const commentBuf = Buffer.from(entry.comment || "", "utf8");
    const localExtra = Buffer.from(entry.localExtra || "", "utf8");
    const centralExtra = Buffer.from(entry.centralExtra || "", "utf8");

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8); // deflate
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0x21, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(localExtra.length, 28);
    const localBuf = Buffer.concat([lh, nameBuf, localExtra, comp]);
    locals.push(localBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0x21, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(raw.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(centralExtra.length, 30);
    cd.writeUInt16LE(commentBuf.length, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([cd, nameBuf, centralExtra, commentBuf]));

    offset += localBuf.length;
  }

  const localAll = Buffer.concat(locals);
  const centralAll = Buffer.concat(centrals);
  const commentBuf = Buffer.from(archiveComment, "utf8");
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralAll.length, 12);
  eocd.writeUInt32LE(localAll.length, 16);
  eocd.writeUInt16LE(commentBuf.length, 20);
  return Buffer.concat([localAll, centralAll, eocd, commentBuf]);
}

// --------------------------------------------------------------------------- //
// Fixtures
// --------------------------------------------------------------------------- //
function writeCleanTree(root) {
  const runtime = path.join(root, "runtime", "darwin-arm64");
  const skill = path.join(root, "skills", "presentations");
  fs.mkdirSync(path.join(runtime, "fonts"), { recursive: true });
  fs.mkdirSync(path.join(skill, "references"), { recursive: true });
  fs.mkdirSync(path.join(skill, "agents"), { recursive: true });

  fs.writeFileSync(
    path.join(runtime, "runtime-manifest.json"),
    JSON.stringify({ target: "darwin-arm64", distribution: "local-only" }, null, 2),
  );
  fs.writeFileSync(path.join(runtime, "fonts", "fonts.json"), '{"fonts": []}\n');
  // A clean PNG asset with benign textual metadata (must not false-positive).
  fs.writeFileSync(
    path.join(runtime, "preview.png"),
    makePng([
      { type: "tEXt", keyword: "Software", text: "presentation-artifact-tool" },
      { type: "zTXt", keyword: "Comment", text: "Local PPTD preview render of slides and shapes." },
    ]),
  );

  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    "---\nname: presentations\n---\n\n# Presentations\n\nUse presentation-artifact-tool for local PPTD, pptx, and poster artifacts.\n",
  );
  fs.writeFileSync(path.join(skill, "references", "cli.md"), "# CLI\n\ncheck, screenshot, package, convert.\n");
  fs.writeFileSync(path.join(skill, "agents", "agent.yaml"), 'interface:\n  display_name: "Presentation Artifact Tool"\n');

  // A clean packaged archive (deflate content + comments) that stays neutral.
  const cleanZip = path.join(root, "package.zip");
  fs.writeFileSync(
    cleanZip,
    makeZip(
      [
        { name: "artifact/slides.xml", data: "<presentation>local pptd</presentation>", comment: "generic entry note" },
        { name: "artifact/notes.txt", data: "presentation artifact tool output", comment: "" },
      ],
      "packaged by presentation-artifact-tool",
    ),
  );
  return { runtime, skill, cleanZip };
}

// --------------------------------------------------------------------------- //
// Tests
// --------------------------------------------------------------------------- //

test("clean emitted tree passes the auditor", () => {
  const root = mkTmp("pat-neutral-clean-");
  const { runtime, skill, cleanZip } = writeCleanTree(root);
  const audit = runAudit(["--runtime", runtime, "--skill", skill, "--archive", cleanZip]);
  assert.equal(audit.status, 0, `expected clean pass; stdout=${audit.stdout} stderr=${audit.stderr}`);
  assert.ok(audit.report, "expected a JSON report");
  assert.equal(audit.report.ok, true);
  assert.equal(audit.report.findingCount, 0);
});

test("injected text content fails the auditor", () => {
  const root = mkTmp("pat-neutral-text-");
  const skill = path.join(root, "skills", "presentations");
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(
    path.join(skill, "SKILL.md"),
    `---\nname: presentations\n---\n\nRuntime extracted from ${KIMI_SLIDES} by ${MOONSHOT}.\n`,
  );
  const audit = runAudit(["--skill", skill]);
  assert.equal(audit.status, 1, `expected marker failure; stdout=${audit.stdout}`);
  assert.ok(audit.report.findingCount > 0);
  const categories = new Set(audit.report.findings.map((f) => f.category));
  assert.ok(categories.has("old-cli-name"), "should flag the old CLI name");
  assert.ok(categories.has("source-product-or-company-identity"), "should flag the company name");
});

test("injected path name fails the auditor", () => {
  const root = mkTmp("pat-neutral-path-");
  const runtime = path.join(root, "runtime", "darwin-arm64");
  fs.mkdirSync(runtime, { recursive: true });
  // Content is benign; only the file name carries a source marker.
  fs.writeFileSync(path.join(runtime, `${KIMI_SLIDES}-notes.txt`), "benign contents\n");
  const audit = runAudit(["--runtime", runtime]);
  assert.equal(audit.status, 1, `expected path-name failure; stdout=${audit.stdout}`);
  const pathHits = audit.report.findings.filter((f) => f.encoding === "path" && f.origin.includes("#path"));
  assert.ok(pathHits.length > 0, "expected a finding sourced from the path name");
});

test("injected archive (compressed content, entry name, comment) fails the auditor", () => {
  const root = mkTmp("pat-neutral-zip-");
  const dirtyZip = path.join(root, "dirty.zip");
  fs.writeFileSync(
    dirtyZip,
    makeZip(
      [
        // Marker only survives via bounded inflate of deflate-compressed content.
        { name: "assets/config.json", data: `{"home":"~/${KIMI_HOME}"}`, comment: "clean comment" },
      ],
      `bundled with ${DAIMON}`,
    ),
  );
  const audit = runAudit(["--archive", dirtyZip]);
  assert.equal(audit.status, 1, `expected archive failure; stdout=${audit.stdout}`);
  const encodings = new Set(audit.report.findings.map((f) => f.origin));
  const hasContent = audit.report.findings.some((f) => f.origin.includes("zip::"));
  const hasComment = audit.report.findings.some((f) => f.origin.includes("zip-archive-comment"));
  assert.ok(hasContent, `expected a finding inside compressed archive content; origins=${[...encodings]}`);
  assert.ok(hasComment, "expected a finding in the archive comment");
});

test("injected archive entry name fails the auditor", () => {
  const root = mkTmp("pat-neutral-zipname-");
  const dirtyZip = path.join(root, "named.zip");
  fs.writeFileSync(
    dirtyZip,
    makeZip([{ name: `${KIMI_SLIDES}/output.txt`, data: "clean payload", comment: "" }], ""),
  );
  const audit = runAudit(["--archive", dirtyZip]);
  assert.equal(audit.status, 1, `expected entry-name failure; stdout=${audit.stdout}`);
  assert.ok(audit.report.findings.some((f) => f.origin.includes("zip-entry-name")));
});

test("injected ZIP local and central extra fields fail the auditor", () => {
  const root = mkTmp("pat-neutral-zipextra-");
  const dirtyZip = path.join(root, "extra.zip");
  fs.writeFileSync(
    dirtyZip,
    makeZip([
      {
        name: "artifact/clean.txt",
        data: "clean payload",
        localExtra: zipExtra(`source=${KIMI_SLIDES}`),
        centralExtra: zipExtra(`host=${DAIMON}`),
      },
    ]),
  );
  const audit = runAudit(["--archive", dirtyZip]);
  assert.equal(audit.status, 1, `expected extra-field failure; stdout=${audit.stdout}`);
  assert.ok(audit.report.findings.some((f) => f.origin.includes("zip-local-entry-extra")));
  assert.ok(audit.report.findings.some((f) => f.origin.includes("zip-entry-extra")));
});

test("injected PNG textual metadata (tEXt and compressed zTXt) fails the auditor", () => {
  const root = mkTmp("pat-neutral-png-");
  const runtime = path.join(root, "runtime", "darwin-arm64");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(
    path.join(runtime, "text-meta.png"),
    makePng([{ type: "tEXt", keyword: "Source", text: `rendered on ${DOMAIN}` }]),
  );
  fs.writeFileSync(
    path.join(runtime, "compressed-meta.png"),
    makePng([{ type: "zTXt", keyword: "Comment", text: `origin app: ${KIMI}` }]),
  );
  const audit = runAudit(["--runtime", runtime]);
  assert.equal(audit.status, 1, `expected PNG-metadata failure; stdout=${audit.stdout}`);
  const hasTEXt = audit.report.findings.some((f) => f.origin.includes("png-tEXt"));
  const hasZTXt = audit.report.findings.some((f) => f.origin.includes("png-zTXt"));
  assert.ok(hasTEXt, "expected a finding in an uncompressed tEXt chunk");
  assert.ok(hasZTXt, "expected a finding in a compressed zTXt chunk");
});

test("byte-budget exhaustion fails closed", () => {
  const root = mkTmp("pat-neutral-budget-");
  const runtime = path.join(root, "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  fs.writeFileSync(path.join(runtime, "payload.bin"), Buffer.alloc(1024, 0x41));
  const audit = runAudit(["--runtime", runtime, "--max-total-bytes", "1"]);
  assert.equal(audit.status, 2, `expected incomplete-scan failure; stdout=${audit.stdout}`);
  assert.equal(audit.report.incomplete, true);
});

test("missing target is reported as a usage-level failure", () => {
  const audit = runAudit(["--runtime", path.join(os.tmpdir(), "pat-does-not-exist-xyz")]);
  assert.equal(audit.status, 2, `expected missing-target exit 2; stdout=${audit.stdout}`);
  assert.equal(audit.report.ok, false);
});
