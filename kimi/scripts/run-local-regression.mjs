#!/usr/bin/env node

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOL = path.join(ROOT, "bin", "presentation-artifact-tool");
const args = process.argv.slice(2);
const valueAfter = (flag) => {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
};

function run(command, commandArgs) {
  const result = spawnSync(command, commandArgs, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`Command failed: ${command} ${commandArgs.join(" ")}\n${result.stdout || ""}\n${result.stderr || ""}`);
  }
  return `${result.stdout || ""}${result.stderr || ""}`;
}

async function sha256(filePath) {
  return createHash("sha256").update(await readFile(filePath)).digest("hex");
}

async function treeIdentity(root) {
  const files = (await walk(root)).sort((a, b) => a.localeCompare(b));
  const records = [];
  let bytes = 0;
  for (const file of files) {
    const info = await stat(file);
    bytes += info.size;
    records.push(`${path.relative(root, file).split(path.sep).join("/")}\t${info.size}\t${await sha256(file)}`);
  }
  return {
    sha256: createHash("sha256").update(`${records.join("\n")}\n`).digest("hex"),
    bytes,
  };
}

async function walk(root) {
  const files = [];
  async function visit(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      else files.push(absolute);
    }
  }
  await visit(root);
  return files;
}

function countMatches(text, regex) {
  return [...text.matchAll(regex)].length;
}

function archiveMembers(filePath) {
  return run("/usr/bin/unzip", ["-Z1", filePath]).split(/\r?\n/).filter(Boolean);
}

function archiveXml(filePath, member) {
  return run("/usr/bin/unzip", ["-p", filePath, member]);
}

function inspectArchive(filePath) {
  const members = archiveMembers(filePath);
  const slideMembers = members.filter((item) => /^ppt\/slides\/slide\d+\.xml$/.test(item));
  const mediaMembers = members.filter((item) => /^ppt\/media\/[^/]+$/.test(item));
  const structuralMembers = members.filter((item) => /^ppt\/(?:slides|slideMasters|slideLayouts)\/[^/]+\.xml$/.test(item));
  let hiddenMarkers = 0;
  let masterGroups = 0;
  for (const member of structuralMembers) {
    const xml = archiveXml(filePath, member);
    hiddenMarkers += countMatches(xml, /(?:\bshow="0"|\bhidden="1")/g);
    if (member.startsWith("ppt/slideMasters/")) masterGroups += countMatches(xml, /<p:grpSp[ >]/g);
  }
  return { slideCount: slideMembers.length, mediaCount: mediaMembers.length, hiddenMarkers, masterGroups };
}

async function inspectConvertedMedia(root) {
  const files = (await walk(root)).filter((file) => /\/media\//.test(file));
  let emfWithPngExtension = 0;
  for (const file of files) {
    if (!file.toLowerCase().endsWith(".png")) continue;
    const bytes = await readFile(file);
    const isEmf = bytes.length > 44 && bytes[0] === 0x01 && bytes[1] === 0x00 &&
      bytes[40] === 0x20 && bytes[41] === 0x45 && bytes[42] === 0x4d && bytes[43] === 0x46;
    if (isEmf) emfWithPngExtension += 1;
  }
  return { fileCount: files.length, emfWithPngExtension };
}

async function main() {
  const input = path.resolve(valueAfter("--input") || process.env.PRESENTATION_ARTIFACT_LOCAL_FIXTURE || "");
  if (!input || input === path.resolve("")) {
    throw new Error("Pass --input <local.pptx|pptd-project> or set PRESENTATION_ARTIFACT_LOCAL_FIXTURE");
  }
  const inputInfo = await stat(input);
  const inputMode = inputInfo.isDirectory() ? "pptd-project" : inputInfo.isFile() ? "pptx" : "unsupported";
  if (inputMode === "unsupported") throw new Error("Local fixture must be a regular PPTX file or PPTD project directory");
  const referencePptx = valueAfter("--reference-pptx");
  const reference = referencePptx ? path.resolve(referencePptx) : null;
  if (reference && !(await stat(reference)).isFile()) throw new Error("Reference PPTX must be a regular file");

  const workspace = await mkdtemp(path.join(tmpdir(), "presentation-artifact-regression-"));
  const converted = path.join(workspace, "converted");
  const screenshots = path.join(workspace, "screenshots");
  const repackaged = path.join(workspace, "repackaged.pptx");
  const reopened = path.join(workspace, "reopened");
  const reportPath = path.join(ROOT, "dist", "local-regression-health.json");

  try {
    let source = converted;
    let before;
    if (inputMode === "pptx") {
      before = inspectArchive(input);
      run(TOOL, ["convert", input, "-o", converted]);
    } else {
      source = input;
      const sourceFiles = await walk(source);
      if (sourceFiles.filter((file) => file.endsWith(".pptd")).length !== 1) {
        throw new Error("PPTD fixture must contain exactly one .pptd entry file");
      }
      before = reference ? inspectArchive(reference) : {
        slideCount: sourceFiles.filter((file) => file.endsWith(".page")).length,
        mediaCount: sourceFiles.filter((file) => /\/media\//.test(file)).length,
        hiddenMarkers: null,
        masterGroups: null,
      };
    }
    const checkOutput = run(TOOL, ["check", source, "--level", "keep"]);
    run(TOOL, ["screenshot", source, "-o", screenshots]);
    run(TOOL, ["package", source, "-o", repackaged]);
    run(TOOL, ["convert", repackaged, "-o", reopened]);
    const reopenedCheckOutput = run(TOOL, ["check", reopened, "--level", "keep"]);

    const after = inspectArchive(repackaged);
    const convertedFiles = await walk(source);
    const screenshotFiles = (await walk(screenshots)).filter((file) => /\.(?:jpe?g|png)$/i.test(file));
    const reopenedFiles = await walk(reopened);
    const media = await inspectConvertedMedia(source);
    const fixtureIdentity = inputMode === "pptx"
      ? { sha256: await sha256(input), bytes: inputInfo.size }
      : await treeIdentity(input);
    const report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      fixture: {
        mode: inputMode,
        ...fixtureIdentity,
        contentCopiedIntoProject: false,
        referencePptxUsedForStructure: Boolean(reference),
      },
      before,
      conversion: {
        pptdEntries: convertedFiles.filter((file) => file.endsWith(".pptd")).length,
        pageFiles: convertedFiles.filter((file) => file.endsWith(".page")).length,
        media,
        screenshotCount: screenshotFiles.length,
        nonEmptyScreenshots: (await Promise.all(screenshotFiles.map((file) => stat(file)))).filter((item) => item.size > 0).length,
        errors: countMatches(checkOutput, /\[Error:/g),
        warnings: countMatches(checkOutput, /\[Warning:/g),
      },
      packageAndReopen: {
        pptxBytes: (await stat(repackaged)).size,
        slideCount: after.slideCount,
        mediaCount: after.mediaCount,
        pageFiles: reopenedFiles.filter((file) => file.endsWith(".page")).length,
        errors: countMatches(reopenedCheckOutput, /\[Error:/g),
        warnings: countMatches(reopenedCheckOutput, /\[Warning:/g),
      },
      knownFailures: {
        hiddenMasterParentGroup: {
          status: before.hiddenMarkers > 0 && before.masterGroups > 0 ? "fixture-may-exercise-known-failure" : "not-exercised-by-fixture",
          fixed: false,
          note: "Hidden state can be lost when a master parent group is flattened; aggregate conversion success does not prove fidelity.",
        },
        emfStoredWithPngExtension: {
          status: media.emfWithPngExtension > 0 ? "known-failure-observed" : "not-observed-in-fixture",
          fixed: false,
          observedCount: media.emfWithPngExtension,
        },
        screenshotFidelity: {
          status: "known-limitation",
          fixed: false,
          areas: ["icons", "gradient text", "some charts", "line spacing"],
        },
      },
      acceptance: {
        slideCountPreserved: before.slideCount === after.slideCount,
        convertedPageCountMatches: before.slideCount === convertedFiles.filter((file) => file.endsWith(".page")).length,
        reopenedPageCountMatches: after.slideCount === reopenedFiles.filter((file) => file.endsWith(".page")).length,
        screenshotCountMatches: before.slideCount === screenshotFiles.length,
        checkHasNoErrors: !/\[Error:/.test(checkOutput),
        reopenedCheckHasNoErrors: !/\[Error:/.test(reopenedCheckOutput),
      },
    };
    await mkdir(path.dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`${reportPath}\n`);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
