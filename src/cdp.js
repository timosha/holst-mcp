// Playwright-backed browser adapter for Holst. Kept as cdp.js to preserve the
// existing import boundary while removing the Holst.app/CDP-port dependency.

import { mkdirSync } from 'node:fs';
import { getHolstConfig, buildHolstUrl } from './config.js';

const DEFAULT_VIEWPORT = { width: 1400, height: 900 };
const profileChains = new Map();

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function acquireProfileLock(userDataDir) {
  const prev = profileChains.get(userDataDir) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  const chain = prev.then(() => current, () => current);
  profileChains.set(userDataDir, chain);
  await prev.catch(() => {});
  return () => {
    release();
    if (profileChains.get(userDataDir) === chain) {
      profileChains.delete(userDataDir);
    }
  };
}

function explainPlaywrightLaunchError(error) {
  const text = String(error?.message || error);
  if (text.includes("Executable doesn't exist") || text.includes('browserType.launchPersistentContext')) {
    return `${text}\n\nChromium is not installed for Playwright. Run: npx playwright install chromium`;
  }
  return text;
}

async function createContext(config) {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch (error) {
    throw new Error(`Playwright is not installed. Run: npm install\nOriginal error: ${error.message}`);
  }

  try {
    return await playwright.chromium.launchPersistentContext(config.browserUserDataDir, {
      headless: false,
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

async function waitForAuthToken(page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const token = await page.evaluate(`(() => {
      try {
        const auth = JSON.parse(localStorage.getItem('social-auth-store') || '{}');
        return auth.token || null;
      } catch {
        return null;
      }
    })()`);
    if (token) return token;
    await sleep(1000);
  }

  throw new Error(
    "Holst is not authenticated: no token in localStorage['social-auth-store'].token. " +
      'A Chromium window was opened; log in there and retry the MCP tool.'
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

export class BrowserSession {
  constructor(context, page, releaseLock) {
    this.context = context;
    this.page = page;
    this.releaseLock = releaseLock;
    this.closed = false;
  }

  async evaluate(expression) {
    try {
      return await this.page.evaluate(expression);
    } catch (error) {
      throw new Error(`JS exception: ${error.message}`);
    }
  }

  async navigate(url, { waitUntil = 'load', timeout } = {}) {
    await this.page.goto(url, { waitUntil, timeout });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.context.close();
    } finally {
      this.releaseLock();
    }
  }
}

/**
 * Open a live Holst browser session. The first call opens visible Chromium so
 * the user can complete SSO/login; the persistent profile keeps that session.
 */
export async function openHolstSession({ path = '/', waitForBoard = false, boardId } = {}) {
  const config = getHolstConfig();
  mkdirSync(config.browserUserDataDir, { recursive: true });
  const releaseLock = await acquireProfileLock(config.browserUserDataDir);
  let context;

  try {
    context = await createContext(config);
    const page = await openFreshPage(context, buildHolstUrl(path), config.browserTimeoutMs);
    await waitForAuthToken(page, config.browserTimeoutMs);
    if (waitForBoard) {
      await waitForBoardReady(page, config.browserTimeoutMs, boardId);
    }

    return {
      session: new BrowserSession(context, page, releaseLock),
      tab: { type: 'page', url: page.url() },
    };
  } catch (error) {
    if (context) {
      await context.close().catch(() => {});
    }
    releaseLock();
    throw error;
  }
}
