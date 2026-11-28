# holst-mcp — Glossary

Domain terms for [`holst-mcp`](SKILL.md). Consulted on demand; the body uses these without re-defining.

## Board

A Holst.so whiteboard. Identified by a UUID `boardId` (from the board URL `…/board/{id}` or from `holst_list_boards`). All tools take `boardId`. Boards cannot be created through the MCP — the user makes them in the Holst UI.

## Object

Any placed item on a board: sticker, shape, simple-text, arrow, frame, or stamp. Each object has a UUID `id`, a `type`, a `position: { x, y }` (absolute board pixels), `width`, `height`, `zIndex`, and — for text-bearing types — a `documentId` pointing into the board's `documents` map.

## Document

The text content of a sticker, shape, or simple-text, stored separately from the object in a `documents` map keyed by `documentId`. This is why text-bearing tools return a `documentId` and `update_text` replaces text rather than appending, and why stamps, frames, and arrows (which carry no document) return no `documentId`.

## Object types

- **sticker** — coloured sticky note, default 192×192. Text in a document.
- **shape** — rectangle/circle/etc. with an optional text label; commonly used as a section header. Default 240×48, white fill, gray border. Text in a document.
- **simple-text** — plain text label, no background, auto-sized by content. Text in a document.
- **arrow** — connector between two endpoints (free points or object-attached). No document.
- **frame** — large labelled container, default 800×600, sits **below** other objects (negative `zIndex`) so it groups without covering content. `labelText` is a plain field, not a document.
- **stamp** — emoji or short text, default 60×60. Content lives in `data: { type: 'textStamp', text }`, not a document.

## parentId

Optional id of the frame an object belongs to. Omitted on any add tool, the object geometrically auto-binds to the smallest frame containing its center (arrows only when both endpoints bind to the same frame; frames themselves never auto-bind). Explicit `parentId` binds the object so frame moves drag it along; in `add_objects`, `{ ref: <index> }` points at a frame created earlier in the same batch.

## zIndex

Stacking order. New objects are placed on top; frames are placed below everything so they group without covering content. New objects are stacked automatically on create; change layering after the fact with `holst_set_z_order` (`placement` front/back relative to siblings, or an absolute `zIndex`). `get_board_summary` relies on layout (nearest shape above a sticker), not zIndex, for grouping.

## Palette color

A named color from Holst's palette, passed as a string: `yellow6`, `blue6`, `green6`, `red6`, `orange8`, `gray6`, `gray10`, `gray12`, `white3`, `white6`, etc. Bare strings go in top-level args (`add_shape`, `set_color`, arrow `textColor`); inside `add_objects`'s `extraFields` colors are wrapped objects (`{ "color": "blue6" }`). The authoritative full list comes from `holst_reference`. The number suffix is a shade index.

## Yjs

The CRDT library Holst uses to sync board state across clients. Writes are local mutations that the WebSocket provider syncs to the server asynchronously — which is why the flush discipline exists: a write tool returning does not mean the server has the change.

## flush

Calling `holst_flush_board` to force pending local write mutations to reach the server and wait for sync confirmation (5 s timeout). No write tool waits for the server itself — the uniform rule lives in the flush discipline in [`SKILL.md`](SKILL.md), the per-tool tier list in [`TOOLS.md`](TOOLS.md). Skipping the explicit `holst_flush_board` risks silent data loss: the write tool returned, the mutation never reached the server.

## Relative point

An arrow endpoint attached to an object. A bare `{ objectId }` needs no coordinates: the anchor auto-lands on the midpoint of the side facing the other endpoint (the recommended format). `{ objectId, relativePoint: { x, y } }` pins the anchor to an explicit spot, expressed in 0..1 within the object's bounds — `0.5/0.5` is the center, `0/0` the top-left.

## Persistent Chromium profile

The browser user-data dir (default `/tmp/holst-mcp-browser-profile`, override with `HOLST_BROWSER_USER_DATA_DIR`) that holds the user's Holst login (cookies + `localStorage`). The user logs in once in the visible window and the session persists across runs. Only one process may use a given profile dir at a time.
