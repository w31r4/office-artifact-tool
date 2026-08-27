import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import {
  EXPECTED_SKILL_TREE_SHA256,
  inventoryTree,
} from "../scripts/scan-local-source.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");
const originalRoot = path.join(repoRoot, "skills", "presentations");
const appRoot = "/Applications/Kimi.app/Contents/Resources/resources/daimon-bundle/app/daimon/assets/builtin-skills/kimi-slides";

test("original Kimi Skill tree matches the recorded source build", async () => {
  const inventory = await inventoryTree(originalRoot);
  assert.equal(inventory.fileCount, 14);
  assert.equal(inventory.sha256, EXPECTED_SKILL_TREE_SHA256);
  assert.equal(inventory.files.some((file) => file.path === "SKILL.md"), true);
  assert.equal(inventory.files.some((file) => file.path === "reference/slides_categories/brand-creative.md"), true);
});

test("original Kimi Skill is byte-identical to the installed app when available", async (t) => {
  let appInventory;
  try {
    appInventory = await inventoryTree(appRoot);
  } catch (error) {
    if (error.code === "ENOENT") {
      t.skip("Kimi.app source Skill is not installed");
      return;
    }
    throw error;
  }

  const originalInventory = await inventoryTree(originalRoot);
  assert.deepEqual(
    originalInventory.files.map(({ path: filePath, kind, bytes, sha256 }) => ({ filePath, kind, bytes, sha256 })),
    appInventory.files.map(({ path: filePath, kind, bytes, sha256 }) => ({ filePath, kind, bytes, sha256 })),
  );
});
