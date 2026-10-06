# Changelog

All notable changes to the Holst MCP server are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
