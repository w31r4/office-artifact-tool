---
name: presentations
description: Create, edit, inspect, convert, render, validate, and package editable presentations with the local presentation-artifact-tool runtime. Use for .pptx or .pptd files, slide creation or revision, PPTX-to-PPTD conversion, PPTD-to-PPTX delivery, slide screenshots or contact sheets, presentation QA, and editable posters or infographics that should be delivered as presentation files.
---

# Presentations

Use `presentation-artifact-tool` as the only presentation runtime. Work with PPTD as the editable source and deliver ordinary files; do not depend on a desktop UI, cloud editor, account, token, or another Office-generation library.

## Read the right references

- Read `references/cli.md` before invoking the runtime.
- Read `references/pptd.md` before creating or structurally editing PPTD.
- Read `references/fonts.md` when choosing fonts or debugging substitutions.
- Read `references/shapes.md` for supported shapes and styling.
- Read `references/slides-categories.md` and the matching file below `references/slides-categories/` when choosing a layout category.
- Read `references/general-poster.md` for editable posters and infographics.

## Required workflow

1. **Inspect inputs and define deliverables.** Preserve the original file. Decide which `.pptd`, `.pptx`, and visual-review files the user needs.
2. **Create an editable PPTD source.** Convert an existing PPTX or author PPTD v2 directly. Keep source and generated outputs in the task workspace.
3. **Edit structurally.** Parse and serialize complex YAML. Never use broad string replacement across a PPTD document. A narrowly scoped text edit is acceptable only when immediately followed by `check`.
4. **Validate source.** Run `presentation-artifact-tool check --level keep` using the exact argument order in `references/cli.md`. Resolve every error before continuing; review warnings rather than hiding them.
5. **Render and inspect.** Run `screenshot`, then inspect every slide or a contact sheet for clipping, overlap, missing text, broken media, and layout imbalance. Rendering is a visual check, not the sole fidelity proof.
6. **Package PPTX.** Run `package` to create the requested `.pptx`. Packaging from PPTD is allowed and required for PPTX delivery.
7. **Reopen the output.** Convert the generated PPTX back to PPTD, run `check`, and render it again. Confirm slide count, important text, and major visual elements.
8. **Deliver normal files.** Return at least the requested `.pptx`; also retain or deliver the `.pptd` source so the work remains editable. Include screenshots or an overview when visual acceptance matters.

Do not declare success from command exit codes alone. Both source validation and packaged-output reopening must pass.

## Task routing

### Create a new deck

- Translate the narrative into a slide outline before writing shapes.
- Choose a coherent layout category and typography system.
- Build PPTD v2 with stable IDs and explicit geometry.
- Follow the required validation, rendering, packaging, and reopening workflow.

### Edit an existing PPTX

- Convert the PPTX to PPTD first.
- Preserve unrelated slides, notes, media, and theme information where the format exposes them.
- Make structural changes through parsed data.
- Compare pre/post slide count and important content before delivery.

### Read or review a deck

- Convert to PPTD for structural inspection.
- Use `check` for document issues and `screenshot` for visual review.
- Treat screenshots as an aid: charts, icons, gradient text, and line spacing can differ from the final PPTX renderer.

### Create an editable poster or infographic

- Use one slide unless the user asks otherwise.
- Read `references/general-poster.md`.
- Keep text and visual elements editable; package to PPTX and include a rendered preview.

## Quality rules

- Keep all text inside safe bounds and avoid accidental overlap.
- Prefer a small, consistent type scale and aligned grid.
- Use supported fonts from `references/fonts.md` when reproducibility matters.
- Preserve aspect ratio for images and avoid low-resolution stretching.
- Make charts legible without relying on a screenshot renderer to reproduce every native effect.
- Record any known fidelity limitation instead of presenting it as fixed.
- Never fall back to another presentation engine merely because a command fails; inspect the runtime error and correct the PPTD or invocation.

## Command discipline

- Run `presentation-artifact-tool <subcommand> --help` when a flag is uncertain.
- Quote every path.
- Write outputs to new paths until validation completes.
- Preserve intermediate PPTD and screenshots through final QA.
- Do not mutate an installed runtime or its font directory.
