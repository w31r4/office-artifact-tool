import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");

async function readJson(relativePath) {
  return JSON.parse(await fs.readFile(path.join(root, relativePath), "utf8"));
}

async function assertExists(relativePath) {
  const info = await fs.stat(path.join(root, relativePath));
  assert.ok(info.isFile() || info.isDirectory(), `missing workspace path: ${relativePath}`);
}

const [workspace, manifest, codexPackage, kimiPackage] = await Promise.all([
  readJson("package.json"),
  readJson("workspace-manifest.json"),
  readJson("codex/package.json"),
  readJson("kimi/package.json"),
]);

assert.equal(workspace.private, true);
assert.deepEqual(workspace.workspaces, ["codex", "kimi"]);
assert.equal(manifest.schemaVersion, 1);

assert.deepEqual(manifest.partitions.codex, {
  path: "codex",
  packageName: "office-artifact-tool",
  publishable: true,
  repositoryOnly: false,
});
assert.equal(codexPackage.name, "office-artifact-tool");
assert.equal(codexPackage.version, "2.8.36");
assert.notEqual(codexPackage.private, true);

assert.deepEqual(manifest.partitions.kimi, {
  path: "kimi",
  packageName: "presentation-artifact-tool",
  publishable: false,
  repositoryOnly: true,
  distribution: "local-only",
  target: "darwin-arm64",
  sourceCommit: "e55fec243ec7fdabd94f96c9a7864aa99974e340",
});
assert.equal(kimiPackage.name, "presentation-artifact-tool");
assert.equal(kimiPackage.private, true);

await Promise.all([
  assertExists("codex/dist/artifact_tool.mjs"),
  assertExists("codex/skills/presentations/skills/presentations/SKILL.md"),
  assertExists("codex/test/package-skill-exclusion-smoke.mjs"),
  assertExists("kimi/bin/presentation-artifact-tool"),
  assertExists("kimi/scripts/patch-offline-runtime.mjs"),
  assertExists("kimi/skills/presentations/SKILL.md"),
  assertExists("kimi/skills/presentation-artifact-tool/SKILL.md"),
  assertExists("kimi/skills/kimi-image-search/SKILL.md"),
  assertExists("kimi/skills/kimi-image-search/scripts/search_image.py"),
  assertExists("kimi/reports/kimi-image-search-analysis.md"),
  assertExists("kimi/upstream/kimi-slides/kimi-slides.zip"),
  assertExists("kimi/upstream/kimi-tools/darwin-arm64/kimi-slides"),
  assertExists("kimi/runtime/darwin-arm64/presentation-artifact-engine"),
  assertExists("kimi/dist/presentation-artifact-tool-0.1.0-local-darwin-arm64.tar.gz"),
  assertExists("kimi/test/one-page-roundtrip-smoke.mjs"),
]);

console.log("workspace layout smoke ok");
