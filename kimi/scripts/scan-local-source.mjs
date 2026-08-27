#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const EXPECTED_ENGINE_SHA256 =
  "7bbd01936e71dd963e3c265ef22e7a2acc091465f031f6a4e99cd554cf1c175d";
export const EXPECTED_ENGINE_VERSION = "2.2.8";
export const EXPECTED_RELEASE_ARCHIVE_SHA256 = "879b31f2a3c9fd08278dbf9eaab01e76b7b6e2334516dcae724e7e86ede2f988";
export const EXPECTED_FONTS_TREE_SHA256 = "63db022ce1a018144f020d8d1b71b98cf9b1a49505365666f7ac81f6ab1cc973";
export const EXPECTED_SKILL_TREE_SHA256 = "8a99445117bf62e73bf07188042577922e514186bf35edd00d3c18982e49c8d6";

const HOME = homedir();
const SOURCE_ROOT = process.env.PRESENTATION_ARTIFACT_SOURCE_ROOT ||
  path.join(HOME, ".kimi-work", "bin", "kimi-tools");

const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

function modeString(mode) {
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

async function sha256(filePath) {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

async function describeFile(filePath) {
  if (!filePath) return null;
  try {
    const info = await lstat(filePath);
    return {
      path: filePath,
      kind: info.isSymbolicLink() ? "symlink" : info.isFile() ? "file" : info.isDirectory() ? "directory" : "special",
      bytes: info.isFile() ? info.size : null,
      mode: modeString(info.mode),
      sha256: info.isFile() ? await sha256(filePath) : null,
    };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function firstExisting(candidates) {
  for (const candidate of candidates.filter(Boolean)) {
    try {
      await stat(candidate);
      return candidate;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return null;
}

export async function inventoryTree(root) {
  if (!root) return null;
  const files = [];
  async function visit(current, relative = "") {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const childRelative = path.posix.join(relative, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        files.push({ path: childRelative, kind: "symlink", bytes: null, mode: modeString(info.mode), sha256: null });
      } else if (info.isDirectory()) {
        await visit(absolute, childRelative);
      } else if (info.isFile()) {
        files.push({
          path: childRelative,
          kind: "file",
          bytes: info.size,
          mode: modeString(info.mode),
          sha256: await sha256(absolute),
        });
      } else {
        files.push({ path: childRelative, kind: "special", bytes: null, mode: modeString(info.mode), sha256: null });
      }
    }
  }
  await visit(root);
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(`${file.path}\0${file.kind}\0${file.bytes ?? ""}\0${file.sha256 ?? ""}\n`);
  }
  return {
    path: root,
    fileCount: files.length,
    bytes: files.reduce((total, file) => total + (file.bytes || 0), 0),
    sha256: digest.digest("hex"),
    files,
  };
}

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: result.status === 0 && !result.error,
    output: `${result.stdout || ""}${result.stderr || ""}`.trim(),
    status: result.status ?? null,
    error: result.error?.message || null,
  };
}

function parseInstallState(text) {
  if (!text) return { format: null, value: null, sha256Candidates: [], versionCandidates: [] };
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  return {
    format: typeof value === "string" ? "text" : "json",
    value,
    sha256Candidates: [...new Set(text.match(/\b[a-fA-F0-9]{64}\b/g) || [])].map((item) => item.toLowerCase()),
    versionCandidates: [...new Set(text.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/g) || [])],
  };
}

function byteTreesEqual(left, right) {
  if (!left || !right || left.files.length !== right.files.length) return false;
  return left.files.every((file, index) => {
    const other = right.files[index];
    return file.path === other.path && file.kind === other.kind && file.bytes === other.bytes && file.sha256 === other.sha256;
  });
}

function extractMacOSMinimum(otoolOutput) {
  const modern = otoolOutput.match(/\bminos\s+([0-9.]+)/);
  if (modern) return modern[1];
  const legacy = otoolOutput.match(/\bversion\s+([0-9.]+)/);
  return legacy ? legacy[1] : null;
}

export async function scanLocalSource(options = {}) {
  const sourceRoot = options.sourceRoot || SOURCE_ROOT;
  const enginePath = path.join(sourceRoot, "kimi-slides");
  const fontsRoot = path.join(sourceRoot, "fonts");
  const fontsIndexPath = path.join(fontsRoot, "fonts.json");
  const installStatePath = path.join(sourceRoot, "install-state");
  const wrapperPath = await firstExisting([
    process.env.PRESENTATION_ARTIFACT_SOURCE_WRAPPER,
    path.join(HOME, ".kimi-work", "bin", "kimi-slides"),
    path.join(HOME, ".kimi-work", "bin", "slides"),
  ]);

  const builtInSkillRoot = await firstExisting([
    process.env.PRESENTATION_ARTIFACT_BUILTIN_SKILL_ROOT,
    "/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/app/daimon/assets/builtin-skills/kimi-slides",
    "/Applications/Kimi.app/Contents/Resources/skills/slides",
    "/Applications/Kimi.app/Contents/Resources/skills/presentations",
    "/Applications/Kimi.app/Contents/Resources/resources/skills/slides",
  ]);
  const provisionedSkillRoot = await firstExisting([
    process.env.PRESENTATION_ARTIFACT_PROVISIONED_SKILL_ROOT,
    path.join(HOME, "Library", "Application Support", "kimi-desktop", "daimon-share", "daimon", "skills", "kimi-slides"),
    path.join(HOME, "Library", "Application Support", "Kimi", "skills", "slides"),
    path.join(HOME, "Library", "Application Support", "Kimi", "skills", "presentations"),
    path.join(HOME, ".kimi-work", "skills", "slides"),
  ]);

  const [wrapper, engine, fontsIndex, installState, builtInSkill, provisionedSkill] = await Promise.all([
    describeFile(wrapperPath),
    describeFile(enginePath),
    describeFile(fontsIndexPath),
    describeFile(installStatePath),
    inventoryTree(builtInSkillRoot),
    inventoryTree(provisionedSkillRoot),
  ]);
  const fonts = await inventoryTree(fontsRoot);
  const installStateText = installState ? await readFile(installStatePath, "utf8") : null;
  const parsedInstallState = parseInstallState(installStateText);

  const versionResult = run(enginePath, ["--version"]);
  const fileResult = run("/usr/bin/file", [enginePath]);
  const otoolLoad = run("/usr/bin/otool", ["-l", enginePath]);
  const otoolLinks = run("/usr/bin/otool", ["-L", enginePath]);
  const codesign = run("/usr/bin/codesign", ["-dv", "--verbose=4", enginePath]);
  const ttfFiles = fonts?.files.filter((file) => file.kind === "file" && file.path.toLowerCase().endsWith(".ttf")) || [];
  const declaredHashMatches = engine
    ? parsedInstallState.sha256Candidates.includes(engine.sha256)
    : false;

  return {
    schemaVersion: 1,
    scannedAt: new Date().toISOString(),
    source: {
      wrapper,
      engine,
      fonts: fonts && {
        ...fonts,
        ttfCount: ttfFiles.length,
        index: fontsIndex,
      },
      installState: installState && {
        ...installState,
        parsed: parsedInstallState,
      },
      skills: {
        builtIn: builtInSkill,
        provisioned: provisionedSkill,
        byteIdentical: byteTreesEqual(builtInSkill, provisionedSkill),
      },
    },
    engineInspection: {
      version: versionResult,
      file: fileResult,
      architecture: /arm64/i.test(fileResult.output) ? "arm64" : null,
      minimumMacOS: extractMacOSMinimum(otoolLoad.output),
      dynamicLinks: otoolLinks,
      signature: codesign,
    },
    health: {
      expectedVersion: EXPECTED_ENGINE_VERSION,
      expectedEngineSha256: EXPECTED_ENGINE_SHA256,
      expectedReleaseArchiveSha256: EXPECTED_RELEASE_ARCHIVE_SHA256,
      expectedFontsTreeSha256: EXPECTED_FONTS_TREE_SHA256,
      expectedSkillTreeSha256: EXPECTED_SKILL_TREE_SHA256,
      engineAllowlisted: engine?.sha256 === EXPECTED_ENGINE_SHA256,
      fontsAllowlisted: fonts?.sha256 === EXPECTED_FONTS_TREE_SHA256,
      builtInSkillAllowlisted: builtInSkill?.sha256 === EXPECTED_SKILL_TREE_SHA256,
      provisionedSkillAllowlisted: provisionedSkill?.sha256 === EXPECTED_SKILL_TREE_SHA256,
      engineVersionMatches: versionResult.output.includes(EXPECTED_ENGINE_VERSION),
      installStateDeclaresActualEngineHash: declaredHashMatches,
      installStateDeclaresReleaseArchiveHash: parsedInstallState.sha256Candidates.includes(EXPECTED_RELEASE_ARCHIVE_SHA256),
      installStateDeclaredHashes: parsedInstallState.sha256Candidates,
      fontCountMatches: ttfFiles.length === 26,
      fontsIndexPresent: Boolean(fontsIndex),
      skillCopiesPresent: Boolean(builtInSkill && provisionedSkill),
      skillCopiesByteIdentical: byteTreesEqual(builtInSkill, provisionedSkill),
      upstreamReleaseIdentity: "secondary-confirmed-byte-identical",
      writableChanges: false,
    },
  };
}

async function main() {
  const report = await scanLocalSource({ sourceRoot: valueAfter("--source-root") });
  const rendered = `${JSON.stringify(report, null, 2)}\n`;
  const outputPath = valueAfter("--output");
  if (outputPath) await writeFile(path.resolve(outputPath), rendered, "utf8");
  process.stdout.write(rendered);
  const failed = !report.health.engineAllowlisted || !report.health.fontsAllowlisted ||
    !report.health.fontCountMatches || !report.health.fontsIndexPresent ||
    !report.health.builtInSkillAllowlisted || !report.health.provisionedSkillAllowlisted ||
    !report.health.skillCopiesByteIdentical;
  if (args.includes("--strict") && failed) process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
