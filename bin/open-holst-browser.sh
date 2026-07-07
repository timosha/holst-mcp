#!/usr/bin/env bash
# Opens the same persistent Chromium profile that holst-mcp uses.
# Useful for first login, SSO refresh, or browser/profile diagnostics.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HOLST_BASE_URL="${HOLST_BASE_URL:-https://app.holst.so}"
HOLST_BROWSER_USER_DATA_DIR="${HOLST_BROWSER_USER_DATA_DIR:-/tmp/holst-mcp-browser-profile}"
HOLST_BROWSER_TIMEOUT_MS="${HOLST_BROWSER_TIMEOUT_MS:-180000}"
export HOLST_BASE_URL HOLST_BROWSER_USER_DATA_DIR HOLST_BROWSER_TIMEOUT_MS

cd "$ROOT"

node -e "
  import('playwright').then(async ({ chromium }) => {
    const context = await chromium.launchPersistentContext(process.env.HOLST_BROWSER_USER_DATA_DIR, {
      headless: false,
      executablePath: process.env.HOLST_BROWSER_EXECUTABLE_PATH || undefined,
      viewport: { width: 1400, height: 900 },
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled'],
    });
    for (const page of context.pages()) await page.close().catch(() => {});
    const page = await context.newPage();
    await page.goto(process.env.HOLST_BASE_URL, {
      waitUntil: 'load',
      timeout: Number(process.env.HOLST_BROWSER_TIMEOUT_MS),
    });
    console.error('Holst Chromium profile is open. Close the browser window when finished.');
  }).catch((error) => {
    console.error(error.message);
    if (String(error.message).includes(\"Executable doesn't exist\")) {
      console.error('Run: npx playwright install chromium');
    }
    process.exit(1);
  });
"
