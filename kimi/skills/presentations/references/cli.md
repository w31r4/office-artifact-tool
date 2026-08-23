# Presentation Artifact Tool CLI

Use the installed `presentation-artifact-tool` command. It forwards directly to the local native engine and does not require a desktop application, account, network service, or token.

Run `presentation-artifact-tool <command> --help` if an option is uncertain. Quote every path.

## convert — PPTX to PPTD

```bash
presentation-artifact-tool convert "path/deck.pptx"
presentation-artifact-tool convert "path/deck.pptx" -o "path/output"
```

Syntax: `convert <filePath> [-o <outputDir>]`.

If `-o` is omitted, a same-name directory is created beside the input. A converted project normally contains:

```text
deck/
  deck.pptd
  pages/
    page-1.page
  media/
    <hash>.png
```

Embedded media is extracted and page references are rewritten relative to the PPTD project.

A valid OOXML archive may still contain legacy structures the converter cannot ingest. If `convert` exits non-zero without diagnostics, preserve the original, record an input-compatibility failure, and do not claim conversion succeeded. When a trusted PPTD source already exists, validate and package that source instead; this does not prove the original PPTX is convertible.

## check — validate PPTD

```bash
presentation-artifact-tool check "path/deck" --level keep
presentation-artifact-tool check "path/deck" -p 1,3 -s all --level keep
presentation-artifact-tool check "path/deck" -p 2-10 --level keep
```

Syntax: `check <dirPath> [options]`.

Options:

- `-i, --input <path>`: alternate input form accepted by the engine.
- `-p, --page <spec>`: `all`, `3`, `1,3`, or `2-10`.
- `-s, --severity <spec>`: `all`, `error`, `warning`, or issue names such as `MissingField,SrcNotFound`.
- `--level <keep|auto>`: `keep` reports without changing files; `auto` applies deterministic repairs. Use `keep` for acceptance checks.

Important issue classes include YAML parsing and file-read errors, missing or invalid fields, unknown fields, invalid theme references, missing pages or media, out-of-bounds elements, text overflow/underfill/occlusion/drift, and invalid values.

Text checks use approximated dimensions. Inspect screenshots as well as diagnostics.

## screenshot — render visual review images

```bash
presentation-artifact-tool screenshot "path/deck" -o "path/screenshots"
presentation-artifact-tool screenshot "path/deck" -p 1,3,5 -o "path/screenshots"
presentation-artifact-tool screenshot "path/deck.pptx" -o "path/screenshots"
```

Syntax: `screenshot <input> [-o <outputDir>] [-p <spec>] [--font-dir <path>]`.

The input may be a PPTD project directory, a `.pptd` file, or a `.pptx`. The native runtime currently emits JPEG slide images even when older examples use `.png` names. Do not assume an extension; enumerate the actual output files and verify that each expected page is non-empty.

Options:

- `-p, --page <spec>`: page numbers, 1-based.
- `--page-id <ids>`: comma-separated PPTD page IDs.
- `-o, --output <path>`: output directory.
- `--font-dir <path>`: persistent font work directory. Normally omit this so the engine discovers the packaged fonts beside its executable.

Rendering has known fidelity limits for some icons, gradient text, chart kinds, and line spacing. Treat it as visual QA, not proof that the packaged PPTX is identical in every renderer.

## package — PPTD to PPTX

```bash
presentation-artifact-tool package "path/deck" -o "path/deck.pptx"
```

Syntax: `package <dirPath> [-o <outputPath>]`. `export` is an engine alias, but use `package` in repeatable workflows.

Always run `check --level keep` before packaging. After packaging, convert the output PPTX into a new directory, check it, and render it again:

```bash
presentation-artifact-tool convert "path/deck.pptx" -o "path/reopened"
presentation-artifact-tool check "path/reopened" --level keep
presentation-artifact-tool screenshot "path/reopened" -o "path/reopened-screenshots"
```

## Minimal acceptance sequence

```bash
presentation-artifact-tool check "path/deck" --level keep
presentation-artifact-tool screenshot "path/deck" -o "path/source-screenshots"
presentation-artifact-tool package "path/deck" -o "path/deck.pptx"
presentation-artifact-tool convert "path/deck.pptx" -o "path/reopened"
presentation-artifact-tool check "path/reopened" --level keep
presentation-artifact-tool screenshot "path/reopened" -o "path/reopened-screenshots"
```

A successful exit is necessary but not sufficient. Confirm slide count, important text, non-empty visual outputs, and major layout elements after reopening.
