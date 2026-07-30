#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync, inflateSync } from "node:zlib";

const TEMPLATE_PREFIX = "artifact-template-";
const WRITE_LOCK_NAME = ".artifact-template-write-lock";
const LOCK_OWNER_FILENAME = "owner-pid";
const BACKUP_NAME_PATTERN = /^(artifact-template-[a-z0-9]+(?:-[a-z0-9]+)*)\.backup-[0-9a-f-]+$/u;
const MAX_SKILL_NAME_LENGTH = 64;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const ZIP_END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const ZIP_LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP_ARCHIVE_EXTRA_DATA_SIGNATURE_BYTES = Buffer.from([0x50, 0x4b, 0x06, 0x08]);
const MAX_OOXML_CONTENT_TYPES_BYTES = 1024 * 1024;
const MAX_IDENTITY_SCAN_MEMBER_BYTES = 64 * 1024 * 1024;
const MAX_IDENTITY_SCAN_DEPTH = 8;
const IDENTITY_TEXT_EXTENSIONS = new Set([".json", ".js", ".md", ".mjs", ".rels", ".txt", ".xml", ".yaml", ".yml"]);
const LEGACY_IDENTITY_TOKENS = Object.freeze([
  [111, 112, 101, 110, 97, 105],
  [99, 111, 100, 101, 120],
  [99, 104, 97, 116, 103, 112, 116],
  [64, 111, 97, 105],
  [111, 97, 105, 95],
  [111, 97, 105, 112, 114, 111, 116, 111],
].map((codePoints) => String.fromCharCode(...codePoints)));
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

function isAsciiAlphanumeric(char) {
  return char != null && /[A-Za-z0-9]/u.test(char);
}

function containsLegacyIdentityText(value) {
  const text = String(value).toLowerCase();
  for (const token of LEGACY_IDENTITY_TOKENS) {
    const normalizedToken = token.toLowerCase();
    let offset = text.indexOf(normalizedToken);
    while (offset >= 0) {
      const before = text[offset - 1];
      const after = text[offset + normalizedToken.length];
      const startsWithSymbol = normalizedToken.startsWith("@");
      const trailingUnderscore = normalizedToken.endsWith("_");
      const validBefore = startsWithSymbol || !isAsciiAlphanumeric(before);
      const validAfter = trailingUnderscore || !isAsciiAlphanumeric(after);
      if (validBefore && validAfter) return true;
      offset = text.indexOf(normalizedToken, offset + normalizedToken.length);
    }
  }
  return false;
}

function assertIdentityFreeText(value, label) {
  if (containsLegacyIdentityText(value)) {
    throw new Error(`${label} contains a prohibited source identity.`);
  }
}

function swapUtf16ByteOrder(bytes) {
  const length = bytes.length - (bytes.length % 2);
  const result = Buffer.allocUnsafe(length);
  for (let index = 0; index < length; index += 2) {
    result[index] = bytes[index + 1];
    result[index + 1] = bytes[index];
  }
  return result;
}

function containsLegacyIdentityBytes(bytes) {
  if (containsLegacyIdentityText(bytes.toString("latin1"))) return true;
  for (const offset of [0, 1]) {
    const available = bytes.length - offset;
    const length = available - (available % 2);
    if (length === 0) continue;
    const candidate = bytes.subarray(offset, offset + length);
    if (containsLegacyIdentityText(candidate.toString("utf16le"))) return true;
    if (containsLegacyIdentityText(swapUtf16ByteOrder(candidate).toString("utf16le"))) return true;
  }
  return false;
}

function assertIdentityFreeBinary(bytes, label) {
  if (containsLegacyIdentityBytes(bytes)) {
    throw new Error(`${label} contains a prohibited source identity.`);
  }
}

function inferredUtf16Encoding(bytes) {
  if (bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))) return "le";
  if (bytes.subarray(0, 2).equals(Buffer.from([0xfe, 0xff]))) return "be";
  const sample = bytes.subarray(0, Math.min(bytes.length, 256));
  if (sample.length < 8) return null;
  let evenNuls = 0;
  let oddNuls = 0;
  for (let index = 0; index < sample.length; index += 1) {
    if (sample[index] !== 0) continue;
    if (index % 2 === 0) evenNuls += 1;
    else oddNuls += 1;
  }
  const evenCount = Math.max(1, Math.ceil(sample.length / 2));
  const oddCount = Math.max(1, Math.floor(sample.length / 2));
  if (oddNuls / oddCount >= 0.4 && evenNuls / evenCount <= 0.1) return "le";
  if (evenNuls / evenCount >= 0.4 && oddNuls / oddCount <= 0.1) return "be";
  return null;
}

function decodeTextForIdentityScan(bytes, label) {
  const encoding = inferredUtf16Encoding(bytes);
  if (encoding === "le") {
    const offset = bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe])) ? 2 : 0;
    const body = bytes.subarray(offset);
    if (body.length % 2 !== 0) throw new Error(`${label} has malformed UTF-16 text.`);
    return body.toString("utf16le");
  }
  if (encoding === "be") {
    const offset = bytes.subarray(0, 2).equals(Buffer.from([0xfe, 0xff])) ? 2 : 0;
    const body = Buffer.from(bytes.subarray(offset));
    if (body.length % 2 !== 0) throw new Error(`${label} has malformed UTF-16 text.`);
    for (let index = 0; index < body.length; index += 2) {
      [body[index], body[index + 1]] = [body[index + 1], body[index]];
    }
    return body.toString("utf16le");
  }
  return bytes.toString("utf8");
}

function assertIdentityFreeBytes(bytes, label, depth = 0) {
  if (depth > MAX_IDENTITY_SCAN_DEPTH) {
    throw new Error(`${label} exceeds the nested archive inspection limit.`);
  }
  const entries = readZipCentralDirectory(bytes);
  if (entries != null) {
    if (entries.preamble.length > 0) {
      assertIdentityFreeBinary(entries.preamble, `${label} ZIP preamble`);
      throw new Error(`${label} contains an unsupported ZIP preamble.`);
    }
    assertIdentityFreeBinary(entries.comment, `${label} archive comment`);
    const archiveExtra = readZipArchiveExtra(bytes, entries);
    assertIdentityFreeBinary(archiveExtra.bytes, `${label} archive extra data`);
    for (const entry of entries.values()) {
      assertIdentityFreeText(entry.name, `${label} archive member name`);
      assertIdentityFreeBinary(entry.extra, `${label}!${entry.name} central extra`);
      assertIdentityFreeBinary(entry.comment, `${label}!${entry.name} member comment`);
      const localExtra = readZipLocalExtra(bytes, entry);
      if (localExtra == null) {
        throw new Error(`${label} contains an unreadable local ZIP extra field: ${entry.name}.`);
      }
      assertIdentityFreeBinary(localExtra, `${label}!${entry.name} local extra`);
      const member = readZipEntry(bytes, entry, MAX_IDENTITY_SCAN_MEMBER_BYTES);
      if (member == null) {
        throw new Error(`${label} contains an unreadable archive member: ${entry.name}.`);
      }
      assertIdentityFreeBytes(member, `${label}!${entry.name}`, depth + 1);
    }
    return;
  }
  if (bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    const chunks = readPngChunks(bytes);
    if (chunks == null) throw new Error(`${label} is not a valid PNG.`);
    for (const { body, type } of chunks) {
      assertIdentityFreeText(type, `${label} PNG chunk type`);
      assertIdentityFreeBinary(body, `${label} PNG metadata or payload`);
      for (const payload of pngTextPayloads(type, body, `${label} PNG ${type}`)) {
        assertIdentityFreeBinary(payload, `${label} PNG decompressed metadata`);
      }
    }
    return;
  }
  const memberName = label.slice(label.lastIndexOf("!") + 1);
  const suffix = path.extname(memberName).toLowerCase();
  if (IDENTITY_TEXT_EXTENSIONS.has(suffix)) {
    assertIdentityFreeBinary(bytes, label);
    assertIdentityFreeText(decodeTextForIdentityScan(bytes, label), label);
    return;
  }
  assertIdentityFreeBinary(bytes, label);
}

function assertIdentityFreeInputs(referenceBytes, previewBytes) {
  assertIdentityFreeBytes(referenceBytes, "--reference-path");
  assertIdentityFreeBytes(previewBytes, "--preview-path");
}

async function assertIdentityFreeDirectory(root) {
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const entries = await fs.readdir(queue[index], { withFileTypes: true });
    for (const entry of entries) {
      const filePath = path.join(queue[index], entry.name);
      assertIdentityFreeText(entry.name, `${root} inherited path`);
      if (entry.isDirectory()) {
        queue.push(filePath);
      } else if (entry.isFile()) {
        assertIdentityFreeBytes(await fs.readFile(filePath), filePath);
      }
    }
  }
}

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
  assertIdentityFreeText(displayName, "--display-name");
  assertIdentityFreeText(description, "--description");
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
  assertIdentityFreeInputs(referenceBytes, previewBytes);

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
      await assertIdentityFreeDirectory(sourceSkillPath);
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

function pngTextPayloads(type, body, label) {
  if (type === "zTXt") {
    const separator = body.indexOf(0);
    if (separator < 0 || separator + 1 >= body.length || body[separator + 1] !== 0) {
      throw new Error(`${label} has malformed compressed PNG metadata.`);
    }
    try {
      return [body.subarray(0, separator), inflateSync(body.subarray(separator + 2), {
        maxOutputLength: MAX_IDENTITY_SCAN_MEMBER_BYTES,
      })];
    } catch {
      throw new Error(`${label} has invalid compressed PNG metadata.`);
    }
  }
  if (type === "iCCP") {
    const separator = body.indexOf(0);
    if (separator < 0 || separator + 1 >= body.length || body[separator + 1] !== 0) {
      throw new Error(`${label} has malformed ICC PNG metadata.`);
    }
    try {
      return [body.subarray(0, separator), inflateSync(body.subarray(separator + 2), {
        maxOutputLength: MAX_IDENTITY_SCAN_MEMBER_BYTES,
      })];
    } catch {
      throw new Error(`${label} has invalid compressed ICC PNG metadata.`);
    }
  }
  if (type !== "iTXt") return [];
  const keywordEnd = body.indexOf(0);
  if (keywordEnd < 0 || keywordEnd + 2 >= body.length) {
    throw new Error(`${label} has malformed international PNG metadata.`);
  }
  const compressionFlag = body[keywordEnd + 1];
  const compressionMethod = body[keywordEnd + 2];
  let cursor = keywordEnd + 3;
  const languageEnd = body.indexOf(0, cursor);
  if (languageEnd < 0) throw new Error(`${label} has malformed international PNG metadata.`);
  const language = body.subarray(cursor, languageEnd);
  cursor = languageEnd + 1;
  const translatedEnd = body.indexOf(0, cursor);
  if (translatedEnd < 0 || ![0, 1].includes(compressionFlag) || compressionMethod !== 0) {
    throw new Error(`${label} has malformed international PNG metadata.`);
  }
  const translated = body.subarray(cursor, translatedEnd);
  let text = body.subarray(translatedEnd + 1);
  if (compressionFlag === 1) {
    try {
      text = inflateSync(text, { maxOutputLength: MAX_IDENTITY_SCAN_MEMBER_BYTES });
    } catch {
      throw new Error(`${label} has invalid compressed PNG metadata.`);
    }
  }
  return [body.subarray(0, keywordEnd), language, translated, text];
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
  const archiveComment = bytes.subarray(endOffset + 22);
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
    const extraStart = filenameStart + filenameLength;
    const commentStart = extraStart + extraLength;
    const recordEnd = commentStart + commentLength;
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
      comment: bytes.subarray(commentStart, recordEnd),
      compressedSize,
      compressionMethod,
      extra: bytes.subarray(extraStart, commentStart),
      flags,
      localHeaderOffset,
      name,
      uncompressedSize,
    });
    firstLocalHeaderOffset = Math.min(firstLocalHeaderOffset, localHeaderOffset);
    offset = recordEnd;
  }
  if (!Number.isSafeInteger(firstLocalHeaderOffset)) return null;
  Object.defineProperties(entries, {
    centralDirectoryOffset: {
      configurable: false,
      enumerable: false,
      value: centralDirectoryOffset,
      writable: false,
    },
    comment: {
      configurable: false,
      enumerable: false,
      value: archiveComment,
      writable: false,
    },
    preamble: {
      configurable: false,
      enumerable: false,
      value: bytes.subarray(0, firstLocalHeaderOffset),
      writable: false,
    },
  });
  return entries;
}

function readZipArchiveExtra(bytes, entries) {
  const centralDirectoryOffset = entries.centralDirectoryOffset;
  let searchEnd = centralDirectoryOffset;
  while (searchEnd > 0) {
    const offset = bytes.lastIndexOf(ZIP_ARCHIVE_EXTRA_DATA_SIGNATURE_BYTES, searchEnd - 1);
    if (offset < 0) return { bytes: Buffer.alloc(0), present: false };
    if (offset + 8 <= centralDirectoryOffset) {
      const length = bytes.readUInt32LE(offset + 4);
      const recordEnd = offset + 8 + length;
      if (Number.isSafeInteger(recordEnd) && recordEnd === centralDirectoryOffset) {
        return { bytes: bytes.subarray(offset + 8, recordEnd), present: true };
      }
    }
    searchEnd = offset;
  }
  return { bytes: Buffer.alloc(0), present: false };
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

function readZipLocalExtra(bytes, entry) {
  if (!hasValidZipEntry(bytes, entry)) return null;
  const filenameLength = bytes.readUInt16LE(entry.localHeaderOffset + 26);
  const extraLength = bytes.readUInt16LE(entry.localHeaderOffset + 28);
  const extraStart = entry.localHeaderOffset + 30 + filenameLength;
  const extraEnd = extraStart + extraLength;
  if (!Number.isSafeInteger(extraEnd) || extraEnd > bytes.length) return null;
  return bytes.subarray(extraStart, extraEnd);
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
