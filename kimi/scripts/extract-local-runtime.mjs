#!/usr/bin/env node

import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { EXPECTED_ENGINE_SHA256, EXPECTED_ENGINE_VERSION, scanLocalSource } from "./scan-local-source.mjs";
import { OFFLINE_ENGINE_SHA256, patchOfflineRuntime } from "./patch-offline-runtime.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

function modeString(mode) {
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

async function sha256(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

async function listPayload(root) {
  const records = [];
  async function visit(current, relative = "") {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const childRelative = path.posix.join(relative, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
        throw new Error(`Refusing non-regular runtime entry: ${childRelative}`);
      }
      if (info.isDirectory()) {
        await visit(absolute, childRelative);
      } else if (childRelative !== "runtime-manifest.json") {
        records.push({
          path: childRelative,
          bytes: info.size,
          sha256: await sha256(absolute),
          mode: modeString(info.mode),
        });
      }
    }
  }
  await visit(root);
  return records;
}

async function copyRegularFile(source, target, mode) {
  const info = await lstat(source);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Source must be a regular file: ${source}`);
  }
  await copyFile(source, target);
  await chmod(target, mode);
}

async function copyFonts(sourceRoot, targetRoot) {
  await mkdir(targetRoot, { recursive: true, mode: 0o755 });
  const entries = await readdir(sourceRoot, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const source = path.join(sourceRoot, entry.name);
    const target = path.join(targetRoot, entry.name);
    if (!entry.isFile() || entry.isSymbolicLink()) {
      throw new Error(`Unexpected fonts entry: ${entry.name}`);
    }
    if (entry.name !== "fonts.json" && !entry.name.toLowerCase().endsWith(".ttf")) {
      throw new Error(`Unexpected fonts file: ${entry.name}`);
    }
    await copyRegularFile(source, target, 0o644);
  }
}

async function validateStagedRuntime(stageRoot) {
  const engine = path.join(stageRoot, "presentation-artifact-engine");
  const index = path.join(stageRoot, "fonts", "fonts.json");
  const engineInfo = await stat(engine);
  if (!engineInfo.isFile() || (engineInfo.mode & 0o111) === 0) {
    throw new Error("Staged engine is missing or not executable");
  }
  await stat(index);
  const files = await listPayload(stageRoot);
  const fontCount = files.filter((file) => /^fonts\/.*\.ttf$/i.test(file.path)).length;
  if (fontCount !== 26) throw new Error(`Expected 26 TTF files, found ${fontCount}`);
  if ((await sha256(engine)) !== OFFLINE_ENGINE_SHA256) {
    throw new Error("Staged offline engine hash changed during extraction");
  }
  return files;
}

async function atomicReplace(stageRoot, targetRoot) {
  const backupRoot = `${targetRoot}.backup-${process.pid}-${Date.now()}`;
  let hadTarget = false;
  try {
    await stat(targetRoot);
    hadTarget = true;
    await rename(targetRoot, backupRoot);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    await rename(stageRoot, targetRoot);
  } catch (error) {
    if (hadTarget) {
      try {
        await rename(backupRoot, targetRoot);
      } catch (rollbackError) {
        error.message += `; rollback failed: ${rollbackError.message}`;
      }
    }
    throw error;
  }
  if (hadTarget) {
    await rm(backupRoot, { recursive: true, force: true }).catch((error) => {
      process.stderr.write(`warning: runtime backup cleanup failed: ${error.message}\n`);
    });
  }
}

export async function extractLocalRuntime(options = {}) {
  const apply = options.apply ?? args.includes("--apply");
  const target = path.resolve(options.target || valueAfter("--target") || path.join(PROJECT_ROOT, "runtime", "darwin-arm64"));
  const report = await scanLocalSource({ sourceRoot: options.sourceRoot || valueAfter("--source-root") });

  if (!apply) {
    return { applied: false, reason: "report-only; pass --apply to write the target", report };
  }
  if (EXPECTED_ENGINE_SHA256.startsWith("REPLACE_")) {
    throw new Error("Extractor allowlist has not been populated from verified local bytes");
  }
  if (!report.source.engine || !report.source.fonts) throw new Error("Local engine or fonts are missing");
  if (!report.health.engineAllowlisted) {
    throw new Error(`Local engine drifted: expected ${EXPECTED_ENGINE_SHA256}, got ${report.source.engine.sha256}`);
  }
  if (!report.health.engineVersionMatches) {
    throw new Error(`Local engine version drifted from ${EXPECTED_ENGINE_VERSION}`);
  }
  if (!report.health.fontsAllowlisted || !report.health.fontCountMatches || !report.health.fontsIndexPresent) {
    throw new Error("Local font runtime drifted or is incomplete");
  }

  await mkdir(path.dirname(target), { recursive: true, mode: 0o755 });
  const stage = path.join(path.dirname(target), `.${path.basename(target)}.stage-${process.pid}-${Date.now()}`);
  await rm(stage, { recursive: true, force: true });
  await mkdir(stage, { recursive: true, mode: 0o755 });

  try {
    const stagedEngine = path.join(stage, "presentation-artifact-engine");
    await copyRegularFile(report.source.engine.path, stagedEngine, 0o755);
    const patchResult = await patchOfflineRuntime(stagedEngine);
    await copyFonts(report.source.fonts.path, path.join(stage, "fonts"));
    const files = await validateStagedRuntime(stage);
    const manifest = {
      schemaVersion: 1,
      runtimeVersion: `${EXPECTED_ENGINE_VERSION}-offline.1`,
      target: "darwin-arm64",
      distribution: "local-only",
      runtimeTransform: "offline-startup-gate-removed",
      files,
    };
    await writeFile(path.join(stage, "runtime-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    await atomicReplace(stage, target);

    const migrationReport = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      applied: true,
      target,
      sourceEngineSha256: report.source.engine.sha256,
      expectedSourceEngineSha256: EXPECTED_ENGINE_SHA256,
      offlineEngineSha256: OFFLINE_ENGINE_SHA256,
      runtimeTransform: manifest.runtimeTransform,
      patch: patchResult,
      installStateDeclaredHashes: report.health.installStateDeclaredHashes,
      installStateDeclaresActualEngineHash: report.health.installStateDeclaresActualEngineHash,
      installStateDeclaresReleaseArchiveHash: report.health.installStateDeclaresReleaseArchiveHash,
      skillCopiesByteIdentical: report.health.skillCopiesByteIdentical,
      upstreamReleaseIdentity: report.health.upstreamReleaseIdentity,
    };
    const reportPath = path.join(PROJECT_ROOT, "dist", "migration-health.json");
    await mkdir(path.dirname(reportPath), { recursive: true, mode: 0o755 });
    await writeFile(reportPath, `${JSON.stringify(migrationReport, null, 2)}\n`, "utf8");
    return { applied: true, target, reportPath, manifest, patch: patchResult };
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

async function main() {
  const result = await extractLocalRuntime();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
