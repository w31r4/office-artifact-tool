## Google Sheets-targeted output

### New creations

For a net-new native Google Sheets request, create and verify a local `.xlsx` first. Use a host-provided Google Drive import capability only when it is available and its documented native-spreadsheet upload mode supports the request.

Do not use a browser, screen automation, or a blank-sheet write API for net-new work unless the user explicitly requests that alternate workflow. If native import is unavailable, deliver the verified `.xlsx` and explain that native handoff requires host support.

### Edits

For an existing native Google Sheet, use a host-provided native-sheet capability when available. The local `.xlsx` creation/import route applies only to net-new native-sheet deliverables.
