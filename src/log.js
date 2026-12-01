// Persisted logging: every line goes to stderr (stdout carries the JSON-RPC
// traffic) AND is appended to a log file. HOLST_LOG_FILE picks the file;
// `off`/`0`/`false`/`no` (case-insensitive) disables the file; the default is
// ~/.holst-mcp/server.log. Logging must never throw.

import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const DISABLED_VALUES = new Set(['off', '0', 'false', 'no']);
const DEFAULT_LOG_FILE = join(homedir(), '.holst-mcp', 'server.log');

// undefined = not resolved yet; null = file sink disabled.
let cachedLogFile;

function resolveLogFile() {
  if (cachedLogFile !== undefined) return cachedLogFile;
  const raw = process.env.HOLST_LOG_FILE;
  if (raw !== undefined && raw.trim() !== '' && !DISABLED_VALUES.has(raw.trim().toLowerCase())) {
    cachedLogFile = raw.trim();
  } else if (raw !== undefined && DISABLED_VALUES.has(raw.trim().toLowerCase())) {
    cachedLogFile = null;
  } else {
    cachedLogFile = DEFAULT_LOG_FILE;
  }
  return cachedLogFile;
}

/** Test helper: re-resolve HOLST_LOG_FILE on the next log() call. */
export function resetLogCacheForTests() {
  cachedLogFile = undefined;
}

/**
 * Log one event: stderr with the historical `[holst-mcp] ` prefix, plus an
 * append to the persistent log file. Never throws — the file sink is
 * best-effort, stderr always wins.
 *
 * @param {string} message
 * @param {object} [fields] — structured fields, serialized as JSON (never
 *   pass tokens/cookies here)
 */
export function log(message, fields) {
  let fieldsText = '';
  if (fields) {
    try {
      fieldsText = ' ' + JSON.stringify(fields);
    } catch {
      // circular structures / BigInt must not break logging
      fieldsText = ' "[unserializable fields]"';
    }
  }
  const line = `[holst-mcp] ${new Date().toISOString()} ${message}${fieldsText}`;
  console.error(line);
  try {
    const file = resolveLogFile();
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, line + '\n');
  } catch {
    // a broken log sink must never break the server
  }
}
