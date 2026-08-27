#!/usr/bin/env node

// Build a deterministic, local-only standalone distribution tarball.
//
// The archive bundles the launcher, the runtime payload + manifest, the
// presentations skill, and a shell installer/verifier. It never bundles a Node
// runtime and never embeds remote URLs. A size/SHA sidecar is written next to
// the archive.
//
// Inputs are read from a source root (default: the repo root). Override with
// PRESENTATION_ARTIFACT_BUILD_ROOT / _OUT / _VERSION for tests.

import { gzipSync } from "node:zlib";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { buildManifest, verifyRuntime, MANIFEST_NAME, PLATFORM_TARGET } from "./verify-install.mjs";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, "..");

// ---- deterministic ustar tar writer ----------------------------------------

function octalField(value, size) {
  return value.toString(8).padStart(size - 1, "0") + "\0";
}

function tarHeader(name, { mode, size, type }) {
  if (Buffer.byteLength(name) > 100) {
    // Split into ustar prefix + name at a path separator.
    const idx = name.lastIndexOf("/", 100);
    if (idx <= 0 || Buffer.byteLength(name.slice(idx + 1)) > 100 || Buffer.byteLength(name.slice(0, idx)) > 155) {
      throw new Error(`path too long for ustar: ${name}`);
    }
    return tarHeaderSplit(name.slice(idx + 1), name.slice(0, idx), { mode, size, type });
  }
  return tarHeaderSplit(name, "", { mode, size, type });
}

function tarHeaderSplit(name, prefix, { mode, size, type }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write(octalField(mode & 0o7777, 8), 100, 8, "ascii");
  header.write(octalField(0, 8), 108, 8, "ascii"); // uid
  header.write(octalField(0, 8), 116, 8, "ascii"); // gid
  header.write(octalField(size, 12), 124, 12, "ascii");
  header.write(octalField(0, 12), 136, 12, "ascii"); // mtime = 0 (deterministic)
  header.write("        ", 148, 8, "ascii"); // checksum placeholder (spaces)
  header.write(type, 156, 1, "ascii"); // typeflag
  // linkname (100) left as zeros
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  // uname/gname left empty, dev fields zero
  header.write(prefix, 345, 155, "utf8");

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(octalField(checksum, 7), 148, 7, "ascii");
  header.write(" ", 154, 1, "ascii");
  return header;
}

function buildTar(entries) {
  // entries: [{ name, type: 'file'|'dir', mode, data? }]
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const blocks = [];
  for (const entry of sorted) {
    if (entry.type === "dir") {
      const name = entry.name.endsWith("/") ? entry.name : `${entry.name}/`;
      blocks.push(tarHeader(name, { mode: entry.mode, size: 0, type: "5" }));
    } else {
      const data = entry.data;
      blocks.push(tarHeader(entry.name, { mode: entry.mode, size: data.length, type: "0" }));
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0)); // two zero blocks terminate the archive
  return Buffer.concat(blocks);
}

// ---- payload assembly -------------------------------------------------------

function normalizedMode(isExec) {
  return isExec ? 0o755 : 0o644;
}

function assertNoRemoteUrls(name, data) {
  // Guard: distribution must be local-only. Reject embedded remote URLs in
  // text-like payload (skills, scripts, launcher, manifest, VERSION).
  const text = data.toString("latin1");
  const match = text.match(/https?:\/\/[^\s"'<>)]+/i);
  if (match) {
    throw new Error(`remote URL not allowed in distribution file ${name}: ${match[0]}`);
  }
}

function addTree(entries, srcDir, destPrefix, { scanUrls }) {
  const dirents = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  entries.push({ name: destPrefix, type: "dir", mode: 0o755 });
  for (const dirent of dirents) {
    const srcPath = path.join(srcDir, dirent.name);
    const destPath = path.posix.join(destPrefix, dirent.name);
    const info = lstatSync(srcPath);
    if (info.isSymbolicLink()) {
      throw new Error(`refusing to package symlink: ${srcPath}`);
    }
    if (info.isDirectory()) {
      addTree(entries, srcPath, destPath, { scanUrls });
    } else if (info.isFile()) {
      const data = readFileSync(srcPath);
      if (scanUrls) assertNoRemoteUrls(destPath, data);
      entries.push({ name: destPath, type: "file", mode: normalizedMode((info.mode & 0o111) !== 0), data });
    } else {
      throw new Error(`refusing to package non-regular file: ${srcPath}`);
    }
  }
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function main() {
  const root = path.resolve(process.env.PRESENTATION_ARTIFACT_BUILD_ROOT || REPO_ROOT);
  const outDir = path.resolve(process.env.PRESENTATION_ARTIFACT_BUILD_OUT || path.join(root, "dist"));

  let version = process.env.PRESENTATION_ARTIFACT_BUILD_VERSION;
  if (!version) {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    version = pkg.version;
  }
  if (!version) throw new Error("unable to determine version");

  const launcherSrc = path.join(root, "bin", "presentation-artifact-tool");
  const verifierSrc = path.join(root, "scripts", "verify-install.mjs");
  const installerSrc = path.join(root, "scripts", "install.sh");
  const runtimeSrc = path.join(root, "runtime", PLATFORM_TARGET);
  const skillsSrc = path.join(root, "skills", "presentation-artifact-tool");

  // Validate the runtime payload before packaging. Honor an existing manifest
  // if present; otherwise generate one from the payload on disk.
  let manifestObject;
  let manifestBytes;
  const manifestPath = path.join(runtimeSrc, MANIFEST_NAME);
  let manifestExists = true;
  try {
    manifestBytes = readFileSync(manifestPath);
  } catch {
    manifestExists = false;
  }

  if (manifestExists) {
    const result = await verifyRuntime(runtimeSrc, { requirePlatform: false });
    if (!result.ok) {
      throw new Error(`runtime failed verification before packaging:\n  - ${result.errors.join("\n  - ")}`);
    }
    manifestObject = result.manifest;
  } else {
    manifestObject = await buildManifest(runtimeSrc, { runtimeVersion: version });
    manifestBytes = Buffer.from(`${JSON.stringify(manifestObject, null, 2)}\n`, "utf8");
  }

  const topDir = `presentation-artifact-tool-${version}`;
  const entries = [];
  entries.push({ name: topDir, type: "dir", mode: 0o755 });

  // VERSION marker and shell-verifier inventory. The inventory covers every
  // runtime file, including runtime-manifest.json, so installation can perform
  // full verification even when Node is unavailable.
  entries.push({ name: path.posix.join(topDir, "VERSION"), type: "file", mode: 0o644, data: Buffer.from(`${version}\n`, "utf8") });
  const shellVerificationRecords = [
    ...manifestObject.files,
    {
      path: MANIFEST_NAME,
      bytes: manifestBytes.length,
      sha256: sha256(manifestBytes),
      mode: "0644",
    },
  ];
  const shellVerificationData = Buffer.from(
    `${shellVerificationRecords.map((file) => `${file.sha256}\t${file.bytes}\t${file.mode}\t${file.path}`).join("\n")}\n`,
    "utf8",
  );
  entries.push({
    name: path.posix.join(topDir, "runtime-files.tsv"),
    type: "file",
    mode: 0o644,
    data: shellVerificationData,
  });

  // Launcher.
  const launcherData = readFileSync(launcherSrc);
  assertNoRemoteUrls("bin/presentation-artifact-tool", launcherData);
  entries.push({ name: path.posix.join(topDir, "bin"), type: "dir", mode: 0o755 });
  entries.push({ name: path.posix.join(topDir, "bin/presentation-artifact-tool"), type: "file", mode: 0o755, data: launcherData });

  // Installer + verifier (self-contained tooling).
  const installerData = readFileSync(installerSrc);
  assertNoRemoteUrls("install.sh", installerData);
  entries.push({ name: path.posix.join(topDir, "install.sh"), type: "file", mode: 0o755, data: installerData });

  const verifierData = readFileSync(verifierSrc);
  assertNoRemoteUrls("scripts/verify-install.mjs", verifierData);
  entries.push({ name: path.posix.join(topDir, "scripts"), type: "dir", mode: 0o755 });
  entries.push({ name: path.posix.join(topDir, "scripts/verify-install.mjs"), type: "file", mode: 0o644, data: verifierData });

  // Runtime payload + manifest.
  const runtimeDest = path.posix.join(topDir, "runtime", PLATFORM_TARGET);
  entries.push({ name: path.posix.join(topDir, "runtime"), type: "dir", mode: 0o755 });
  entries.push({ name: runtimeDest, type: "dir", mode: 0o755 });
  for (const file of manifestObject.files) {
    const srcPath = path.join(runtimeSrc, file.path);
    const data = readFileSync(srcPath);
    const mode = (parseInt(file.mode, 8) & 0o111) !== 0 ? 0o755 : 0o644;
    entries.push({ name: path.posix.join(runtimeDest, file.path), type: "file", mode, data });
  }
  // Ensure intermediate runtime dirs (e.g. fonts/) are represented.
  const runtimeDirs = new Set();
  for (const file of manifestObject.files) {
    const parts = file.path.split("/");
    parts.pop();
    let acc = runtimeDest;
    for (const part of parts) {
      acc = path.posix.join(acc, part);
      runtimeDirs.add(acc);
    }
  }
  for (const dir of runtimeDirs) entries.push({ name: dir, type: "dir", mode: 0o755 });
  entries.push({ name: path.posix.join(runtimeDest, MANIFEST_NAME), type: "file", mode: 0o644, data: manifestBytes });

  // Skill (documentation + assets). Skill content is shipped verbatim and may
  // legitimately reference URLs in docs, so it is not URL-scanned; the
  // local-only guard applies to the distribution/install mechanism (launcher,
  // installer, verifier) which must never point at a remote source.
  addTree(entries, skillsSrc, path.posix.join(topDir, "skills", "presentations"), { scanUrls: false });
  entries.push({ name: path.posix.join(topDir, "skills"), type: "dir", mode: 0o755 });

  // De-duplicate directory entries (keep first occurrence).
  const seen = new Set();
  const deduped = [];
  for (const entry of entries) {
    const key = `${entry.type === "dir" ? "d" : "f"}:${entry.name.replace(/\/$/, "")}`;
    if (entry.type === "dir" && seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }

  const tar = buildTar(deduped);
  const gz = gzipSync(tar, { level: 9 });

  mkdirSync(outDir, { recursive: true });
  const archiveName = `presentation-artifact-tool-${version}-${PLATFORM_TARGET}.tar.gz`;
  const archivePath = path.join(outDir, archiveName);
  writeFileSync(archivePath, gz);
  chmodSync(archivePath, 0o644);

  const digest = sha256(gz);
  const sidecar = [
    `name=${archiveName}`,
    `version=${version}`,
    `platform=${PLATFORM_TARGET}`,
    `bytes=${gz.length}`,
    `sha256=${digest}`,
    "",
  ].join("\n");
  const sidecarPath = `${archivePath}.sidecar`;
  writeFileSync(sidecarPath, sidecar);
  chmodSync(sidecarPath, 0o644);

  process.stdout.write(
    `${JSON.stringify(
      { archive: archivePath, sidecar: sidecarPath, bytes: gz.length, sha256: digest, version, platform: PLATFORM_TARGET },
      null,
      2,
    )}\n`,
  );
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exitCode = 1;
});
