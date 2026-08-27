import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "..");
const auditor = path.join(repoRoot, "scripts", "audit-neutral-output.py");
const skillRoot = path.join(repoRoot, "skills", "presentation-artifact-tool");

function readIfExists(relative) {
  const file = path.join(skillRoot, relative);
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
}

function frontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text || "");
  return match ? match[1] : null;
}

// Collected task-facing text used to check the workflow vocabulary.
function collectSkillText() {
  const parts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        parts.push(fs.readFileSync(abs, "utf8"));
      }
    }
  };
  if (fs.existsSync(skillRoot)) walk(skillRoot);
  return parts.join("\n");
}

test("SKILL.md frontmatter advertises the pptx/pptd/poster triggers", () => {
  const skill = readIfExists("SKILL.md");
  assert.ok(skill, "skills/presentation-artifact-tool/SKILL.md must exist");
  const fm = frontmatter(skill);
  assert.ok(fm, "SKILL.md must start with a YAML frontmatter block");
  assert.match(fm, /\bname:\s*presentations\b/, "frontmatter name must be 'presentations'");
  assert.match(fm, /pptx/i, "frontmatter must trigger on pptx");
  assert.match(fm, /pptd/i, "frontmatter must trigger on pptd");
  assert.match(fm, /poster/i, "frontmatter must trigger on poster");
});

test("Skill names the host-neutral presentation-artifact-tool command", () => {
  const skill = readIfExists("SKILL.md");
  assert.ok(skill, "SKILL.md must exist");
  assert.match(skill, /presentation-artifact-tool/, "SKILL.md must reference the tool command");
  const cli = readIfExists("references/cli.md");
  assert.ok(cli, "references/cli.md must exist");
  assert.match(cli, /presentation-artifact-tool/, "cli.md must document the tool command");
});

test("Skill documents the check/screenshot/package/convert workflow", () => {
  const text = collectSkillText();
  for (const verb of ["check", "screenshot", "package", "convert"]) {
    assert.match(text, new RegExp(`\\b${verb}\\b`, "i"), `workflow must include the '${verb}' step`);
  }
});

test("Skill ships the host-neutral agents/agent.yaml and no host-specific metadata", () => {
  assert.ok(
    fs.existsSync(path.join(skillRoot, "agents", "agent.yaml")),
    "agents/agent.yaml must exist",
  );
  assert.ok(
    !fs.existsSync(path.join(skillRoot, "agents", "openai.yaml")),
    "agents/openai.yaml (host-specific metadata) must be absent",
  );
});

test("Skill tree is free of prohibited source/host markers", () => {
  assert.ok(fs.existsSync(auditor), "audit-neutral-output.py must exist");
  const result = spawnSync("python3", [auditor, "--skill", skillRoot, "--json"], { encoding: "utf8" });
  assert.equal(result.error, undefined, `auditor spawn error: ${result.error}`);
  let report = null;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    /* fall through to raw assertion */
  }
  assert.equal(
    result.status,
    0,
    `skill must contain no source markers; stdout=${result.stdout} stderr=${result.stderr}`,
  );
  if (report) assert.equal(report.findingCount, 0);
});
