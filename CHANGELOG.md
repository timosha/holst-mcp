# Changelog

All notable changes to the Holst MCP server are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
