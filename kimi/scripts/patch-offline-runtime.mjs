#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const SOURCE_ENGINE_SHA256 = "7bbd01936e71dd963e3c265ef22e7a2acc091465f031f6a4e99cd554cf1c175d";
export const OFFLINE_ENGINE_SHA256 = "955a5235341f7c3372b5373e7edb884910c6da50d0f191bd4adeb6ac55b6ad73";
export const UNSIGNED_PATCHED_SHA256 = "9d25fb2dc8a400e7e29b219c1cbd628098cf99d26ec54052f976ff30cca8b981";
export const PATCH_OFFSET = 0x00f0274c;
export const PATCH_ORIGINAL = Buffer.from("5d020094", "hex");
export const PATCH_REPLACEMENT = Buffer.from("e0031faa", "hex");

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0 || result.error) {
    throw new Error(`${command} failed: ${result.error?.message || result.stderr || result.stdout || `status ${result.status}`}`);
  }
  return result;
}

export async function patchOfflineRuntime(filePath) {
  const target = path.resolve(filePath);
  if (target.includes(`${path.sep}.kimi-work${path.sep}`) || target.startsWith(`${path.sep}Applications${path.sep}`)) {
    throw new Error("Refusing to patch an installed source runtime; patch only a staged project copy");
  }
  if (path.basename(target) !== "presentation-artifact-engine") {
    throw new Error("Offline engine must be named presentation-artifact-engine for reproducible signing");
  }
  const info = await lstat(target);
  if (!info.isFile() || info.isSymbolicLink()) throw new Error("Engine must be a regular non-symlink file");

  const source = await readFile(target);
  const sourceHash = sha256(source);
  if (sourceHash === OFFLINE_ENGINE_SHA256) {
    return { changed: false, sourceSha256: SOURCE_ENGINE_SHA256, outputSha256: OFFLINE_ENGINE_SHA256 };
  }
  if (sourceHash !== SOURCE_ENGINE_SHA256) {
    throw new Error(`Source engine drifted: expected ${SOURCE_ENGINE_SHA256}, got ${sourceHash}`);
  }
  if (!source.subarray(PATCH_OFFSET, PATCH_OFFSET + PATCH_ORIGINAL.length).equals(PATCH_ORIGINAL)) {
    throw new Error("Offline gate instruction bytes do not match the reviewed source build");
  }

  const patched = Buffer.from(source);
  PATCH_REPLACEMENT.copy(patched, PATCH_OFFSET);
  const unsignedHash = sha256(patched);
  if (unsignedHash !== UNSIGNED_PATCHED_SHA256) {
    throw new Error(`Unexpected unsigned patch hash: ${unsignedHash}`);
  }

  const stageDir = path.join(path.dirname(target), `.offline-patch-${process.pid}-${Date.now()}`);
  const stagedEngine = path.join(stageDir, "presentation-artifact-engine");
  await mkdir(stageDir, { mode: 0o700 });
  try {
    await writeFile(stagedEngine, patched, { mode: 0o755 });
    await chmod(stagedEngine, 0o755);
    run("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", stagedEngine]);
    run("/usr/bin/codesign", ["--verify", "--verbose=4", stagedEngine]);
    const outputHash = sha256(await readFile(stagedEngine));
    if (outputHash !== OFFLINE_ENGINE_SHA256) {
      throw new Error(`Signed offline engine hash drifted: expected ${OFFLINE_ENGINE_SHA256}, got ${outputHash}`);
    }
    await rename(stagedEngine, target);
    await chmod(target, 0o755);
    return {
      changed: true,
      patchOffset: PATCH_OFFSET,
      originalInstructionSha256: sha256(PATCH_ORIGINAL),
      replacementInstructionSha256: sha256(PATCH_REPLACEMENT),
      sourceSha256: SOURCE_ENGINE_SHA256,
      unsignedSha256: UNSIGNED_PATCHED_SHA256,
      outputSha256: OFFLINE_ENGINE_SHA256,
      signature: "ad-hoc",
    };
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--apply") {
    process.stderr.write("usage: patch-offline-runtime.mjs --apply <staged-engine>\n");
    process.exitCode = 2;
    return;
  }
  const result = await patchOfflineRuntime(args[1]);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error.stack || error.message}\n`);
    process.exitCode = 1;
  });
}
