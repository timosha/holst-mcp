// Pure logic extracted from holst.js — no browser dependency.
// These functions operate on plain data (Yjs JSON dumps) and can be
// unit-tested without a live Holst session.

// ---------------------------------------------------------------------------
// Board content cache
// ---------------------------------------------------------------------------

const BOARD_CACHE_TTL_MS = 30_000; // 30 seconds

export function createBoardCache() {
  const _cache = new Map(); // boardId → { meta, content, expiresAt }

  return {
    get(boardId) {
      const entry = _cache.get(boardId);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        _cache.delete(boardId);
        return null;
      }
      return entry;
    },

    set(boardId, meta, content) {
      _cache.set(boardId, { meta, content, expiresAt: Date.now() + BOARD_CACHE_TTL_MS });
    },

    invalidate(boardId) {
      _cache.delete(boardId);
    },

    clear() {
      _cache.clear();
    },

    get size() {
      return _cache.size;
    },

    /** Test helper: simulate time passage. */
    _advanceTime(boardId, ms) {
      const entry = _cache.get(boardId);
      if (entry) entry.expiresAt -= ms;
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function stripTags(s) {
  return s ? String(s).replace(/<[^>]+>/g, '').trim() : '';
}

/**
 * Convert a raw Yjs board dump into a flat list of items with resolved text.
 * @param {{documents: Object, objects: Object}} content
 * @returns {Array<{id, type, x, y, w, h, text, shapeType}>}
 */
export function flattenBoardItems(content) {
  const docs = content.documents || {};
  const objs = content.objects || {};
  const items = [];
  for (const [oid, obj] of Object.entries(objs)) {
    items.push({
      id: oid,
      type: obj.type,
      x: obj.position?.x ?? 0,
      y: obj.position?.y ?? 0,
      w: obj.width ?? 0,
      h: obj.height ?? 0,
      text: stripTags(docs[obj.documentId]),
      shapeType: obj.shapeType,
    });
  }
  return items;
}

// ---------------------------------------------------------------------------
// Board summary: group stickers under nearest section header
// ---------------------------------------------------------------------------

/**
 * Find the nearest section header for a given sticker item.
 * Heuristic: section must be above sticker (dy: -50 to +800px),
 * within 600px horizontal.
 *
 * @param {Array} sections — flat items filtered to type='shape' with text
 * @param {{x: number, y: number}} sticker
 * @returns {object|null} the nearest section or null
 */
export function findNearestSection(sections, sticker) {
  let best = null;
  let bestD = Infinity;
  for (const sec of sections) {
    const dx = Math.abs(sec.x - sticker.x);
    const dy = sticker.y - sec.y;
    if (dy < -50 || dy > 800 || dx > 600) continue;
    const d = Math.hypot(dx, Math.max(dy - 50, 0) * 0.6);
    if (d < bestD) {
      bestD = d;
      best = sec;
    }
  }
  return best;
}

/**
 * Build a structured markdown summary from board content.
 * Stickers are grouped under their nearest shape-header (section).
 *
 * @param {object} meta — board metadata ({name, ...})
 * @param {object} content — Yjs JSON dump ({documents, objects, ...})
 * @param {string} boardId — fallback for board name if meta is missing
 * @returns {{meta: object, summary: string}}
 */
export function buildBoardSummary(meta, content, boardId) {
  const items = flattenBoardItems(content);
  const sections = items.filter((it) => it.type === 'shape' && it.text);
  const stickers = items.filter(
    (it) => (it.type === 'sticker' || it.type === 'simple-text') && it.text
  );

  const groups = new Map();
  const orphans = [];
  for (const st of stickers) {
    const sec = findNearestSection(sections, st);
    if (sec) {
      if (!groups.has(sec.id)) groups.set(sec.id, []);
      groups.get(sec.id).push(st);
    } else {
      orphans.push(st);
    }
  }

  sections.sort((a, b) => Math.round(a.y / 200) - Math.round(b.y / 200) || a.x - b.x);

  const out = [];
  out.push(`# Доска «${meta?.name ?? boardId}»`);
  out.push('');
  out.push(
    `**Объектов:** ${items.length} (стикеров: ${stickers.filter((s) => s.type === 'sticker').length}, секций: ${sections.length}, текстовых меток: ${stickers.filter((s) => s.type === 'simple-text').length}, стрелок: ${items.filter((i) => i.type === 'arrow').length})`
  );
  out.push('');

  for (const sec of sections) {
    out.push(`## ${sec.text}`);
    out.push(`_x=${Math.round(sec.x)}, y=${Math.round(sec.y)}_`);
    out.push('');
    const children = groups.get(sec.id) || [];
    children.sort((a, b) => Math.round(a.y / 100) - Math.round(b.y / 100) || a.x - b.x);
    if (!children.length) out.push('_(нет вложенных стикеров)_');
    for (const c of children) {
      out.push(`- **[${c.type}]** ${c.text}`);
    }
    out.push('');
  }

  if (orphans.length) {
    out.push('## ⚠ Не отнесённые к секциям');
    for (const c of orphans) {
      out.push(`- **[${c.type}]** _x=${Math.round(c.x)},y=${Math.round(c.y)}_  ${c.text}`);
    }
    out.push('');
  }

  return { meta, summary: out.join('\n') };
}

// ---------------------------------------------------------------------------
// Board search: text search across all objects with documents
// ---------------------------------------------------------------------------

/**
 * Search for a substring across all board objects that have document text.
 * Case-insensitive. Returns matches with id, type, position, and text snippet
 * (truncated to 300 chars).
 *
 * @param {object} content — Yjs JSON dump ({documents, objects, ...})
 * @param {string} query — substring to search for
 * @returns {Array<{id, type, x, y, text}>}
 */
export function searchInBoardContent(content, query) {
  const q = String(query).toLowerCase();
  const docs = content.documents || {};
  const objs = content.objects || {};
  const matches = [];
  for (const [oid, obj] of Object.entries(objs)) {
    const text = stripTags(docs[obj.documentId]);
    if (text.toLowerCase().includes(q)) {
      matches.push({
        id: oid,
        type: obj.type,
        x: obj.position?.x ?? 0,
        y: obj.position?.y ?? 0,
        text: text.length > 300 ? text.slice(0, 300) + '...' : text,
      });
    }
  }
  return matches;
}
