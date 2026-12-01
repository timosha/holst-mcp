---
name: holst-mcp
description: Operate Holst.so whiteboards through the holst-mcp server. Use when the user wants to read or change a Holst board — read content, add or modify objects, or flush pending writes — or asks about Holst setup, palette, or env limits, or mentions Holst / holst.so / a board in that context. When another skill needs to inspect or mutate a Holst whiteboard, reach this one for the tool contract.
---

# holst-mcp

Operate [Holst.so](https://holst.so) whiteboards through the `holst-mcp` MCP server.

Every tool takes a `boardId` (UUID, from the board URL `…/board/{id}` or from `holst_list_boards`). **You cannot create boards through the MCP** — the user creates a board in the Holst UI, then you list to find its ID.

For every tool's exact parameters, defaults, and return shape, read [`TOOLS.md`](TOOLS.md). For domain terms (object types, the document model, palette colors, zIndex), read [`GLOSSARY.md`](GLOSSARY.md). For env vars, palette names, limits, and fonts without opening a board, call `holst_reference`; the `holst://docs/usage` resource carries the same manual.

## The flush discipline — read this before any write

No write tool waits for the server to confirm sync. Some send mutations toward the server before returning; the rest leave throttled updates sitting locally until something forces them out. Per-tool tier list: see the Sync section of [`TOOLS.md`](TOOLS.md).

The single rule that prevents silent data loss: **after a run of writes, call `holst_flush_board` once before you read the board or finish.** It blocks until the server confirms sync or 5 s timeout, returns `{ ok, synced, boardId }`. `synced: false` means the timeout expired — report it, do not assume the writes landed. Safe to call with nothing pending (returns fast).

Reading (`get_board_content`, `get_board_summary`, `search_text`) without a preceding flush can return stale data — your edits may still be local.

The canonical loop for any edit task:

1. Read the board (`get_board_content` for raw, `get_board_summary` for grouped markdown).
2. Decide changes; write them.
3. `holst_flush_board`.
4. Re-read only if you need to confirm.

## Bulk vs. single calls

`holst_add_objects` is the _bulk_ create — N objects of any mix of types in one round-trip, ~10–20× faster than N separate `add_*` calls. Prefer _bulk_ for two or more objects; chunk at ~50 items per call for very large batches. Each item carries `type`, `x`, `y`, optional `width`/`height`, `text`, `parentId` (frame id or `{ ref: <index> }` — see Frames below), and `extraFields` for type-specific fields (see [`TOOLS.md`](TOOLS.md)). Complex Holst types (table, image, drawing, group) are rejected — the listed six types are the whole surface.

## Frames and parentId

Frames group objects. Every add tool (and every `add_objects` item) accepts an optional `parentId`:

- **Omitted** — geometric auto-bind: the object joins the smallest frame containing its center. Arrows auto-bind only if **both** endpoints bind to the same frame; frames themselves never auto-bind.
- **Explicit `parentId`** — the object belongs to that frame, and frame moves drag it along.
- **`{ ref: <index> }`** (add_objects only) — same-batch frame referencing: create the frame earlier in `items`, point later items at it.

`move_object` on a frame drags children by the same delta; moving any object into a frame reparents it there, moving it out unbinds it (response field `reparented`). Deleting objects does not cascade-delete arrows pointing at them.

## Arrows — endpoints and labels

An arrow endpoint is one of three mixable formats:

- `{ objectId }` — attached, **recommended**: the anchor auto-lands on the facing side midpoint of the object.
- `{ objectId, relativePoint: { x, y } }` — attached at a chosen spot; `relativePoint` is 0..1 within the object's bounds (0.5/0.5 = center).
- `{ x, y }` — free point on the board.

A dangling `objectId` (target missing) anchors at the object's center and returns a warning — it is not an error.

Creating connected diagrams in **one** `add_objects` call: create the endpoint objects first in `items`, then reference them by index — `extraFields.start = { ref: <index> }` (same for `end`). Or create the objects first and pass their ids as `{ objectId }` in a second call.

Arrows carry an optional label (`text` ≤ 500, `textPosition` 0..1, `fontSize`, `labelSide`) — top-level on `add_arrow`, via `extraFields.text` in `add_objects`. Full fields: [`TOOLS.md`](TOOLS.md).

## Coordinates and layout

Coordinates are absolute board pixels; origin is top-left, +x right, +y down. There is no grid — pick coordinates deliberately. Stickers default 192×192; shapes 240×48, `shapeType` defaulting to `square` (unknown shape kinds render as a square with a warning); frames 800×600 and sit **below** other objects (negative zIndex) so they group without covering content — `set_z_order` can change any object's layering; stamps 60×60. A section header is a `shape` with text — `get_board_summary` groups stickers under the nearest shape above them (within ~600 px horizontal, ~800 px vertical) when summarising.

## Object identity

`get_board_content` returns `{ meta, content: { documents, objects, ... } }`. `objects` is keyed by object id; each has `type`, `position`, `width`, `height`, `documentId`, `zIndex`. Text-bearing objects (sticker, shape, simple-text) store their text in a separate `documents[documentId]` entry, not on the object. `update_text`, `delete_object`, `delete_objects`, `move_object`, `resize_object`, `set_color`, `set_z_order` all take the `objectId` from `objects`'s keys (`delete_objects` takes `ids`, ≤ 200 per call).

## First-run and auth

The first call to any tool launches a visible Chromium with the persistent profile at `HOLST_BROWSER_USER_DATA_DIR` (default `/tmp/holst-mcp-browser-profile`). The user logs into Holst once in that window; the session persists across runs. The server validates the session for real on every launch (`/gapi/csrf_token` — a token the server has rejected no longer counts as logged in) and presents the same Chrome UA in headed and headless modes, so Holst keeps recognizing the device (override: `HOLST_BROWSER_USER_AGENT`). If a tool hits `Holst API 401`, the server automatically tears the browser down and retries the call exactly once — the fresh launch probe detects the dead session and re-opens the login window; no action is needed beyond logging in when it appears. Server events are persisted to `HOLST_LOG_FILE` (default `~/.holst-mcp/server.log`; `off` disables). Only one process may use a given profile dir at a time.

## Failure signs and what they mean

Start with `holst_doctor` (never throws; checks config, browser, profile, auth, write path, and — with a `boardId` — board readiness; returns a verdict and a recommendation).

- `no token in localStorage` / `Holst API 401` → the server retries once automatically (context teardown → fresh launch probe → login window). If it still fails, ask the user to log in when the window opens; check `HOLST_LOG_FILE` (default `~/.holst-mcp/server.log`) for `session rejected by server`.
- `did not expose window.ds.yPersistence.yDoc/share` → board didn't load (wrong `HOLST_BASE_URL`, no access, bad boardId). Verify the ID and the user's access.
- `synced: false` from `holst_flush_board` → 5 s timeout; report and consider retrying the flush.
- `object not found` on update/move/delete → a concurrent editor removed it; re-read and reconcile.
- A write rejected with a policy message (read-only mode, board not in the writable allowlist) → server policy (`HOLST_READ_ONLY`, `HOLST_RW_BOARD_IDS` / `HOLST_RO_BOARD_IDS`); ask the operator, do not retry.

## Completion criterion

For any read task: the board content (or summary, or search results) is in hand and any staleness caveat surfaced to the user. For any write task: every intended mutation has been dispatched **and** `holst_flush_board` has returned `synced: true` on the affected board — not "the write tool returned", but "flush confirmed sync". If `synced: false`, that criterion is not met; report it rather than declare done.
