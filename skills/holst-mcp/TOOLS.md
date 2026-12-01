# holst-mcp — Tool reference

Disclosed reference for [`holst-mcp`](SKILL.md). Every tool runs as the signed-in Chromium user (except where noted — `holst_reference` needs no session). All write tools return before sync confirmation — see the flush discipline in [`SKILL.md`](SKILL.md).

Color arguments use Holst palette names: `yellow6`, `blue6`, `green6`, `red6`, `orange8`, `gray6`, `gray10`, `gray12`, `white3`, `white6`, etc.

## Read tools

### `holst_whoami`
Check connection and auth. Returns the logged-in user.
- Input: `{}` (no params)
- Returns: `{ id, name, email, workspaces: [{ id, name }] }`

### `holst_list_boards`
List every board and folder across all the user's workspaces.
- Input: `{}`
- Returns: `{ user, recent: [...], workspaces: [{ workspace: { id, name }, tree }] }`
- Boards cannot be created through the MCP — the user makes them in the UI, you list to find the `boardId`.

### `holst_get_board_content`
Full raw dump of a board: all objects and all document texts.
- Input: `{ boardId: string }` (required); optional `positionsOnly` (bool — only coordinates/types, no texts/documents, ~−41% bytes), `bbox {x1,y1,x2,y2}` (region filter; arrows match by endpoints; frame children not auto-included), `includeDeleteEvents` (full raw dump incl. delete-audit store + orphan documents).
- Returns: `{ meta: { id, name, workspace_id, ... }, content: { documents: { docId: text }, objects: { objId: { type, position, documentId, width, height, zIndex, ... } }, ... } }`
- The response is refused above `HOLST_MAX_DUMP_BYTES` (default 2 MB).

### `holst_get_board_summary`
Structured markdown: stickers grouped under their nearest shape-header (section).
- Input: `{ boardId: string }` (required)
- Returns: text content (markdown). Groups stickers under the nearest `shape` with text that sits above them (within ~600 px horizontal, ~800 px vertical); ungrouped stickers land in a "⚠ Not assigned to sections" block. Good for reading a board cheaply.

### `holst_search_text`
Case-insensitive substring search across all text-bearing objects on a board.
- Input: `{ boardId: string, query: string }` (both required)
- Returns: `[{ id, type, x, y, text }]` — `text` truncated to 300 chars.

### `holst_screenshot`
Capture the board canvas as an image.
- Input: `{ boardId }` (required); optional `bbox {x1,y1,x2,y2}`, `format` jpeg|png (default `jpeg`), `quality` 1..100 (default 85), `fresh` (re-reads the board from the server before capture — needed after `move_object`/`resize_object`/`set_z_order`, the canvas does not repaint direct writes), `withBase64` (text-only base64 response for clients without image support).
- Returns: MCP image content (plus metadata). Works on empty boards.

### `holst_measure_text`
Measure rendered text size via the app's canvas renderer, before creating an object.
- Input: `{ boardId, text, fontSize, fontFamily }` (all required; `fontSize` default 16; `fontFamily` — Inter is the safe default, others: VideoJS, NotoSerif, OpenSans, Roboto, SourceCodePro, NotoEmoji, EmojiMart); optional `bold`, `italic`, `letterSpacing` (px, −10..100).
- Returns: `{ widthPx, heightPx, lineHeightPx, lineWidths }`. Works on read-only boards.

## Write tools — bulk

### `holst_add_objects`
The _bulk_ create — N objects of any mix of types in one round-trip, ~10–20× faster than N separate `add_*` calls. Prefer _bulk_ for two or more objects; chunk at ~50 items for very large batches.
- Input:
  ```json
  {
    "boardId": "string (required)",
    "items": [
      {
        "type": "sticker | shape | simple-text | arrow | frame | stamp (required)",
        "x": "number (required, absolute board px)",
        "y": "number (required, absolute board px)",
        "width": "number (default 192)",
        "height": "number (default 192)",
        "text": "string (for sticker/shape/simple-text; arrow labels go in extraFields.text)",
        "parentId": "frame id (string UUID) | { ref: <index into items> }",
        "extraFields": {
          "shapeType": "full client enum (shape): square (default), roundedRectangle, ellipse, triangle, diamond, basic-*, flowchart-*, bpmn-*; legacy circle/round-rect/rhombus/rect auto-mapped; unknown → square + warning",
          "fillColor": { "color": "palette-name" },
          "strokeColor": { "color": "palette-name" },
          "strokeWidth": "number",
          "fixedSize": "boolean (shape)",
          "borderRadius": "number (honored only on square; max min(w,h)/2 = capsule)",
          "labelText": "string (frame, default 'Frame')",
          "arrowType": "elbow | straight | curved (arrow, default 'elbow')",
          "start": "{ ref: <index> } | { objectId } | { objectId, relativePoint: { x, y } } | { x, y } (arrow, required)",
          "end":   "{ ref: <index> } | { objectId } | { objectId, relativePoint: { x, y } } | { x, y } (arrow, required)",
          "text": "arrow label text ≤ 500 (applied post-patch)",
          "textPosition": "0..1 (arrow label, default 0.5)",
          "textColor": "palette name (arrow label)",
          "fontSize": "1..200 (arrow label)",
          "textRotated": "boolean (arrow label)",
          "labelSide": "on | left | right (arrow label, default on)",
          "data":   "{ type: 'textStamp', text: string } (stamp; or use top-level text)"
        }
      }
    ]
  }
  ```
- Validation throws before any mutation: `type` must be in the enum; `x`/`y` must be finite numbers (null/undefined/NaN rejected). A bad batch fails atomically — no partial creation reaches the board.
- `parentId`: string UUID or `{ ref: <index> }` — same-batch frame referencing; frames never auto-bind; geometric auto-bind to the smallest frame containing the center when omitted; arrows auto-bind only if both endpoints land in one frame.
- Arrow endpoints in `extraFields` accept `{ ref: <index> }` (same-batch), `{ objectId }` (auto-anchor on the facing side midpoint), `{ objectId, relativePoint }`, or `{ x, y }` — mixable; dangling `objectId` → center anchor + warning.
- Arrow labels via `extraFields.text` + `textPosition`/`textColor`/`fontSize`/`textRotated`/`labelSide` (applied post-patch; the response item carries `label: { text, position }`). Shape colors are wrapped as `{ color: name }`. Complex Holst types (table, image, drawing, group) are rejected loudly.
- Per-type required fields: `stamp` needs `data` (or top-level `text`, folded into `data`); `arrow` needs `start` and `end`; `shape`/`frame` get defaults (`shapeType: 'square'`, `labelText: 'Frame'`).
- Returns: `{ ok, count, created: [{ index, id, docId, text, label?, warnings? }] }` — `id` is the new object's UUID; `docId` is non-null only for text-bearing objects.
- Sync: Tier A (see [Sync](#sync)).

## Write tools — single

Each of these creates one object. For two or more, use `holst_add_objects`.

### `holst_add_sticker`
- Input: `{ boardId, x, y }` required; `text` XOR `runs` (1..50 styled fragments: `text`, `color` #RRGGBB, `bold`, `italic`, `underline`, `strikethrough`; mutually exclusive); `width`/`height` default 192; `parentId`.
- Returns: `{ ok, id, documentId, parentId }`.
- Sync: Tier A (see [Sync](#sync)).

### `holst_add_shape`
A shape with a text label — typically a section header. White rectangle, gray border, 240×48 by default.
- Input: `{ boardId, x, y (required), text XOR runs (styled fragments, mutually exclusive), width?, height?, shapeType?, fillColor?, strokeColor?, strokeWidth?, fixedSize?, borderRadius?, parentId? }`
- Defaults: `shapeType: 'square'`, `fillColor: 'white6'`, `strokeColor: 'gray12'`, `strokeWidth: 2`, `fixedSize: true`, `width: 240`, `height: 48`. `shapeType` full enum: `square` (default), `roundedRectangle`, `ellipse`, `triangle`, `diamond`, `basic-speech-bubble`, `basic-star`, `basic-cross`, `basic-cloud`, `basic-hexagon`, `flowchart-*`, `bpmn-*`; legacy `circle`/`round-rect`/`rhombus`/`rect` are auto-mapped; unknown kinds are drawn as a square + `shapeTypeWarning`.
- `borderRadius` is honored only on `square` (max `min(w,h)/2` = capsule); on `roundedRectangle` it is normalized to `square` + warning.
- Returns: `{ ok, id, documentId }`.
- Sync: Tier A (see [Sync](#sync)).

### `holst_add_simple_text`
A plain text label with no background; auto-sized by content.
- Input: `{ boardId, x, y }` required; `text` XOR `runs` (styled fragments, mutually exclusive); optional `parentId`.
- Returns: `{ ok, id, documentId }`.
- Sync: Tier A (see [Sync](#sync)).

### `holst_add_arrow`
An arrow between two endpoints. Each endpoint is one of three mixable formats: `{ objectId }` (attached, **recommended** — the anchor auto-lands on the midpoint of the side facing the other endpoint), `{ objectId, relativePoint: { x, y } }` (`relativePoint` 0..1, 0.5/0.5 = center), or a free point `{ x, y }`. A dangling `objectId` anchors at the object's center and returns a warning — not an error.
- Input: `{ boardId, start, end (all required), arrowType?, strokeColor?, text?, textPosition?, textColor?, fontSize?, textRotated?, labelSide?, elbowMidwayControls?, parentId? }`
- Defaults: `arrowType: 'elbow'` (enum: `elbow`, `straight`, `curved`), `strokeColor: 'gray10'`.
- Label: `text` ≤ 500 (`\n` = newline; a Slate document is auto-created for the label), `textPosition` 0..1 (default 0.5), `textColor`, `fontSize` 1..200, `textRotated`, `labelSide` `on`|`left`|`right` (default `on`).
- `elbowMidwayControls`: ≤ 100 items `{ x, y }` with exactly one of `x`/`y` set (elbow arrows only).
- Returns: `{ ok, id }` (no documentId — arrows carry no text).
- Sync: Tier B (see [Sync](#sync)).
- Same-batch alternative: in `add_objects`, point endpoints at `{ ref: <index> }` — one call creates objects and arrows (see [`SKILL.md`](SKILL.md)).

### `holst_add_frame`
A large labelled container; sits **below** other objects (negative zIndex) so it groups without covering content.
- Input: `{ boardId, x, y (required), labelText?, width?, height?, fillColor? }`
- Defaults: `labelText: 'Frame'`, `width: 800`, `height: 600`, `fillColor: 'white3'`.
- Returns: `{ ok, id }` (no documentId — `labelText` is a plain field, not a document).
- Sync: Tier B (see [Sync](#sync)).

### `holst_add_stamp`
An emoji or short text stamp.
- Input: `{ boardId, text, x, y (required), width?, height?, stampType?, parentId? }`
- Defaults: `width: 60`, `height: 60`, `stampType: 'textStamp'`. `text` is any emoji (`❤️`, `🔥`, `👍`, `🐈`) or short string.
- Returns: `{ ok, id }` (no documentId — content lives in `data.text`).
- Sync: Tier B (see [Sync](#sync)).

## Write tools — modify

### `holst_update_text`
Rewrite the text of an existing sticker / shape / simple-text. Replaces the old document entirely (does not append).
- Input: `{ boardId, objectId, text XOR runs (styled fragments, mutually exclusive) }` — `boardId`, `objectId`, and one of `text`/`runs` required. `objectId` comes from `get_board_content`'s `objects` keys.
- Returns: `{ ok, id, documentId }`.
- Sync: Tier A (see [Sync](#sync)).

### `holst_move_object`
Move any object type to new coordinates.
- Input: `{ boardId, objectId, x, y }` — all required.
- Frame moves drag children by the same delta; non-frame moves auto-reparent on frame entry/exit (center enters a frame → binds to the smallest containing frame; leaves the parent frame → unbinds).
- Returns: `{ ok, id, position: { x, y } }` — plus `reparented: { from, to }` when the binding changed.
- Sync: Tier B (see [Sync](#sync)).

### `holst_resize_object`
Resize a shape or sticker. Pass `width`, `height`, or both.
- Input: `{ boardId, objectId, width?, height? }` — `boardId`/`objectId` required; at least one of `width`/`height` should be set.
- Returns: `{ ok, id }`.
- Sync: Tier B (see [Sync](#sync)).

### `holst_set_color`
Set `fillColor` and/or `strokeColor` on an object that supports it (shape, sticker, arrow).
- Input: `{ boardId, objectId, fillColor?, strokeColor? }` — `boardId`/`objectId` required; at least one color should be set. Values are palette-name strings (`yellow6`, `blue6`, etc.), not objects.
- Returns: `{ ok, id }`.
- Sync: Tier B (see [Sync](#sync)).

### `holst_delete_object`
Remove an object and its associated document.
- Input: `{ boardId, objectId }` — both required.
- Returns: `{ ok, removed, removedDocument }` — `removedDocument` is the docId that was cleared, or null.
- Sync: Tier B (see [Sync](#sync)).

### `holst_set_z_order`
Change an object's layering.
- Input: `{ boardId, objectId }` (required) plus EXACTLY ONE of `placement` (`front` | `back`, relative to siblings of the same parent) or `zIndex` (absolute, −10000000..10000000).
- Returns: `{ ok, previousZIndex, zIndex }`.
- Sync: Tier B (see [Sync](#sync)).

### `holst_delete_objects`
Bulk delete — up to 200 ids per call; recommended over a loop of `holst_delete_object`.
- Input: `{ boardId, ids }` — `ids` is an array of 1..200 object-id strings.
- Returns: per-id report `deleted` | `alreadyGone` | `failed`; processed in chunks of 10; documents deleted with their objects; arrows referencing deleted objects are NOT cascade-deleted — pass their ids in the same call.
- Sync: Tier B (see [Sync](#sync)).

## Diagnostics and reference

### `holst_doctor`
First-call diagnostic.
- Input: `{}` or `{ boardId }` (optional — adds a board-readiness check: yDoc share + object count).
- Returns: `{ ok, checks: [{ name, pass, detail }], verdict: healthy | degraded, recommendation }`. Checks config (HOLST_* env + policy), Chromium profile (SingletonLock), browser context / page pool, auth (token presence + server-side session state via `/gapi/csrf_token` + the page's reported UA), the current device session (`/gapi/session/list`), native write path, /gapi reachability. Never throws.

### `holst_reference`
Markdown lookup handbook — color palette, object types, limits, timings, the HOLST_* env table, fonts, workflow tips.
- Input: `{}` (no params). No board session required.
- Returns: markdown text.

## Sync

### Tier A — sent before returning
`add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` call `flushNow()` before returning: mutations are dispatched toward the server but NOT confirmed synced.

### Tier B — silent until flushed
`add_arrow`, `add_frame`, `add_stamp`, `move_object`, `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects` return without dispatching: throttled updates sit locally until an explicit flush.

No write tool awaits a server ack — only `holst_flush_board` does. Whichever tier, the rule is the same (see the flush discipline in [`SKILL.md`](SKILL.md)): after a run of writes, call `holst_flush_board` once before reading the board or finishing.

### `holst_flush_board`
Block until all pending writes on a board are confirmed synced to the server, or 5 s timeout. Safe to call with nothing pending (returns fast).
- Input: `{ boardId }` — required.
- Returns: `{ ok, synced, boardId }`. `synced: false` means the 5 s timeout expired before the server confirmed sync — report it; do not assume writes landed.
