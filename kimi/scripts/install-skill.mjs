#!/usr/bin/env node

import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = path.join(PROJECT_ROOT, "skills", "presentations");
const TARGET = path.resolve(
  process.env.PRESENTATION_ARTIFACT_SKILL_HOME ||
    path.join(homedir(), ".enter", "skills", "presentation-artifact-tool"),
);

async function validateTree(root) {
  const required = [
    "SKILL.md",
    "agents/agent.yaml",
    "references/cli.md",
    "references/pptd.md",
    "references/fonts.md",
    "references/shapes.md",
  ];
  for (const relative of required) {
    const info = await stat(path.join(root, relative));
    if (!info.isFile()) throw new Error(`Missing skill file: ${relative}`);
  }
  try {
    await stat(path.join(root, "agents", "openai.yaml"));
    throw new Error("Host-specific agent metadata is not allowed");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const skill = await readFile(path.join(root, "SKILL.md"), "utf8");
  if (!skill.includes("name: presentations") || !skill.includes("presentation-artifact-tool")) {
    throw new Error("Skill contract is incomplete");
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
  await validateTree(SOURCE);
  await mkdir(path.dirname(TARGET), { recursive: true, mode: 0o755 });
  const stage = path.join(path.dirname(TARGET), `.${path.basename(TARGET)}.stage-${process.pid}-${Date.now()}`);
  const backup = path.join(path.dirname(TARGET), `.${path.basename(TARGET)}.backup-${process.pid}-${Date.now()}`);
  await rm(stage, { recursive: true, force: true });
  await cp(SOURCE, stage, { recursive: true, errorOnExist: true, force: false });
  await validateTree(stage);

  let hadTarget = false;
  try {
    await stat(TARGET);
    hadTarget = true;
    await rename(TARGET, backup);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  try {
    await rename(stage, TARGET);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (hadTarget) await rename(backup, TARGET);
    throw error;
  }
  if (hadTarget) {
    await rm(backup, { recursive: true, force: true }).catch((error) => {
      process.stderr.write(`warning: skill backup cleanup failed: ${error.message}\n`);
    });
  }

  process.stdout.write(`${TARGET}\n`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
