// Runtime integrity tests. Exercises the verifier against a synthetic runtime
// (positive + every rejection path) and, when the extracted local runtime is
// present, asserts the real payload verifies cleanly.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildManifest, verifyRuntime } from "../scripts/verify-install.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_RUNTIME = path.join(REPO_ROOT, "runtime", "darwin-arm64");

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "pat-integrity-"));
}

async function makeRuntime(dir) {
  mkdirSync(path.join(dir, "fonts"), { recursive: true });
  writeFileSync(path.join(dir, "presentation-artifact-engine"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(dir, "presentation-artifact-engine"), 0o755);
  writeFileSync(path.join(dir, "fonts", "fonts.json"), JSON.stringify({ fonts: [] }) + "\n");
  writeFileSync(path.join(dir, "fonts", "Sample.ttf"), Buffer.from("SAMPLE-TTF-DATA"));
  const manifest = await buildManifest(dir, { runtimeVersion: "0.0.0-test" });
  writeFileSync(path.join(dir, "runtime-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

async function withRuntime(fn) {
  const dir = tmp();
  const rt = path.join(dir, "rt");
  try {
    await makeRuntime(rt);
    await fn(rt);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("clean synthetic runtime verifies", async () => {
  await withRuntime(async (rt) => {
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
  });
});

test("rejects an extra payload file not in the manifest", async () => {
  await withRuntime(async (rt) => {
    writeFileSync(path.join(rt, "fonts", "Extra.ttf"), Buffer.from("EXTRA"));
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("extra payload file")), JSON.stringify(result.errors));
  });
});

test("rejects a missing payload file", async () => {
  await withRuntime(async (rt) => {
    rmSync(path.join(rt, "fonts", "Sample.ttf"));
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("missing payload file")), JSON.stringify(result.errors));
  });
});

test("rejects tampered content (sha256/bytes mismatch)", async () => {
  await withRuntime(async (rt) => {
    writeFileSync(path.join(rt, "fonts", "Sample.ttf"), Buffer.from("TAMPERED-DIFFERENT-LENGTH"));
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("sha256 mismatch") || e.includes("byte size mismatch")), JSON.stringify(result.errors));
  });
});

test("rejects a mode change", async () => {
  await withRuntime(async (rt) => {
    chmodSync(path.join(rt, "fonts", "Sample.ttf"), 0o600);
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("mode mismatch")), JSON.stringify(result.errors));
  });
});

test("rejects unsafe and duplicate manifest paths", async () => {
  await withRuntime(async (rt) => {
    const manifestPath = path.join(rt, "runtime-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.files.push({ ...manifest.files[0] });
    manifest.files.push({ path: "../outside", bytes: 0, sha256: "0".repeat(64), mode: "0644" });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("duplicate manifest path")), JSON.stringify(result.errors));
    assert.ok(result.errors.some((e) => e.includes("unsafe manifest path")), JSON.stringify(result.errors));
  });
});

test("rejects a symlink in the payload", async () => {
  await withRuntime(async (rt) => {
    symlinkSync(path.join(rt, "fonts", "Sample.ttf"), path.join(rt, "fonts", "Link.ttf"));
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("symlink")), JSON.stringify(result.errors));
  });
});

test("rejects a special file (fifo) in the payload", async () => {
  const mkfifo = spawnSync("which", ["mkfifo"], { encoding: "utf8" });
  const dir = tmp();
  const rt = path.join(dir, "rt");
  try {
    await makeRuntime(rt);
    const fifoPath = path.join(rt, "fonts", "pipe");
    const made = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
    if (mkfifo.status !== 0 || made.status !== 0) {
      return; // mkfifo unavailable; skip cleanly
    }
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("non-regular")), JSON.stringify(result.errors));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a missing manifest", async () => {
  await withRuntime(async (rt) => {
    rmSync(path.join(rt, "runtime-manifest.json"));
    const result = await verifyRuntime(rt, { requirePlatform: false });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("runtime-manifest.json")), JSON.stringify(result.errors));
  });
});

test("real extracted runtime verifies (skipped if absent)", { skip: !existsSync(path.join(REAL_RUNTIME, "runtime-manifest.json")) && "local runtime not extracted" }, async () => {
  const result = await verifyRuntime(REAL_RUNTIME, { requirePlatform: false });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
});
