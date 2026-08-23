// Launcher smoke tests: runtime resolution order, pre-exec verification, and
// verbatim argument passing. Uses a synthetic engine so the launcher chain is
// exercised without the proprietary runtime. The real-engine function chain is
// skipped unless PRESENTATION_ARTIFACT_RUN_REAL_ENGINE=1.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest } from "../scripts/verify-install.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHER = path.join(REPO_ROOT, "bin", "presentation-artifact-tool");
const IS_TARGET = process.platform === "darwin" && process.arch === "arm64";

const ENGINE_SCRIPT = `#!/bin/sh
printf 'ENGINE_OK\\n'
for a in "$@"; do printf 'ARG:%s\\n' "$a"; done
exit 0
`;

async function makeSyntheticRuntime(dir) {
  mkdirSync(path.join(dir, "fonts"), { recursive: true });
  writeFileSync(path.join(dir, "presentation-artifact-engine"), ENGINE_SCRIPT);
  chmodSync(path.join(dir, "presentation-artifact-engine"), 0o755);
  writeFileSync(path.join(dir, "fonts", "fonts.json"), JSON.stringify({ fonts: [] }, null, 2) + "\n");
  writeFileSync(path.join(dir, "fonts", "Sample.ttf"), Buffer.from("TTF-SAMPLE-BYTES"));
  const manifest = await buildManifest(dir, { runtimeVersion: "0.0.0-test" });
  writeFileSync(path.join(dir, "runtime-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

function runLauncher(scriptPath, args, extraEnv = {}) {
  return spawnSync("/bin/bash", [scriptPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
}

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "pat-launcher-"));
}

test("resolves runtime via env override and passes args verbatim", { skip: !IS_TARGET && "requires darwin-arm64" }, async () => {
  const dir = tmp();
  try {
    const rt = path.join(dir, "rt");
    await makeSyntheticRuntime(rt);
    const res = runLauncher(LAUNCHER, ["hello world", "--flag", "a=b c"], {
      PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /ENGINE_OK/);
    assert.match(res.stdout, /ARG:hello world\n/);
    assert.match(res.stdout, /ARG:--flag\n/);
    assert.match(res.stdout, /ARG:a=b c\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolves runtime relative to the launcher (installed/relocated layout)", { skip: !IS_TARGET && "requires darwin-arm64" }, async () => {
  const dir = tmp();
  try {
    const binDir = path.join(dir, "stage", "bin");
    mkdirSync(binDir, { recursive: true });
    const stagedLauncher = path.join(binDir, "presentation-artifact-tool");
    cpSync(LAUNCHER, stagedLauncher);
    chmodSync(stagedLauncher, 0o755);
    await makeSyntheticRuntime(path.join(dir, "stage", "runtime", "darwin-arm64"));

    const res = runLauncher(stagedLauncher, ["direct"], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: "" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /ARG:direct\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follows a bin symlink back to the real versioned install", { skip: !IS_TARGET && "requires darwin-arm64" }, async () => {
  const dir = tmp();
  try {
    const realBin = path.join(dir, "versions", "1.0.0", "bin");
    mkdirSync(realBin, { recursive: true });
    const realLauncher = path.join(realBin, "presentation-artifact-tool");
    cpSync(LAUNCHER, realLauncher);
    chmodSync(realLauncher, 0o755);
    await makeSyntheticRuntime(path.join(dir, "versions", "1.0.0", "runtime", "darwin-arm64"));

    const linkBin = path.join(dir, "localbin");
    mkdirSync(linkBin, { recursive: true });
    const linkLauncher = path.join(linkBin, "presentation-artifact-tool");
    symlinkSync(realLauncher, linkLauncher);

    const res = runLauncher(linkLauncher, ["via-symlink"], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: "" });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /ARG:via-symlink\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails pre-exec verification when fonts.json is missing", { skip: !IS_TARGET && "requires darwin-arm64" }, async () => {
  const dir = tmp();
  try {
    const rt = path.join(dir, "rt");
    await makeSyntheticRuntime(rt);
    rmSync(path.join(rt, "fonts", "fonts.json"), { force: true });
    const res = runLauncher(LAUNCHER, [], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /fonts\/fonts\.json/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fails pre-exec verification when the engine is not executable", { skip: !IS_TARGET && "requires darwin-arm64" }, async () => {
  const dir = tmp();
  try {
    const rt = path.join(dir, "rt");
    await makeSyntheticRuntime(rt);
    chmodSync(path.join(rt, "presentation-artifact-engine"), 0o644);
    const res = runLauncher(LAUNCHER, [], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /not executable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real engine function chain", { skip: !(IS_TARGET && process.env.PRESENTATION_ARTIFACT_RUN_REAL_ENGINE === "1" && existsSync(path.join(REPO_ROOT, "runtime", "darwin-arm64", "presentation-artifact-engine"))) && "requires PRESENTATION_ARTIFACT_RUN_REAL_ENGINE=1 and local runtime" }, () => {
  const rt = path.join(REPO_ROOT, "runtime", "darwin-arm64");
  const version = runLauncher(LAUNCHER, ["--version"], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout, /^2\.2\.8\s*$/);

  const help = runLauncher(LAUNCHER, ["--help"], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /presentation-artifact-tool <command>/);
  assert.doesNotMatch(help.stdout + help.stderr, /\bkimi-slides\b/i);
  for (const command of ["convert", "package", "check", "screenshot"]) {
    const commandHelp = runLauncher(LAUNCHER, [command, "--help"], { PRESENTATION_ARTIFACT_RUNTIME_ROOT: rt });
    assert.equal(commandHelp.status, 0, commandHelp.stderr);
    assert.doesNotMatch(commandHelp.stdout + commandHelp.stderr, /\bkimi-slides\b/i);
  }
});
