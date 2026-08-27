# office-artifact-tool workspace

This repository keeps two independent local artifact runtimes separated by source and distribution boundary.

## Partitions

- `codex/` — the publishable `office-artifact-tool` JavaScript/WASM package and its repository-only Office skills. Run package, test, and publish commands from this directory.
- `kimi/` — private, repository-only Kimi-derived research and local tooling: tracked `darwin-arm64` PPTD/PPTX runtime binary, required fonts, distributable runtime archive, upstream Kimi `kimi-slides` binary/template snapshot, the exact original `kimi-slides` Skill tree, and Kimi search wrappers/reports. The packaged presentation runtime is built independently from the local Kimi source runtime.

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
