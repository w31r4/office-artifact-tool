import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");

function sha256(relativePath) {
  return createHash("sha256").update(readFileSync(path.join(repoRoot, relativePath))).digest("hex");
}

function assertFile(relativePath, expected) {
  const absolute = path.join(repoRoot, relativePath);
  const stats = statSync(absolute);
  assert.equal(stats.isFile(), true, `${relativePath} should be a file`);
  if (expected.bytes !== undefined) assert.equal(stats.size, expected.bytes, `${relativePath} size`);
  if (expected.sha256) assert.equal(sha256(relativePath), expected.sha256, `${relativePath} sha256`);
  if (expected.executable) assert.notEqual(stats.mode & 0o111, 0, `${relativePath} should be executable`);
}

test("Kimi upstream binary, template zip, runtime, fonts, and dist artifacts are present", () => {
  assertFile("upstream/kimi-slides/kimi-slides.zip", {
    bytes: 94337,
    sha256: "674bcd2eb5140bc3223b73f897709ff4d3d6820d4dea54e2a4555d3a9023aee9",
  });
  assertFile("upstream/kimi-tools/darwin-arm64/kimi-slides", {
    bytes: 27352674,
    sha256: "7bbd01936e71dd963e3c265ef22e7a2acc091465f031f6a4e99cd554cf1c175d",
    executable: true,
  });
  assertFile("upstream/kimi-tools/darwin-arm64/kimi-slides-launcher", {
    bytes: 146,
    sha256: "934f2dbc1323fe86e54d57e137891135a86a75b878d8320b6a721dd1fbafc4ac",
    executable: true,
  });
  assertFile("runtime/darwin-arm64/presentation-artifact-engine", {
    bytes: 27370848,
    sha256: "955a5235341f7c3372b5373e7edb884910c6da50d0f191bd4adeb6ac55b6ad73",
    executable: true,
  });
  assertFile("runtime/darwin-arm64/fonts/fonts.json", {
    bytes: 3306,
    sha256: "078e3c9ad04644ddce46df774d2f587eaefcbe39f1c23120d3e3128a86c2817f",
  });
  assertFile("dist/presentation-artifact-tool-0.1.0-local-darwin-arm64.tar.gz", {
    bytes: 79548123,
    sha256: "75cf7c2d0a0dfe0623fecf06d88a6ddf84fcb80cd59ce9de1ca9ff4d5329ee18",
  });
});

test("Kimi runtime artifacts are not hidden by gitignore", () => {
  const result = spawnSync("git", [
    "-C",
    path.resolve(repoRoot, ".."),
    "check-ignore",
    "-v",
    "kimi/runtime/darwin-arm64/presentation-artifact-engine",
    "kimi/runtime/darwin-arm64/fonts/01-Liter.ttf",
    "kimi/dist/presentation-artifact-tool-0.1.0-local-darwin-arm64.tar.gz",
    "kimi/upstream/kimi-tools/darwin-arm64/kimi-slides",
    "kimi/upstream/kimi-slides/kimi-slides.zip",
  ], { encoding: "utf8" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
});
