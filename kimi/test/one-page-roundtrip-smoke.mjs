import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.resolve(process.env.PRESENTATION_ARTIFACT_TOOL || path.join(ROOT, "bin", "presentation-artifact-tool"));

function run(args, options = {}) {
  const result = spawnSync(TOOL, args, {
    encoding: "utf8",
    env: { ...process.env, ...(options.env || {}) },
  });
  assert.equal(
    result.status,
    0,
    `command failed: ${TOOL} ${args.join(" ")}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

async function filesRecursively(root) {
  const output = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else output.push(absolute);
    }
  }
  await visit(root);
  return output;
}

export async function createOnePageDeck(parent, name = "one-page") {
  const deck = path.join(parent, name);
  await mkdir(path.join(deck, "pages"), { recursive: true });
  await writeFile(
    path.join(deck, `${name}.pptd`),
    `version: v2\ntitle: Presentation Artifact Tool\nsize: [960, 540]\ntheme:\n  colors:\n    ink: \"#172033\"\n    accent: \"#2F6BFF\"\n    paper: \"#F5F7FB\"\n  textStyles:\n    title:\n      fontSize: 48\n      fontFamily: {latin: \"HedvigLettersSans\", ea: \"MiSans\"}\n      bold: true\n      color: \"$ink\"\n    body:\n      fontSize: 22\n      fontFamily: {latin: \"Liter\", ea: \"MiSans\"}\n      color: \"$ink\"\npages:\n  - pages/page-1.page\n`,
  );
  await writeFile(
    path.join(deck, "pages", "page-1.page"),
    `pageType: cover\nbackground: {type: solid, color: \"$paper\"}\nelements:\n  - elementId: accent-rule\n    elementType: shape\n    bounds: [72, 72, 10, 396]\n    shapeName: rect\n    fill: {type: solid, color: \"$accent\"}\n  - elementId: title\n    elementType: text\n    bounds: [122, 142, 710, 120]\n    content:\n      style: \"$title\"\n      align: [left, middle]\n      text: |\n        Local presentations, fully editable\n  - elementId: subtitle\n    elementType: text\n    bounds: [126, 292, 620, 72]\n    content:\n      style: \"$body\"\n      lineHeight: 1.3\n      text: |\n        PPTD source → validation → visual review → PPTX\n  - elementId: label\n    elementType: text\n    bounds: [126, 418, 300, 30]\n    content:\n      fontSize: 14\n      fontFamily: \"Liter\"\n      color: \"#667085\"\n      letterSpacing: 1.5\n      text: ROUNDTRIP SMOKE TEST\n`,
  );
  return deck;
}

export async function runOnePageRoundtrip(workspace, tool = TOOL) {
  assert.equal(tool, TOOL, "alternate tool paths are not supported by this helper");
  const deck = await createOnePageDeck(workspace);
  const sourceShots = path.join(workspace, "source-shots");
  const pptx = path.join(workspace, "one-page.pptx");
  const reopened = path.join(workspace, "reopened");
  const reopenedShots = path.join(workspace, "reopened-shots");

  run(["check", deck, "--level", "keep"]);
  run(["screenshot", deck, "-o", sourceShots]);
  run(["package", deck, "-o", pptx]);
  run(["convert", pptx, "-o", reopened]);
  run(["check", reopened, "--level", "keep"]);
  run(["screenshot", reopened, "-o", reopenedShots]);

  assert.ok((await stat(pptx)).size > 0, "PPTX is empty");
  const sourceImages = (await filesRecursively(sourceShots)).filter((file) => /\.(?:jpe?g|png)$/i.test(file));
  const reopenedImages = (await filesRecursively(reopenedShots)).filter((file) => /\.(?:jpe?g|png)$/i.test(file));
  assert.equal(sourceImages.length, 1, "expected one source screenshot");
  assert.equal(reopenedImages.length, 1, "expected one reopened screenshot");
  assert.ok((await stat(sourceImages[0])).size > 0, "source screenshot is empty");
  assert.ok((await stat(reopenedImages[0])).size > 0, "reopened screenshot is empty");

  const reopenedFiles = await filesRecursively(reopened);
  const entry = reopenedFiles.find((file) => file.endsWith(".pptd"));
  assert.ok(entry, "reopened PPTD entry is missing");
  const pageFiles = reopenedFiles.filter((file) => file.endsWith(".page"));
  assert.equal(pageFiles.length, 1, "reopened slide count changed");
  const text = `${await readFile(entry, "utf8")}\n${await readFile(pageFiles[0], "utf8")}`;
  assert.match(text, /Local presentations, fully editable/);

  return { deck, pptx, sourceImages, reopened, reopenedImages };
}

test("one-page PPTD packages and reopens", async (t) => {
  try {
    await stat(TOOL);
  } catch {
    t.skip("launcher has not been built");
    return;
  }
  const workspace = await mkdtemp(path.join(tmpdir(), "presentation-artifact-roundtrip-"));
  await runOnePageRoundtrip(workspace);
});
