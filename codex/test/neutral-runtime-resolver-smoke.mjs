import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  ensureArtifactToolWorkspace,
  runtimeNodeModulesCandidates,
} from "../skills/presentations/skills/presentations/container_tools/artifact_tool_utils.mjs";

const packageRoot = path.resolve(import.meta.dirname, "..");
const runtimeToolsDirectory = path.join(
  packageRoot,
  "skills/presentations/skills/presentations/container_tools",
);
const root = await fs.mkdtemp(path.join(os.tmpdir(), "office-artifact-runtime-resolver-"));
const runtimeRoot = path.join(root, "runtime");
const nodeModules = path.join(runtimeRoot, "node", "node_modules");
const workspace = path.join(root, "workspace");
const previous = {
  runtimeRoot: process.env.OFFICE_ARTIFACT_RUNTIME_ROOT,
  nodeModules: process.env.OFFICE_ARTIFACT_NODE_MODULES,
  nodePath: process.env.NODE_PATH,
};

function restore(name, value) {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function runPython() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON ?? "python3", ["-c", [
      "import pathlib, sys",
      `sys.path.insert(0, ${JSON.stringify(runtimeToolsDirectory)})`,
      "import runtime_tools",
      "print(runtime_tools.dependency_root())",
    ].join("; ")], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

try {
  await fs.mkdir(nodeModules, { recursive: true });
  await fs.mkdir(path.join(runtimeRoot, "python", "bin"), { recursive: true });
  await fs.symlink(packageRoot, path.join(nodeModules, "office-artifact-tool"));

  process.env.OFFICE_ARTIFACT_RUNTIME_ROOT = runtimeRoot;
  delete process.env.OFFICE_ARTIFACT_NODE_MODULES;
  delete process.env.NODE_PATH;

  assert.deepEqual(runtimeNodeModulesCandidates(), [nodeModules]);
  const initialized = await ensureArtifactToolWorkspace(workspace);
  assert.equal(initialized.packageDir, path.join(nodeModules, "office-artifact-tool"));
  const linkedPackage = path.join(workspace, "node_modules", "office-artifact-tool");
  assert.equal(await fs.realpath(linkedPackage), packageRoot);

  const python = await runPython();
  assert.equal(python.code, 0, python.stderr);
  assert.equal(await fs.realpath(python.stdout.trim()), await fs.realpath(runtimeRoot));

  console.log("neutral runtime resolver smoke ok");
} finally {
  restore("OFFICE_ARTIFACT_RUNTIME_ROOT", previous.runtimeRoot);
  restore("OFFICE_ARTIFACT_NODE_MODULES", previous.nodeModules);
  restore("NODE_PATH", previous.nodePath);
  await fs.rm(root, { force: true, recursive: true });
}
