// Playwright-backed browser adapter for Holst.so.
// Maintains a persistent Chromium context (BrowserManager singleton) so that
// repeated tool calls reuse the same browser + page instead of launching a
// fresh instance every time.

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
// SessionHandle — lightweight wrapper around the persistent page.
// Calling .release() does NOT close the browser; it signals the caller is
// done and resets the idle timer.
// ---------------------------------------------------------------------------

export class SessionHandle {
  constructor(manager, page) {
    this._manager = manager;
    this._page = page;
    this._released = false;
  }

  async evaluate(expression) {
    if (this._released) throw new Error('SessionHandle already released');
    try {
      return await this._page.evaluate(expression);
    } catch (error) {
      this._manager._markBroken(error);
      throw new Error(`JS exception: ${error.message}`);
    }
  }

  async navigate(url, { waitUntil = 'load', timeout } = {}) {
    if (this._released) throw new Error('SessionHandle already released');
    await this._page.goto(url, { waitUntil, timeout });
  }

  async release() {
    if (this._released) return;
    this._released = true;
    this._manager._onSessionReleased();
  }
}

// Backward-compat alias.
export const BrowserSession = SessionHandle;

// ---------------------------------------------------------------------------
// BrowserManager — singleton that owns the persistent Chromium context.
// ---------------------------------------------------------------------------

export class BrowserManager {
  constructor() {
    this._context = null;
    this._page = null;
    this._currentUrl = null;
    this._authVerified = false;
    this._idleTimer = null;
    this._activeCount = 0;
    this._broken = false;
    // Manager-level promise chain to serialise getSession setup.
    this._setupChain = Promise.resolve();
    this._processExitRegistered = false;
  }

  /**
   * Acquire a session handle. The browser is launched lazily on the first
   * call and reused thereafter. Navigation only happens when the requested
   * path differs from the current URL.
   *
   * Concurrent getSession() calls are serialised: only one launch/navigation
   * runs at a time. The profile lock is held only during setup (launch +
   * navigate + auth/board waits), then released — evaluate() calls on the
   * shared page are naturally queued by Playwright.
   *
   * @param {{path?: string, waitForBoard?: boolean, boardId?: string}} opts
   * @returns {Promise<SessionHandle>}
   */
  async getSession({ path = '/', waitForBoard = false, boardId } = {}) {
    this._cancelIdleTimer();

    // Serialise setup via a promise chain. Each call appends itself and
    // awaits the previous one, ensuring only one launch/navigation at a time.
    let setupDone;
    const prevChain = this._setupChain;
    this._setupChain = new Promise((resolve) => {
      setupDone = resolve;
    });
    await prevChain;

    const config = getHolstConfig();
    const releaseLock = await acquireProfileLock(config.browserUserDataDir);

    try {
      // If the browser is broken or not running, reset and relaunch.
      if (this._broken || !this._context || !this._page) {
        await this._destroyContext();
        this._broken = false;
      }

      if (this._context) {
        // Browser already running — navigate if path differs.
        const targetUrl = buildHolstUrl(path);
        if (this._currentUrl !== targetUrl) {
          // When switching between board pages, the Holst SPA's Yjs module
          // keeps its internal type registry across navigations and even
          // across new pages in the same context. The only reliable fix
          // is to destroy the entire browser context and create a fresh
          // one — this loads Yjs from scratch with a clean type registry.
          const isBoardSwitch =
            (this._currentUrl?.includes('/board/') && targetUrl.includes('/board/')) ||
            (!this._currentUrl?.includes('/board/') && targetUrl.includes('/board/'));

          if (isBoardSwitch) {
            await this._destroyContext();
            // Fall through to the "no context" branch below, which will
            // create a fresh context + page at the target URL.
          } else {
            await this._navigateTo(targetUrl);
          }
        }
      }

      if (!this._context) {
        // Fresh launch (either first call or after board-switch destroy).
        // Includes the login-on-demand dance: headless by default, a visible
        // window is opened only when the profile has no Holst session.
        await this._launchAuthenticated(config, path);
      }

      // Board readiness is always checked (even on reuse) when requested.
      if (waitForBoard) {
        await waitForBoardReady(this._page, config.browserTimeoutMs, boardId);
      }

      this._activeCount++;
      return new SessionHandle(this, this._page);
    } catch (error) {
      this._broken = true;
      throw error;
    } finally {
      releaseLock();
      setupDone();
    }
  }

  // -- internal: navigate ---------------------------------------------------

  async _navigateTo(url, { forceReload = false } = {}) {
    const config = getHolstConfig();
    if (forceReload) {
      // Navigate to about:blank first to destroy the SPA's JS context
      // (including Yjs documents), then navigate to the target URL.
      // This prevents "Type already defined" errors when switching boards.
      await this._page.goto('about:blank', { waitUntil: 'load', timeout: config.browserTimeoutMs });
    }
    await this._page.goto(url, { waitUntil: 'load', timeout: config.browserTimeoutMs });
    try {
      await this._page.waitForLoadState('networkidle', {
        timeout: Math.min(25_000, Math.max(5_000, config.browserTimeoutMs)),
      });
    } catch {
      // SPA may keep long-lived connections.
    }
    this._currentUrl = url;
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
    }
  }

  // -- internal: lifecycle / idle ------------------------------------------

  _onSessionReleased() {
    this._activeCount = Math.max(0, this._activeCount - 1);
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

  _markBroken(error) {
    const text = String(error?.message || error);
    if (
      text.includes('Target closed') ||
      text.includes('Browser closed') ||
      text.includes('Page closed') ||
      text.includes('Target page, context or browser has been closed') ||
      text.includes('Connection closed')
    ) {
      this._broken = true;
    }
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
    tab: { type: 'page', url: browserManager._currentUrl },
  };
}
