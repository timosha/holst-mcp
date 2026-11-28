# AGENTS.md

Instructions for AI coding agents working in this repository.

## Project

MCP server for Holst.so whiteboards (app.holst.so). Node ESM, plain JavaScript
(no TypeScript). Drives a persistent Chromium session via Playwright/CDP: reads
the Bearer token from the app's `localStorage`, reads data via in-page
`/gapi/*` fetches, writes through the app's own `objectsService` with a
direct-Yjs fallback.

| File | Purpose |
|---|---|
| `src/server.js` | MCP tool definitions + stdio transport |
| `src/holst.js` | board logic: raw-Y reads, writes, patches, screenshots, doctor |
| `src/cdp.js` | persistent Chromium, board page pool, login-on-demand |
| `src/config.js` | `HOLST_*` env vars |
| `src/policy.js` | write policy (`HOLST_READ_ONLY`, RW/RO board lists) |
| `src/reference.js` | lookup reference (palette, limits) + `holst://docs/usage` resource |
| `CHANGELOG.md` | Keep a Changelog; version = `package.json` (SemVer) |

## Commands

```bash
npm run test:unit         # always; fast, no browser
npm run test:integration  # writes to REAL boards; needs HOLST_TEST_BOARD_ID
                          # and a logged-in Chromium profile (~/.holst-mcp/chromium-profile)
npm test                  # both
```

## Render contract (important)

On load, the Holst client validates every object against a zod schema and
silently drops invalid ones:

- `shape`/`simple-text` require `documentId: string` (never `null`); shapes
  also require `fixedSize: boolean`
- colors are `{color, opacity}` objects
- any new object-writing code must respect this — see
  `buildObjectFields` / `validateAndNormalizeTypeFields`

## Commit discipline — one released version = one commit

A version is **released** as soon as `CHANGELOG.md` has a `## [X.Y.Z] - date`
entry and `package.json` is bumped. From that moment:

1. Run `npm run test:unit`.
2. Review `git status` / `git diff`; stage only files belonging to this version.
3. Propose the commit to the user and wait for explicit approval.
4. Never end a session with a released version uncommitted — say so explicitly
   instead of going silent.
5. Never push without being asked. Don't mix unrelated changes into one commit.
   Never commit secrets or `.tmp/` content.

Message style (matches repo history): emoji prefix + conventional type,
imperative mood, subject ≤ 72 chars:

```
✨ feat: …   🐛 fix: …   🦺 fix: … (hardening)   ♻️ refactor: …
📝 docs: …   ✅ test: …   🔧 chore: …
```

Docs-only changes commit as `📝 docs:` without a release.

## Versioning

- Feature/fix → new `CHANGELOG.md` entry + `package.json` bump + a commit per
  the rules above. Prefer several small version commits over one huge one.
- CHANGELOG entries explain cause and mechanics (RCA), not just what was done.
- If you find several released-but-uncommitted versions accumulated in the
  working tree, raise it explicitly and propose a snapshot commit split by
  version. Never silently absorb someone else's accumulated work.

## Hygiene

- One-off diagnostic scripts go to `.tmp/` (never committed) — probes read and
  write real boards, and their dumps contain board data.
- Never commit tokens, user emails, or board dumps.
