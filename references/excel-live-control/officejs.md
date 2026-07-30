# Script bridge reference

This is reference-only material for a future connected Excel host. It does not enable a script bridge in the current Office Artifact package.

Read this only after the selected connected Excel session advertises a script-execution capability and the host contract explicitly allows it. Prefer the host's direct range, sheet, chart, table, and pivot operations whenever they can express the request.

## Decision order

1. Select and verify one connected workbook through the contract in `CONTRACT.md`.
2. Inspect the live session's advertised schemas.
3. Use direct operations for sparse writes, standard chart/table/pivot work, resizing, and ordinary workbook edits.
4. Use a script bridge only for a bounded scan, a coherent batch operation, or a capability unavailable through direct operations.
5. After any script failure, inspect the changed workbook state before retrying. Script execution is not transactional.

## Host wrapper rules

A host-specific script wrapper must provide its context object. Do not create a second top-level runtime, depend on active UI selection, or return live proxy objects.

- Use explicit worksheet names and A1 ranges.
- Return JSON-serializable values only.
- Use the same selected session ID and idempotency-key discipline as every other connected command.
- Inspect workbook state before create-or-recreate logic; do not broadly enumerate or delete workbook collections.
- Keep each script to one operation class where possible.

## Staged workbook pattern

For a generated or multi-sheet workbook, do not combine setup, writes, formulas, formatting, validation, chart creation, view changes, and cleanup in one script. Use bounded phases:

1. inspect sheets and target ranges;
2. create or rename only missing target sheets;
3. re-inspect sheet identity after structural mutation;
4. clear only known target ranges;
5. write raw values and formulas in bounded chunks;
6. read back formulas and visible values;
7. fix calculation errors before formatting;
8. format and validate scoped ranges;
9. create native charts/tables/pivots only after their sources are verified;
10. apply view polish last;
11. capture a rendered range when visual layout matters.

## Range-shape rules

Every values, formulas, and number-format write must be a rectangular two-dimensional array with the exact target dimensions. Derive a destination range from array dimensions rather than hand-counting the final A1 address. Reject empty or ragged matrices before executing a command.

For data-sized blocks, keep source values and formulas in the workbook rather than copying entire large tables into agent context. Read headers and representative samples, then use bounded aggregation or search operations for profiling.

## Layout and view safety

Do not use print layout, fit-to-page, paper size, orientation, margin, or scaling settings as a layout-repair shortcut. Use them only for an explicit print-ready request and only if the host advertises the operation.

Avoid whole-sheet autofit on presentation sheets. Use bounded widths, wrapping, and stacked sections. Keep calculation helpers separate from user-facing layouts, then verify the rendered user-facing range.

## Recovery

After a script error, assume partial execution may have occurred:

- read touched ranges, sheet metadata, and relevant native objects before retrying;
- retry only the failed phase with smaller scope;
- do not issue a broader recovery script just because a previous script failed;
- rediscover the selected session after workbook recovery, restart, reconnect, or bridge reload;
- stop instead of looping on repeated timeouts or missing capabilities.
