import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const skillRoot = path.join(repoRoot, "skills", "kimi-image-search");
const wrapper = path.join(skillRoot, "scripts", "search_image.py");
const protocol = path.join(skillRoot, "references", "protocol.md");
const report = path.join(repoRoot, "reports", "kimi-image-search-analysis.md");

test("Kimi image search skill is documented without placeholders", () => {
  const skill = readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
  assert.match(skill, /name:\s*kimi-image-search/);
  assert.match(skill, /search_image/);
  assert.doesNotMatch(skill, /TODO/);
  assert.ok(existsSync(path.join(skillRoot, "agents", "openai.yaml")));
  assert.ok(existsSync(protocol));
  assert.ok(existsSync(report));
});

test("Kimi image search wrapper dry-runs text image search", () => {
  const result = spawnSync("python3", [
    wrapper,
    "--dry-run",
    "--keyword",
    "modern office workspace",
    "--page-size",
    "8",
    "--engine",
    "image",
    "--enable-image-clip",
    "--enable-image-moderation",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.body.method, "search_image");
  assert.deepEqual(payload.body.params.keywords, ["modern office workspace"]);
  assert.deepEqual(payload.body.params.engines, [52]);
  assert.equal(payload.body.params.page_size, 8);
  assert.equal(payload.body.params.enable_image_clip, true);
  assert.equal(payload.body.params.enable_image_moderation, true);
  assert.equal(payload.headers.Authorization, "<redacted>");
});

test("Kimi image search wrapper dry-runs reverse-image search", () => {
  const result = spawnSync("python3", [
    wrapper,
    "--dry-run",
    "--image-url",
    "https://example.com/reference.jpg",
    "--page-size",
    "10",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.body.params.keywords, ["https://example.com/reference.jpg"]);
  assert.deepEqual(payload.body.params.engines, [38]);
  assert.equal(payload.body.params.page_size, 10);
});

test("Kimi image search analysis records key evidence and limits", () => {
  const text = readFileSync(report, "utf8");
  for (const token of [
    "agent-gw",
    "search.v3.SearchImageRequest",
    "SEARCH_ENGINE_IMAGE",
    "SEARCH_ENGINE_SERPER_GOOGLE_LENS",
    "enable_image_clip",
    "Kimi slides",
    "本地包没有下发",
  ]) {
    assert.match(text, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("install-skill supports the Kimi image search profile", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "kimi-search-install-"));
  try {
    const target = path.join(dir, "kimi-image-search");
    const result = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "install-skill.mjs"), "--search"], {
      encoding: "utf8",
      env: { ...process.env, KIMI_IMAGE_SEARCH_SKILL_HOME: target },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), target);
    assert.ok(statSync(path.join(target, "SKILL.md")).isFile());
    assert.ok(statSync(path.join(target, "scripts", "search_image.py")).isFile());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
