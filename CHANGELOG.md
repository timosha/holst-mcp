# Changelog

All notable changes to the Holst MCP server are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.20.0] - 2026-12-01

### Fixed
- **Headless launches no longer kill the Holst session after ~24 h (RCA:
  device drift via User-Agent).** Holst binds a login to the device derived
  from the User-Agent: the login happened in a headed window (UA
  `Chrome/…`) while every later headless launch presented Playwright's
  native `HeadlessChrome/…` (and `Sec-CH-UA: "HeadlessChrome"`), because
  Playwright does not rewrite the UA when no `userAgent` option is given —
  the server then rejected the session within a day. Both launch modes now
  send the SAME explicit Chrome UA built from the bundled Chromium's version
  (read from its app-bundle `Info.plist` on macOS, `120.0.0.0` fallback;
  `HOLST_BROWSER_USER_AGENT` overrides verbatim). An explicit UA makes
  Playwright synthesize the matching `Sec-CH-UA` client hints, so the very
  first headless page load already looks like the device that logged in.

### Added
- **Real session validation instead of token presence.** The launch probe
  (`probeAuthToken`) now verifies a found token against
  `/gapi/csrf_token` (`isAnonymous`): a token the server has rejected no
  longer counts as authenticated. When the cookie session is alive but the
  token store is empty (the SPA mints a fresh token from the cookie session
  on load), the probe reloads the page once and polls again. Network
  failures and timeouts during the check are inconclusive, never "logged
  out": an inconclusive check falls back to token presence, so a network
  hiccup can no longer force a visible login window (or the misleading
  "token is missing after relaunch" error); only an explicit
  `isAnonymous=true` from the server rejects the session. The
  probe runs on EVERY launch — the sticky `_authVerified` short-circuit is
  gone (a 401 inside a long-lived process used to never re-open the login
  window). After the interactive login the window is no longer closed
  instantly: the server waits (best-effort, ≤ 20 s) for the SPA to leave
  `/login` and settle, re-checks the session server-side, and only then
  resumes headless (`_settleAfterLogin`).
- **One automatic recovery from a server-side 401.** `/gapi` failures now
  throw a typed `HolstAuthError` (message keeps `Holst API 401: <body ≤ 300
  chars>`; the "not authenticated / no token in localStorage" guard is typed
  too; other 4xx/5xx stay plain errors). The tool dispatcher catches it
  once per call: logs `[auth] server rejected the session` with
  `status`/`body`/`hoursSinceLastOk`, destroys the browser context
  (`BrowserManager.invalidateAuth()`), clears the gapi cache, and retries
  the tool exactly once — the retry re-enters the launch flow, whose real
  probe detects the anonymous session and re-opens the login window
  automatically. A second failure surfaces to the client like any tool
  error. Non-auth errors are never retried.
- **Persistent log file.** Every `[holst-mcp]` stderr line is also appended
  to `HOLST_LOG_FILE` (default `~/.holst-mcp/server.log`; `off`/`0`/`false`/
  `no` disables; parent dirs are created; the sink can never crash the
  server). Launches carry structured events: `browser launched {headless,
  userAgent}`, `no Holst session found — opening a login window`,
  `login settle check {ok, alive}`, `session rejected by server {reason}`,
  `authenticated — login window closed, resuming headless`.
- **`holst_doctor` checks the session, not just the token.** The `auth`
  check now passes only when the token is present AND `/gapi/csrf_token`
  says the session is alive, and its detail reports the server-side state
  plus the page's `navigator.userAgent`. A new `session` check reads
  `/gapi/session/list` and shows the current device entry (deviceName,
  deviceOS, location, startTime, lastActiveAt). `BrowserManager.getStatus()`
  additionally reports `authVerified` and the resolved `userAgent`. Doctor
  still never throws.

### Documented
- README (en+ru), INSTALL.md and the bundled skill: the session model
  (persists across restarts; validated via `/gapi/csrf_token`; one
  automatic login-window recovery on server-side rejection), the new env
  vars (`HOLST_BROWSER_USER_AGENT`, `HOLST_LOG_FILE`) and log-based
  troubleshooting.

## [0.19.1] - 2026-11-28

### Fixed
- **Stale sync-tier claims across all docs.** README.md, README.ru.md, the
  `holst_flush_board` tool description and the bundled skill said 4 write
  tools call `flushNow()` before returning and 8 return silently — that
  enumeration drifted as tools were added and even contradicted itself
  between files. Verified against the `flushNow` call sites in
  `src/holst.js`: the real split is **5** (`add_sticker`, `add_shape`,
  `add_simple_text`, `update_text`, `add_objects`) vs **9** (`add_arrow`,
  `add_frame`, `add_stamp`, `delete_object`, `delete_objects`,
  `move_object`, `resize_object`, `set_color`, `set_z_order`), and **no
  write tool waits for a server ack** — only `holst_flush_board` does
  (the "direct-Y write waits for the server ack" tier claimed for
  `move_object`/`resize_object`/`set_color` does not exist in current
  code). All four doc sites now carry the verified split.
- **`reference.js` limits section contradicted its own workflow hints.**
  The limits line said "arrow labels and `runs` are unavailable in bulk
  `add_objects`" while `extractArrowLabel` accepts label keys — arrow
  labels ARE supported in bulk (`extraFields.text` + label fields, the
  response item carries `label: { text, position }`); only `runs` are
  unavailable in bulk. Line corrected.
- **`add_objects` description said arrow `x`/`y` are optional** while its
  input schema requires `type`/`x`/`y` for every item — description
  aligned with the schema.

### Added
- **Bundled agent skill `skills/holst-mcp/` is now tracked in git and
  matches the server surface (24 tools).** Documents the 6 previously
  missing tools (`screenshot`, `measure_text`, `delete_objects`,
  `set_z_order`, `doctor`, `reference`), replaces the obsolete two-phase
  arrow recipe with one-batch `{ref}` endpoints, adds frames/`parentId`
  semantics, makes `holst_doctor` the first diagnostic step, and collapses
  the flush discipline to one rule with the per-tool tier list kept in a
  single place (TOOLS.md "Sync") so it can no longer drift file by file.

## [0.19.0] - 2026-11-27

### Fixed
- **`add_objects` silently lost text of batch items (2026-11-27 incident: 35 of
  59 objects on a roadmap board rendered empty, server-side `search_text`
  found nothing, response said `ok:true` for every item).** RCA (live probes,
  a roadmap board): `setDocumentText` polled up to 5s per document for an
  entry that `backendService.add()` was supposed to create asynchronously —
  on current app builds that creation NEVER fires for page-invented
  documentIds (every poll burned the full 5s; a 35-item batch paid ~3 minutes
  in dead waits), and the write only worked because `createFromString()`
  happens to INSERT the entry itself. On boards/sessions where the entries DO
  materialize, the poll can succeed while the entry is still
  mid-initialization and `createFromString()` appends into a document the
  initializer then resets — the silent-loss class. The write path is now
  deterministic: delete any existing entry first (Yjs map delete on a missing
  key is a no-op), then write + read the content back in ONE eval; batch
  durability passes re-check every text document right after the writes and
  twice more after the batch flush (settle windows, because the app's async
  document pipeline can drain seconds later and re-initialize an entry —
  observed once live: a verified shape text vanished ~seconds after the
  call). Anything that still refuses to stick is reported per-item in
  `warnings[]` — text loss is no longer silent. Side effect: text batches
  got ~20x faster (the dead 5s-per-document poll is gone).

### Added
- **Arrow labels in `add_objects`.** Arrow items now accept `text`
  (extraFields or top-level) plus `textPosition` / `textColor` / `fontSize` /
  `textRotated` / `labelSide`, normalized exactly like `add_arrow` and
  written by a post-creation direct-Y patch (the creation payload silently
  drops label fields — RCA v0.5.0; previously `extraFields.text` silently
  polluted the object with a dead `text` field and no label was ever
  rendered). Labeled response items echo `label: { text, position }`.
  Raw `texts` arrays pass through for advanced use; validation errors are
  loud before any write reaches the board.

## [0.18.0] - 2026-11-07

### Fixed
- **Textless simple-text silently dropped on reload.** The client's zod schema
  requires `documentId:string` for simple-texts too (verified live: stored
  state `stateIsValid=false`, absent from `window.objects` after reload).
  The bulk path now treats simple-text like shapes: it ALWAYS gets a
  `documentId`, and textless ones materialize an empty document (matches
  UI-created labels).

### Added
- **`SHAPE_KINDS` (exported, 62 kinds)** — the full shape-kind enum of the
  Holst client (`HolstShapeKind`), extracted from the app bundle and verified
  against a live specimen set of 61 kinds drawn in the UI (19 basic +
  25 `flowchart-*` + 18 `bpmn-*`).
- **Soft warning for unknown shapeType kinds.** Unknown names pass the
  client's load-time schema but draw as a square fallback; `add_objects`
  now collects a `warnings[]` entry (`items[N]: shapeType … not in the
  HolstShapeKind enum`), `add_shape` returns a `shapeTypeWarning` field.
- **`borderRadius` client-contract normalization.** The Holst client IGNORES
  an explicit radius on `roundedRectangle` (fixed min(w,h)/6); only `square`
  honors a caller radius (capsule, max min(w,h)/2). Following the client's
  own creation contract, `add_objects`/`add_shape` now normalize
  roundedRectangle + explicit radius to `square` (warnings entry /
  `borderRadiusNormalizedToSquare` result flag) so the radius actually applies.
- **Actionable rejection for unsupported Holst types.** `table`, `table-cell`,
  `image`, `link`, `drawing`, `group` now fail fast with a hint instead of the
  generic allowed-types error. Tables specifically: the LIVE client stores
  cells inside the table object (`column-N`/`row-N` keys), which differs from
  its own import path (separate `table-cell` objects with `rowId`/`columnId`)
  — writing tables blind is unsafe; full support needs separate research.

### Documented
- Tool descriptions / reference / README (en+ru): the shape-kind groups, the
  unknown-kind square-fallback warning, the borderRadius-on-roundedRectangle
  contract, transparent color format `{ color: null, opacity: 1 }`, and the
  unsupported-types rejection.

## [0.17.0] - 2026-11-07

### Fixed
- **`add_objects` shapes invisible after reload (RCA: client-side zod load
  filter).** The Holst client validates every object state against a per-type
  zod schema on board load (`DataService.stateIsValid` →
  `filterIncorrectCreates`) and SILENTLY DROPS objects that fail: the raw Yjs
  store still returns them via `get_board_content`, but they never reach the
  render model (`window.objects`), and arrows anchored to them log
  `ArrowObject: draw: arrow ends are not valid` and are not drawn either.
  The shape schema requires `fixedSize:boolean` and `documentId:string` (NOT
  null) — both were missing/absent on shapes written by the bulk path
  (`fixedSize` only existed in the dedicated `add_shape`; textless shapes got
  `documentId:null`). Diagnosed against the live client bundle
  (`stateIsValid` probe: stored shape false → +`fixedSize` true; model
  presence check: exactly the 10 bulk shapes missing). Fix:
  - `buildObjectFields` now defaults `fixedSize:true` for shapes (caller
    override wins) and shapes ALWAYS get a `documentId` — textless shapes
    additionally materialize an empty document (matches UI-created shapes).
  - `shapeType` is normalized to the client's `HolstShapeKind` enum before
    write: legacy documented names `round-rect`→`roundedRectangle`,
    `circle`→`ellipse`, `rhombus`→`diamond`, `rect`→`roundedRectangle`
    (new exported pure helper `normalizeShapeType()`; an unknown kind drew a
    square fallback at best and diverged from the app's own objects).
  - colors are normalized to the app format `{color, opacity}` — `opacity:1`
    added when missing, string form accepted (new exported pure helper
    `normalizeColorField()`; applied to shape fill/stroke/text and arrow
    stroke/text, matching `add_shape`/`set_color` which already wrote
    `opacity:1`).
  - `add_arrow` now writes `strokeColor` with `opacity:1` too.
- Tool descriptions / reference / README (en+ru) updated: the real client
  shape-kind enum replaces the legacy list, and the render contract
  (fixedSize + documentId required for shapes; silent load-time drop) is
  documented so agents no longer follow the previously recommended-but-broken
  payload shape. Unit tests updated + new cases (fixedSize default, alias
  mapping, color normalization); E2E-verified on a live board: a textless
  shape created via the fixed path with alias `rhombus` survives reload in
  the render model (`stateIsValid` true, `shapeType:'diamond'`, document
  materialized) and is deleted afterwards.

## [0.16.0] - 2026-10-28

### Changed
- **Coordinate hardening: all geometric inputs bounded ±10 000 000 inclusive.**
  Every board-space coordinate accepted by the write tools — object `x`/`y`
  (`add_sticker` / `add_shape` / `add_simple_text` / `add_frame` / `add_stamp`,
  `add_objects` specs, `move_object` position), arrow free-point endpoints and
  `elbowMidwayControls` corridor values (`add_arrow`, arrows inside
  `add_objects`) — must be a finite number within −10 000 000..10 000 000
  INCLUSIVE; a provided `relativePoint` must be within 0..1 (previously
  silently clamped with a warning — now rejected). New pure validators
  `assertCoord` / `assertRelativePoint` / `assertMidwayControl` (exported,
  unit-tested); `validateElbowMidwayControls` now bounds the finite corridor
  value through the same `assertCoord` (its one-null x/y shape and existing
  error messages are unchanged). Validation is fail-fast: it runs Node-side
  BEFORE any page eval or board session is opened, so a rejected call can
  never produce partial writes (fake-session tests assert zero `evaluate`
  calls). `screenshot` / `get_board_content` bboxes are bound via the same
  validator. Mirrors upstream Erliz fixes #62/#68/#69 and closes the adjacent
  board-corruption class to the 2026-07-17 fix (null/NaN position).
  `resize` width/height stay unbounded (matches upstream).

## [0.15.0] - 2026-10-28

### Added
- **`labelSide` for arrow labels (`holst_add_arrow`).** `on` (default) keeps the
  label on the line — the write omits the renderer `anchor` key, byte-identical
  to the previous behavior; `left` → `anchor: 1`, `right` → `anchor: -1`,
  written through the EXISTING direct-Y label transact (the same
  WITHOUT_HISTORY patch that writes `texts`, with the `anchor` key added to the
  texts entry — keys stay `position,id,text,editor[,anchor]`, label `position`
  stays as requested). Sides are relative to the arrow's start→end direction.
  Render consumption is PROVEN by byte-distinct fresh screenshots of the same
  bbox for anchor absent vs 1 vs −1 (the render pipeline is byte-deterministic
  — removing the key restored the exact baseline sha). `left`/`right` require
  `text` (fail-fast Node-side validation); the response label echoes
  `labelSide` when provided. New pure helper `labelSideToAnchor()`
  (exported, unit-tested) — closes the 0.11.0 "Deferred" item.

### Investigated and rejected
- **Bulk creation via `objectsService.addMany` / `addManyOnTop`.** Objects
  created with the service's bare-`a` created stamp (no `t`) are silently
  dropped by the app after reload — 0/5 survival, reproduced 3×; the canary
  `created={a:0,t}` persists while `created={a}` dies. `add_objects` /
  `add_arrow` therefore intentionally stay on the legacy creation path, which
  stamps `{a:0,t}` and persists 3/3 (verified with the shipped v0.14.0 code).
  svc-based single creation (shipped in 0.11.0) stamps `{a,t}` and is
  unaffected — persistence re-verified 3/3.

## [0.14.0] - 2026-10-28

### Added
- **`holst_doctor` (read tool).** Never-throws diagnostics: every check is
  wrapped and yields `{ name, pass, detail }`; the response is
  `{ ok, checks, verdict: healthy|degraded, recommendation }` where the FIRST
  failing check maps to a concrete fix hint. Checks: `config` (env parse via
  `getHolstConfig` + policy summary: readOnly / rw / ro / maxDumpBytes),
  `profile` (user-data dir presence + non-mutating SingletonLock inspection —
  a lock held by a live owner fails only when no browser context is alive,
  since our own running context legitimately holds it), `browser` (context /
  page-pool status via a new readonly `BrowserManager.getStatus()` —
  informational, a cold server is healthy), `auth` (token presence in
  `localStorage['social-auth-store']`), `native` (objectsService.update
  availability → native write path vs legacy direct-Y), `gapi`
  (`/gapi/current_user`, cache bypass); with a `boardId` — additionally
  `board` (the yDoc share readiness gate + object count from the standard
  dual-schema read). Recommendations cover login, stale SingletonLock,
  `HOLST_*` env fixes, network/`HOLST_BASE_URL`, board access and app-bundle
  drift.
- **`holst_reference` (read tool) and the `holst://docs/usage` resource.** New
  pure module `src/reference.js` (no session, no network):
  `buildReference()` returns RU lookup tables — palette names as used across
  this codebase (marked as a non-canonical list), object types, limits
  (delete_objects ≤200/call, arrow text ≤500, runs ≤50×2000, fontSize
  1..200, letterSpacing −10..100, zIndex ±10 000 000, add_objects batches
  ~50), timings (flush ≤5s, native converge ≤1500ms, pool TTL 120s, login
  wait 150s, screenshot settle ~1.4s), the full env table
  (`HOLST_BASE_URL` … `HOLST_MAX_DUMP_BYTES` with defaults), the font list
  (Inter — safe default) and workflow tips; `buildUsageDoc()` is the
  narrative usage manual served as the MCP resource `holst://docs/usage`
  (`text/markdown`): connection model, read/write tools, labels/runs,
  z-order, screenshot `fresh`, delete cascade caveat, flush, policy, pool.
  The server now advertises the `resources` capability and answers
  `resources/list` / `resources/read`.
- **`createServer()` in `src/server.js`.** Server construction + handler
  registration extracted into an exported factory; the two new request
  handlers (`tools/list`, `tools/call` bodies) became named functions so the
  refactor is indentation-neutral. The stdio entry attaches the transport
  only when the module is the process entry point (`node src/server.js`,
  including via npm bin symlinks) — the connect log line is unchanged — so
  unit tests can import `createServer` and introspect the registered
  handlers without opening stdio.

## [0.13.0] - 2026-10-28

### Added
- **Token economy for `holst_get_board_content`.** Three modes on the same
  tool, all Node-side shaping of the already-merged dump (the raw read path,
  the cache and `HOLST_MAX_DUMP_BYTES` are unchanged; the cap still applies
  after shaping):
  - `positionsOnly: true` — objects shaped to `{ id, type, position, width,
    height, parentId, zIndex }`, documents stripped entirely. Arrows (whose
    stored `position` is the `{0,0}` trap while the real geometry lives in
    `start.point` / `end.point`) carry the bounding box of their endpoints —
    `position {x: minX, y: minY}`, `width/height = max − min` — so every
    object stays locatable by plain rect math. Measured on the e2e board:
    −41% bytes vs the full raw dump (316 892 → 188 028 B).
  - `bbox {x1, y1, x2, y2}` — keep only objects whose rect intersects the
    region; arrows match when EITHER endpoint lies inside (their `{0,0}`
    rect would otherwise misjudge them); frame children are NOT
    auto-included — widen the bbox to cover them. Orphan documents are
    re-dropped after the filter. Combines with `positionsOnly` (shape
    first, then filter).
  - `includeDeleteEvents: true` — restores the full raw dump. The DEFAULT
    call now strips the `delete-events-metaStore` audit store (kanban keeps
    `task-card-statusesStore`) and drops orphan documents (documents no
    object references — 59 of 789 on the e2e board, −0.8%). The flag is
    future-proofing for heavy-delete boards where the audit store measured
    56.5% of the dump (≈0% on the e2e board today).
  Validation is loud: `bbox` must be finite with `x2 > x1` and `y2 > y1`;
  the flags must be booleans. `get_board_summary` / `search_text` (built on
  the same read) keep working unchanged.

## [0.12.0] - 2026-10-28

### Added
- **Blast-radius policy layer (`src/policy.js`).** Env-driven write gate,
  re-read fresh from `process.env` on every call: `HOLST_READ_ONLY=1` (or
  `true`) disables all write tools; `HOLST_RW_BOARD_IDS` /
  `HOLST_RO_BOARD_IDS` (comma-separated UUID lists, validated — garbage fails
  loudly with the variable name and the offending entry) scope writes per
  board with fail-closed semantics: a board in the RO list is denied even if
  it is also listed in RW (RO wins); when only the RO list is set, it acts as
  the entire write scope; when RW is set, every other board is denied.
  Denials surface as regular tool errors an agent can act on, e.g.
  `Error: board <id> is in HOLST_RO_BOARD_IDS (read-only)`.
- **`HOLST_MAX_DUMP_BYTES` (default 2 000 000).** `holst_get_board_content`
  refuses board dumps above the cap with an error pointing at
  `holst_search_text` / `holst_get_board_summary` (or raising the limit) —
  no more accidental multi-megabyte payloads into the model.
- **Error sanitization at the server boundary.** Every tool error is
  flattened to the first line of the message and capped at 1000 characters
  (`…` marks truncation) before it reaches the client, so browser/page stack
  noise never leaks to the model. Rich thrown errors inside `src/holst.js`
  are unchanged — tests calling it directly keep seeing full messages.

## [0.11.0] - 2026-10-28

### Added
- **Native write path (svc-based).** Creations of sticker / shape / simple-text /
  frame / stamp now go through the app's own `objectsService` (`svc.add`), and the
  patches of `resize_object` / `set_color` / `set_z_order` go native-first
  (`svc.update`) with an automatic direct-Y fallback for legacy objects and
  non-converged fields — direct-Y remains the guarantee. Effect: written fields
  reach the app's model (`ds.getState`), so the canvas model updates and repaints
  (repaint proxy proven: `getState(id).width === 300`); sequential object creation
  dropped from ~25s to ~0.5s on the e2e board. Responses carry `native` /
  `converged` flags. `move_object` and bulk `add_objects` intentionally stay on
  the legacy path (re-parent and bulk semantics unproven via svc — candidates for
  a future release, incl. `svc.addMany` for bulk).
- **Per-board page pool.** Board pages are pooled per board in one browser
  context (`HOLST_POOL_SIZE`, default 2; `HOLST_POOL_TTL_MS`, default 120000;
  LRU eviction, idle TTL, single-flight acquires, page-death eviction,
  registry-error safety net with legacy retry). Switching back to a recently
  used board: 7687ms → 2ms. Context destroy now happens only on
  idle/broken/fresh/login.
- **gapi response cache.** `current_user` / `recent` / workspace `tree` responses
  are cached Node-side with a TTL (`HOLST_GAPI_CACHE_TTL_MS`, default 60s), keyed
  by token hash + endpoint URL — repeat `holst_list_boards` / `holst_whoami`
  calls skip the network round-trips.
- **Deferred: arrow `labelSide` (left/right).** The render-layer encoding is not
  discoverable without a UI-specimen probe; labels along the line
  (`textPosition`) shipped in 0.10.0.

## [0.10.0] - 2026-10-28

### Added
- **`holst_measure_text` — real text measurement via the app's canvas renderer,
  before creating objects.** Measures multi-line text (`\n` = newline) with the same
  layout engine the board uses, so sticker/shape/simple-text sizes can be computed
  instead of guessed. Args: `boardId`, `text`, `fontSize`, optional `fontFamily`
  (case/separator-insensitive match, e.g. `Inter`; an unknown font fails with an
  error listing the available ones), `bold`, `italic`, `letterSpacing` (px).
  Returns `widthPx` / `heightPx` / `lineHeightPx` plus per-line widths. Works on
  read-only boards. Fonts set on the live app: VideoJS, Inter, NotoSerif, OpenSans,
  Roboto, SourceCodePro, NotoEmoji, EmojiMart — `Inter` is the safe default.
- **`holst_delete_objects` — bulk delete.** Up to 200 ids per call, processed in
  chunks of 10 per round-trip. The response carries a per-id report:
  `deleted` | `alreadyGone` | `failed`. Caveat: arrows are NOT auto-cascade-deleted
  when their endpoint objects die via this tool — pass arrow ids in the same call.
- **`holst_set_z_order` — layer control.** Exactly one of `placement`
  (`front` | `back`) or an absolute `zIndex` (−10 000 000..10 000 000).
  `front`/`back` are sibling-scoped: relative to the objects sharing the same
  parent — children of a frame compare only within their frame. Returns
  `previousZIndex` / `zIndex`.
- **`holst_screenshot` — board canvas screenshot returned as MCP image content.**
  `bbox {x1, y1, x2, y2}` fits the region into the frame (the camera auto-restores
  after capture; `restored` flag in the response meta). `format` jpeg | png
  (default jpeg, `quality` 1..100, default 85). Works on empty boards.
  `fresh: true` forces a server-truth reload before capture — needed after
  `move_object` / `resize_object` / `set_z_order`, because the canvas does not
  repaint direct writes. `withBase64` returns a text-only base64 response for
  clients without image support.
- **Arrow labels on `add_arrow`.** New optional params: `text` (label, `\n` =
  newline, ≤500 chars), `textPosition` 0..1 along the arrow (default 0.5),
  `textColor` (palette name, e.g. `gray10`), `fontSize`, `textRotated`; elbow
  arrows additionally take `elbowMidwayControls` — an array of ≤100 `{ x, y }`
  points where exactly one coordinate is non-null, subject to the elbow corridor
  constraints. Labels are not available in `add_objects` bulk payloads — passing
  them there fails with a loud error.
- **Styled `runs` for text objects.** `add_sticker`, `add_shape`,
  `add_simple_text` and `update_text` accept optional `runs`:
  `[{ text, color? '#RRGGBB', bold?, italic?, underline?, strikethrough? }]` —
  styled fragments written directly into the Slate document, so colors survive
  (unlike the HTML path). Mutually exclusive with `text`.
- **`borderRadius` on `add_shape`.** 0..min(w, h)/2, clamped; the maximum value
  gives a capsule.

## [0.6.0] - 2026-10-08

### Added
- **Geometric auto-parenting on creation.** When no explicit `parentId` is
  passed, `add_sticker`, `add_shape`, `add_simple_text`, `add_stamp` and every
  non-frame `add_objects` item attach to the smallest frame containing the
  object's center (ties on equal area break by higher `zIndex`; explicit
  `parentId` always wins). The lookup happens in the same page evaluate as the
  creation — one round-trip, no extra sync waits. Frames themselves are never
  auto-parented (they stay top-level).
- **Arrow auto-parenting: both-ends rule.** `add_arrow` (and arrow items in
  `add_objects`) attach to a frame only when BOTH endpoints resolve to
  objects that belong to the same frame (`frameOf(o)` = the object's
  `parentId`, or the object itself when it is a frame). Cross-frame and
  free-point arrows stay top-level. In `add_objects` an in-batch endpoint
  uses the referenced item's computed `parentId` / own frame-ness.
- **`add_objects` sees frames created earlier in the same batch.** Frame
  candidates for an item are the board's frames plus frames from earlier
  items of the batch — an item created before a frame in the batch is never
  parented to it. Created items echo the effective `parentId` in the
  response.
- **`move_object` re-parents on move.** Non-frame, non-arrow targets attach
  to the smallest frame containing their NEW center, and detach
  (`parentId = null`) when the new center leaves the current parent frame's
  bounds; moving within the same parent changes nothing. The `parentId`
  patch rides in the same single direct-Y transact as the position. The
  response adds `reparented: { from, to }` — present only when the binding
  changed. Frame moves keep the children-delta behavior and never re-parent
  the children; arrows are never re-parented by a move.
- Tool descriptions document the auto-parenting rules (creation: smallest
  containing frame / arrows both-ends; move: attach on entering, detach on
  leaving).

### Fixed
- **`get_board_content` now reads objects from raw Yjs state, not the app's
  live model.** The model does not ingest `parentId` written outside the app
  (raw Y and the server carry the correct value), so freshly created or
  re-parented objects were misreported as top-level until a page reload.
  `get_board_content` (and `get_board_summary` / text search built on it)
  now overlays schema-aware raw reads (old schema: `objectsMap` field maps
  via per-key access; new schema: `yKeyValues` `{key,val}` folds) onto the
  model dump — read-back matches server truth immediately.

## [0.5.0] - 2026-10-06

### Added
- **`parentId` on all creation tools.** `add_sticker`, `add_shape`,
  `add_simple_text`, `add_arrow`, `add_stamp` and every `add_objects` item
  accept an optional `parentId` — the id of an existing frame. The object
  belongs to that frame and moves together with it when the frame is dragged
  (frames themselves always stay top-level). In `add_objects` the item-level
  `parentId` may also be `{ "ref": <index> }` — the id of an object created
  from an earlier item of the same batch (same mechanism as arrow endpoints).
  `extraFields` still cannot override `parentId` — the explicit parameter wins.

### Changed
- `move_object` on a frame now moves its direct children too: every object
  with `parentId === <frame id>` is shifted by the same delta, matching what
  the Holst UI does when a frame is dragged (child coordinates stay absolute).

### Fixed
- **`move_object`, `resize_object` and `set_color` now actually persist.**
  These writes went through `backendService.update(id, fields)`, whose second
  argument is a history flag / throttle key, not content — the fields were
  silently dropped on BOTH board schemas (the persisted diff is computed from
  the app's internal state model, which MCP never touches, so it was always
  empty). All three now write each field directly into the Yjs structures —
  schema-aware: the new `backendService.yKeyValues` kv store, or the old
  `yThrottleBackend.backend.objectsMap` Y.Map — inside a single
  `yDoc.transact(..., 'WITHOUT_HISTORY')` with an `updated: { a, t }`
  timestamp written alongside. After the write they wait for the server ack
  (up to 5s, with a fallback flush — the tool never hangs) before the browser
  context is released, so the pending sync can no longer be dropped on
  context teardown.
- **Frame moves propagate to children (`parentId`).** `move_object` on a
  frame writes the frame and all its direct children (shifted by the same
  delta) in ONE transact, so children follow the frame on both board schemas.

## [0.4.0] - 2026-10-06

### Added
- **Arrows anchor to shape borders automatically.** When an arrow endpoint
  references an object (`{ "objectId": ... }`), the anchor is computed the
  same way the Holst UI does it: the midpoint of the side facing the other
  endpoint, with `point` set to absolute border coordinates and `control`
  set to the side code (top=1, right=2, bottom=3, left=4). Arrows no longer
  run center-to-center straight through shapes. An explicit `relativePoint`
  is still respected — `{0.5, 0.5}` now anchors to the center only when
  passed explicitly.
- `ref` endpoints in `holst_add_objects`: an arrow item can reference
  sibling items of the same batch with `{ "start": { "ref": 0 } }`, so a
  diagram of shapes + connecting arrows is one call instead of two.
- `x`/`y` are optional for arrow items in `holst_add_objects`; arrows are
  stored with `position {0, 0}` exactly like UI-drawn ones.
- `add_arrow` and `add_objects` responses include `warnings` for non-fatal
  anchoring fallbacks (e.g. a dangling `objectId` falls back to a center
  anchor instead of failing the call).

### Changed
- Default anchoring semantics: an omitted `relativePoint` on an
  object-bound arrow endpoint now anchors to the shape border (previously
  it anchored to the center `{0.5, 0.5}`).
- Rewritten `holst_add_arrow` / `holst_add_objects` descriptions: the
  objectId form comes first and the auto-border behavior is documented.

### Fixed
- Malformed arrow endpoints (non-finite free coordinates) now fail with a
  clear validation error instead of silently writing `null` coordinates to
  the board.

## [0.3.0] - 2026-10-05

### Added
- **Login-on-demand UX.** The browser starts headless. If the profile has no
  Holst session, a visible login window opens automatically; once
  authentication completes, the window closes itself and the original tool
  call finishes transparently. No window is shown when already authenticated.
- Stale Chromium singleton files (`SingletonLock`, `SingletonCookie`,
  `SingletonSocket`) are removed before every browser launch when the lock
  PID is dead and the lock hostname matches this machine — prevents launch
  hangs after crashes or killed sessions without touching locks owned by
  live browsers on shared mounts.
- `HOLST_BROWSER_LOGIN_WAIT_MS` env var: how long the login window waits for
  authentication (default: 150000 ms). Keep it below your MCP client's
  tool-call timeout (opencode: 300 s), otherwise the client kills the call
  mid-login.

### Changed
- `HOLST_BROWSER_HEADLESS` now defaults to `true` (previously `false`). Set
  it to `false` or `0` (case-insensitive) to keep a visible browser for the
  whole session (debugging).
- `waitForAuthToken` survives page navigations during interactive login and
  aborts with a clear message if the login window is closed manually — at
  any point, including while the first page is still loading.
- The MCP server now reports its version from `package.json` instead of a
  hardcoded literal in `src/server.js`.
- opencode integration: MCP timeout raised 60s → 300s so the interactive
  login flow fits inside a single tool call.

### Fixed
- First-run experience on a fresh profile: previously every tool call timed
  out because the server waited for authentication in an invisible browser;
  now the login window appears and the call completes after login.
- A failed browser launch (e.g. `openFreshPage` throwing) no longer leaves
  an orphan headless Chromium running without an idle timer.
