# office-artifact-tool workspace

This repository keeps two independent local artifact runtimes separated by source and distribution boundary.

## Partitions

- `codex/` — the publishable `office-artifact-tool` JavaScript/WASM package and its repository-only Office skills. Run package, test, and publish commands from this directory.
- `kimi/` — the private, local-only `presentation-artifact-tool` PPTD/PPTX runtime and presentations Skill. It targets `darwin-arm64` and is built independently from an authorized local source runtime.

The two partitions do not share runtime dependencies, do not replace each other's presentation Skill, and are never bundled into the same npm artifact.

## Verification

```sh
npm test
npm run test:pack
```

These root commands validate the workspace layout and the publishable Codex package. Kimi requires its local runtime to be materialized before its real-engine suite:

```sh
npm --prefix kimi run extract
npm --prefix kimi run verify
npm --prefix kimi test
npm --prefix kimi run test:pack
npm --prefix kimi run audit
```

## Publishing boundary

Only `codex/` is publishable. The workspace root and `kimi/` are private and repository-only.
