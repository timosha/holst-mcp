import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_HOLST_BASE_URL = 'https://app.holst.so';
export const DEFAULT_BROWSER_TIMEOUT_MS = 180_000;
export const DEFAULT_BROWSER_USER_DATA_DIR = join(tmpdir(), 'holst-mcp-browser-profile');

function trimTrailingSlash(value) {
  return value.replace(/\/+$/, '');
}

function readPositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got: ${raw}`);
  }
  return parsed;
}

function readBaseUrl() {
  const raw = process.env.HOLST_BASE_URL || DEFAULT_HOLST_BASE_URL;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('unsupported protocol');
    }
    return trimTrailingSlash(url.toString());
  } catch {
    throw new Error(`HOLST_BASE_URL must be a valid http(s) URL, got: ${raw}`);
  }
}

export function getHolstConfig() {
  return {
    baseUrl: readBaseUrl(),
    browserUserDataDir: process.env.HOLST_BROWSER_USER_DATA_DIR || DEFAULT_BROWSER_USER_DATA_DIR,
    browserTimeoutMs: readPositiveIntEnv('HOLST_BROWSER_TIMEOUT_MS', DEFAULT_BROWSER_TIMEOUT_MS),
    browserExecutablePath: process.env.HOLST_BROWSER_EXECUTABLE_PATH || undefined,
    browserHeadless: process.env.HOLST_BROWSER_HEADLESS === 'true' || process.env.HOLST_BROWSER_HEADLESS === '1',
  };
}

export function buildHolstUrl(path = '/') {
  const { baseUrl } = getHolstConfig();
  return new URL(path, `${baseUrl}/`).toString();
}
