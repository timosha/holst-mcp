// Blast-radius policy layer: env-driven write restrictions, board-dump cap and
// server-boundary error sanitization. Every function reads process.env fresh on
// each call (no caching) — env changes take effect immediately, which keeps the
// module trivially testable.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WRITE_TOOLS = new Set([
  'holst_add_sticker',
  'holst_add_objects',
  'holst_update_text',
  'holst_delete_object',
  'holst_delete_objects',
  'holst_add_shape',
  'holst_add_simple_text',
  'holst_add_arrow',
  'holst_move_object',
  'holst_resize_object',
  'holst_set_color',
  'holst_add_frame',
  'holst_add_stamp',
  'holst_set_z_order',
]);

const READ_TOOLS = new Set([
  'holst_whoami',
  'holst_list_boards',
  'holst_get_board_content',
  'holst_get_board_summary',
  'holst_search_text',
  'holst_measure_text',
  'holst_screenshot',
  'holst_flush_board',
  'holst_doctor',
  'holst_reference',
]);

export const DEFAULT_MAX_DUMP_BYTES = 2_000_000;
export const MAX_ERROR_LENGTH = 1000;

export function parseIdList(envValue, varName) {
  if (envValue === undefined || envValue === null || envValue.trim() === '') {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const raw of envValue.split(',')) {
    const id = raw.trim();
    if (id === '') continue;
    if (!UUID_RE.test(id)) {
      throw new Error(`${varName} must be a comma-separated list of UUIDs, got invalid entry: "${id}"`);
    }
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

function readReadOnly() {
  const raw = (process.env.HOLST_READ_ONLY || '').toLowerCase();
  return raw === '1' || raw === 'true';
}

function readMaxDumpBytes() {
  const raw = process.env.HOLST_MAX_DUMP_BYTES;
  if (!raw) return DEFAULT_MAX_DUMP_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`HOLST_MAX_DUMP_BYTES must be a positive integer, got: ${raw}`);
  }
  return parsed;
}

export function getPolicy() {
  return {
    readOnly: readReadOnly(),
    rwIds: parseIdList(process.env.HOLST_RW_BOARD_IDS, 'HOLST_RW_BOARD_IDS'),
    roIds: parseIdList(process.env.HOLST_RO_BOARD_IDS, 'HOLST_RO_BOARD_IDS'),
    maxDumpBytes: readMaxDumpBytes(),
  };
}

export function classifyTool(name) {
  if (WRITE_TOOLS.has(name)) return 'write';
  if (READ_TOOLS.has(name)) return 'read';
  return 'unknown';
}

export function checkWriteAllowed(policy, boardId) {
  if (policy.readOnly) {
    return { allowed: false, reason: 'HOLST_READ_ONLY=1 — write operations are disabled' };
  }
  if (typeof boardId !== 'string' || !UUID_RE.test(boardId)) {
    return {
      allowed: false,
      reason: `boardId is missing or not a valid UUID (${String(boardId)}) — write denied`,
    };
  }
  const id = boardId.toLowerCase();
  const inRo = policy.roIds.some((x) => x.toLowerCase() === id);
  const inRw = policy.rwIds.some((x) => x.toLowerCase() === id);
  if (inRo) {
    return { allowed: false, reason: `board ${boardId} is in HOLST_RO_BOARD_IDS (read-only)` };
  }
  if (policy.rwIds.length > 0 && !inRw) {
    return { allowed: false, reason: `board ${boardId} is not in HOLST_RW_BOARD_IDS` };
  }
  if (policy.roIds.length > 0 && policy.rwIds.length === 0 && !inRw) {
    return { allowed: false, reason: `board ${boardId} is not in HOLST_RO_BOARD_IDS` };
  }
  return { allowed: true };
}

export function limitDump(content, { maxBytes = DEFAULT_MAX_DUMP_BYTES } = {}) {
  const size = Buffer.byteLength(JSON.stringify(content) ?? 'null');
  if (size > maxBytes) {
    throw new Error(
      `board dump is ${size} bytes, exceeding HOLST_MAX_DUMP_BYTES=${maxBytes} — ` +
        'use holst_search_text / holst_get_board_summary, or raise the limit'
    );
  }
  return content;
}

export function sanitizeError(e) {
  const raw = e && e.message !== undefined ? String(e.message) : String(e);
  const firstLine = raw.split('\n', 1)[0];
  if (firstLine.length > MAX_ERROR_LENGTH) {
    return firstLine.slice(0, MAX_ERROR_LENGTH) + '…';
  }
  return firstLine;
}
