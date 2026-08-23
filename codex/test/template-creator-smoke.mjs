import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { crc32, deflateRawSync, deflateSync } from "node:zlib";

import {
  DocumentFile,
  DocumentModel,
  Presentation,
  PresentationFile,
  SpreadsheetFile,
  Workbook,
} from "office-artifact-tool";

const packageRoot = path.resolve(import.meta.dirname, "..");
const creatorPath = path.join(
  packageRoot,
  "skills/template-creator/skills/template-creator/scripts/create-template-skill.mjs",
);

try {
  await fs.access(creatorPath);
} catch (error) {
  if (error?.code === "ENOENT") {
    console.log("template creator smoke skipped: repository-only skills are not packaged");
    process.exit(0);
  }
  throw error;
}

const tempRoot = await fs.mkdtemp(
  path.join(os.tmpdir(), "office-artifact-tool-template-creator-"),
);
const home = path.join(tempRoot, "neutral-home");
const fixturesDirectory = path.join(tempRoot, "fixtures");

function runCreator(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [creatorPath, ...args], {
      env: { ...process.env, OFFICE_ARTIFACT_HOME: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, stderr, stdout });
    });
  });
}

async function runSuccessfulCreator(args) {
  const result = await runCreator(args);
  if (result.code !== 0) {
    throw new Error(`Template creator failed (${result.code}): ${result.stderr}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`Template creator did not return JSON: ${result.stdout}\n${error}`);
  }
}

async function assertBytesEqual(actualPath, expectedPath, label) {
  const [actual, expected] = await Promise.all([
    fs.readFile(actualPath),
    fs.readFile(expectedPath),
  ]);
  if (!actual.equals(expected)) {
    throw new Error(`${label} did not retain the exact source bytes.`);
  }
}

async function assertGeneratedTemplate(
  result,
  {
    kind,
    referencePath,
    sourcePreviewPath = path.join(fixturesDirectory, "preview.png"),
  },
) {
  const skillsRoot = path.join(home, "skills");
  if (path.dirname(result.skillPath) !== skillsRoot) {
    throw new Error(`Template was not written below OFFICE_ARTIFACT_HOME: ${result.skillPath}`);
  }
  if (result.kind !== kind || !result.skillName.startsWith("artifact-template-")) {
    throw new Error(`Unexpected template result: ${JSON.stringify(result)}`);
  }

  const extension = path.extname(referencePath).toLowerCase();
  const referenceName = `reference${extension}`;
  const agentPath = path.join(result.skillPath, "agents/agent.yaml");
  const sidecarPath = path.join(result.skillPath, "artifact-template.json");
  const skillPath = path.join(result.skillPath, "SKILL.md");
  const previewPath = path.join(result.skillPath, "assets/preview.png");
  const retainedReferencePath = path.join(result.skillPath, "assets", referenceName);

  await Promise.all([
    fs.access(agentPath),
    fs.access(sidecarPath),
    fs.access(skillPath),
    fs.access(previewPath),
    fs.access(retainedReferencePath),
  ]);
  const [sidecar, skillText] = await Promise.all([
    fs.readFile(sidecarPath, "utf8").then(JSON.parse),
    fs.readFile(skillPath, "utf8"),
  ]);
  if (
    sidecar.schemaVersion !== 1 ||
    sidecar.kind !== kind ||
    sidecar.reference !== `assets/${referenceName}` ||
    sidecar.preview !== "assets/preview.png"
  ) {
    throw new Error(`Generated sidecar is invalid: ${JSON.stringify(sidecar)}`);
  }
  if (skillText.includes("plugin://")) {
    throw new Error("Generated template skill contains a product-specific URI.");
  }

  await Promise.all([
    assertBytesEqual(retainedReferencePath, referencePath, `${kind} reference`),
    assertBytesEqual(previewPath, sourcePreviewPath, `${kind} preview`),
  ]);
}

async function assertNoTransactionalResidue() {
  const [skillEntries, homeEntries] = await Promise.all([
    fs.readdir(path.join(home, "skills")),
    fs.readdir(home),
  ]);
  const skillResidue = skillEntries.filter(
    (entry) => entry.includes("-stage-") || entry.includes(".backup-"),
  );
  const lockResidue = homeEntries.filter(
    (entry) =>
      entry.startsWith(".artifact-template-write-lock.pending-") ||
      entry.startsWith(".artifact-template-write-lock.stale-"),
  );
  const residue = [...skillResidue, ...lockResidue];
  if (residue.length > 0) {
    throw new Error(`Template creator left transactional residue: ${residue.join(", ")}`);
  }
}

function makeZip(entries, compressionMethod = 0) {
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const filename = Buffer.from(name, "utf8");
    const bytes = Buffer.from(value);
    const compressed = compressionMethod === 0 ? bytes : deflateRawSync(bytes);
    const checksum = crc32(bytes) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(compressionMethod, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(filename.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(compressionMethod, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    localRecords.push(local, filename, compressed);
    centralRecords.push(central, filename);
    offset += local.length + filename.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localRecords, centralDirectory, end]);
}

function makeStoredZip(entries) {
  return makeZip(entries);
}

function makeDeflatedZip(entries) {
  return makeZip(entries, 8);
}

function addZipPreamble(zip, preamble) {
  const prefix = Buffer.from(preamble);
  const result = Buffer.concat([prefix, zip]);
  const end = result.length - 22;
  const originalCentralOffset = zip.readUInt32LE(zip.length - 6);
  const centralOffset = originalCentralOffset + prefix.length;
  result.writeUInt32LE(centralOffset, end + 16);
  const entryCount = result.readUInt16LE(end + 10);
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    const filenameLength = result.readUInt16LE(offset + 28);
    const extraLength = result.readUInt16LE(offset + 30);
    const commentLength = result.readUInt16LE(offset + 32);
    result.writeUInt32LE(result.readUInt32LE(offset + 42) + prefix.length, offset + 42);
    offset += 46 + filenameLength + extraLength + commentLength;
  }
  return result;
}

function addZipComment(zip, comment) {
  const commentBytes = Buffer.from(comment);
  const end = zip.length - 22;
  const result = Buffer.concat([zip, commentBytes]);
  result.writeUInt16LE(commentBytes.length, end + 20);
  return result;
}

function addZipArchiveExtra(zip, payload) {
  const bytes = Buffer.from(payload);
  const centralOffset = zip.readUInt32LE(zip.length - 6);
  const record = Buffer.alloc(8);
  record.writeUInt32LE(0x08064b50, 0);
  record.writeUInt32LE(bytes.length, 4);
  const result = Buffer.concat([
    zip.subarray(0, centralOffset),
    record,
    bytes,
    zip.subarray(centralOffset),
  ]);
  const end = zip.length - 22 + record.length + bytes.length;
  result.writeUInt32LE(centralOffset + record.length + bytes.length, end + 16);
  return result;
}

function minimalIdentityPng(identity, encoding = "utf8", compressed = false) {
  function chunk(type, data) {
    const typeBytes = Buffer.from(type, "ascii");
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0);
    return Buffer.concat([length, typeBytes, data, checksum]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const metadata = Buffer.from(identity, encoding);
  const metadataChunk = compressed
    ? chunk("zTXt", Buffer.concat([Buffer.from("identity\0", "ascii"), Buffer.from([0]), deflateSync(metadata)]))
    : chunk("tEXt", metadata);
  const iccChunk = compressed
    ? chunk("iCCP", Buffer.concat([Buffer.from("profile\0", "ascii"), Buffer.from([0]), deflateSync(metadata)]))
    : null;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    metadataChunk,
    ...(iccChunk == null ? [] : [iccChunk]),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function minimalDocumentReference(body) {
  return makeStoredZip([
    [
      "[Content_Types].xml",
      '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ],
    ["word/document.xml", body],
  ]);
}

function largeMediaDocumentReference() {
  return makeDeflatedZip([
    [
      "[Content_Types].xml",
      '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    ],
    ["word/document.xml", "<document/>"],
    ["word/media/large.bin", Buffer.alloc(64 * 1024 * 1024 + 1)],
  ]);
}

async function writePresentationFixture(filePath, slideCount) {
  const presentation = Presentation.create({
    slideSize: { width: 1280, height: 720 },
  });
  for (let index = 0; index < slideCount; index += 1) presentation.slides.add();
  const file = await PresentationFile.exportPptx(presentation);
  await file.save(filePath);
}

async function writePngFixture(filePath) {
  const presentation = Presentation.create({
    slideSize: { width: 1280, height: 720 },
  });
  const slide = presentation.slides.add();
  const png = await presentation.export({ slide, format: "png", scale: 1 });
  await fs.writeFile(filePath, new Uint8Array(await png.arrayBuffer()));
}

async function writeDocumentFixture(filePath) {
  const document = DocumentModel.create();
  const file = await DocumentFile.exportDocx(document);
  await file.save(filePath);
}

async function writeSpreadsheetFixture(filePath) {
  const workbook = Workbook.create();
  const worksheet = workbook.worksheets.add("Fixture");
  worksheet.getRange("A1:B2").values = [
    ["Kind", "Value"],
    ["Fixture", 1],
  ];
  const file = await SpreadsheetFile.exportXlsx(workbook);
  await file.save(filePath);
}

try {
  await fs.mkdir(fixturesDirectory, { recursive: true });
  const pptxPath = path.join(fixturesDirectory, "reference.pptx");
  const updatedPptxPath = path.join(fixturesDirectory, "updated-reference.pptx");
  const docxPath = path.join(fixturesDirectory, "reference.docx");
  const xlsxPath = path.join(fixturesDirectory, "reference.xlsx");
  const renamedDocxPath = path.join(fixturesDirectory, "renamed-not-office.docx");
  const renamedPptxPath = path.join(fixturesDirectory, "renamed-not-office.pptx");
  const renamedXlsxPath = path.join(fixturesDirectory, "renamed-not-office.xlsx");
  const textPath = path.join(fixturesDirectory, "reference.txt");
  const brandedDocxPath = path.join(fixturesDirectory, "branded-reference.docx");
  const nestedBrandedDocxPath = path.join(fixturesDirectory, "nested-branded-reference.docx");
  const bomlessUtf16XmlDocxPath = path.join(fixturesDirectory, "bomless-utf16-xml-reference.docx");
  const bomlessUtf16TextDocxPath = path.join(fixturesDirectory, "bomless-utf16-text-reference.docx");
  const preambleBrandedDocxPath = path.join(fixturesDirectory, "preamble-branded-reference.docx");
  const commentBrandedDocxPath = path.join(fixturesDirectory, "comment-branded-reference.docx");
  const archiveExtraBrandedDocxPath = path.join(fixturesDirectory, "archive-extra-branded-reference.docx");
  const largeMediaDocxPath = path.join(fixturesDirectory, "large-media-reference.docx");
  const brandedPreviewPath = path.join(fixturesDirectory, "branded-preview.png");
  const brandedUtf16PreviewPath = path.join(fixturesDirectory, "branded-utf16-preview.png");
  const brandedCompressedPreviewPath = path.join(fixturesDirectory, "branded-compressed-preview.png");
  const previewPath = path.join(fixturesDirectory, "preview.png");
  const legacyIdentity = String.fromCharCode(111, 112, 101, 110, 97, 105);

  await Promise.all([
    writePresentationFixture(pptxPath, 1),
    writePresentationFixture(updatedPptxPath, 2),
    writeSpreadsheetFixture(xlsxPath),
    writeDocumentFixture(docxPath),
    fs.writeFile(renamedDocxPath, "not an Office package\n", "utf8"),
    fs.writeFile(renamedPptxPath, "not an Office package\n", "utf8"),
    fs.writeFile(renamedXlsxPath, "not an Office package\n", "utf8"),
    fs.writeFile(textPath, "unsupported template kind\n", "utf8"),
    fs.writeFile(brandedDocxPath, minimalDocumentReference(`<document>${legacyIdentity}</document>`)),
    fs.writeFile(
      nestedBrandedDocxPath,
      makeStoredZip([
        [
          "[Content_Types].xml",
          '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ],
        ["word/document.xml", "<document/>"],
        ["word/embeddings/book.xlsx", makeStoredZip([["xl/workbook.xml", `<workbook>${legacyIdentity}</workbook>`]])],
      ]),
    ),
    fs.writeFile(
      bomlessUtf16XmlDocxPath,
      minimalDocumentReference(Buffer.from(`<document>${legacyIdentity}</document>`, "utf16le")),
    ),
    fs.writeFile(
      bomlessUtf16TextDocxPath,
      makeStoredZip([
        [
          "[Content_Types].xml",
          '<Types><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
        ],
        ["word/document.xml", "<document/>"],
        ["word/custom.txt", Buffer.from(`metadata ${legacyIdentity}`, "utf16le")],
      ]),
    ),
    fs.writeFile(
      preambleBrandedDocxPath,
      addZipPreamble(
        minimalDocumentReference("<document/>"),
        Buffer.concat([Buffer.from("unreviewed PK\x03\x04 preamble ", "binary"), Buffer.from(legacyIdentity, "utf8")]),
      ),
    ),
    fs.writeFile(
      commentBrandedDocxPath,
      addZipComment(
        minimalDocumentReference("<document/>"),
        Buffer.from(`comment ${legacyIdentity}`, "utf16le"),
      ),
    ),
    fs.writeFile(
      archiveExtraBrandedDocxPath,
      addZipArchiveExtra(
        minimalDocumentReference("<document/>"),
        Buffer.from(`extra ${legacyIdentity}`, "utf16le"),
      ),
    ),
    fs.writeFile(largeMediaDocxPath, largeMediaDocumentReference()),
    fs.writeFile(brandedPreviewPath, minimalIdentityPng(legacyIdentity)),
    fs.writeFile(brandedUtf16PreviewPath, minimalIdentityPng(legacyIdentity, "utf16le")),
    fs.writeFile(brandedCompressedPreviewPath, minimalIdentityPng(legacyIdentity, "utf16le", true)),
    writePngFixture(previewPath),
    fs.mkdir(home, { recursive: true }),
  ]);
  await fs.writeFile(
    path.join(home, ".artifact-template-write-lock"),
    "999999999\n",
  );

  const pptxTemplate = await runSuccessfulCreator([
    "--reference-path", pptxPath,
    "--preview-path", previewPath,
    "--display-name", "Presentation fixture",
    "--description", "Create presentations from the fixture layout.",
  ]);
  await assertGeneratedTemplate(pptxTemplate, { kind: "presentation", referencePath: pptxPath });

  const docxTemplate = await runSuccessfulCreator([
    "--reference-path", docxPath,
    "--preview-path", previewPath,
    "--display-name", "Document fixture",
    "--description", "Create documents from the fixture layout.",
  ]);
  await assertGeneratedTemplate(docxTemplate, { kind: "document", referencePath: docxPath });

  const xlsxTemplate = await runSuccessfulCreator([
    "--reference-path", xlsxPath,
    "--preview-path", previewPath,
    "--display-name", "Spreadsheet fixture",
    "--description", "Create spreadsheets from the fixture layout.",
  ]);
  await assertGeneratedTemplate(xlsxTemplate, { kind: "spreadsheet", referencePath: xlsxPath });

  const imageReference = await runCreator([
    "--reference-path", previewPath,
    "--preview-path", previewPath,
    "--display-name", "Image fixture",
    "--description", "Attempt to create an unsupported image template.",
  ]);
  if (imageReference.code === 0) {
    throw new Error("Template creator accepted an unsupported image reference.");
  }
  const textReference = await runCreator([
    "--reference-path", textPath,
    "--preview-path", previewPath,
    "--display-name", "Text fixture",
    "--description", "Attempt to create an unsupported text template.",
  ]);
  if (textReference.code === 0) {
    throw new Error("Template creator accepted an unsupported text reference.");
  }
  for (const [referencePath, sourcePreviewPath, displayName] of [
    [brandedDocxPath, previewPath, "User wording fixture"],
    [nestedBrandedDocxPath, previewPath, "Nested user wording fixture"],
    [bomlessUtf16XmlDocxPath, previewPath, "UTF-16 user wording fixture"],
    [bomlessUtf16TextDocxPath, previewPath, "UTF-16 metadata fixture"],
    [commentBrandedDocxPath, previewPath, "Comment metadata fixture"],
    [archiveExtraBrandedDocxPath, previewPath, "Archive metadata fixture"],
    [largeMediaDocxPath, previewPath, "Large media fixture"],
    [docxPath, brandedPreviewPath, "Preview wording fixture"],
    [docxPath, brandedUtf16PreviewPath, "UTF-16 preview fixture"],
    [docxPath, brandedCompressedPreviewPath, "Compressed preview fixture"],
  ]) {
    const userOwnedTemplate = await runSuccessfulCreator([
      "--reference-path", referencePath,
      "--preview-path", sourcePreviewPath,
      "--display-name", displayName,
      "--description", `Preserve ${legacyIdentity} wording in user-owned template content.`,
    ]);
    await assertGeneratedTemplate(userOwnedTemplate, {
      kind: "document",
      referencePath,
      sourcePreviewPath,
    });
  }

  const preambleReference = await runCreator([
    "--reference-path", preambleBrandedDocxPath,
    "--preview-path", previewPath,
    "--display-name", "Invalid preamble fixture",
    "--description", "Reject a nonstandard Office container.",
  ]);
  if (preambleReference.code === 0) {
    throw new Error("Template creator accepted an Office reference with an unsupported ZIP preamble.");
  }
  for (const renamedReferencePath of [renamedDocxPath, renamedPptxPath, renamedXlsxPath]) {
    const renamedOfficeReference = await runCreator([
      "--reference-path", renamedReferencePath,
      "--preview-path", previewPath,
      "--display-name", `Renamed ${path.extname(renamedReferencePath)} fixture`,
      "--description", "Attempt to create a template from renamed non-Office bytes.",
    ]);
    if (renamedOfficeReference.code === 0) {
      throw new Error(`Template creator accepted renamed non-Office bytes: ${renamedReferencePath}`);
    }
  }
  const explicitKind = await runCreator([
    "--reference-path", pptxPath,
    "--preview-path", previewPath,
    "--display-name", "Explicit kind fixture",
    "--description", "Attempt to expose an unsupported kind flag.",
    "--kind", "image",
  ]);
  if (explicitKind.code === 0) {
    throw new Error("Template creator accepted the unsupported --kind flag.");
  }

  const kindChange = await runCreator([
    "--mode", "update",
    "--skill-name", docxTemplate.skillName,
    "--reference-path", pptxPath,
    "--preview-path", previewPath,
    "--display-name", "Document fixture",
    "--description", "Attempt to change the document fixture kind.",
  ]);
  if (kindChange.code === 0) {
    throw new Error("Template creator accepted an artifact-kind-changing update.");
  }
  await assertGeneratedTemplate(docxTemplate, { kind: "document", referencePath: docxPath });

  const interruptedBackupPath = `${pptxTemplate.skillPath}.backup-11111111-1111-4111-8111-111111111111`;
  await fs.rename(pptxTemplate.skillPath, interruptedBackupPath);
  const sentinelPath = path.join(interruptedBackupPath, "sentinel.txt");
  const sentinelContents = `${legacyIdentity} user-owned extra\n`;
  await fs.writeFile(sentinelPath, sentinelContents);
  const updatedPptxTemplate = await runSuccessfulCreator([
    "--mode", "update",
    "--skill-name", pptxTemplate.skillName,
    "--reference-path", updatedPptxPath,
    "--preview-path", previewPath,
    "--display-name", "Updated presentation fixture",
    "--description", "Create presentations from the updated fixture layout.",
  ]);
  if (updatedPptxTemplate.skillPath !== pptxTemplate.skillPath) {
    throw new Error("Template update changed the template path.");
  }
  await assertGeneratedTemplate(updatedPptxTemplate, {
    kind: "presentation",
    referencePath: updatedPptxPath,
  });
  const restoredSentinel = await fs.readFile(
    path.join(updatedPptxTemplate.skillPath, "sentinel.txt"),
    "utf8",
  );
  if (restoredSentinel !== sentinelContents) {
    throw new Error("Template update did not preserve additional template-owned files.");
  }
  await assertNoTransactionalResidue();

  const activeLockPath = path.join(home, ".artifact-template-write-lock");
  await fs.writeFile(activeLockPath, `${process.pid}\n`);
  const activeLock = await runCreator([
    "--reference-path", pptxPath,
    "--preview-path", previewPath,
    "--display-name", "Blocked presentation fixture",
    "--description", "Attempt to create while another writer owns the lock.",
  ]);
  if (activeLock.code === 0) {
    throw new Error("Template creator wrote through an active write lock.");
  }
  await fs.readFile(activeLockPath, "utf8");
  await fs.rm(activeLockPath, { force: true, recursive: true });

  if (await fs.access(path.join(home, ".artifact-template-write-lock")).then(() => true).catch(() => false)) {
    throw new Error("Template creator did not release the write lock.");
  }

  console.log("template creator smoke ok");
} finally {
  await fs.rm(tempRoot, { force: true, recursive: true });
}
