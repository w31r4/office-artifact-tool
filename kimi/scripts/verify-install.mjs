#!/usr/bin/env node

// Runtime integrity verifier and shared library for the presentation artifact
// tool. Compatible with the manifest schema emitted by
// scripts/extract-local-runtime.mjs. Supports darwin-arm64 only.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const PLATFORM_TARGET = "darwin-arm64";
export const ENGINE_NAME = "presentation-artifact-engine";
export const MANIFEST_NAME = "runtime-manifest.json";
export const FONTS_INDEX = path.posix.join("fonts", "fonts.json");

// Map the running host to the runtime target identifier we support.
export function currentPlatformTarget() {
  return `${process.platform === "darwin" ? "darwin" : process.platform}-${process.arch}`;
}

// Format a stat mode as the manifest's octal string form (e.g. "0644").
export function modeString(mode) {
  return `0${(mode & 0o7777).toString(8).padStart(3, "0")}`;
}

// Stream a file through SHA-256 without buffering the whole payload.
export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

// Walk the runtime payload deterministically. Rejects symlinks and any
// non-regular special files. Excludes the manifest itself. Returns records
// sorted by POSIX path, matching the extractor's manifest ordering.
export async function collectPayload(runtimeRoot) {
  const records = [];
  async function visit(current, relative) {
    const entries = await readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const childRelative = relative ? path.posix.join(relative, entry.name) : entry.name;
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) {
        throw new Error(`refusing symlink runtime entry: ${childRelative}`);
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new Error(`refusing non-regular runtime entry: ${childRelative}`);
      }
      if (info.isDirectory()) {
        await visit(absolute, childRelative);
      } else if (childRelative !== MANIFEST_NAME) {
        records.push({
          path: childRelative,
          bytes: info.size,
          sha256: await sha256File(absolute),
          mode: modeString(info.mode),
        });
      }
    }
  }
  await visit(runtimeRoot, "");
  records.sort((a, b) => a.path.localeCompare(b.path));
  return records;
}

// Build a manifest object from a runtime payload on disk.
export async function buildManifest(runtimeRoot, options = {}) {
  const files = await collectPayload(runtimeRoot);
  return {
    schemaVersion: 1,
    runtimeVersion: options.runtimeVersion ?? "0.0.0-local",
    target: PLATFORM_TARGET,
    distribution: "local-only",
    upstreamIdentity: options.upstreamIdentity ?? "not-secondary-confirmed",
    files,
  };
}

// Full integrity verification of an extracted runtime against its manifest.
// Returns { ok, errors, manifest }. Rejects symlinks, special files, missing
// files, extra files (except the manifest), and any byte/hash/mode drift.
export async function verifyRuntime(runtimeRoot, options = {}) {
  const requirePlatform = options.requirePlatform ?? true;
  const errors = [];

  if (requirePlatform && currentPlatformTarget() !== PLATFORM_TARGET) {
    errors.push(`unsupported platform: expected ${PLATFORM_TARGET}, got ${currentPlatformTarget()}`);
    return { ok: false, errors, manifest: null };
  }

  let rootInfo;
  try {
    rootInfo = await lstat(runtimeRoot);
  } catch {
    errors.push(`runtime root not found: ${runtimeRoot}`);
    return { ok: false, errors, manifest: null };
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    errors.push(`runtime root must be a real directory: ${runtimeRoot}`);
    return { ok: false, errors, manifest: null };
  }

  const manifestPath = path.join(runtimeRoot, MANIFEST_NAME);
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    errors.push(`unable to read ${MANIFEST_NAME}: ${error.message}`);
    return { ok: false, errors, manifest: null };
  }

  if (manifest.schemaVersion !== 1) {
    errors.push(`manifest schemaVersion must be 1, got ${manifest.schemaVersion}`);
  }
  if (manifest.target !== PLATFORM_TARGET) {
    errors.push(`manifest target must be ${PLATFORM_TARGET}, got ${manifest.target}`);
  }
  if (manifest.distribution !== "local-only") {
    errors.push(`manifest distribution must be local-only, got ${manifest.distribution}`);
  }
  if (!Array.isArray(manifest.files)) {
    errors.push("manifest.files must be an array");
    return { ok: false, errors, manifest };
  }

  // Walk disk; a symlink or special file aborts with a hard rejection.
  let diskRecords;
  try {
    diskRecords = await collectPayload(runtimeRoot);
  } catch (error) {
    errors.push(error.message);
    return { ok: false, errors, manifest };
  }

  const diskByPath = new Map(diskRecords.map((r) => [r.path, r]));
  const manifestByPath = new Map();
  for (const record of manifest.files) {
    if (!record || typeof record.path !== "string") {
      errors.push("manifest file record missing path");
      continue;
    }
    const parts = record.path.split("/");
    const safePath = record.path.length > 0 && !path.posix.isAbsolute(record.path) &&
      !record.path.includes("\\") && !/[\x00-\x1f\x7f]/.test(record.path) &&
      parts.every((part) => part.length > 0 && part !== "." && part !== "..");
    if (!safePath || path.posix.normalize(record.path) !== record.path) {
      errors.push(`unsafe manifest path: ${record.path}`);
      continue;
    }
    if (!Number.isSafeInteger(record.bytes) || record.bytes < 0 ||
        typeof record.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(record.sha256) ||
        typeof record.mode !== "string" || !/^0[0-7]{3,4}$/.test(record.mode)) {
      errors.push(`manifest record incomplete or invalid: ${record.path}`);
      continue;
    }
    if (record.path === MANIFEST_NAME) {
      errors.push("manifest must not list itself");
      continue;
    }
    if (manifestByPath.has(record.path)) {
      errors.push(`duplicate manifest path: ${record.path}`);
      continue;
    }
    manifestByPath.set(record.path, record);
  }

  for (const p of manifestByPath.keys()) {
    if (!diskByPath.has(p)) errors.push(`missing payload file: ${p}`);
  }
  for (const p of diskByPath.keys()) {
    if (!manifestByPath.has(p)) errors.push(`unexpected extra payload file: ${p}`);
  }

  for (const [p, expected] of manifestByPath) {
    const actual = diskByPath.get(p);
    if (!actual) continue;
    if (actual.bytes !== expected.bytes) {
      errors.push(`byte size mismatch for ${p}: expected ${expected.bytes}, got ${actual.bytes}`);
    }
    if (actual.sha256 !== expected.sha256) {
      errors.push(`sha256 mismatch for ${p}`);
    }
    if (actual.mode !== expected.mode) {
      errors.push(`mode mismatch for ${p}: expected ${expected.mode}, got ${actual.mode}`);
    }
  }

  // Engine must be present and executable.
  const engine = manifestByPath.get(ENGINE_NAME);
  if (!engine) {
    errors.push(`manifest missing engine record: ${ENGINE_NAME}`);
  } else if ((parseInt(engine.mode, 8) & 0o111) === 0) {
    errors.push(`engine is not marked executable in manifest: ${engine.mode}`);
  }
  try {
    const engineInfo = await stat(path.join(runtimeRoot, ENGINE_NAME));
    if (!engineInfo.isFile() || (engineInfo.mode & 0o111) === 0) {
      errors.push("engine on disk is missing or not executable");
    }
  } catch {
    errors.push(`engine on disk not found: ${ENGINE_NAME}`);
  }

  // Fonts index must be present.
  if (!manifestByPath.has(FONTS_INDEX)) {
    errors.push(`manifest missing fonts index: ${FONTS_INDEX}`);
  }
  try {
    await stat(path.join(runtimeRoot, FONTS_INDEX));
  } catch {
    errors.push(`fonts index on disk not found: ${FONTS_INDEX}`);
  }

  return { ok: errors.length === 0, errors, manifest };
}

async function main() {
  const args = process.argv.slice(2);
  const noPlatform = args.includes("--no-platform");
  const target = args.find((a) => !a.startsWith("--"));
  if (!target) {
    process.stderr.write("usage: verify-install.mjs <runtime-root> [--no-platform]\n");
    process.exitCode = 2;
    return;
  }
  const result = await verifyRuntime(path.resolve(target), { requirePlatform: !noPlatform });
  if (result.ok) {
    process.stdout.write(`runtime OK: ${path.resolve(target)} (${result.manifest?.files.length ?? 0} payload files)\n`);
  } else {
    process.stderr.write("runtime verification FAILED:\n");
    for (const error of result.errors) process.stderr.write(`  - ${error}\n`);
    process.exitCode = 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
