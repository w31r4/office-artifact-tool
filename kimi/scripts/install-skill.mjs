#!/usr/bin/env node

import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { EXPECTED_SKILL_TREE_SHA256, inventoryTree } from "./scan-local-source.mjs";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const original = args.includes("--original");
const search = args.includes("--search");
const unknown = args.filter((arg) => arg !== "--original" && arg !== "--search");
if (unknown.length > 0) throw new Error(`Unknown arguments: ${unknown.join(", ")}`);
if (original && search) throw new Error("Choose only one skill profile: --original or --search");

const profile = search
  ? {
      source: path.join(PROJECT_ROOT, "skills", "kimi-image-search"),
      target: path.resolve(
        process.env.KIMI_IMAGE_SEARCH_SKILL_HOME || path.join(homedir(), ".enter", "skills", "kimi-image-search"),
      ),
      required: [
        "SKILL.md",
        "agents/openai.yaml",
        "references/protocol.md",
        "scripts/search_image.py",
      ],
    }
  : original
  ? {
      source: path.join(PROJECT_ROOT, "skills", "presentations"),
      target: path.resolve(
        process.env.KIMI_SLIDES_SKILL_HOME || path.join(homedir(), ".enter", "skills", "kimi-slides"),
      ),
      required: [
        "SKILL.md",
        "reference/cli.md",
        "reference/pptd.md",
        "reference/fonts.md",
        "reference/shapes.md",
        "reference/general-poster.md",
        "reference/slides_categories.md",
        "reference/slides_categories/analysis-decision.md",
        "reference/slides_categories/business-plan.md",
        "reference/slides_categories/management-report.md",
        "reference/slides_categories/academic-research.md",
        "reference/slides_categories/education-training.md",
        "reference/slides_categories/tech-engineering.md",
        "reference/slides_categories/brand-creative.md",
      ],
    }
  : {
      source: path.join(PROJECT_ROOT, "skills", "presentation-artifact-tool"),
      target: path.resolve(
        process.env.PRESENTATION_ARTIFACT_SKILL_HOME ||
          path.join(homedir(), ".enter", "skills", "presentation-artifact-tool"),
      ),
      required: [
        "SKILL.md",
        "agents/agent.yaml",
        "references/cli.md",
        "references/pptd.md",
        "references/fonts.md",
        "references/shapes.md",
      ],
    };

async function validateTree(root) {
  for (const relative of profile.required) {
    const info = await stat(path.join(root, relative));
    if (!info.isFile()) throw new Error(`Missing skill file: ${relative}`);
  }

  const skill = await readFile(path.join(root, "SKILL.md"), "utf8");
  if (search) {
    if (!skill.includes("name: kimi-image-search") || !skill.includes("search_image")) {
      throw new Error("Kimi image search Skill contract is incomplete");
    }
  } else if (original) {
    if (!skill.includes("name: kimi-slides") || !skill.includes("<KIMI_REF type=\"kimi-slides\"")) {
      throw new Error("Original Kimi Skill contract is incomplete");
    }
    const inventory = await inventoryTree(root);
    if (inventory.sha256 !== EXPECTED_SKILL_TREE_SHA256) {
      throw new Error(
        `Original Kimi Skill tree drifted: expected ${EXPECTED_SKILL_TREE_SHA256}, got ${inventory.sha256}`,
      );
    }
  } else {
    try {
      await stat(path.join(root, "agents", "openai.yaml"));
      throw new Error("Host-specific agent metadata is not allowed");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!skill.includes("name: presentations") || !skill.includes("presentation-artifact-tool")) {
      throw new Error("Host-neutral Skill contract is incomplete");
    }
  }

  async function visit(current, relative = "") {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const child = path.join(relative, entry.name);
      const info = await lstat(absolute);
      if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
        throw new Error(`Refusing non-regular skill entry: ${child}`);
      }
      if (info.isDirectory()) await visit(absolute, child);
    }
  }
  await visit(root);
}

async function main() {
  await validateTree(profile.source);
  await mkdir(path.dirname(profile.target), { recursive: true, mode: 0o755 });
  const stage = path.join(
    path.dirname(profile.target),
    `.${path.basename(profile.target)}.stage-${process.pid}-${Date.now()}`,
  );
  const backup = path.join(
    path.dirname(profile.target),
    `.${path.basename(profile.target)}.backup-${process.pid}-${Date.now()}`,
  );
  await rm(stage, { recursive: true, force: true });
  await cp(profile.source, stage, { recursive: true, errorOnExist: true, force: false });
  await validateTree(stage);

  let hadTarget = false;
  try {
    await stat(profile.target);
    hadTarget = true;
    await rename(profile.target, backup);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    await rename(stage, profile.target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (hadTarget) await rename(backup, profile.target);
    throw error;
  }
  if (hadTarget) {
    await rm(backup, { recursive: true, force: true }).catch((error) => {
      process.stderr.write(`warning: skill backup cleanup failed: ${error.message}\n`);
    });
  }

  process.stdout.write(`${profile.target}\n`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
