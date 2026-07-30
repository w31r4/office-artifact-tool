#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

const TEMPLATE_PREFIX = "artifact-template-";
const WRITE_LOCK_NAME = ".artifact-template-write-lock";
const LOCK_OWNER_FILENAME = "owner-pid";
const BACKUP_NAME_PATTERN = /^(artifact-template-[a-z0-9]+(?:-[a-z0-9]+)*)\.backup-[0-9a-f-]+$/u;
const MAX_SKILL_NAME_LENGTH = 64;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const MAX_OOXML_CONTENT_TYPES_BYTES = 1024 * 1024;
const OOXML_PACKAGE_LAYOUTS = new Map([
  [
    ".docx",
    {
      mainContentType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
      mainPart: "word/document.xml",
    },
  ],
  [
    ".pptx",
    {
      mainContentType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
      mainPart: "ppt/presentation.xml",
    },
  ],
  [
    ".xlsx",
    {
      mainContentType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
      mainPart: "xl/workbook.xml",
    },
  ],
]);
const USAGE =
  "Usage: create-template-skill.mjs --reference-path <path> --preview-path <path> --display-name <name> --description <description> [--mode update --skill-name <name>]";
const artifactKinds = new Map([
  [
    ".docx",
    {
      kind: "document",
      workflow: "Documents",
      preservation:
        "Preserve page setup, sections, styles, lists, tables, headers, footers, and recurring page elements.",
    },
  ],
  [
    ".pptx",
    {
      kind: "presentation",
      workflow: "Presentations",
      preservation:
        "Preserve source slides, layouts, masters, typography, geometry, images, charts, tables, and recurring slide chrome.",
    },
  ],
  [
    ".xlsx",
    {
      kind: "spreadsheet",
      workflow: "Spreadsheets",
      preservation:
        "Preserve sheet structure, formulas, names, number formats, dimensions, tables, charts, validation, conditional formatting, and frozen panes.",
    },
  ],
]);

async function createTemplateSkill(
  rawRequest,
  officeArtifactHome = getDefaultOfficeArtifactHome(),
) {
  const request = await validateRequest(rawRequest);
  const artifact = artifactKinds.get(
    path.extname(request.referencePath).toLowerCase(),
  );
  const skillsRoot = path.join(officeArtifactHome, "skills");
  const releaseLock = await acquireWriteLock(
    path.join(officeArtifactHome, WRITE_LOCK_NAME),
  );
  try {
    await recoverInterruptedTemplateReplacements(skillsRoot);
    const identity =
      request.mode === "update"
        ? await getUpdateIdentity(skillsRoot, request, artifact.kind)
        : await getCreateIdentity(skillsRoot, request.displayName);
    const skillPath = path.join(skillsRoot, identity.skillName);
    const stagedSkill = await stageTemplateSkill({
      artifact,
      description: request.description,
      displayName: identity.displayName,
      parentDirectory: skillsRoot,
      previewBytes: request.previewBytes,
      referenceBytes: request.referenceBytes,
      referencePath: request.referencePath,
      skillName: identity.skillName,
      sourceSkillPath: request.mode === "update" ? skillPath : null,
    });
    try {
      if (request.mode === "update") {
        await replaceTemplateSkill(stagedSkill, skillPath);
      } else {
        await fs.rename(stagedSkill, skillPath);
      }
    } catch (error) {
      await fs.rm(stagedSkill, { force: true, recursive: true });
      throw error;
    }
    return {
      displayName: identity.displayName,
      kind: artifact.kind,
      skillName: identity.skillName,
      skillPath,
    };
  } finally {
    await releaseLock();
  }
}

async function validateRequest(rawRequest) {
  const mode = rawRequest.mode ?? "create";
  if (mode !== "create" && mode !== "update") {
    throw new Error("--mode must be 'create' or 'update'.");
  }
  const displayName = getRequiredString(
    rawRequest,
    "displayName",
    "--display-name",
  );
  const description = getRequiredString(
    rawRequest,
    "description",
    "--description",
  );
  assertSingleLine(displayName, "--display-name", 64);
  assertSingleLine(description, "--description", 600);
  const referencePath = path.resolve(
    getRequiredString(rawRequest, "referencePath", "--reference-path"),
  );
  const previewPath = path.resolve(
    getRequiredString(rawRequest, "previewPath", "--preview-path"),
  );
  const extension = path.extname(referencePath).toLowerCase();
  if (!artifactKinds.has(extension)) {
    throw new Error("--reference-path must end in .docx, .pptx, or .xlsx.");
  }
  await Promise.all([
    assertRegularFile(referencePath, "--reference-path"),
    assertRegularFile(previewPath, "--preview-path"),
  ]);
  const [referenceBytes, previewBytes] = await Promise.all([
    fs.readFile(referencePath),
    fs.readFile(previewPath),
  ]);
  if (!hasValidOoxmlPackage(referenceBytes, extension)) {
    throw new Error(
      "--reference-path must contain a structurally valid Office Open XML package.",
    );
  }
  if (path.extname(previewPath).toLowerCase() !== ".png") {
    throw new Error("--preview-path must end in .png.");
  }
  if (!hasValidPngStructure(previewBytes)) {
    throw new Error("--preview-path must contain a valid PNG.");
  }

  const skillName = getOptionalString(
    rawRequest,
    "skillName",
    "--skill-name",
  );
  if (mode === "update") {
    if (skillName == null) {
      throw new Error("--skill-name is required for an explicit update.");
    }
    assertSkillName(skillName);
  } else if (skillName != null) {
    throw new Error(
      "--skill-name is only valid when --mode is 'update'.",
    );
  }

  return {
    description,
    displayName,
    mode,
    previewBytes,
    previewPath,
    referenceBytes,
    referencePath,
    skillName,
  };
}

function getDefaultOfficeArtifactHome() {
  const homeDir = path.resolve(
    process.env.HOME ?? process.env.USERPROFILE ?? os.homedir(),
  );
  return path.resolve(
    process.env.OFFICE_ARTIFACT_HOME ?? path.join(homeDir, ".office-artifact-tool"),
  );
}

async function recoverInterruptedTemplateReplacements(skillsRoot) {
  await fs.mkdir(skillsRoot, { recursive: true });
  const backupsBySkillName = new Map();
  const entries = await fs.readdir(skillsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = BACKUP_NAME_PATTERN.exec(entry.name);
    if (match == null) continue;
    const skillName = match[1];
    const backups = backupsBySkillName.get(skillName) ?? [];
    backups.push(path.join(skillsRoot, entry.name));
    backupsBySkillName.set(skillName, backups);
  }

  for (const [skillName, backups] of backupsBySkillName) {
    const skillPath = path.join(skillsRoot, skillName);
    if (await pathExists(skillPath)) {
      for (const backupPath of backups) {
        await fs.rm(backupPath, { force: true, recursive: true });
      }
      continue;
    }
    if (backups.length !== 1) {
      throw new Error(
        `Cannot recover ${skillName}: found ${backups.length} interrupted-update backups.`,
      );
    }
    await fs.rename(backups[0], skillPath);
  }
}

async function getCreateIdentity(skillsRoot, displayName) {
  const slug = getSlug(displayName);
  for (let index = 1; ; index += 1) {
    const suffix = index === 1 ? "" : `-${index}`;
    const baseLength = MAX_SKILL_NAME_LENGTH - suffix.length;
    const skillName =
      `${TEMPLATE_PREFIX}${slug}`.slice(0, baseLength).replace(/-+$/u, "") +
      suffix;
    if (!(await pathExists(path.join(skillsRoot, skillName)))) {
      return {
        displayName: index === 1 ? displayName : `${displayName} ${index}`,
        skillName,
      };
    }
  }
}

async function getUpdateIdentity(skillsRoot, request, kind) {
  const skillPath = path.join(skillsRoot, request.skillName);
  const sidecarPath = path.join(skillPath, "artifact-template.json");
  const sidecar = JSON.parse(await fs.readFile(sidecarPath, "utf8"));
  if (sidecar.schemaVersion !== 1 || sidecar.kind !== kind) {
    throw new Error(
      `${request.skillName} is not a version 1 ${kind} artifact template.`,
    );
  }
  return { displayName: request.displayName, skillName: request.skillName };
}

async function stageTemplateSkill({
  artifact,
  description,
  displayName,
  parentDirectory,
  previewBytes,
  referenceBytes,
  referencePath,
  skillName,
  sourceSkillPath,
}) {
  await fs.mkdir(parentDirectory, { recursive: true });
  const stagedSkill = await fs.mkdtemp(
    path.join(parentDirectory, `.${skillName}-stage-`),
  );
  const referenceFilename = `reference${path.extname(referencePath).toLowerCase()}`;
  try {
    if (sourceSkillPath != null) {
      await fs.cp(sourceSkillPath, stagedSkill, { recursive: true });
    }
    await Promise.all([
      fs.mkdir(path.join(stagedSkill, "agents"), { recursive: true }),
      fs.mkdir(path.join(stagedSkill, "assets"), { recursive: true }),
    ]);
    await Promise.all([
      fs.writeFile(
        path.join(stagedSkill, "SKILL.md"),
        getTemplateSkillMarkdown({
          artifact,
          description,
          displayName,
          skillName,
        }),
      ),
      fs.writeFile(
        path.join(stagedSkill, "agents", "agent.yaml"),
        getTemplateAgentYaml({ artifact, displayName, skillName }),
      ),
      fs.writeFile(
        path.join(stagedSkill, "artifact-template.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            kind: artifact.kind,
            reference: `assets/${referenceFilename}`,
            preview: "assets/preview.png",
          },
          null,
          2,
        )}\n`,
      ),
      fs.writeFile(
        path.join(stagedSkill, "assets", referenceFilename),
        referenceBytes,
      ),
      fs.writeFile(
        path.join(stagedSkill, "assets", "preview.png"),
        previewBytes,
      ),
    ]);
    return stagedSkill;
  } catch (error) {
    await fs.rm(stagedSkill, { force: true, recursive: true });
    throw error;
  }
}

function getTemplateSkillMarkdown({
  artifact,
  description,
  displayName,
  skillName,
}) {
  const triggerDescription = `Create a ${artifact.kind} using the ${displayName} template and its retained reference file. Use when the user selects this template, names ${displayName}, or explicitly invokes ${skillName}. ${description}`;
  return `---
name: ${skillName}
description: ${JSON.stringify(triggerDescription)}
---

# ${displayName}

Create a new ${artifact.kind} from this template. Keep the reference file unchanged.

## Workflow

1. Read \`artifact-template.json\` and resolve its paths relative to this skill directory.
2. Use the matching ${artifact.workflow} workflow with the retained reference file.
3. Treat the user's prompt and available sources as the content input. Do not invent facts merely to fill a template slot.
4. Clone or import the reference instead of replacing its visual system with generic defaults.
5. Render and verify the finished ${artifact.kind}, then return the final artifact.

## Fidelity

${artifact.preservation}

User instructions control requested content and explicit deviations. The retained reference controls layout and formatting where the user has not requested a change.
`;
}

function getTemplateAgentYaml({ artifact, displayName, skillName }) {
  const candidate = `Create ${artifact.kind}s with the ${displayName} template`;
  const shortDescription =
    candidate.length <= 64
      ? candidate
      : `Create a ${artifact.kind} from this saved template`;
  return `interface:
  display_name: ${JSON.stringify(displayName)}
  short_description: ${JSON.stringify(shortDescription)}
  icon_large: "./assets/preview.png"
  default_prompt: ${JSON.stringify(`Use the ${skillName} skill to create a new ${artifact.kind} with this template.`)}
`;
}

async function replaceTemplateSkill(stagedPath, finalPath) {
  const backupPath = `${finalPath}.backup-${randomUUID()}`;
  await fs.rename(finalPath, backupPath);
  try {
    await fs.rename(stagedPath, finalPath);
  } catch (error) {
    try {
      await fs.rename(backupPath, finalPath);
    } catch (rollbackError) {
      throw new AggregateError(
        [error, rollbackError],
        "Template update failed and rollback was incomplete.",
      );
    }
    throw error;
  }
  await fs.rm(backupPath, { force: true, recursive: true });
}

async function acquireWriteLock(lockPath) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  let canRecover = true;
  while (true) {
    const candidatePath = `${lockPath}.pending-${randomUUID()}`;
    let lockError;
    try {
      await fs.writeFile(candidatePath, `${process.pid}\n`, { flag: "wx" });
      await fs.link(candidatePath, lockPath);
      return () => fs.rm(lockPath, { force: true, recursive: true });
    } catch (error) {
      lockError = error;
    } finally {
      await fs.rm(candidatePath, { force: true });
    }

    if (lockError?.code !== "EEXIST") {
      throw lockError;
    }
    if (
      canRecover &&
      (await isWriteLockStale(lockPath)) &&
      (await recoverStaleWriteLock(lockPath))
    ) {
      canRecover = false;
      continue;
    }
    throw new Error(
      `Another artifact template write is already in progress at ${lockPath}.`,
    );
  }
}

async function recoverStaleWriteLock(lockPath) {
  const recoveryPath = `${lockPath}.stale-${randomUUID()}`;
  try {
    await fs.rename(lockPath, recoveryPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }

  let removed = false;
  try {
    if (!(await isWriteLockStale(recoveryPath))) {
      await fs.rename(recoveryPath, lockPath);
      return false;
    }
    await fs.rm(recoveryPath, { force: true, recursive: true });
    removed = true;
    return true;
  } catch (error) {
    if (!removed) {
      try {
        await fs.rename(recoveryPath, lockPath);
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          "Template write-lock recovery failed and could not restore the lock.",
        );
      }
    }
    throw error;
  }
}

async function isWriteLockStale(lockPath) {
  const stat = await fs.lstat(lockPath).catch((error) => {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  });
  if (stat == null) {
    return false;
  }
  const ownerPath = stat.isDirectory()
    ? path.join(lockPath, LOCK_OWNER_FILENAME)
    : lockPath;
  const owner = await fs.readFile(ownerPath, "utf8").catch((error) => {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return null;
    }
    throw error;
  });
  const ownerPid = Number(owner);
  if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
    try {
      process.kill(ownerPid, 0);
      return false;
    } catch (error) {
      if (error?.code === "ESRCH") {
        return true;
      }
      if (error?.code === "EPERM") {
        return false;
      }
      throw error;
    }
  }
  return false;
}

function getSlug(displayName) {
  const slug = displayName
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  if (slug.length === 0) {
    throw new Error(
      "--display-name must contain at least one ASCII letter or number.",
    );
  }
  return slug;
}

function assertSkillName(skillName) {
  if (
    skillName.length > MAX_SKILL_NAME_LENGTH ||
    !/^artifact-template-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(skillName)
  ) {
    throw new Error(
      "--skill-name must be a valid artifact-template skill name.",
    );
  }
}

function assertSingleLine(value, label, maxLength) {
  if (/[<>]/u.test(value)) {
    throw new Error(`${label} must not contain angle brackets.`);
  }
  if (value.length > maxLength || /[\0\r\n]/u.test(value)) {
    throw new Error(
      `${label} must be one line of at most ${maxLength} characters.`,
    );
  }
}

function readPngChunks(bytes) {
  if (
    bytes.length < PNG_SIGNATURE.length ||
    !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
  ) {
    return null;
  }
  const chunks = [];
  let offset = PNG_SIGNATURE.length;
  let firstChunk = true;
  while (offset + 12 <= bytes.length) {
    const dataLength = bytes.readUInt32BE(offset);
    const dataStart = offset + 8;
    const crcOffset = dataStart + dataLength;
    const nextOffset = crcOffset + 4;
    if (nextOffset > bytes.length) return null;
    const type = bytes.toString("ascii", offset + 4, dataStart);
    if (firstChunk && (type !== "IHDR" || dataLength !== 13)) return null;
    if (
      (crc32(bytes.subarray(offset + 4, crcOffset)) >>> 0) !==
      bytes.readUInt32BE(crcOffset)
    ) {
      return null;
    }
    const body = bytes.subarray(dataStart, crcOffset);
    chunks.push({ body, type });
    if (type === "IEND") {
      return dataLength === 0 && nextOffset === bytes.length ? chunks : null;
    }
    firstChunk = false;
    offset = nextOffset;
  }
  return null;
}

function hasValidPngStructure(bytes) {
  return readPngChunks(bytes) != null;
}

function hasValidOoxmlPackage(bytes, extension) {
  const layout = OOXML_PACKAGE_LAYOUTS.get(extension);
  if (layout == null) return false;

  const entries = readZipCentralDirectory(bytes);
  if (entries == null || entries.preamble.length > 0) return false;
  const contentTypes = entries.get("[Content_Types].xml");
  const mainPart = entries.get(layout.mainPart);
  if (
    contentTypes == null ||
    mainPart == null ||
    !hasValidZipEntry(bytes, mainPart)
  ) {
    return false;
  }

  const contentTypesBytes = readZipEntry(bytes, contentTypes);
  return (
    contentTypesBytes != null &&
    hasRequiredOoxmlContentType(contentTypesBytes.toString("utf8"), layout)
  );
}

function readZipCentralDirectory(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 22) return null;
  const endOffset = findZipEndOfCentralDirectory(bytes);
  if (endOffset < 0) return null;

  const diskNumber = bytes.readUInt16LE(endOffset + 4);
  const centralDirectoryDisk = bytes.readUInt16LE(endOffset + 6);
  const entriesOnDisk = bytes.readUInt16LE(endOffset + 8);
  const entryCount = bytes.readUInt16LE(endOffset + 10);
  const centralDirectorySize = bytes.readUInt32LE(endOffset + 12);
  const recordedCentralDirectoryOffset = bytes.readUInt32LE(endOffset + 16);
  if (
    diskNumber !== 0 ||
    centralDirectoryDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount === 0 ||
    entriesOnDisk === 0xffff ||
    entryCount === 0xffff ||
    centralDirectorySize === 0xffffffff ||
    recordedCentralDirectoryOffset === 0xffffffff
  ) {
    return null;
  }

  // A ZIP with a leading executable/preamble may encode offsets either from the
  // first ZIP member or from byte zero. Derive the physical central directory
  // location from EOCD and retain the leading bytes for a strict caller gate.
  const archiveOffset = endOffset - centralDirectorySize - recordedCentralDirectoryOffset;
  const centralDirectoryOffset = recordedCentralDirectoryOffset + archiveOffset;
  const centralDirectoryEnd = centralDirectoryOffset + centralDirectorySize;
  if (
    !Number.isSafeInteger(archiveOffset) ||
    !Number.isSafeInteger(centralDirectoryOffset) ||
    !Number.isSafeInteger(centralDirectoryEnd) ||
    archiveOffset < 0 ||
    centralDirectoryOffset < 0 ||
    centralDirectoryOffset > endOffset ||
    centralDirectoryEnd !== endOffset
  ) {
    return null;
  }

  const entries = new Map();
  let offset = centralDirectoryOffset;
  let firstLocalHeaderOffset = Infinity;
  for (let index = 0; index < entryCount; index += 1) {
    if (
      offset + 46 > centralDirectoryEnd ||
      bytes.readUInt32LE(offset) !== ZIP_CENTRAL_DIRECTORY_SIGNATURE
    ) {
      return null;
    }
    const flags = bytes.readUInt16LE(offset + 8);
    const compressionMethod = bytes.readUInt16LE(offset + 10);
    const checksum = bytes.readUInt32LE(offset + 16);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const filenameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const recordedLocalHeaderOffset = bytes.readUInt32LE(offset + 42);
    const localHeaderOffset = recordedLocalHeaderOffset + archiveOffset;
    const filenameStart = offset + 46;
    const recordEnd = filenameStart + filenameLength + extraLength + commentLength;
    if (
      !Number.isSafeInteger(recordEnd) ||
      !Number.isSafeInteger(localHeaderOffset) ||
      recordEnd > centralDirectoryEnd ||
      localHeaderOffset < 0 ||
      localHeaderOffset >= centralDirectoryOffset
    ) {
      return null;
    }
    const name = bytes.toString("utf8", filenameStart, filenameStart + filenameLength);
    if (name.length === 0 || entries.has(name)) return null;
    entries.set(name, {
      checksum,
      compressedSize,
      compressionMethod,
      flags,
      localHeaderOffset,
      name,
      uncompressedSize,
    });
    firstLocalHeaderOffset = Math.min(firstLocalHeaderOffset, localHeaderOffset);
    offset = recordEnd;
  }
  if (!Number.isSafeInteger(firstLocalHeaderOffset)) return null;
  Object.defineProperty(entries, "preamble", {
    configurable: false,
    enumerable: false,
    value: bytes.subarray(0, firstLocalHeaderOffset),
    writable: false,
  });
  return entries;
}

function findZipEndOfCentralDirectory(bytes) {
  const minOffset = Math.max(0, bytes.length - 0xffff - 22);
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE) {
      continue;
    }
    const commentLength = bytes.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === bytes.length) return offset;
  }
  return -1;
}

function hasValidZipEntry(bytes, entry) {
  if (
    entry == null ||
    (entry.flags & 0x0001) !== 0 ||
    ![0, 8].includes(entry.compressionMethod)
  ) {
    return false;
  }
  const localHeaderOffset = entry.localHeaderOffset;
  if (
    localHeaderOffset + 30 > bytes.length ||
    bytes.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_HEADER_SIGNATURE ||
    bytes.readUInt16LE(localHeaderOffset + 8) !== entry.compressionMethod
  ) {
    return false;
  }
  const localFilenameLength = bytes.readUInt16LE(localHeaderOffset + 26);
  const localExtraLength = bytes.readUInt16LE(localHeaderOffset + 28);
  const localFilenameStart = localHeaderOffset + 30;
  const dataStart = localFilenameStart + localFilenameLength + localExtraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (!Number.isSafeInteger(dataEnd) || dataEnd > bytes.length) return false;
  return (
    bytes.toString(
      "utf8",
      localFilenameStart,
      localFilenameStart + localFilenameLength,
    ) === entry.name
  );
}

function readZipEntry(bytes, entry, maxOutputBytes = MAX_OOXML_CONTENT_TYPES_BYTES) {
  if (
    !hasValidZipEntry(bytes, entry) ||
    entry.compressedSize > maxOutputBytes ||
    entry.uncompressedSize > maxOutputBytes
  ) {
    return null;
  }
  const localFilenameLength = bytes.readUInt16LE(entry.localHeaderOffset + 26);
  const localExtraLength = bytes.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + localFilenameLength + localExtraLength;
  const compressed = bytes.subarray(dataStart, dataStart + entry.compressedSize);
  let uncompressed;
  try {
    uncompressed =
      entry.compressionMethod === 0
        ? compressed
        : inflateRawSync(compressed, {
            maxOutputLength: maxOutputBytes,
          });
  } catch {
    return null;
  }
  if (
    uncompressed.length !== entry.uncompressedSize ||
    (crc32(uncompressed) >>> 0) !== entry.checksum
  ) {
    return null;
  }
  return uncompressed;
}

function hasRequiredOoxmlContentType(contentTypesXml, layout) {
  if (!/<Types\b/iu.test(contentTypesXml)) return false;
  const hasMainOverride = (contentTypesXml.match(/<Override\b[^>]*>/giu) ?? []).some(
    (tag) =>
      hasXmlAttribute(tag, "PartName", `/${layout.mainPart}`) &&
      hasXmlAttribute(tag, "ContentType", layout.mainContentType),
  );
  if (hasMainOverride) return true;
  return (contentTypesXml.match(/<Default\b[^>]*>/giu) ?? []).some(
    (tag) =>
      hasXmlAttribute(tag, "Extension", "xml") &&
      hasXmlAttribute(tag, "ContentType", layout.mainContentType),
  );
}

function hasXmlAttribute(tag, name, expectedValue) {
  const escapedValue = expectedValue.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(
    `\\b${name}\\s*=\\s*(["'])${escapedValue}\\1`,
    "iu",
  ).test(tag);
}

async function assertRegularFile(filePath, label) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) {
    throw new Error(`${label} must point to a file.`);
  }
}

function getRequiredString(value, key, label) {
  const entry = value[key];
  if (typeof entry !== "string" || entry.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return entry.trim();
}

function getOptionalString(value, key, label) {
  const entry = value[key];
  if (entry == null) {
    return null;
  }
  if (typeof entry !== "string" || entry.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string when provided.`);
  }
  return entry.trim();
}

async function pathExists(filePath) {
  return fs
    .access(filePath)
    .then(() => true)
    .catch((error) => {
      if (error?.code === "ENOENT") {
        return false;
      }
      throw error;
    });
}

const requestFlagToKey = new Map([
  ["--mode", "mode"],
  ["--skill-name", "skillName"],
  ["--reference-path", "referencePath"],
  ["--preview-path", "previewPath"],
  ["--display-name", "displayName"],
  ["--description", "description"],
]);

function getRequestFromArguments(args) {
  if (args.length === 0 || args.length % 2 !== 0) {
    throw new Error(USAGE);
  }

  const request = {};
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const key = requestFlagToKey.get(flag);
    if (key == null || Object.hasOwn(request, key)) {
      throw new Error(USAGE);
    }
    request[key] = args[index + 1];
  }
  return request;
}

async function main() {
  const request = getRequestFromArguments(process.argv.slice(2));
  const result = await createTemplateSkill(request);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (
  process.argv[1] != null &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
