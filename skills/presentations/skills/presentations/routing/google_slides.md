# Google Slides routing

Read this file when the requested destination is a native Google Slides deck.

## Existing native decks

Use a host-provided native Google Slides capability for an existing deck when one is available. Do not round-trip through a local PPTX unless the user asks.

## Net-new native decks

Create and verify a local `.pptx` with the Presentations skill first. Produce a native Google Slides deliverable only through a host-provided import capability with a documented native-presentation upload mode.

Do not use browser automation, a blank native deck plus direct write APIs, or another direct-to-Slides construction path unless the user explicitly asks for that alternate workflow.

If native import is unavailable, deliver the verified local PPTX and explain that native handoff requires host support.
