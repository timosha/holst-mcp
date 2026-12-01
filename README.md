# holst-mcp

[Русская версия](README.ru.md) | **English**

> Fork of [Niversdack/holst-mcp](https://github.com/Niversdack/holst-mcp).

An MCP server for working with Holst.so boards via Claude Code or any other MCP client.

Holst has no public API, so the integration works through the user's live browser session: the MCP server launches a persistent Chromium instance via Playwright, opens the Holst web app, reads the Bearer token from `localStorage`, and performs operations in the context of the page.

By default, it uses `https://app.holst.so`. For an internal staging environment, set `HOLST_BASE_URL=https://holst.domain.com`.

## Capabilities

### Reading
| Tool | Description |
|---|---|
| `holst_whoami` | Verifies connection and authorization. Returns the logged-in user. |
| `holst_list_boards` | Lists all boards and folders across all workspaces. |
| `holst_get_board_content` | Full Yjs dump of a board: all objects + all documents (default strips the delete-audit store and orphan documents). Token-economy modes: `positionsOnly` (~ −41% bytes) and a `bbox` region filter (see below). |
| `holst_get_board_summary` | Structured markdown: stickers grouped by the nearest shape heading. |
| `holst_search_text` | Full-text search across all objects on a board. |
| `holst_measure_text` | Real text measurement via the app's canvas renderer: width/height/line height for multi-line text before creating objects (see below). |
| `holst_screenshot` | Board canvas screenshot as MCP image content: the whole board or a `bbox` region (see below). |
| `holst_doctor` | Diagnostics: config (env + policy), Chromium profile (SingletonLock), browser context / page pool, authorization, native write path, `/gapi` reachability; with `boardId` — board readiness (yDoc share + object count) too. Returns a `verdict` and a fix `recommendation`. |
| `holst_reference` | Reference in markdown: color palette, object types, limits, timings, env vars, fonts, workflow tips. No session required. |

> **Note:** Creating boards via MCP is not supported. Create a board manually in the Holst UI, then use `holst_list_boards` to get its ID.

> **Resources:** the server exposes the MCP resource `holst://docs/usage` — "Holst usage manual" (`text/markdown`): a narrative guide to the connection model (persistent Chromium + Bearer token), read/write tools, sync semantics, layers, screenshots, deletion and the policy env vars. Lookup tables (palette, limits, timings, fonts) are served by the `holst_reference` tool.

### Creating objects
| Tool | Type | Description |
|---|---|---|
| `holst_add_objects` | any | **Bulk creation** of N objects in a single round-trip. ~10-20x faster than N separate calls. Recommended for bulk operations. |
| `holst_add_sticker` | sticker | Yellow sticker, 192x192. Supports styled `runs` (see below) |
| `holst_add_shape` | shape | A shape with text: square, ellipse, roundedRectangle, basic-star, etc. Supports styled `runs` and `borderRadius` (see below) |
| `holst_add_simple_text` | simple-text | A plain text label without a background. Supports styled `runs` (see below) |
| `holst_add_arrow` | arrow | An arrow between points or objects. Auto-attaches to a frame only when both endpoints land in the same frame. Optional label: `text` / `textPosition` / `textColor` / `fontSize` / `textRotated` / `labelSide` (see below) |
| `holst_add_frame` | frame | A large labeled container, placed under the content. Objects with `parentId` set to the frame's id belong to it and move together with it |
| `holst_add_stamp` | stamp | An emoji / stamp, 60x60 |

> **Bulk creation:** to place 5+ objects, call `holst_add_objects` once
> instead of N separate `add_*` tools — this is ~10-20x faster (one `evaluate`, one pass
> of `setDocumentText`, one `flushNow`). Arrows can live in the same batch: point an
> endpoint at another item with `{ "ref": <index> }` (or at an existing object with
> `{ "objectId": ... }`) — anchors land on the object border automatically.

> **Frames:** `add_sticker`, `add_shape`, `add_simple_text`, `add_arrow`, `add_stamp`
> and every `add_objects` item accept an optional `parentId` — the id of an existing
> frame (or `{ "ref": <index> }` for an earlier item of the same batch). The object
> belongs to that frame and moves together with it when the frame is dragged.
> When `parentId` is omitted, the object is auto-parented geometrically: it attaches
> to the smallest frame containing its center (arrows attach only when both endpoints
> land in the same frame; frames themselves are never auto-parented). In `add_objects`
> frames created earlier in the same batch already count as candidates.

> **Arrow labels:** `add_arrow` accepts an optional label — `text` (`\n` = newline,
> ≤500 chars), `textPosition` 0..1 along the arrow (default 0.5), `textColor` (palette
> name, e.g. `gray10`), `fontSize`, `textRotated`, `labelSide` (`on` — on the line,
> the default; `left` / `right` — beside the line, relative to the arrow's start→end
> direction; requires `text`; if it renders mirrored for your arrow direction, use the
> opposite value). Elbow arrows additionally take
> `elbowMidwayControls`: an array of ≤100 `{ x, y }` points where exactly one coordinate
> is non-null, subject to the elbow corridor constraints. Labels also work in `add_objects`
> bulk payloads: put `text` (plus `textPosition` / `textColor` / `fontSize` / `textRotated` /
> `labelSide`) in the arrow item's `extraFields` — applied as a post-patch, the response item
> carries `label: { text, position }`. (`runs` remain unavailable in bulk.)

> **Styled runs:** `add_sticker`, `add_shape`, `add_simple_text` and `update_text` accept
> an optional `runs` array — `[{ "text": "...", "color": "#RRGGBB", "bold": true,
> "italic": true, "underline": true, "strikethrough": true }]` (all attributes except
> `text` are optional) — styled fragments written directly into the Slate document, so
> colors survive (unlike the HTML path). `runs` is mutually exclusive with `text`.
> `add_shape` also accepts `borderRadius` (0..min(width, height)/2, clamped; the maximum
> value gives a capsule).

### Editing
| Tool | Description |
|---|---|
| `holst_update_text` | Overwrite text in a sticker / shape / simple-text. Supports styled `runs` (see above) |
| `holst_move_object` | Move an object. Moving a frame also moves the objects inside it (same delta). Non-frame moves re-parent: entering a frame attaches the object to the smallest containing frame, leaving the parent frame detaches it (`reparented: { from, to }` in the response when the binding changes) |
| `holst_resize_object` | Resize a shape/sticker |
| `holst_set_color` | Set fillColor / strokeColor |
| `holst_set_z_order` | Layer control: `front`/`back` among siblings or an absolute `zIndex` (see below) |
| `holst_delete_object` | Delete an object |
| `holst_delete_objects` | Bulk delete: up to 200 ids per call, per-id report (see below) |
| `holst_flush_board` | Wait for pending writes to sync with the server (see below) |

> **`holst_set_z_order`:** pass exactly one of `placement` (`front` | `back`) or an
> absolute `zIndex` (−10 000 000..10 000 000). `front`/`back` are relative to the
> siblings of the same parent — children of a frame compare only within their frame.
> Returns `previousZIndex` / `zIndex`.

> **Coordinate bounds:** all geometric inputs of the write tools — object `x`/`y`
> (`add_sticker`, `add_shape`, `add_simple_text`, `add_frame`, `add_stamp`,
> `add_objects`, `move_object`), arrow free-point endpoints and `elbowMidwayControls`
> corridor values (`add_arrow`, arrows inside `add_objects`) — must be finite within
> −10 000 000..10 000 000 (inclusive); a provided `relativePoint` must be within 0..1.
> Validation is Node-side and fail-fast: a rejected call never opens a board session.
> `resize_object` width/height stay unbounded.

> **`holst_delete_objects`:** up to 200 ids per call, processed in chunks of 10 per
> round-trip. The response carries a per-id report: `deleted` | `alreadyGone` | `failed`.
> **Arrows are not cascade-deleted:** when an endpoint object dies via this tool, its
> arrows stay on the board — pass their ids in the same call.

> **Native writes & the page pool:** `add_sticker`, `add_shape`, `add_simple_text`,
> `add_frame`, `add_stamp` create objects through the app's own `objectsService`, and
> `resize_object` / `set_color` / `set_z_order` patches go native-first with a direct-Y
> fallback — written fields reach the app model (`ds.getState`), so the canvas model
> updates and repaints. Board pages are pooled per board (`HOLST_POOL_SIZE`,
> `HOLST_POOL_TTL_MS`), so switching back to a recently used board is near-instant.

Write tools send mutations immediately but **do not wait for sync confirmation**. Five of them —
`add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` — call `flushNow()`
(flush throttled updates + force WS sync, without polling) before returning: their mutations are
dispatched toward the server, but sync is not confirmed. The remaining nine
(`add_arrow`, `add_frame`, `add_stamp`, `move_object`, `resize_object`, `set_color`, `set_z_order`,
`delete_object`, `delete_objects`) return without any flush — throttled updates sit locally until
something sends them. No write tool waits for a server ack; for the nine, calling `holst_flush_board`
after a series of calls is **mandatory**, otherwise throttled updates may never reach the server at all.

After a series of write calls, the client should call `holst_flush_board` once to guarantee
that the changes have reached the server before reading (`get_board_content`, `get_board_summary`,
`search_text`) or ending the session.

Yjs merges concurrent edits from other connected clients in the background.

## Requirements

- macOS / Linux / Windows
- Node.js >= 20
- Playwright Chromium: `npx playwright install chromium`
- The user must log in once in the opened Chromium profile

## Installation

```bash
cd ~/Developer/holst-mcp
npm install
npx playwright install chromium
chmod +x bin/open-holst-browser.sh
```

Register with an MCP client:

```json
{
  "mcpServers": {
    "holst": {
      "command": "node",
      "args": ["/Users/user/Developer/holst-mcp/src/server.js"],
      "env": {
        "HOLST_BASE_URL": "https://holst.custom.com",
        "HOLST_BROWSER_USER_DATA_DIR": "/Users/user/.holst-mcp/chromium-profile"
      }
    }
  }
}
```

## Configuration

| Variable | Default | Description |
|---|---|---|
| `HOLST_BASE_URL` | `https://app.holst.so` | Base URL of the Holst web app. |
| `HOLST_BROWSER_USER_DATA_DIR` | `/tmp/holst-mcp-browser-profile` | Persistent Chromium profile where cookies/localStorage/SSO are stored. |
| `HOLST_BROWSER_TIMEOUT_MS` | `180000` | Timeout for waiting on login and board loading. |
| `HOLST_BROWSER_EXECUTABLE_PATH` | not set | Optional path to Chrome/Chromium/Yandex Browser. |
| `HOLST_BROWSER_USER_AGENT` | derived from the bundled Chromium | Override the browser User-Agent. By default every launch (headed login window and headless work) presents the same Chrome UA, so the server keeps recognizing the device that logged in. |
| `HOLST_LOG_FILE` | `~/.holst-mcp/server.log` | Server log file in addition to stderr. `off`/`0`/`false`/`no` disables the file. |
| `HOLST_POOL_SIZE` | `2` | Board pages pooled per board in one browser context (LRU, idle TTL). |
| `HOLST_POOL_TTL_MS` | `120000` | Idle TTL for a pooled board page before eviction. |
| `HOLST_GAPI_CACHE_TTL_MS` | `60000` | TTL of the Node-side cache for `/gapi/*` GET reads (`whoami`, `list_boards`). |
| `HOLST_READ_ONLY` | not set | `1`/`true` disables all write tools — the server becomes read-only. |
| `HOLST_RW_BOARD_IDS` | not set | Comma-separated UUID allowlist of writable boards; when set, writes to any other board are denied. |
| `HOLST_RO_BOARD_IDS` | not set | Comma-separated UUID list of read-only boards; when set without RW, it defines the entire write scope. |
| `HOLST_MAX_DUMP_BYTES` | `2000000` | Max size in bytes of the `holst_get_board_content` JSON response before it is refused. |

Policy semantics: fail-closed, RO wins. `HOLST_READ_ONLY` disables writes globally; a board in `HOLST_RO_BOARD_IDS` is denied even if it is also listed in `HOLST_RW_BOARD_IDS`; if only the RO list is set, writes outside it are denied as well. Denials and malformed env values surface as loud tool errors — never silent fallbacks.

It's best to keep the browser profile outside the repository, accessible only to the current user.

## Login and diagnostics

The first call to any tool will open a visible Chromium window. You need to complete the usual Holst login/SSO inside it. After that, the session is saved in `HOLST_BROWSER_USER_DATA_DIR` and subsequent calls reuse it.

To manually open the same profile:

```bash
HOLST_BROWSER_USER_DATA_DIR=/Users/user/.holst-mcp/chromium-profile \
bin/open-holst-browser.sh
```

## How it works technically

### Architecture

```text
Claude Code
    | (stdio)
    v
holst-mcp server (Node.js)
    | (Playwright)
    v
Persistent Chromium profile
    | (HTTPS + WSS, authenticated session)
    v
Holst web app / gapi / Yjs sync
```

The MCP server operates through the real user's session: the token, permissions, and workspaces are exactly the same as in the open web UI.

### Reading a board

1. The MCP server launches Chromium with `launchPersistentContext`.
2. Opens `${HOLST_BASE_URL}/board/{boardId}`.
3. Waits for `window.ds.yPersistence.yDoc.share`.
4. Executes in the page context:
   ```js
   window.ds.yPersistence.yDoc.toJSON()
   ```

### Writing to a board

Holst uses the Yjs CRDT (`window.Yjs` is exported globally). The data model:

- `yDoc.getMap('objects')` — a Y.Map, key = object UUID, value = a Y.Map with fields `type`, `position`, `documentId`, `width`, `height`, etc.
- `yDoc.getMap('documents')` — a Y.Map, key = documentId, value = a Y.Text.

To add a sticker:

```js
const yObjects = yDoc.getMap('objects');
const yDocs = yDoc.getMap('documents');

const stickerMap = new Yjs.Map();
stickerMap.set('type', 'sticker');
stickerMap.set('documentId', newDocId);
stickerMap.set('position', { x, y });

const yText = new Yjs.Text();
yText.insert(0, 'sticker text');

yDoc.transact(() => {
  yDocs.set(newDocId, yText);
  yObjects.set(newId, stickerMap);
});
```

Yjs automatically syncs changes via the Holst WebSocket provider and merges concurrent edits.

#### Sync semantics (Option B)

Write tools do not wait for sync confirmation — this gives ~8× speedup on bulk writes
(27 objects → ~4s instead of 30–40s). Inside `src/holst.js`, synchronization is split into two functions:

- `flushNow(session)` — flush throttled updates + `forceSync()`, without polling. Called by the write tools
  `add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` before returning — without a
  server-ack wait. The remaining write tools (`add_arrow`, `add_frame`, `add_stamp`, `move_object`,
  `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects`)
  do not call `flushNow` — for them, a flush is only performed by an explicit call to `holst_flush_board`.
- `awaitSynced(session)` — poll `hasUnsyncedChanges$` until it's `false` (or a 5s timeout).
- `flushBoard(boardId)` — exported wrapper: `getBoardSession` → `flushNow` → `awaitSynced` → release.
  This is what the MCP tool `holst_flush_board` calls.
- `waitForYjsSync(session)` — back-compat wrapper (`flushNow` + `awaitSynced`), kept for internal
  callers that need the legacy "write and wait" behavior.

**Contract for the MCP client:** after a series of write calls, call `holst_flush_board` once before
reading (`holst_get_board_content`, etc.) or finishing work. Without this, a read may return
non-local data (the local Yjs already has the changes, but the server hasn't confirmed the sync yet).
`holst_flush_board` is safe to call even with no pending changes — it returns quickly with
`{ ok: true, synced: true, boardId }`.

### Authorization

Holst uses a Bearer token in the `Authorization` header. The token lives in `localStorage['social-auth-store'].token`. The MCP server does not store passwords and does not accept the token via env: it makes `/gapi/*` requests inside the page, where localStorage is already available.

The session persists across server restarts (cookies + localStorage in the persistent profile). The server validates the session for real on every browser launch: a found token is checked against `/gapi/csrf_token` (`isAnonymous`), so a token the server has rejected no longer counts as logged in. Holst binds the login to the device derived from the User-Agent, so every launch — the headed login window and headless work alike — presents the same Chrome UA built from the bundled Chromium (`HOLST_BROWSER_USER_AGENT` overrides); otherwise headless Chromium would send `HeadlessChrome/…` and the server would reject the session after ~24 h.

If a tool hits a server-side 401 mid-session, the server logs `[auth] server rejected the session` (see `HOLST_LOG_FILE`), tears the browser down, clears its caches and retries the tool exactly once — the fresh launch probe detects the anonymous session and re-opens the login window automatically. If the retry fails too, the error is returned to the client as usual.

## Tools — details

### `holst_get_board_content`
```json
{ "boardId": "12345678-1234-1234-1234-123456789abc" }
```

Returns:

```json
{
  "meta": { "id": "...", "name": "Example board", "workspace_id": "..." },
  "content": {
    "documents": { "aaaaaaaa-...": "VALUES" },
    "objects": { "bbbbbbbb-...": { "type": "shape", "position": {} } }
  }
}
```

By default the dump is trimmed: the `delete-events-metaStore` audit store is
removed and orphan documents (no object references them) are dropped. Pass
`includeDeleteEvents: true` for the full raw dump.

Token-economy modes (all combinable):

- `positionsOnly: true` — objects shaped to `{ id, type, position, width,
  height, parentId, zIndex }`, `documents` emptied (~ −41% bytes on a real
  board). Arrows carry the bounding box of their endpoints (their stored
  `position` is the `{0,0}` trap), so every object stays locatable by rect
  math.
- `bbox {x1, y1, x2, y2}` — keep only objects intersecting the region;
  arrows match when either endpoint is inside; frame children are not
  auto-included — widen the bbox. Orphan documents are re-dropped after the
  filter.
- `includeDeleteEvents: true` — disable the default strips (full raw dump).

```json
{ "boardId": "...", "positionsOnly": true, "bbox": { "x1": 0, "y1": 0, "x2": 1200, "y2": 800 } }
```

### `holst_measure_text`
```json
{
  "boardId": "...",
  "text": "first line\nsecond line",
  "fontSize": 24,
  "fontFamily": "Inter",
  "bold": false,
  "italic": false,
  "letterSpacing": 0
}
```

Measures text with the app's real canvas renderer BEFORE creating objects — use it to
size stickers / shapes / simple-texts instead of guessing. Only `boardId`, `text` and
`fontSize` are required. `fontFamily` is matched case- and separator-insensitively
(e.g. `Inter`); an unknown font fails with an error listing the available ones.
`letterSpacing` is in px.

Returns:

```json
{
  "widthPx": 240,
  "heightPx": 68,
  "lineHeightPx": 34,
  "lineWidths": [180, 240]
}
```

Works on read-only boards. Fonts set on the live app: `VideoJS`, `Inter`, `NotoSerif`,
`OpenSans`, `Roboto`, `SourceCodePro`, `NotoEmoji`, `EmojiMart` — `Inter` is the safe
default.

### `holst_screenshot`
```json
{
  "boardId": "...",
  "bbox": { "x1": 0, "y1": 0, "x2": 1200, "y2": 800 },
  "format": "jpeg",
  "quality": 85,
  "fresh": true
}
```

Captures the board canvas and returns it as MCP image content. `bbox` `{x1, y1, x2, y2}`
is optional — without it the whole board is captured; the region is fitted into the frame
(the camera auto-restores after capture, `restored` flag in the response meta).
`format` — `jpeg` | `png` (default `jpeg`), `quality` 1..100 (default 85). Works on
empty boards.

Pass `fresh: true` to force a server-truth reload before capture — needed after
`move_object` / `resize_object` / `set_z_order`, because the canvas does not repaint
direct writes. For clients without image support, `withBase64: true` returns a text-only
base64 response instead.

### `holst_add_sticker`
```json
{
  "boardId": "...",
  "text": "new sticker",
  "x": 100,
  "y": 200,
  "width": 192,
  "height": 192,
  "parentId": "<frame id, optional>"
}
```

Returns `{ ok: true, id, documentId, parentId }`.

Optional `parentId` — the id of an existing frame: the sticker belongs to that frame
and moves together with it when the frame is dragged. When omitted, the sticker is
auto-parented to the smallest frame containing its center (top-level when none does);
the response echoes the effective `parentId`.

### `holst_add_objects`
Bulk creation of objects in a single round-trip. ~10-20x faster than N separate
`add_*` calls: one `evaluate` creates all objects, one pass of `setDocumentText`
places the texts, one `flushNow` sends the mutations.

```json
{
  "boardId": "...",
  "items": [
    { "type": "simple-text", "x": 10000, "y": 8900, "text": "Agile Sprint Board" },
    { "type": "frame", "x": 9900, "y": 9000, "width": 2400, "height": 1600,
      "extraFields": { "labelText": "Sprint Board", "fillColor": { "color": "white3" } } },
    { "type": "shape", "x": 10000, "y": 9100, "width": 360, "height": 56,
      "text": "📋 BACKLOG",
      "extraFields": { "shapeType": "roundedRectangle", "fillColor": { "color": "gray6" },
                       "strokeColor": { "color": "gray12" }, "strokeWidth": 2, "fixedSize": true } },
    { "type": "sticker", "x": 10500, "y": 9200, "text": "task 1" }
  ]
}
```

Each `items` element:
- `type` (required) — `sticker` | `shape` | `simple-text` | `arrow` | `frame` | `stamp`
- `x`, `y` (required) — absolute coordinates on the canvas
- `width`, `height` (optional, default 192) — size
- `text` (optional) — text for text-bearing objects (sticker/shape/simple-text)
- `parentId` (optional) — parent frame: a frame id (string) or `{ "ref": <index into items> }`
  referencing an earlier item of the same batch (e.g. a frame created just above). The object
  belongs to the frame and moves together with it. When omitted, the object is auto-parented
  to the smallest frame containing its center — candidates are the board's frames plus frames
  from earlier items of the batch; frames themselves are never auto-parented; arrows attach
  only when both endpoints land in the same frame. Created items echo the effective
  `parentId` in the response.
- `extraFields` (optional) — type-specific fields: `shapeType`, `fillColor`, `strokeColor`,
  `strokeWidth`, `fixedSize` for shape; `labelText`, `fillColor` for frame; `arrowType`,
  `start`, `end` for arrow, etc.
  - `shapeType` uses the Holst client's `HolstShapeKind` enum: `square`, `roundedRectangle`,
    `ellipse`, `triangle`, `diamond`, `basic-speech-bubble`, `basic-star`, `basic-cross`,
    `basic-cloud`, `basic-hexagon`, `flowchart-*`, `bpmn-*`, … Legacy names
    (`round-rect`, `circle`, `rhombus`, `rect`) are auto-mapped. Unknown kinds are
    written anyway but draw as a square fallback — a `warnings` entry names them.
  - `fixedSize` is REQUIRED by the Holst client's load-time schema validation — shapes
    without it are silently dropped from the render model on board reload. `add_objects`
    defaults it to `true` and always assigns a `documentId` (for shapes AND simple-texts,
    even textless ones), so objects written by this tool survive reloads.
  - colors are normalized to the app format `{ color, opacity }` (`opacity: 1` added
    when missing; the string form `"blue6"` is accepted; `{ color: null, opacity: 1 }`
    means transparent, as the app writes it).
  - an explicit `borderRadius` only takes effect on `square` (capsule, max
    `min(w,h)/2`) — the client IGNORES radii on `roundedRectangle`, so an item with
    `shapeType: "roundedRectangle"` + `borderRadius` is normalized to `square`
    (a `warnings` entry notes it), mirroring the client's own creation contract.
- Complex Holst types (`table`, `table-cell`, `image`, `link`, `drawing`, `group`) are
  REJECTED with an actionable error — the live client stores table cells inside the
  table object, which differs from its own import path, so writing tables blind is
  unsafe. Create tables via the Holst UI.

Returns:

```json
{
  "ok": true,
  "count": 4,
  "created": [
    { "index": 0, "id": "<uuid>", "docId": null, "text": null },
    { "index": 1, "id": "<uuid>", "docId": null, "text": null },
    { "index": 2, "id": "<uuid>", "docId": "<uuid>", "text": "📋 BACKLOG" },
    { "index": 3, "id": "<uuid>", "docId": "<uuid>", "text": "task 1" }
  ]
}
```

**Arrows referencing objects:** an endpoint anchors to the object border automatically —
pass just `objectId` and the anchor lands on the midpoint of the side facing the other
endpoint (exactly like drawing manually in the UI). Center-to-center lines don't happen:
the center is used only when explicitly requested with `relativePoint: { "x": 0.5, "y": 0.5 }`.
Arrow `x`/`y` are optional — `position` stays `{0,0}` and the geometry lives in the endpoints.

In `add_objects` an endpoint can reference an object created in the same batch with
`{ "ref": <index into items> }` — no second call needed:

```json
{
  "boardId": "...",
  "items": [
    { "type": "shape", "x": 0, "y": 0, "text": "A" },
    { "type": "shape", "x": 400, "y": 0, "text": "B" },
    { "type": "arrow", "extraFields": { "start": { "ref": 0 }, "end": { "ref": 1 } } }
  ]
}
```

To link to already-existing objects, use `{ "objectId": "<id from get_board_content>" }`.
An explicit anchor: `{ "objectId": "...", "relativePoint": { "x": 1, "y": 0.5 } }` — right
side midpoint (`{0,0}` top-left corner, `{1,1}` bottom-right; `{0.5,0.5}` explicit center).
Endpoints can be mixed freely (attached + free `{x,y}`). A dangling `objectId` is not an
error: the anchor falls back to the center with a warning in the response (`warnings`).
The same applies to `holst_add_arrow`.

**Sync semantics:** mutations are sent via `flushNow`, but do NOT wait for sync confirmation.
After a series of `add_objects` calls, call `holst_flush_board` once before reading the board.
For very large batches (hundreds of objects), split them into chunks of ~50 elements to avoid
bloating the evaluate payload.

### `holst_update_text`
```json
{ "boardId": "...", "objectId": "...", "text": "new text" }
```

Changes the text in an existing object via `singleDocumentStore.createFromString()` (creates a new
Y.Text from a string and replaces the old document); it does not recreate the object itself.

### `holst_flush_board`
```json
{ "boardId": "..." }
```

Waits for all pending writes to sync with the server. Returns:

```json
{ "ok": true, "synced": true, "boardId": "..." }
```

`synced: false` means the 5-second timeout expired before sync was confirmed. Call it
after a series of write tools (`add_sticker`, `add_shape`, `update_text`, etc.) before reading
the board or ending the session. Safe to call with no pending changes.

## Caveats

- **Write tools do not wait for sync (with Option B).** `add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` return after `flushNow` (mutations sent, no confirmation). The remaining nine (`add_arrow`, `add_frame`, `add_stamp`, `move_object`, `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects`) don't even call `flushNow` — throttled updates will only be sent on an explicit `holst_flush_board`. No write tool waits for a server ack. After a series of write calls, call `holst_flush_board` once before reading or finishing. A read immediately after a write without a flush may return stale data (if a `reloadFromServer` occurred).
- **The Holst schema may change.** If the share keys (`documents`, `objects`), Yjs types, or window globals (`window.ds`, `window.Yjs`) change, `src/holst.js` needs to be updated.
- **The Bearer token is rotated on logout.** If the user logs out, the MCP server will open Chromium and prompt them to log in again.
- **A single Chromium profile cannot be opened in parallel.** The MCP server serializes access to `HOLST_BROWSER_USER_DATA_DIR` to avoid `SingletonLock`.
- **Concurrent editing is not locked.** Yjs merges changes, but if an object was just deleted by a human and the MCP server tries to update it, an `object not found` error will occur.

## Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| `Playwright is not installed` | npm dependencies are not installed | `npm install` |
| `Chromium is not installed for Playwright` | The Playwright browser hasn't been downloaded | `npx playwright install chromium` |
| `no token in localStorage` | The user is not logged in | Log in in the opened Chromium and retry the tool |
| `Holst API 401` | The session has expired or the server rejected the device | The server retries once and re-opens the login window automatically; if it still fails, open the profile and log in again |
| `session rejected by server` (log file) | `/gapi/csrf_token` reports the session anonymous | Same as above — one login in the opened window fixes it |
| Where are server events logged | stderr only is hard to keep | `HOLST_LOG_FILE` (default `~/.holst-mcp/server.log`; disable with `off`) — launches, login-window events, session rejections |
| `did not expose window.ds.yPersistence.yDoc.share` | The board didn't load, no access, or wrong URL | Check `HOLST_BASE_URL`, access to the board, and retry |
| `JS exception: TypeError: e.toJSON is not a function` | A plain object was written instead of a Y.Map | Check schema compatibility in `src/holst.js` |

## Development

Smoke test locally:

```bash
cd ~/Developer/holst-mcp
HOLST_BROWSER_USER_DATA_DIR=/Users/user/.holst-mcp/chromium-profile \
node -e "import('./src/holst.js').then(m => m.whoAmI()).then(console.log)"
```

Structure:

```text
src/
├── config.js       # env config for Holst URL and Chromium profile
├── cdp.js          # Playwright browser adapter with the legacy import boundary
├── server.js       # MCP server (stdio)
└── holst.js        # Holst-specific code (yDoc, gapi, tools)
bin/
└── open-holst-browser.sh  # Opens the persistent Chromium profile
```

## Agent skill

A ready-to-use [opencode](https://opencode.ai) skill ships in
[`skills/holst-mcp/`](skills/holst-mcp/) — it teaches coding agents how to
drive this server correctly (the flush discipline, bulk writes, same-batch
arrow attachment via `{ref}` endpoints, failure diagnostics).

Install it for your agent:

```bash
cp -r skills/holst-mcp ~/.config/opencode/skills/
```

## Acknowledgments

- Based on [Niversdack/holst-mcp](https://github.com/Niversdack/holst-mcp) — this project started as a fork of it.
- Some ideas were borrowed from another fork, [Erliz/holst-mcp](https://github.com/Erliz/holst-mcp).

## License

MIT.
