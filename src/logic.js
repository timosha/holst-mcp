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

const GAPI_CACHE_DEFAULT_TTL_MS = 60_000;

export function createGapiCache(ttlMs = GAPI_CACHE_DEFAULT_TTL_MS) {
  const _cache = new Map(); // `${tokenHash}|${url}` → { data, expires }

  return {
    get(url, tokenHash) {
      const key = `${tokenHash}|${url}`;
      const entry = _cache.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expires) {
        _cache.delete(key);
        return null;
      }
      return entry.data;
    },

    set(url, tokenHash, data) {
      _cache.set(`${tokenHash}|${url}`, { data, expires: Date.now() + ttlMs });
    },

    clear() {
      _cache.clear();
    },

    get size() {
      return _cache.size;
    },

    /** Test helper: simulate time passage. */
    _advanceTime(url, tokenHash, ms) {
      const entry = _cache.get(`${tokenHash}|${url}`);
      if (entry) entry.expires -= ms;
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

// ---------------------------------------------------------------------------
// Arrow anchors: border anchoring between shapes
// ---------------------------------------------------------------------------

export const SIDE = { TOP: 1, RIGHT: 2, BOTTOM: 3, LEFT: 4 };

const EPS = 1e-9;

/**
 * Midpoint of one side of a rect, in Holst arrow-endpoint shape:
 * relativePoint (0..1 within bounds), absolute point, and the control code
 * the renderer uses for routing (top=1, right=2, bottom=3, left=4).
 * Degenerate axes (zero width/height) keep the anchor at 0.5 on that axis.
 */
function sideMid(rect, side) {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  switch (side) {
    case SIDE.RIGHT:
      return {
        relativePoint: { x: rect.width > EPS ? 1 : 0.5, y: 0.5 },
        point: { x: rect.x + rect.width, y: cy },
        control: SIDE.RIGHT,
      };
    case SIDE.LEFT:
      return {
        relativePoint: { x: rect.width > EPS ? 0 : 0.5, y: 0.5 },
        point: { x: rect.x, y: cy },
        control: SIDE.LEFT,
      };
    case SIDE.BOTTOM:
      return {
        relativePoint: { x: 0.5, y: rect.height > EPS ? 1 : 0.5 },
        point: { x: cx, y: rect.y + rect.height },
        control: SIDE.BOTTOM,
      };
    case SIDE.TOP:
    default:
      return {
        relativePoint: { x: 0.5, y: rect.height > EPS ? 0 : 0.5 },
        point: { x: cx, y: rect.y },
        control: SIDE.TOP,
      };
  }
}

function rectCenter(rect) {
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

function isFiniteRect(rect) {
  return (
    rect != null &&
    Number.isFinite(rect.x) &&
    Number.isFinite(rect.y) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  );
}

/**
 * Border anchor of `rect` on the side facing `target` — replicates where the
 * Holst UI drops a manually drawn arrow endpoint (side midpoint, not the ray
 * intersection). Returns null when the rect is not usable or the target sits
 * exactly at the rect center (no side to pick).
 *
 * @param {{x,y,width,height}} rect
 * @param {{x,y}} target
 * @returns {{relativePoint:{x,y}, point:{x,y}, control:number}|null}
 */
export function computeBorderAnchor(rect, target) {
  if (!isFiniteRect(rect) || !target) return null;
  const c = rectCenter(rect);
  const dx = target.x - c.x;
  const dy = target.y - c.y;
  if (Math.abs(dx) < EPS && Math.abs(dy) < EPS) return null;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return sideMid(rect, dx > 0 ? SIDE.RIGHT : SIDE.LEFT);
  }
  return sideMid(rect, dy > 0 ? SIDE.BOTTOM : SIDE.TOP);
}

/**
 * Absolute point + side control for a relativePoint within a rect.
 * relativePoint is clamped to 0..1 (non-finite components default to 0.5).
 * control is the nearest side (ties resolved right → left → bottom → top);
 * null for the exact center.
 *
 * @param {{x,y,width,height}} rect
 * @param {{x,y}} rel
 * @returns {{relativePoint:{x,y}, point:{x,y}, control:number|null}}
 */
export function deriveAnchorFromRelative(rect, rel) {
  const rx = Number.isFinite(rel?.x) ? Math.min(1, Math.max(0, rel.x)) : 0.5;
  const ry = Number.isFinite(rel?.y) ? Math.min(1, Math.max(0, rel.y)) : 0.5;
  let control = null;
  if (rx !== 0.5 || ry !== 0.5) {
    const candidates = [
      { control: SIDE.RIGHT, d: 1 - rx },
      { control: SIDE.LEFT, d: rx },
      { control: SIDE.BOTTOM, d: 1 - ry },
      { control: SIDE.TOP, d: ry },
    ];
    let best = candidates[0];
    for (const c of candidates) {
      if (c.d < best.d) best = c;
    }
    control = best.control;
  }
  return {
    relativePoint: { x: rx, y: ry },
    point: { x: rect.x + rx * rect.width, y: rect.y + ry * rect.height },
    control,
  };
}

/**
 * Resolve both endpoints of an arrow into the full Holst shape
 * ({ objectId?, point, relativePoint, control }) plus human-readable warnings.
 *
 * Endpoint forms:
 *   { objectId }                       → auto anchor on the object border
 *   { objectId, relativePoint:{x,y} }  → explicit relative anchor
 *   { x, y }                           → free point (unchanged passthrough)
 *
 * rectMap: Map<id, {x,y,width,height}|null> — geometry of referenced objects.
 * Attached endpoints whose id is missing/null in rectMap fall back to the
 * center anchor with a warning (never throws).
 *
 * @param {object} startRaw
 * @param {object} endRaw
 * @param {Map} rectMap
 * @returns {{start: object, end: object, warnings: string[]}}
 */
export function resolveArrow(startRaw, endRaw, rectMap) {
  const warnings = [];
  const rectOf = (id) => (rectMap instanceof Map ? rectMap.get(id) ?? null : null);

  const classify = (ep, label) => {
    if (ep && typeof ep === 'object' && ep.objectId != null) {
      return { attached: true, id: ep.objectId, rect: rectOf(ep.objectId), rel: ep.relativePoint ?? null };
    }
    if (ep && Number.isFinite(ep.x) && Number.isFinite(ep.y)) {
      return { attached: false, p: { x: ep.x, y: ep.y } };
    }
    throw new Error(
      `${label} endpoint must have either { objectId, relativePoint } or finite { x, y }; got ${JSON.stringify(ep)}`
    );
  };

  const startCls = classify(startRaw, 'start');
  const endCls = classify(endRaw, 'end');

  const peerPosOf = (self, peer) => {
    if (!peer.attached) return peer.p;
    return peer.rect ? rectCenter(peer.rect) : null;
  };

  const resolveEndpoint = (cls, peer, label) => {
    if (!cls.attached) {
      return { point: cls.p, relativePoint: { x: 0, y: 0 }, control: null };
    }
    const id = cls.id;
    if (!cls.rect) {
      warnings.push(
        `${label}: objectId "${id}" has no geometry on the board; anchor defaulted to center`
      );
      return { objectId: id, point: { x: 0, y: 0 }, relativePoint: { x: 0.5, y: 0.5 }, control: null };
    }
    if (cls.rel != null && typeof cls.rel === 'object') {
      if (Number.isFinite(cls.rel.x) && Number.isFinite(cls.rel.y)) {
        const anchor = deriveAnchorFromRelative(cls.rect, cls.rel);
        if (anchor.relativePoint.x !== cls.rel.x || anchor.relativePoint.y !== cls.rel.y) {
          warnings.push(
            `${label}: relativePoint ${JSON.stringify(cls.rel)} clamped to [0..1]`
          );
        }
        return { objectId: id, ...anchor };
      }
      warnings.push(
        `${label}: relativePoint ${JSON.stringify(cls.rel)} is not numeric; ignored, anchor auto-computed`
      );
    }
    const peerPos = peerPosOf(cls, peer);
    const anchor = peerPos ? computeBorderAnchor(cls.rect, peerPos) : null;
    if (anchor) {
      return { objectId: id, ...anchor };
    }
    warnings.push(
      `${label}: cannot auto-anchor "${id}" (coincident centers or missing peer); anchored at center`
    );
    return { objectId: id, point: rectCenter(cls.rect), relativePoint: { x: 0.5, y: 0.5 }, control: null };
  };

  return {
    start: resolveEndpoint(startCls, endCls, 'start'),
    end: resolveEndpoint(endCls, startCls, 'end'),
    warnings,
  };
}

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

// ---------------------------------------------------------------------------
// Auth retry
// ---------------------------------------------------------------------------

/**
 * Run `fn` and retry once per retry budget when it throws an auth error:
 * `onAuthFailure(err)` runs before each retry (invalidate the browser
 * context, clear caches). Non-auth errors and exhausted budgets rethrow
 * unchanged. Pure — both collaborators are injected.
 *
 * @param {() => Promise<any>} fn
 * @param {{ isAuthError: (e: unknown) => boolean, onAuthFailure: (e: unknown) => Promise<any>,
 *           retries?: number }} opts
 * @returns {Promise<any>} whatever `fn` resolves with
 */
export async function withAuthRetry(fn, { isAuthError, onAuthFailure, retries = 1 } = {}) {
  let attempts = retries + 1;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (attempts <= 1 || !isAuthError || !isAuthError(error)) throw error;
      attempts -= 1;
      await onAuthFailure(error);
    }
  }
}
