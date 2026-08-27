---
name: kimi-image-search
description: Search images and reverse-search by image URL through Kimi agent-gw. Use when preparing presentation imagery, inspecting Kimi image-search behavior, collecting image candidates with source attribution, comparing search vs image generation, or needing Kimi-compatible search_image request/response payloads for PPTD media selection.
---

# Kimi Image Search

Use the Kimi agent-gw `search_image` tool to collect image candidates for presentation or visual artifact work. This Skill is repository-only and requires caller-provided Kimi agent-gw credentials for live network calls; never embed API keys in generated files or reports.

## Quick workflow

1. Define the visual need as one or more concise keywords. For reverse-image search, pass a public image URL as the keyword and prefer the Google Lens engine.
2. Run the wrapper in dry-run mode first to inspect the exact `/v1/tools` payload.
3. Run the live request only when `KIMI_API_KEY` or `~/.kimi/agent-gw.json` is configured.
4. Normalize returned images before using them in PPTD: keep `thumbnail`, `original`, `internal_url` if present, source title, source URL, dimensions, and score.
5. For presentation use, download selected images into the deck `media/` directory when reproducibility matters; otherwise PPTD also accepts HTTPS URLs in `Image.src` and `ImageFill.src`.
6. Cite `meta.source_url` or the UI-facing source URL alongside the slide asset inventory.

## Commands

Dry run a text search payload:

```sh
python3 skills/kimi-image-search/scripts/search_image.py \
  --dry-run \
  --keyword "modern office workspace" \
  --page-size 8 \
  --engine image \
  --enable-image-clip \
  --enable-image-moderation
```

Dry run reverse-image search:

```sh
python3 skills/kimi-image-search/scripts/search_image.py \
  --dry-run \
  --image-url "https://example.com/reference.jpg" \
  --engine serper-google-lens \
  --page-size 10
```

Live call with environment configuration:

```sh
export KIMI_API_KEY="..."
python3 skills/kimi-image-search/scripts/search_image.py \
  --keyword "solar panel factory" \
  --page-size 12 \
  --engine image
```

The script resolves configuration in the same order as the extracted Kimi SDK: explicit CLI flags, environment variables (`KIMI_API_KEY`, `KIMI_BASE_URL`, `KIMI_CHAT_ID`), then `~/.kimi/agent-gw.json`.

## References

- Read `references/protocol.md` for the extracted request/response contract, engine IDs, and output normalization rules.
- Read `../../reports/kimi-image-search-analysis.md` for the full investigation report and evidence paths.

## Boundaries

- This Skill wraps Kimi's cloud image-search tool. It does not contain Kimi's server-side provider implementation, CLIP model, moderation rules, or private credentials.
- Do not treat search results as local bundled assets until downloaded and recorded in the artifact workspace.
- Keep image search separate from image generation. Use `search_image` for existing web/source imagery and Kimi's `generate_image` tool only for generated media.