# Changelog

All notable changes to the Holst MCP server are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
