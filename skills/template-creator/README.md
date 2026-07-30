# Template Creator

Create or update reusable local Office templates from a reference `.docx`, `.pptx`, or `.xlsx` file and one representative PNG preview.

## Location and ownership

The creator writes user templates below:

```text
${OFFICE_ARTIFACT_HOME:-~/.office-artifact-tool}/skills/
```

Set `OFFICE_ARTIFACT_HOME` to choose another local root. Each template retains byte-identical copies of an accepted Office reference and PNG preview; choose an appropriate local storage location before creating one. User-owned reference, preview, and template content are preserved as supplied. The creator validates supported Office structure and PNG integrity, but does not rewrite or reject user content based on wording, branding, or embedded metadata.

## Create

Provide one supported Office reference, a valid PNG preview, a concise display name, and an intended-use description:

```sh
node skills/template-creator/skills/template-creator/scripts/create-template-skill.mjs \
  --reference-path /absolute/path/reference.pptx \
  --preview-path /absolute/path/preview.png \
  --display-name "Quarterly business review" \
  --description "Create a quarterly business review from the saved deck layout."
```

The command returns JSON containing the created template name, artifact kind, and local path. It selects a numbered name rather than overwriting an existing template.

## Update

Updates require the exact template name and preserve other skill-owned files:

```sh
node skills/template-creator/skills/template-creator/scripts/create-template-skill.mjs \
  --mode update \
  --skill-name artifact-template-quarterly-business-review \
  --reference-path /absolute/path/updated-reference.pptx \
  --preview-path /absolute/path/updated-preview.png \
  --display-name "Quarterly business review" \
  --description "Create a quarterly business review from the updated deck layout."
```

The creator validates artifact kind consistency, stages changes beside the final directory, and replaces an updated template atomically with rollback if placement fails. A per-home write lock prevents concurrent template writes.

## Generated template layout

```text
$OFFICE_ARTIFACT_HOME/skills/artifact-template-<slug>/
├── SKILL.md
├── artifact-template.json
├── agents/agent.yaml
└── assets/
    ├── reference.docx | reference.pptx | reference.xlsx
    └── preview.png
```

`artifact-template.json` records the supported kind and paths to the retained reference and preview. The creator validates the reference as a structurally valid Office Open XML package and validates PNG structure and CRCs before retaining the supplied bytes unchanged. The package's strict neutrality audit applies to checked-in release assets, not user-owned local template payloads.
