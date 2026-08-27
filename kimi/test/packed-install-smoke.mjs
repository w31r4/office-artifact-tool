// Packed install tests. Builds a deterministic local-only archive from a
// synthetic source tree, verifies the sidecar and reproducibility, installs it
// into a scratch home, checks the versioned layout and symlinks, runs the
// launcher end-to-end through the bin symlink, and confirms install.sh rejects
// tampered / malicious archives.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "../scripts/verify-install.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUILD_SCRIPT = path.join(REPO_ROOT, "scripts", "build-standalone.mjs");
const IS_TARGET = process.platform === "darwin" && process.arch === "arm64";
const VERSION = "9.9.9-test";

const ENGINE_SCRIPT = `#!/bin/sh
printf 'ENGINE_OK\\n'
for a in "$@"; do printf 'ARG:%s\\n' "$a"; done
exit 0
`;

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "pat-pack-"));
}

// Build a synthetic source root the build script can package.
async function makeSourceRoot(root) {
  mkdirSync(path.join(root, "bin"), { recursive: true });
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  mkdirSync(path.join(root, "skills", "presentation-artifact-tool"), { recursive: true });
  const rt = path.join(root, "runtime", "darwin-arm64", "fonts");
  mkdirSync(rt, { recursive: true });

  cpSync(path.join(REPO_ROOT, "bin", "presentation-artifact-tool"), path.join(root, "bin", "presentation-artifact-tool"));
  chmodSync(path.join(root, "bin", "presentation-artifact-tool"), 0o755);
  cpSync(path.join(REPO_ROOT, "scripts", "verify-install.mjs"), path.join(root, "scripts", "verify-install.mjs"));
  cpSync(path.join(REPO_ROOT, "scripts", "install.sh"), path.join(root, "scripts", "install.sh"));
  chmodSync(path.join(root, "scripts", "install.sh"), 0o755);

  writeFileSync(path.join(root, "skills", "presentation-artifact-tool", "SKILL.md"), "# Presentations\nLocal skill.\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "presentation-artifact-tool", version: VERSION }) + "\n");

  const runtimeRoot = path.join(root, "runtime", "darwin-arm64");
  writeFileSync(path.join(runtimeRoot, "presentation-artifact-engine"), ENGINE_SCRIPT);
  chmodSync(path.join(runtimeRoot, "presentation-artifact-engine"), 0o755);
  writeFileSync(path.join(runtimeRoot, "fonts", "fonts.json"), JSON.stringify({ fonts: [] }) + "\n");
  writeFileSync(path.join(runtimeRoot, "fonts", "Sample.ttf"), Buffer.from("SAMPLE-TTF-BYTES"));
  const manifest = await buildManifest(runtimeRoot, { runtimeVersion: VERSION });
  writeFileSync(path.join(runtimeRoot, "runtime-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function runBuild(root, outDir) {
  return spawnSync(process.execPath, [BUILD_SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      PRESENTATION_ARTIFACT_BUILD_ROOT: root,
      PRESENTATION_ARTIFACT_BUILD_OUT: outDir,
      PRESENTATION_ARTIFACT_BUILD_VERSION: VERSION,
    },
  });
}

function sidecarValue(text, key) {
  const line = text.split("\n").find((l) => l.startsWith(`${key}=`));
  return line ? line.slice(key.length + 1) : "";
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

// Minimal ustar writer for crafting malicious archives.
function octalField(value, size) {
  return value.toString(8).padStart(size - 1, "0") + "\0";
}
function tarEntry({ name, type = "0", mode = 0o644, data = Buffer.alloc(0), linkname = "" }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  header.write(octalField(mode & 0o7777, 8), 100, 8, "ascii");
  header.write(octalField(0, 8), 108, 8, "ascii");
  header.write(octalField(0, 8), 116, 8, "ascii");
  header.write(octalField(data.length, 12), 124, 12, "ascii");
  header.write(octalField(0, 12), 136, 12, "ascii");
  header.write("        ", 148, 8, "ascii");
  header.write(type, 156, 1, "ascii");
  header.write(linkname, 157, 100, "utf8");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  header.write(octalField(checksum, 7), 148, 7, "ascii");
  header.write(" ", 154, 1, "ascii");
  const blocks = [header];
  if (data.length > 0) {
    blocks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) blocks.push(Buffer.alloc(pad, 0));
  }
  return Buffer.concat(blocks);
}
function makeMaliciousArchive(entries) {
  return gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024, 0)]), { level: 9 });
}

function writeArchiveWithSidecar(archivePath, gz) {
  writeFileSync(archivePath, gz);
  const sidecar = [
    `name=${path.basename(archivePath)}`,
    `version=${VERSION}`,
    `platform=darwin-arm64`,
    `bytes=${gz.length}`,
    `sha256=${sha256(gz)}`,
    "",
  ].join("\n");
  writeFileSync(`${archivePath}.sidecar`, sidecar);
}

test("build produces a deterministic archive with a valid sidecar", async () => {
  const dir = tmp();
  try {
    const root = path.join(dir, "src");
    await makeSourceRoot(root);
    const out1 = path.join(dir, "out1");
    const out2 = path.join(dir, "out2");

    const r1 = runBuild(root, out1);
    assert.equal(r1.status, 0, r1.stderr);
    const r2 = runBuild(root, out2);
    assert.equal(r2.status, 0, r2.stderr);

    const archiveName = `presentation-artifact-tool-${VERSION}-darwin-arm64.tar.gz`;
    const a1 = path.join(out1, archiveName);
    const a2 = path.join(out2, archiveName);
    assert.ok(existsSync(a1) && existsSync(a2));

    const buf1 = readFileSync(a1);
    const buf2 = readFileSync(a2);
    assert.ok(buf1.equals(buf2), "two builds must be byte-identical (deterministic)");

    const sidecar = readFileSync(`${a1}.sidecar`, "utf8");
    assert.equal(sidecarValue(sidecar, "sha256"), sha256(buf1));
    assert.equal(sidecarValue(sidecar, "bytes"), String(buf1.length));
    assert.equal(sidecarValue(sidecar, "version"), VERSION);
    // Local-only: no remote URLs embedded in the manifest text.
    assert.ok(!sidecar.includes("http"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh stages, verifies, installs atomically and the launcher runs", { skip: !IS_TARGET && "requires darwin-arm64 to run the launcher" }, async () => {
  const dir = tmp();
  try {
    const root = path.join(dir, "src");
    await makeSourceRoot(root);
    const out = path.join(dir, "out");
    const build = runBuild(root, out);
    assert.equal(build.status, 0, build.stderr);
    const archive = path.join(out, `presentation-artifact-tool-${VERSION}-darwin-arm64.tar.gz`);

    const home = path.join(dir, "home");
    const bin = path.join(dir, "localbin");
    const install = spawnSync("bash", [path.join(REPO_ROOT, "scripts", "install.sh"), archive], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        PRESENTATION_ARTIFACT_HOME: home,
        PRESENTATION_ARTIFACT_BIN_DIR: bin,
      },
    });
    assert.equal(install.status, 0, install.stderr);

    const target = path.join(home, "versions", VERSION);
    assert.ok(statSync(target).isDirectory(), "versioned install dir exists");
    assert.ok(existsSync(path.join(target, "runtime", "darwin-arm64", "runtime-manifest.json")));

    const current = path.join(home, "current");
    assert.ok(lstatSync(current).isSymbolicLink(), "current is a symlink");
    assert.equal(readlinkSync(current), target);

    const launcherLink = path.join(bin, "presentation-artifact-tool");
    assert.ok(lstatSync(launcherLink).isSymbolicLink(), "bin launcher is a symlink");

    // Run end-to-end through the bin symlink -> current -> versioned runtime.
    const run = spawnSync("/bin/bash", [launcherLink, "packed arg", "--x"], {
      encoding: "utf8",
      env: { ...process.env, PRESENTATION_ARTIFACT_RUNTIME_ROOT: "" },
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /ENGINE_OK/);
    assert.match(run.stdout, /ARG:packed arg\n/);
    assert.match(run.stdout, /ARG:--x\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh rejects a sidecar size/hash mismatch", async () => {
  const dir = tmp();
  try {
    const root = path.join(dir, "src");
    await makeSourceRoot(root);
    const out = path.join(dir, "out");
    assert.equal(runBuild(root, out).status, 0);
    const archive = path.join(out, `presentation-artifact-tool-${VERSION}-darwin-arm64.tar.gz`);

    // Corrupt a byte in place (size preserved, hash changes).
    const buf = readFileSync(archive);
    buf[Math.floor(buf.length / 2)] ^= 0xff;
    writeFileSync(archive, buf);

    const install = spawnSync("bash", [path.join(REPO_ROOT, "scripts", "install.sh"), archive], {
      encoding: "utf8",
      env: { ...process.env, PRESENTATION_ARTIFACT_HOME: path.join(dir, "home"), PRESENTATION_ARTIFACT_BIN_DIR: path.join(dir, "bin") },
    });
    assert.notEqual(install.status, 0);
    assert.match(install.stderr, /sha256 mismatch|size mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh rejects an archive containing a symlink entry", async () => {
  const dir = tmp();
  try {
    const archive = path.join(dir, `evil-${VERSION}.tar.gz`);
    const gz = makeMaliciousArchive([
      { name: `presentation-artifact-tool-${VERSION}/`, type: "5", mode: 0o755 },
      { name: `presentation-artifact-tool-${VERSION}/VERSION`, type: "0", mode: 0o644, data: Buffer.from(`${VERSION}\n`) },
      { name: `presentation-artifact-tool-${VERSION}/evil`, type: "2", mode: 0o777, linkname: "/etc/passwd" },
    ]);
    writeArchiveWithSidecar(archive, gz);

    const install = spawnSync("bash", [path.join(REPO_ROOT, "scripts", "install.sh"), archive], {
      encoding: "utf8",
      env: { ...process.env, PRESENTATION_ARTIFACT_HOME: path.join(dir, "home"), PRESENTATION_ARTIFACT_BIN_DIR: path.join(dir, "bin") },
    });
    assert.notEqual(install.status, 0);
    assert.match(install.stderr, /symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("install.sh rejects an archive with a path traversal entry", async () => {
  const dir = tmp();
  try {
    const archive = path.join(dir, `traversal-${VERSION}.tar.gz`);
    const gz = makeMaliciousArchive([
      { name: `presentation-artifact-tool-${VERSION}/`, type: "5", mode: 0o755 },
      { name: `../escape.txt`, type: "0", mode: 0o644, data: Buffer.from("nope") },
    ]);
    writeArchiveWithSidecar(archive, gz);

    const install = spawnSync("bash", [path.join(REPO_ROOT, "scripts", "install.sh"), archive], {
      encoding: "utf8",
      env: { ...process.env, PRESENTATION_ARTIFACT_HOME: path.join(dir, "home"), PRESENTATION_ARTIFACT_BIN_DIR: path.join(dir, "bin") },
    });
    assert.notEqual(install.status, 0);
    assert.match(install.stderr, /traversal/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
