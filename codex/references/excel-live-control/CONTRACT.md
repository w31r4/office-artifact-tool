# Connected Excel Control Reference

This is **reference-only material** for a future connected-document host integration. It is not an installed skill, does not declare a connector, and must not be presented as a currently runnable Office Artifact capability.

## Boundary

Use local `Spreadsheets` artifact authoring for ordinary `.xlsx`, `.csv`, and `.tsv` work. A future live route is appropriate only when a host explicitly supplies a connected Microsoft Excel session for an already open workbook.

The future host owns application setup, authentication, connection lifecycle, and workbook persistence. This reference does not specify an add-in, account provider, marketplace listing, or external service.

## Required host contract

A host must expose all of the following before live control is enabled:

1. **Session discovery**: return Excel sessions with a stable opaque session ID, workbook title or user-visible identity, workbook lifecycle revision, and surface type.
2. **Command schema discovery**: return the currently supported commands and argument schemas for one selected session.
3. **Idempotent command execution**: execute a schema-valid command against one exact session ID using a caller-stable idempotency key.
4. **Read-back verification**: support reading ranges, formulas, sheet metadata, and a rendered range or comparable visual output.
5. **Lifecycle notifications or rediscovery**: allow the caller to detect workbook rename/save-as, restart, recovery, reconnect, or session replacement.

Do not invent a command that the selected session has not advertised.

## Setup and selection state machine

Complete these gates in order. A later gate never proves an earlier gate.

1. **Application available** — Microsoft Excel is running and an actual workbook grid is visible.
2. **Target unambiguous** — identify the intended workbook by title and, if relevant, the active sheet/range. Do not assume the frontmost workbook is correct.
3. **Connection ready** — the host reports that its Excel bridge is installed, open, authenticated, and eligible for the current workbook.
4. **Live capability ready** — schema discovery is available in the current agent context.
5. **Session selected** — exactly one session matches the intended workbook, or the user resolves the ambiguity.

If any gate fails, explain the specific missing prerequisite and wait. Do not silently switch to local file authoring, send a command to another workbook, or edit cells through screen automation.

## Session safety

- Rediscover the session after rename/save-as, recovery, application restart, bridge reload, reconnect, or a stale-session error.
- Never reuse a session ID based only on a matching workbook title.
- If several sessions match, require the user to identify the target rather than guessing.
- Retry a registration or bridge refresh at most once after a lifecycle change. Do not loop indefinitely.
- Keep screen automation limited to application focus and target confirmation; perform workbook reads/writes only through the connected-document contract.

## Command discipline

Before every live mutation:

1. Load the selected session's current command schemas.
2. Choose a directly advertised workbook operation whenever possible.
3. Pass the exact session ID, schema-valid arguments, and a stable idempotency key.
4. Read back affected values/formulas and inspect the relevant rendered range when layout matters.
5. Re-read metadata for newly created charts, tables, or pivot objects when the host exposes object inspection.

An optional script bridge such as Office.js may exist only when explicitly advertised. Treat it as a constrained extension: read `officejs.md` in full, use it only when direct operations cannot express the request, and preserve the same session, idempotency, and verification rules.

## Quality and completion

A successful command is not task completion. Before reporting a live workbook edit as complete:

- inspect key values and formulas;
- resolve formula errors, broken references, blank outputs, and obvious logic mismatches;
- inspect a rendered range for substantial formatting, chart, dashboard, or dense-table changes;
- verify source ranges and resulting native objects for tables, charts, and pivot operations;
- preserve existing workbook formatting unless the request calls for a broader change.

Save or export only when the selected session advertises that behavior. If it does not, report the limitation without modifying host-global save, recovery, desktop, or protection settings.

## Explicit non-goals

A future connected Excel integration must not claim it can install software, alter operating-system settings, bypass workbook protections, enable macros, invoke unsupported desktop automation, or perform commands outside the selected session's advertised schemas.
