// Playwright-backed browser adapter for Holst.so.
// Maintains a persistent Chromium context (BrowserManager singleton) with a
// per-board PAGE POOL (Design A): every board lives on its own coexisting
// page inside ONE browser context, so switching boards reuses live pages
// instead of destroying the context. Non-board paths ('/') share a single
// 'default' page with the historical single-page semantics.

import { mkdirSync, readFileSync, readlinkSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { getHolstConfig, buildHolstUrl } from './config.js';

const DEFAULT_VIEWPORT = { width: 1400, height: 900 };
const IDLE_TIMEOUT_MS = 300_000; // 5 minutes
const AUTH_PROBE_TIMEOUT_MS = 10_000;
const PROBE_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------------------
// Profile lock (in-process mutex via promise chain) — used to serialise
// concurrent getSession() calls that touch the same persistent profile dir.
// ---------------------------------------------------------------------------

const profileChains = new Map();

function acquireProfileLock(userDataDir) {
  const prev = profileChains.get(userDataDir) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => current, () => current);
  profileChains.set(userDataDir, chain);
  return prev.catch(() => {}).then(() => () => {
    release();
    if (profileChains.get(userDataDir) === chain) {
      profileChains.delete(userDataDir);
    }
  });
}

// ---------------------------------------------------------------------------
// Generic single-flight: one factory run per key; concurrent callers share
// the same promise. The map entry self-cleans after settlement.
// ---------------------------------------------------------------------------

export function singleFlight(inflight, key, factory) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const p = (async () => factory())().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

// ---------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function explainPlaywrightLaunchError(error) {
  const text = String(error?.message || error);
  if (text.includes("Executable doesn't exist") || text.includes('browserType.launchPersistentContext')) {
    return `${text}\n\nChromium is not installed for Playwright. Run: npx playwright install chromium`;
  }
  return text;
}

// Chromium leaves SingletonLock/Cookie/Socket in the profile dir. If the PID
// recorded in the lock is dead (crash / killed session), a fresh launch can
// hang on the stale lock. Remove the files when the owner is gone.
export function clearStaleSingletonLocks(userDataDir) {
  const lockPath = join(userDataDir, 'SingletonLock');
  let raw;
  try {
    raw = readlinkSync(lockPath); // macOS/Linux: symlink -> "hostname-pid"
  } catch (e) {
    if (e.code === 'ENOENT') return;
    try {
      raw = readFileSync(lockPath, 'utf8'); // rare: regular file fallback
    } catch {
      return;
    }
  }
  const [lockHost, pidPart] = String(raw).trim().split(/-(?=\d+$)/);
  const pid = Number(pidPart);
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (lockHost && lockHost !== hostname()) return;
  try {
    process.kill(pid, 0); // liveness probe
    return; // owner alive — leave the lock alone
  } catch (e) {
    if (e.code !== 'ESRCH') return; // EPERM etc. — assume alive
  }
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try {
      unlinkSync(join(userDataDir, name));
    } catch {}
  }
}

async function createContext(config, { headless } = {}) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error(`Playwright is not installed. Run: npm install\nOriginal error: ${error.message}`);
  }

  try {
    return await playwright.chromium.launchPersistentContext(config.browserUserDataDir, {
      headless: headless ?? config.browserHeadless ?? false,
      executablePath: config.browserExecutablePath,
      viewport: DEFAULT_VIEWPORT,
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (error) {
    throw new Error(explainPlaywrightLaunchError(error));
  }
}

async function openFreshPage(context, url, timeoutMs) {
  for (const page of context.pages()) {
    await page.close().catch(() => {});
  }

  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'load', timeout: timeoutMs });
  try {
    await page.waitForLoadState('networkidle', {
      timeout: Math.min(25_000, Math.max(5_000, timeoutMs)),
    });
  } catch {
    // Holst is an SPA and can keep long-lived connections open.
  }
  return page;
}

// Reads the Holst auth token from localStorage. Returns null (instead of
// throwing) when the page is navigating — login redirects destroy the JS
// execution context, which is normal during an interactive login.
async function readAuthToken(page) {
  try {
    return await page.evaluate(`(() => {
      try {
        const auth = JSON.parse(localStorage.getItem('social-auth-store') || '{}');
        return auth.token || null;
      } catch {
        return null;
      }
    })()`);
  } catch {
    return null;
  }
}

// Short probe: does the profile already hold a Holst session?
async function probeAuthToken(page, { timeoutMs = AUTH_PROBE_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const token = await readAuthToken(page);
    if (token) return token;
    await sleep(PROBE_INTERVAL_MS);
  }
  return null;
}

// Long wait for an interactive login. `isCancelled` (optional) is polled each
// iteration; its truthy return value aborts the wait with a clear message.
async function waitForAuthToken(page, timeoutMs, isCancelled) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cancelled = isCancelled?.();
    if (cancelled) {
      throw new Error(`Holst login aborted: ${cancelled}`);
    }
    const token = await readAuthToken(page);
    if (token) return token;
    await sleep(PROBE_INTERVAL_MS);
  }

  throw new Error(
    `Holst is not authenticated: login window timed out after ${Math.round(timeoutMs / 1000)}s. ` +
      'Log in and retry the MCP tool — the window will reopen automatically.'
  );
}

async function waitForBoardReady(page, timeoutMs, boardId) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(
      `(() => { try { return !!window.ds?.yPersistence?.yDoc?.share; } catch { return false; } })()`
    );
    if (ready) return;
    await sleep(1000);
  }

  throw new Error(
    `Holst board ${boardId} did not expose window.ds.yPersistence.yDoc.share before timeout. ` +
      'Check that the board exists, the user has access, and the page finished loading.'
  );
}

// ---------------------------------------------------------------------------
// Page pool bookkeeping (unit-tested with fake pages; no Playwright needed).
// Pool: Map<key, entry>, key = 'board:<boardId>' | 'default'.
// Entry: { page, key, url, busy, lastUsed, ttlTimer, pageErrors }.
// ---------------------------------------------------------------------------

export function poolKeyFor({ boardId } = {}) {
  return boardId ? `board:${boardId}` : 'default';
}

export function makePoolEntry(page, key, url) {
  return {
    page,
    key,
    url,
    busy: 0,
    lastUsed: Date.now(),
    ttlTimer: null,
    pageErrors: [],
  };
}

export function clearTtl(entry) {
  if (entry.ttlTimer) {
    clearTimeout(entry.ttlTimer);
    entry.ttlTimer = null;
  }
}

export function evictIfNeeded(pool, cap, closeFn) {
  const boardEntries = [];
  for (const entry of pool.values()) {
    if (entry.key !== 'default') boardEntries.push(entry);
  }
  if (boardEntries.length <= cap) return null;
  const idle = boardEntries
    .filter((e) => e.busy === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  const victim = idle[0];
  if (!victim) return null;
  if (pool.get(victim.key) === victim) pool.delete(victim.key);
  clearTtl(victim);
  closeFn(victim);
  return victim;
}

export function armTtl(pool, entry, ttlMs, closeFn) {
  clearTtl(entry);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return;
  entry.ttlTimer = setTimeout(() => {
    entry.ttlTimer = null;
    if (entry.busy !== 0) return;
    if (pool.get(entry.key) !== entry) return;
    pool.delete(entry.key);
    closeFn(entry);
  }, ttlMs);
  if (entry.ttlTimer && typeof entry.ttlTimer.unref === 'function') {
    entry.ttlTimer.unref();
  }
}

export function clearPool(pool) {
  for (const entry of pool.values()) {
    clearTtl(entry);
  }
  pool.clear();
}

// ---------------------------------------------------------------------------
// SessionHandle — lightweight wrapper around a pooled (or detached) page.
// Calling .release() does NOT close the browser; it decrements the pool
// entry's busy count and arms its idle-TTL timer.
// ---------------------------------------------------------------------------

export class SessionHandle {
  constructor(manager, page, entry = null) {
    this._manager = manager;
    this._page = page;
    this._entry = entry;
    this._released = false;
  }

  async evaluate(expression) {
    if (this._released) throw new Error('SessionHandle already released');
    try {
      return await this._page.evaluate(expression);
    } catch (error) {
      this._manager._markBroken(error, this._entry);
      throw new Error(`JS exception: ${error.message}`);
    }
  }

  async navigate(url, { waitUntil = 'load', timeout } = {}) {
    if (this._released) throw new Error('SessionHandle already released');
    await this._page.goto(url, { waitUntil, timeout });
    if (this._entry) this._entry.url = url;
  }

  async screenshot(opts) {
    if (this._released) throw new Error('SessionHandle already released');
    return this._page.screenshot(opts);
  }

  async release() {
    if (this._released) return;
    this._released = true;
    this._manager._onSessionReleased(this._entry);
  }
}

// Backward-compat alias.
export const BrowserSession = SessionHandle;

// ---------------------------------------------------------------------------
// BrowserManager — singleton that owns the persistent Chromium context and
// the per-board page pool inside it.
// ---------------------------------------------------------------------------

export class BrowserManager {
  constructor() {
    this._context = null;
    this._page = null; // first page of a fresh launch, claimed by its creator
    this._currentUrl = null;
    this._authVerified = false;
    this._idleTimer = null;
    this._activeCount = 0;
    this._broken = false;
    // Page pool: key -> entry (see makePoolEntry).
    this._pool = new Map();
    // Per-key single-flight for pool creates; global single-flight for launch.
    this._poolInflight = new Map();
    this._launchInflight = new Map();
    this._registryNetActive = false;
    this._processExitRegistered = false;
  }

  /**
   * Acquire a session handle. Board requests (`boardId` set) map to a
   * dedicated pooled page keyed `board:<boardId>`; everything else shares the
   * single 'default' page. Pool hits reuse the live page (no reload); misses
   * create a new page in the SAME browser context (launching it first if
   * needed — auth probe / SingletonLock cleanup / login window flow are
   * unchanged).
   *
   * Concurrent getSession() calls for the same key share one create
   * (single-flight); different keys proceed concurrently on distinct pages.
   *
   * @param {{path?: string, waitForBoard?: boolean, boardId?: string}} opts
   * @returns {Promise<SessionHandle>}
   */
  async getSession({ path = '/', waitForBoard = false, boardId } = {}) {
    this._cancelIdleTimer();

    if (this._broken) {
      await this._destroyContext();
      this._broken = false;
    }

    const config = getHolstConfig();
    const key = poolKeyFor({ boardId });
    const url = buildHolstUrl(path);

    // 1. Pool hit.
    const pooled = this._takePooledEntry(key);
    if (pooled) {
      const navigatedAway =
        typeof pooled.page.url === 'function' && !String(pooled.page.url()).includes(pooled.url);
      if (!navigatedAway) {
        clearTtl(pooled);
        pooled.busy++;
        pooled.lastUsed = Date.now();
        try {
          if (key === 'default' && pooled.url !== url) {
            await pooled.page
              .goto('about:blank', { waitUntil: 'load', timeout: config.browserTimeoutMs })
              .catch(() => {});
            await this._loadPage(pooled.page, url);
            pooled.url = url;
          }
          if (waitForBoard) {
            await waitForBoardReady(pooled.page, config.browserTimeoutMs, boardId);
          }
          this._activeCount++;
          return new SessionHandle(this, pooled.page, pooled);
        } catch (error) {
          this._evictEntry(pooled);
          pooled.busy = Math.max(0, pooled.busy - 1);
          throw error;
        }
      }
      this._evictEntry(pooled);
    }

    // 2. Pool miss: single-flight create per key.
    try {
      const entry = await singleFlight(this._poolInflight, key, () =>
        this._createPoolEntry(config, { key, path, url, waitForBoard, boardId })
      );
      entry.busy++;
      entry.lastUsed = Date.now();
      this._activeCount++;
      return new SessionHandle(this, entry.page, entry);
    } catch (error) {
      // RCA (probe 2026-10-28): the Yjs type registry proved PER-PAGE (boards
      // coexist healthy in one context), so this net should never fire — but
      // if a FRESH board page's ready gate fails with a registry-style error,
      // destroy the context and retry ONCE on the legacy single-page path
      // (pool bypassed for this call).
      if (!this._registryNetActive && /already defined|Type/.test(String(error?.message || error))) {
        this._registryNetActive = true;
        try {
          return await this._getSessionLegacy(config, { path, url, waitForBoard, boardId });
        } finally {
          this._registryNetActive = false;
        }
      }
      throw error;
    }
  }

  // -- internal: pool -------------------------------------------------------

  _takePooledEntry(key) {
    const entry = this._pool.get(key);
    if (!entry) return null;
    if (typeof entry.page.isClosed === 'function' && entry.page.isClosed()) {
      this._evictEntry(entry);
      return null;
    }
    return entry;
  }

  async _createPoolEntry(config, { key, path, url, waitForBoard, boardId }) {
    const page = await this._acquirePage(config, path, url);
    const entry = makePoolEntry(page, key, url);
    this._attachPageListeners(entry);
    this._pool.set(key, entry);
    evictIfNeeded(this._pool, config.poolSize, (victim) => this._evictEntry(victim));
    if (waitForBoard) {
      try {
        await waitForBoardReady(page, config.browserTimeoutMs, boardId);
      } catch (error) {
        const registry = (entry.pageErrors || []).find((t) => /already defined/.test(t));
        this._evictEntry(entry);
        throw registry
          ? new Error(`Holst board ${boardId} Yjs registry error: ${registry}`)
          : error;
      }
    }
    return entry;
  }

  // -- internal: page acquisition --------------------------------------------

  async _acquirePage(config, path, url) {
    let page = null;
    await singleFlight(this._launchInflight, 'launch', async () => {
      if (!this._context || (typeof this._context.isClosed === 'function' && this._context.isClosed())) {
        await this._destroyContext();
        await this._launchAuthenticated(config, path);
      }
      if (this._page) {
        page = this._page;
        this._page = null;
        this._currentUrl = null;
      }
    });
    if (page) return page;
    if (!this._context) {
      throw new Error('Holst browser launch failed');
    }
    page = await this._context.newPage();
    await this._loadPage(page, url);
    return page;
  }

  async _loadPage(page, url) {
    const config = getHolstConfig();
    await page.goto(url, { waitUntil: 'load', timeout: config.browserTimeoutMs });
    try {
      await page.waitForLoadState('networkidle', {
        timeout: Math.min(25_000, Math.max(5_000, config.browserTimeoutMs)),
      });
    } catch {
      // SPA may keep long-lived connections.
    }
  }

  _attachPageListeners(entry) {
    entry.page.on('close', () => {
      if (this._pool.get(entry.key) === entry) {
        this._pool.delete(entry.key);
        clearTtl(entry);
      }
    });
    entry.page.on('pageerror', (error) => {
      entry.pageErrors.push(String(error?.message || error));
    });
  }

  _closePage(page) {
    try {
      const p = page.close();
      if (p && typeof p.catch === 'function') p.catch(() => {});
    } catch {}
  }

  _evictEntry(entry) {
    if (this._pool.get(entry.key) === entry) {
      this._pool.delete(entry.key);
    }
    clearTtl(entry);
    this._closePage(entry.page);
  }

  async _getSessionLegacy(config, { path, url, waitForBoard, boardId }) {
    await this._destroyContext();
    this._broken = false;
    const page = await this._acquirePage(config, path, url);
    try {
      if (waitForBoard) {
        await waitForBoardReady(page, config.browserTimeoutMs, boardId);
      }
    } catch (error) {
      this._closePage(page);
      throw error;
    }
    this._activeCount++;
    return new SessionHandle(this, page, null);
  }

  // -- internal: launch + auth ---------------------------------------------

  /**
   * Fresh launch with login-on-demand UX:
   *   1. Launch headless and probe for an existing session token.
   *   2. If the profile is authenticated — done, no window is ever shown.
   *   3. Otherwise open a visible login window, wait for the user to log in,
   *      close the window, and resume headless. The original call simply
   *      completes once the dance is done.
   */
  async _launchAuthenticated(config, path) {
    const releaseLock = await acquireProfileLock(config.browserUserDataDir);
    try {
      mkdirSync(config.browserUserDataDir, { recursive: true });
      clearStaleSingletonLocks(config.browserUserDataDir);

      const url = buildHolstUrl(path);

      // Pass 1: headless launch, quick probe for an existing session.
      this._context = await createContext(config);
      this._registerContextCleanup();
      this._page = await openFreshPage(this._context, url, config.browserTimeoutMs);
      this._currentUrl = url;

      if (this._authVerified || (await probeAuthToken(this._page))) {
        this._authVerified = true;
        return;
      }

      // === Login dance: visible window, bounded wait, auto-close. ===
      console.error('[holst-mcp] no Holst session found — opening a login window; please log in');
      await this._destroyContext();
      clearStaleSingletonLocks(config.browserUserDataDir);

      try {
        const loginContext = await createContext(config, { headless: false });
        this._context = loginContext;
        this._registerContextCleanup();

        let closeReason = null;
        const onClose = () => {
          closeReason = 'the login window was closed manually';
        };
        loginContext.once('close', onClose);

        try {
          this._page = await openFreshPage(loginContext, url, config.browserTimeoutMs);
          this._currentUrl = url;
          await waitForAuthToken(this._page, config.browserLoginWaitMs, () => closeReason);
        } catch (error) {
          // A manual close during page load surfaces as a raw Playwright
          // error before the poll loop ever runs — translate it.
          if (closeReason) {
            throw new Error(`Holst login aborted: ${closeReason}`);
          }
          throw error;
        } finally {
          loginContext.off('close', onClose);
          await this._destroyContext(); // the login window ALWAYS closes here
        }
      } finally {
        clearStaleSingletonLocks(config.browserUserDataDir);
      }

      // Pass 2: back to headless with the fresh session.
      this._context = await createContext(config);
      this._registerContextCleanup();
      this._page = await openFreshPage(this._context, url, config.browserTimeoutMs);
      this._currentUrl = url;

      if (!(await probeAuthToken(this._page))) {
        throw new Error(
          'Holst authentication succeeded in the login window but the token is missing after relaunch.'
        );
      }

      console.error('[holst-mcp] authenticated — login window closed, resuming headless');
      this._authVerified = true;
    } catch (error) {
      // Never leave a live browser behind with no idle timer when the
      // launch dance fails; the next getSession() relaunches from scratch.
      await this._destroyContext();
      throw error;
    } finally {
      releaseLock();
    }
  }

  // -- internal: lifecycle / idle ------------------------------------------

  _onSessionReleased(entry) {
    this._activeCount = Math.max(0, this._activeCount - 1);
    if (entry && this._pool.get(entry.key) === entry) {
      entry.busy = Math.max(0, entry.busy - 1);
      if (entry.busy === 0) {
        entry.lastUsed = Date.now();
        const { poolTtlMs } = getHolstConfig();
        armTtl(this._pool, entry, poolTtlMs, (victim) => this._evictEntry(victim));
      }
    }
    if (this._activeCount === 0) {
      this._startIdleTimer();
    }
  }

  _startIdleTimer() {
    this._cancelIdleTimer();
    this._idleTimer = setTimeout(() => {
      this._idleTimer = null;
      if (this._activeCount === 0) {
        this._destroyContext().catch(() => {});
      }
    }, IDLE_TIMEOUT_MS);
    // Don't keep the process alive just for the idle timer.
    if (this._idleTimer && typeof this._idleTimer.unref === 'function') {
      this._idleTimer.unref();
    }
  }

  _cancelIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  async _destroyContext() {
    this._cancelIdleTimer();
    clearPool(this._pool);
    const ctx = this._context;
    this._context = null;
    this._page = null;
    this._currentUrl = null;
    // Keep _authVerified true — the persistent profile retains the session,
    // so we don't need to wait for auth again on relaunch.
    if (ctx) {
      await ctx.close().catch(() => {});
    }
  }

  _markBroken(error, entry) {
    const text = String(error?.message || error);
    if (
      text.includes('Target closed') ||
      text.includes('Browser closed') ||
      text.includes('Page closed') ||
      text.includes('Target page, context or browser has been closed') ||
      text.includes('Connection closed')
    ) {
      const pageDead = !entry || (typeof entry.page.isClosed === 'function' && entry.page.isClosed());
      const contextAlive =
        this._context && typeof this._context.isClosed === 'function' && !this._context.isClosed();
      if (pageDead && contextAlive) {
        if (entry && this._pool.get(entry.key) === entry) {
          this._pool.delete(entry.key);
          clearTtl(entry);
        }
        return;
      }
      this._broken = true;
    }
  }

  /** Readonly status for holst_doctor: no mutation, no launch. */
  getStatus() {
    const contextAlive =
      !!this._context && !(typeof this._context.isClosed === 'function' && this._context.isClosed());
    const poolKeys = [];
    for (const entry of this._pool.values()) poolKeys.push(entry.key);
    return { contextAlive, poolKeys, poolSizes: poolKeys.length };
  }

  // -- internal: process cleanup ------------------------------------------

  _registerContextCleanup() {
    if (this._processExitRegistered) return;
    this._processExitRegistered = true;

    const cleanup = () => {
      if (this._context) {
        this._context.close().catch(() => {});
      }
    };

    process.on('beforeExit', cleanup);
    process.on('exit', () => {
      if (this._context) {
        try {
          this._context.close();
        } catch {}
      }
    });
  }
}

// ---------------------------------------------------------------------------
// Singleton instance
// ---------------------------------------------------------------------------

export const browserManager = new BrowserManager();

// ---------------------------------------------------------------------------
// Backward-compatible wrapper: openHolstSession()
// Returns { session, tab } where session supports .evaluate(), .navigate(),
// and .close() (alias of .release()).
// ---------------------------------------------------------------------------

export async function openHolstSession({ path = '/', waitForBoard = false, boardId } = {}) {
  const handle = await browserManager.getSession({ path, waitForBoard, boardId });

  const session = {
    evaluate: (expr) => handle.evaluate(expr),
    navigate: (url, opts) => handle.navigate(url, opts),
    close: () => handle.release(),
    _handle: handle,
  };

  return {
    session,
    tab: { type: 'page', url: buildHolstUrl(path) },
  };
}
