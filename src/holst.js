// Holst-specific helpers: open Chromium session, run /gapi/* with bearer, dump yDoc, etc.

import { randomUUID } from 'node:crypto';

import { browserManager } from './cdp.js';
import {
  createBoardCache,
  buildBoardSummary,
  searchInBoardContent,
  resolveArrow,
} from './logic.js';

// -- board content cache ----------------------------------------------------

const boardCache = createBoardCache();

/**
 * Snippet injected into page eval strings to provide a unified API for board object
 * manipulation that works regardless of whether the board uses the old Y.Map schema
 * or the new Y.Array schema.
 *
 * Uses `window.ds.backendService` (the Holst DataService's backend) which exposes
 * add/update/remove/getCurrentState methods polymorphically across schemas.
 *
 * The returned `objs` object exposes:
 *   objs.maxZ()              — highest zIndex among existing objects
 *   objs.minZ()              — lowest zIndex among existing objects
 *   objs.add(fields, id)     — create a new object with the given fields and id
 *   objs.update(id, partial) — update fields on an existing object (immediate, no throttle)
 *   objs.remove(id)          — delete an object by id
 *   objs.list()              — [{ id, state }] for every object on the board
 *   objs.getDocId(objectId)  — get the documentId field of an object
 *   objs.getGeometry(ids)    — { [id]: {x,y,width,height} | null } for the given ids
 */
const OBJECTS_HELPER = `
  function getObjectsAccessor() {
    const ds = window.ds;
    const backend = ds.backendService;
    return {
      maxZ() {
        let m = 0;
        for (const { state } of backend.getCurrentState()) {
          const z = state && state.zIndex;
          if (typeof z === 'number' && z > m) m = z;
        }
        return m;
      },
      minZ() {
        let m = 0;
        for (const { state } of backend.getCurrentState()) {
          const z = state && state.zIndex;
          if (typeof z === 'number' && z < m) m = z;
        }
        return m;
      },
      list() {
        const out = [];
        for (const { id, state } of backend.getCurrentState()) {
          out.push({ id, state: state || {} });
        }
        return out;
      },
      add(fields, id) {
        backend.add(fields, false, id);
      },
      // NOTE: backendService.update()'s 2nd argument is a history flag /
      // throttle key, NOT a content payload — field writes through it silently
      // persist nothing (content is read from the app's internal state model,
      // which MCP never touches, so the diff is always empty). Content updates
      // must go through the direct-Y path in PATCH_HELPER instead; this
      // accessor is only kept for updateText's "updated"-timestamp touch.
      update(id, partial) {
        backend.update(id, partial, false, true);
      },
      remove(id) {
        backend.remove(id);
      },
      getDocId(objectId) {
        for (const { id: oid, state } of backend.getCurrentState()) {
          if (oid === objectId) return state && state.documentId;
        }
        return null;
      },
      getGeometry(ids) {
        const want = new Set(ids);
        const out = {};
        for (const { id, state } of backend.getCurrentState()) {
          if (!want.has(id)) continue;
          const s = state || {};
          const p = s.position;
          if (
            p && typeof p === 'object' &&
            Number.isFinite(p.x) && Number.isFinite(p.y) &&
            Number.isFinite(s.width) && Number.isFinite(s.height)
          ) {
            out[id] = { x: p.x, y: p.y, width: s.width, height: s.height };
          } else {
            out[id] = null;
          }
        }
        return out;
      },
    };
  }
`;

/**
 * Snippet injected into the write evaluations of moveObject / resizeObject /
 * setColor.
 *
 * WHY NOT backendService.update(id, fields): its 2nd argument is a history
 * flag / throttle key, not a content payload — the fields are silently
 * dropped on BOTH board schemas (the persisted diff is computed from the
 * app's internal state model, which MCP never touches, so it is always
 * empty). add/remove work because they take explicit args.
 *
 * applyDirectPatches(updates) instead writes each field straight into the
 * Yjs structures, schema-aware:
 *   - NEW schema — backendService HAS a `yKeyValues` map (kv facade over the
 *     entry Y.Array {key, val}): `facade.set(key, value)` deletes the old kv
 *     pair and pushes the new one.
 *   - OLD schema — backendService HAS `yThrottleBackend`; objects are fields
 *     of `yThrottleBackend.backend.objectsMap` (Y.Map of field Y.Maps):
 *     `entryMap.set(key, value)`.
 *
 * All writes happen inside ONE yDoc.transact with origin 'WITHOUT_HISTORY':
 * the WS provider only enqueues origin'ed transacts, and WITHOUT_HISTORY
 * additionally keeps the change out of the app's undo history. An `updated:
 * { a: 0, t }` timestamp is written alongside every patch automatically.
 *
 * NOTE: never route this through yThrottleBackend.backend.update() — its
 * diff is destructive (missing keys get wiped).
 *
 * updates: [{ id, patch: { field: value } }]
 * Returns { ok, schema, applied: [{ id, fields }], missing: [id] }.
 */
const PATCH_HELPER = `
  function applyDirectPatches(updates) {
    const ds = window.ds;
    const bs = ds && ds.backendService;
    const yp = ds && ds.yPersistence;
    if (!yp || !yp.yDoc) throw new Error('applyDirectPatches: window.ds.yPersistence.yDoc is not available');
    const applied = [];
    const missing = [];
    const writeEntry = (entry, patch, t) => {
      const fields = [];
      for (const k of Object.keys(patch)) {
        entry.set(k, patch[k]);
        fields.push(k);
      }
      entry.set('updated', { a: 0, t });
      fields.push('updated');
      return fields;
    };
    let schema;
    if (typeof (bs && bs.yKeyValues && bs.yKeyValues.get) === 'function') {
      schema = 'yKeyValues';
      yp.yDoc.transact(() => {
        const t = Date.now();
        for (const u of updates) {
          const e = bs.yKeyValues.get(u.id);
          if (!e) { missing.push(u.id); continue; }
          applied.push({ id: u.id, fields: writeEntry(e, u.patch, t) });
        }
      }, 'WITHOUT_HISTORY');
    } else if (
      bs && bs.yThrottleBackend && bs.yThrottleBackend.backend &&
      typeof (bs.yThrottleBackend.backend.objectsMap && bs.yThrottleBackend.backend.objectsMap.get) === 'function'
    ) {
      schema = 'objectsMap';
      const objectsMap = bs.yThrottleBackend.backend.objectsMap;
      yp.yDoc.transact(() => {
        const t = Date.now();
        for (const u of updates) {
          const o = objectsMap.get(u.id);
          if (!o) { missing.push(u.id); continue; }
          applied.push({ id: u.id, fields: writeEntry(o, u.patch, t) });
        }
      }, 'WITHOUT_HISTORY');
    } else {
      throw new Error('applyDirectPatches: unsupported board schema (backendService has neither yKeyValues nor yThrottleBackend.backend.objectsMap)');
    }
    return { ok: missing.length === 0, schema, applied, missing };
  }
`;

function invalidateBoardCache(boardId) {
  boardCache.invalidate(boardId);
}

function getCachedBoard(boardId) {
  return boardCache.get(boardId);
}

/**
 * Flush pending Yjs mutations WITHOUT waiting for sync confirmation.
 *
 * Triggers two things and returns immediately:
 *   1. flushAllThrottledUpdates() — flush any throttled backendService updates
 *   2. forceSync() — force the WS provider to send pending updates to the server
 *
 * This is the fast path used by write tools (addSticker, addShape, etc.).
 * The mutations are dispatched but NOT yet confirmed synced to the server
 * when this returns. Callers that need to read back persisted state should
 * follow a batch of writes with `flushBoard()` (which polls until synced).
 *
 * @see awaitSynced for the polling half
 * @see flushBoard for the MCP-facing wrapper
 */
async function flushNow(session) {
  // 1. Flush any throttled updates from backendService
  await session.evaluate(
    `(() => {
      const ds = window.ds;
      if (!ds?.backendService?.flushAllThrottledUpdates) return;
      ds.backendService.flushAllThrottledUpdates();
    })()`
  );

  // 2. Force the Yjs WebSocket provider to sync (does not wait for confirmation)
  await session.evaluate(
    `(() => {
      const yp = window.ds?.yPersistence;
      if (!yp) return;
      if (typeof yp.forceSync === 'function') yp.forceSync();
    })()`
  );
}

/**
 * Poll until the Yjs WebSocket provider confirms all changes are synced
 * to the server, or until the 5s timeout expires.
 *
 * Uses Holst's yPersistence.hasUnsyncedChanges$ observable.
 *
 * @returns {boolean} true if synced within the timeout, false on timeout
 */
async function awaitSynced(session) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const hasUnsynced = await session.evaluate(
      `(() => {
        const yp = window.ds?.yPersistence;
        if (!yp) return false;
        // hasUnsyncedChanges$ is an RxJS/Signal-like observable. The actual
        // boolean lives in a private _value field. Try the known shapes in
        // order of preference; fall back to older accessor patterns.
        const candidates = [
          yp._hasUnsyncedChanges$,
          yp.hasUnsyncedChanges$,
        ];
        for (const c of candidates) {
          if (c === undefined || c === null) continue;
          // BehaviorSubject-shaped: { _value: boolean }
          if (typeof c === 'object' && '_value' in c) return c._value;
          // Wrapper around a source BehaviorSubject: { source: { _value } }
          if (typeof c === 'object' && c.source && '_value' in c.source) return c.source._value;
          // Older accessor pattern: .get()
          if (typeof c.get === 'function') return c.get();
          // Function getter
          if (typeof c === 'function') return c();
          // Raw boolean
          if (typeof c === 'boolean') return c;
        }
        return false; // no observable found → assume synced
      })()`
    );
    if (!hasUnsynced) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

/**
 * Back-compat wrapper: flush + wait for sync confirmation.
 *
 * Equivalent to the pre-Option-B `waitForYjsSync` behavior. Write tools no
 * longer call this — they call `flushNow` for a fast return. This wrapper is
 * retained for any internal caller that wants the old full-sync semantics.
 */
async function waitForYjsSync(session) {
  await flushNow(session);
  return awaitSynced(session);
}

/**
 * Sync-wait for the direct-Y patch writes (moveObject / resizeObject /
 * setColor).
 *
 * These writes bypass backendService throttles entirely (a single transact
 * with origin 'WITHOUT_HISTORY'), so immediately after the write we force the
 * WS provider to push (flushNow) and then poll for the server ack via
 * awaitSynced (same hasUnsyncedChanges$ signals, 5s cap). If the ack never
 * arrives, we fall back to one more flush and proceed anyway — a write tool
 * must never hang on sync.
 *
 * The page MUST stay alive through this cycle: releasing the browser context
 * before the server ack drops the still-pending update (observed in live
 * probes). That is why callers run this before their finally-free
 * session.release().
 *
 * @returns {boolean} true when the server ack arrived within the timeout
 */
async function awaitPatchSynced(session) {
  await flushNow(session);
  if (await awaitSynced(session)) return true;
  // Fallback: force one more push, then give up waiting (never hang).
  await flushNow(session);
  return false;
}

/**
 * Set text on a document by documentId.
 *
 * Uses Holst's singleDocumentStore.createFromString() — the same API the
 * Holst UI uses internally. This is critical: the document type (rB) is a
 * custom ProseMirror-based Yjs type, NOT a standard Y.Text. Direct Yjs
 * mutations (insert/delete) on this type do NOT sync to the server.
 * createFromString() properly creates the document content through the
 * editor framework, ensuring changes are tracked and synced.
 *
 * For updates (replace=true), the old document is deleted from the Yjs map
 * first, because createFromString() appends to existing content rather than
 * replacing it.
 *
 * Note: backendService.add() creates the object with a documentId, but the
 * document itself is created asynchronously. We wait for it to appear, then
 * call createFromString() to set its content.
 */
async function setDocumentText(session, docId, text, { replace = false } = {}) {
  // Wait for the document to be created by backendService.add() (async)
  const deadline = Date.now() + 5000;
  let docExists = false;
  while (Date.now() < deadline) {
    docExists = await session.evaluate(
      `(() => {
        const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
        return yDocs.has(${JSON.stringify(docId)});
      })()`
    );
    if (docExists) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  // For updates: delete the old document so createFromString creates fresh
  if (replace) {
    await session.evaluate(
      `(() => {
        const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
        yDocs.delete(${JSON.stringify(docId)});
      })()`
    );
    // Wait for deletion to process
    await new Promise((r) => setTimeout(r, 200));
  }

  // Use singleDocumentStore.createFromString() — the proper Holst API
  const result = await session.evaluate(
    `(() => {
      try {
        const sds = window.ds.store.objectBuilder.singleDocumentStore;
        sds.createFromString(${JSON.stringify(docId)}, ${JSON.stringify(text)});
        return { ok: true };
      } catch (e) { return { __error: String(e), stack: e.stack }; }
    })()`
  );
  if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));
  return result;
}

/**
 * Eval inside the page: extract auth token from localStorage and run an authenticated fetch
 * against an /gapi/* endpoint. Returns parsed JSON or text.
 */
async function gapiInPage(session, url) {
  const expr = `(async () => {
    let auth = {};
    try {
      auth = JSON.parse(localStorage.getItem('social-auth-store') || '{}');
    } catch (e) {
      return { __error: 'invalid JSON in localStorage[social-auth-store]' };
    }
    const token = auth.token;
    if (!token) return { __error: "Holst is not authenticated: no token in localStorage['social-auth-store'].token" };
    const headers = { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' };
    const r = await fetch(${JSON.stringify(url)}, { credentials: 'include', headers });
    const ct = r.headers.get('content-type') || '';
    let body = ct.includes('json') ? await r.json() : await r.text();
    return { __status: r.status, __body: body };
  })()`;
  const v = await session.evaluate(expr, { awaitPromise: true });
  if (v && v.__error) throw new Error(v.__error);
  if (v && v.__status >= 400) throw new Error(`Holst API ${v.__status}: ${typeof v.__body === 'string' ? v.__body.slice(0, 200) : JSON.stringify(v.__body).slice(0, 300)}`);
  return v?.__body;
}

/**
 * Open the requested board in the persistent Chromium profile and wait for Yjs.
 */
async function getBoardSession(boardId) {
  return await browserManager.getSession({
    path: `/board/${boardId}`,
    waitForBoard: true,
    boardId,
  });
}

/**
 * Read board geometry ({x,y,width,height}|null) for the given object ids in ONE
 * page evaluate. Missing ids are absent from the result; readers treat that as
 * null. Any failure (unknown schema, evaluate throw) yields an empty map, so
 * arrow anchoring degrades to the center fallback instead of failing the write.
 *
 * @returns {Promise<Map<string, {x,y,width,height}|null>>}
 */
async function fetchRectMap(session, ids) {
  const unique = [...new Set((ids || []).filter((v) => v != null))];
  if (!unique.length) return new Map();
  const geo = await session
    .evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          return getObjectsAccessor().getGeometry(${JSON.stringify(unique)});
        } catch (e) { return {}; }
      })()`
    )
    .catch(() => ({}));
  return new Map(Object.entries(geo && typeof geo === 'object' ? geo : {}));
}

/**
 * List boards the logged-in user can access.
 * Combines /gapi/recent/channels with /gapi/workspace/{id}/tree per workspace.
 */
export async function listBoards() {
  const session = await browserManager.getSession();
  try {
    const me = await gapiInPage(session, '/gapi/current_user');
    const workspaces = me?.workspaces || [];
    const recent = await gapiInPage(session, '/gapi/recent/channels').catch(() => []);
    const trees = [];
    for (const ws of workspaces) {
      try {
        const tree = await gapiInPage(session, `/gapi/workspace/${ws.id}/tree`);
        trees.push({ workspace: { id: ws.id, name: ws.name }, tree });
      } catch (e) {
        trees.push({ workspace: { id: ws.id, name: ws.name }, error: String(e) });
      }
    }
    return {
      user: { id: me?.id, name: me?.name, email: me?.email },
      recent,
      workspaces: trees,
    };
  } finally {
    await session.release();
  }
}

/**
 * Get full board content as the underlying Yjs JSON dump:
 * { documents: { docId: text }, objects: { oid: { type, position, documentId, ... } }, ... }
 */
export async function getBoardContent(boardId) {
  const cached = getCachedBoard(boardId);
  if (cached) return { meta: cached.meta, content: cached.content };

  const session = await getBoardSession(boardId);
  try {
    const meta = await gapiInPage(session, `/gapi/channel/${boardId}`).catch(() => null);
    const yjson = await session.evaluate(
      `(() => {
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          return yDoc.toJSON();
        } catch (e) { return { __error: String(e) }; }
      })()`
    );
    if (yjson?.__error) throw new Error(yjson.__error);
    const result = { meta, content: yjson };
    boardCache.set(boardId, meta, yjson);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Build a structured markdown summary by grouping stickers under their nearest section header
 * (heuristic: section above sticker, within 800px vertical and 600px horizontal).
 */
export async function getBoardSummary(boardId) {
  const { meta, content } = await getBoardContent(boardId);
  return buildBoardSummary(meta, content, boardId);
}

/**
 * Plain-text search across all sticker / shape / simple-text documents on the board.
 * Returns array of matches with object id, type, text snippet, position.
 */
export async function searchBoardText(boardId, query) {
  const { content } = await getBoardContent(boardId);
  return searchInBoardContent(content, query);
}

/**
 * Add a sticker to a board. Returns the new object id.
 * The sticker text content is stored in a separate "document" (Y.Map keyed by docId).
 * Coordinates are absolute board coords; default size 192x192.
 */
export async function addSticker(boardId, { text, x, y, width = 192, height = 192, color = 'yellow', parentId = null }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object (backendService.add() creates an empty document)
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const fields = {
            type: 'sticker',
            documentId: newDocId,
            position: { x: ${Number(x)}, y: ${Number(y)} },
            width: ${Number(width)},
            height: ${Number(height)},
            textScale: 0.7346875,
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));

    // Step 2: Set text in a SEPARATE evaluate call — this ensures the text
    // mutation happens AFTER backendService.add() has finished creating the
    // empty document, so our mutation isn't overwritten.
    await setDocumentText(session, result.documentId, text);
    await flushNow(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Object types accepted by addObjects. Keep in sync with the MCP schema in
 * server.js (holst_add_objects.items.properties.type.enum).
 */
const ALLOWED_OBJECT_TYPES = new Set([
  'sticker',
  'shape',
  'simple-text',
  'arrow',
  'frame',
  'stamp',
]);

/**
 * Core field names that addObjects always sets itself. extraFields may never
 * override these — doing so previously let a malformed item clobber `type`
 * and `position`, producing a corrupt object that crashed the board renderer.
 */
const RESERVED_FIELDS = new Set([
  'type',
  'documentId',
  'position',
  'width',
  'height',
  'zIndex',
  'created',
  'updated',
  'parentId',
]);

/**
 * Build the `fields` object for a single addObjects item, with validation.
 *
 * Pure function (no I/O, no side effects) so it can be unit-tested without a
 * browser. The caller is responsible for generating the id, assigning the
 * final zIndex (it needs the board's current maxZ), and calling objs.add().
 *
 * Validation (throws on violation):
 *   - item.type must be one of ALLOWED_OBJECT_TYPES
 *   - item.x and item.y must be finite numbers (rejects undefined, null, NaN,
 *     strings, etc.) — this is the check that would have prevented the
 *     2026-07-17 board corruption (position: { x: null, y: null })
 *
 * extraFields is sanitized: any reserved core field inside it is silently
 * dropped, so callers cannot clobber `type` / `position` / `zIndex` / etc.
 * Non-reserved fields (fillColor, shapeType, labelText, strokeColor, start,
 * end, arrowType, data, ...) pass through.
 *
 * @param {object} item   — { type, x, y, width?, height?, text?, parentId?, extraFields? }
 * @param {number} zIndex — the zIndex to assign (caller computes baseZ + i)
 * @param {string|null} [parentId] — parent frame id; addObjects resolves the
 *   batch `{ ref: N }` form to an id before calling
 * @returns {{ fields: object, docId: string|null, text: string|null }}
 */
export function buildObjectFields(item, zIndex, parentId = null) {
  if (!item || typeof item !== 'object') {
    throw new Error(`buildObjectFields: item must be an object, got ${typeof item}`);
  }
  if (!ALLOWED_OBJECT_TYPES.has(item.type)) {
    throw new Error(
      `buildObjectFields: invalid or missing type ${JSON.stringify(item.type)}; ` +
        `allowed: ${[...ALLOWED_OBJECT_TYPES].join(', ')}`
    );
  }
  // Validate x/y. We must reject null/undefined BEFORE Number() coercion,
  // because Number(null) === 0 in JS — which would silently pass the
  // Number.isFinite check below. That silent coercion is exactly what allowed
  // the 2026-07-17 board corruption (position: { x: null, y: null } survived
  // validation and crashed Firefox's renderer).
  //
  // Arrows are the exception: their geometry lives in the endpoints, so x/y
  // are optional and default to 0 (position {0,0}, matching UI-drawn arrows).
  const isArrow = item.type === 'arrow';
  if (item.x == null && !isArrow) {
    // catches both null and undefined (== null, not === null)
    throw new Error(
      `buildObjectFields: item.x must be a finite number, got ${JSON.stringify(item.x)} (type ${item.type})`
    );
  }
  if (item.y == null && !isArrow) {
    throw new Error(
      `buildObjectFields: item.y must be a finite number, got ${JSON.stringify(item.y)} (type ${item.type})`
    );
  }
  const x = item.x == null ? 0 : Number(item.x);
  const y = item.y == null ? 0 : Number(item.y);
  if (!Number.isFinite(x)) {
    // catches NaN (from non-numeric strings), Infinity, etc.
    throw new Error(
      `buildObjectFields: item.x must be a finite number, got ${JSON.stringify(item.x)} (type ${item.type})`
    );
  }
  if (!Number.isFinite(y)) {
    throw new Error(
      `buildObjectFields: item.y must be a finite number, got ${JSON.stringify(item.y)} (type ${item.type})`
    );
  }

  let text = item.text != null && item.text !== '' ? String(item.text) : null;
  // docId is generated page-side (crypto.randomUUID in the browser context),
  // so we always return null here. The caller in addObjects assigns the real
  // docId after generating it in the page eval.
  const docId = null;
  const width = Number(item.width ?? 192);
  const height = Number(item.height ?? 192);

  // Sanitize extraFields: drop any reserved core field. Core fields are set
  // below AFTER the spread, so even if sanitizing missed one it would still
  // be overridden — but dropping explicitly keeps the intent clear and the
  // resulting object free of misleading duplicates.
  const extra = item.extraFields && typeof item.extraFields === 'object' ? item.extraFields : {};
  const safeExtra = {};
  for (const k of Object.keys(extra)) {
    if (!RESERVED_FIELDS.has(k)) safeExtra[k] = extra[k];
  }

  // Per-type required-field validation and convenience normalization.
  // The dedicated add* functions (addStamp, addShape, addArrow, addFrame)
  // always set these fields with defaults; addObjects previously did NOT,
  // so a stamp item without `data`, a shape without `shapeType`, etc. would
  // produce a malformed object that crashed the board renderer. This block
  // closes that gap: it either fills in sensible defaults (matching the
  // dedicated functions) or throws when a required field is genuinely missing.
  validateAndNormalizeTypeFields(item.type, safeExtra, text);

  // Stamps carry their content in `data.text`, never in a Yjs document
  // (addStamp never calls setDocumentText). If the caller used the top-level
  // `text` convenience form, validateAndNormalizeTypeFields already folded it
  // into `data.text` — so we must clear `text` here to prevent addObjects
  // from creating a spurious document for the stamp.
  if (item.type === 'stamp') {
    text = null;
  }

  // Core fields are spread LAST so they always win, even if sanitizing were
  // bypassed. This is the defensive fix for the clobbering bug.
  const fields = {
    ...safeExtra,
    type: item.type,
    documentId: docId,
    position: { x, y },
    width,
    height,
    zIndex,
    created: { a: 0, t: Date.now() },
    updated: null,
    parentId: parentId ?? null,
  };

  // Sticker default: textScale (preserve caller override from safeExtra)
  if (item.type === 'sticker' && !fields.textScale) {
    fields.textScale = 0.7346875;
  }

  return { fields, docId, text };
}

/**
 * Per-type required-field validation and convenience normalization for
 * buildObjectFields. Mutates `safeExtra` in place to fill in defaults that
 * the dedicated add* functions would have set.
 *
 * Throws on genuinely missing required fields. The goal is parity with the
 * dedicated functions: if addStamp always sets `data`, then addObjects must
 * too — either from the caller's extraFields, from the convenience `text`
 * shorthand, or by throwing.
 *
 * @param {string} type      — one of ALLOWED_OBJECT_TYPES
 * @param {object} safeExtra — sanitized extraFields (mutated in place)
 * @param {string|null} text — the item's text (for stamp convenience form)
 */
function validateAndNormalizeTypeFields(type, safeExtra, text) {
  switch (type) {
    case 'stamp': {
      // addStamp sets: data: { type: stampType, text }
      // Convenience: if caller put emoji in top-level `text` (natural shape
      // for stamps) and didn't pass `data`, build it from `text`.
      if (safeExtra.data == null) {
        if (text != null) {
          safeExtra.data = { type: 'textStamp', text };
        } else {
          throw new Error(
            'buildObjectFields: stamp requires `data` in extraFields ' +
              '(e.g. { data: { type: "textStamp", text: "🔥" } }) or a top-level `text` field; got neither'
          );
        }
      } else if (
        typeof safeExtra.data !== 'object' ||
        safeExtra.data == null ||
        typeof safeExtra.data.text !== 'string'
      ) {
        throw new Error(
          `buildObjectFields: stamp.data must be { type: string, text: string }, got ${JSON.stringify(safeExtra.data)}`
        );
      }
      break;
    }
    case 'shape': {
      // addShape defaults: shapeType='square', fillColor='white6',
      // strokeColor='gray12', strokeWidth=2, fixedSize=true.
      if (safeExtra.shapeType == null) safeExtra.shapeType = 'square';
      if (typeof safeExtra.shapeType !== 'string') {
        throw new Error(
          `buildObjectFields: shape.shapeType must be a string, got ${JSON.stringify(safeExtra.shapeType)}`
        );
      }
      break;
    }
    case 'arrow': {
      // addArrow requires start and end. It also normalizes endpoints
      // (fills point/relativePoint/control); we mirror that here so arrows
      // via addObjects behave like arrows via addArrow.
      if (!safeExtra.start || typeof safeExtra.start !== 'object') {
        throw new Error(
          'buildObjectFields: arrow requires `start` in extraFields ' +
            '({ x, y } or { objectId, relativePoint: {x, y} })'
        );
      }
      if (!safeExtra.end || typeof safeExtra.end !== 'object') {
        throw new Error(
          'buildObjectFields: arrow requires `end` in extraFields ' +
            '({ x, y } or { objectId, relativePoint: {x, y} })'
        );
      }
      safeExtra.start = normalizeArrowEndpoint(safeExtra.start);
      safeExtra.end = normalizeArrowEndpoint(safeExtra.end);
      if (safeExtra.arrowType == null) safeExtra.arrowType = 'elbow';
      break;
    }
    case 'frame': {
      // addFrame defaults: labelText='Frame', fillColor='white3'.
      if (safeExtra.labelText == null) safeExtra.labelText = 'Frame';
      if (typeof safeExtra.labelText !== 'string') {
        throw new Error(
          `buildObjectFields: frame.labelText must be a string, got ${JSON.stringify(safeExtra.labelText)}`
        );
      }
      break;
    }
    // sticker and simple-text have no type-specific required fields beyond core.
    case 'sticker':
    case 'simple-text':
      break;
    default:
      // Unreachable: type already validated against ALLOWED_OBJECT_TYPES.
      throw new Error(`buildObjectFields: unhandled type ${JSON.stringify(type)}`);
  }
}

/**
 * Normalize an arrow endpoint to the full Holst shape, matching addArrow's
 * page-side normalize() function. Free point: { x, y } → { point, relativePoint:{0,0}, control:null }.
 * Object-attached: { objectId, relativePoint } → { objectId, point:{0,0}, relativePoint, control:null }.
 *
 * @param {object} ep — raw endpoint from the caller
 * @returns {object} normalized endpoint
 */
function normalizeArrowEndpoint(ep) {
  if (ep.objectId != null) {
    return {
      objectId: ep.objectId,
      point: ep.point || { x: 0, y: 0 },
      relativePoint: ep.relativePoint || { x: 0.5, y: 0.5 },
      control: ep.control ?? null,
    };
  }
  // Already-resolved free endpoint (from resolveArrow): { point, relativePoint, control }.
  if (ep.point && typeof ep.point === 'object') {
    return {
      point: { x: Number(ep.point.x), y: Number(ep.point.y) },
      relativePoint: ep.relativePoint || { x: 0, y: 0 },
      control: ep.control ?? null,
    };
  }
  // Free point: must have numeric x, y.
  if (ep.x == null || ep.y == null) {
    throw new Error(
      `buildObjectFields: arrow endpoint must have either { objectId, relativePoint } or { x, y }; got ${JSON.stringify(ep)}`
    );
  }
  return {
    point: { x: Number(ep.x), y: Number(ep.y) },
    relativePoint: { x: 0, y: 0 },
    control: null,
  };
}

/**
 * Add multiple objects in a single round-trip. Accepts an array of item
 * descriptors and returns `{ ok, created: [{ index, id, docId, text }], count }`.
 *
 * Each item has the shape:
 *   {
 *     type: 'sticker' | 'shape' | 'simple-text' | 'arrow' | 'frame' | 'stamp',
 *     x, y, width?, height?,
 *     text?: string,                 // for text-bearing objects
 *     parentId?: string | { ref },   // parent frame: id, or ref to an earlier item of this batch
 *     extraFields?: { ... }          // type-specific fields (shapeType, fillColor, etc.)
 *   }
 *
 * This is ~10-20x faster than calling add_sticker / add_shape / ... N times,
 * because it does ONE creation evaluate, ONE pass of setDocumentText, and
 * ONE flushNow at the end — instead of N sync waits.
 *
 * Sync semantics (Option B): mutations are flushed via `flushNow` but NOT
 * confirmed synced to the server when this returns. Callers that need to read
 * back persisted state should follow with `flushBoard(boardId)`.
 *
 * For arrows, x/y are optional (position {0,0}; geometry lives in the
 * endpoints). Arrow endpoints accept { ref: <index into items> } to link to
 * objects created in the same batch, { objectId } (auto anchor on the object
 * border, side facing the other endpoint), or { x, y }. Anchor resolution
 * happens in Node before the write; any fallbacks are returned as `warnings`
 * alongside the created ids.
 *
 * For very large batches (hundreds of objects) consider chunking at ~50 items
 * per call to keep the eval payload sane.
 *
 * Validation: each item is validated by buildObjectFields (type enum, finite
 * x/y, sanitized extraFields) BEFORE any write reaches the board. Invalid
 * items throw and no mutation reaches the board. This prevents the
 * corrupt-object class of bug seen on 2026-07-17 (missing `type`, null
 * coordinates).
 */
export async function addObjects(boardId, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('addObjects: items must be a non-empty array');
  }

  // Pre-assign ids so arrow endpoints can reference items of this same batch.
  // Page-side generation stays as a fallback in the write loop.
  for (const it of items) {
    if (it && typeof it === 'object' && it.id == null) it.id = randomUUID();
  }

  // Resolve `ref` (index into this batch) on arrow endpoints to objectIds.
  // Throws before any page eval on an out-of-range ref.
  const itemIdSet = new Set(items.map((it) => (it && typeof it === 'object' ? it.id : null)));
  for (const it of items) {
    if (!it || typeof it !== 'object' || it.type !== 'arrow') continue;
    const extra = it.extraFields && typeof it.extraFields === 'object' ? it.extraFields : null;
    if (!extra) continue;
    for (const key of ['start', 'end']) {
      const ep = extra[key];
      if (!ep || typeof ep !== 'object' || ep.ref == null) continue;
      const idx = ep.ref;
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        throw new Error(
          `addObjects: arrow ${key}.ref must be an integer index into items (0..${items.length - 1}), got ${JSON.stringify(idx)}`
        );
      }
      ep.objectId = items[idx].id;
      delete ep.ref;
    }
  }

  // Resolve `{ ref }` parentIds to batch-item ids (same mechanism as arrow
  // endpoints). Throws before any page eval on an invalid ref.
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const p = it.parentId;
    if (p == null) continue;
    if (typeof p === 'object') {
      const idx = p.ref;
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        throw new Error(
          `addObjects: parentId.ref must be an integer index into items (0..${items.length - 1}), got ${JSON.stringify(idx)}`
        );
      }
      it.parentId = items[idx].id;
    } else if (typeof p !== 'string') {
      throw new Error(
        `addObjects: parentId must be a string (frame id) or { ref: <index into items> }, got ${JSON.stringify(p)}`
      );
    }
  }

  // Spec rects for this batch (arrows excluded; simple-text has no predictable
  // size without explicit width/height, so it stays unanchored → center + warning).
  const DEFAULT_SIZE = {
    shape: { width: 240, height: 48 },
    sticker: { width: 192, height: 192 },
    frame: { width: 800, height: 600 },
    stamp: { width: 60, height: 60 },
  };
  const specRects = new Map();
  const externalIds = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'arrow') {
      const extra = it.extraFields && typeof it.extraFields === 'object' ? it.extraFields : {};
      for (const key of ['start', 'end']) {
        const ep = extra[key];
        if (ep && typeof ep === 'object' && ep.objectId != null && !itemIdSet.has(ep.objectId)) {
          externalIds.push(ep.objectId);
        }
      }
      continue;
    }
    const nx = Number(it.x);
    const ny = Number(it.y);
    if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
    const def = DEFAULT_SIZE[it.type];
    const width = Number(it.width ?? def?.width);
    const height = Number(it.height ?? def?.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) continue;
    specRects.set(it.id, { x: nx, y: ny, width, height });
  }

  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Resolve arrow anchors: batch-spec rects + ONE evaluate for external ids.
    const rectMap = new Map(specRects);
    for (const [k, v] of await fetchRectMap(session, externalIds)) rectMap.set(k, v);
    const warnings = [];
    for (const it of items) {
      if (!it || typeof it !== 'object' || it.type !== 'arrow') continue;
      const extra = it.extraFields;
      const { start, end, warnings: ws } = resolveArrow(extra.start, extra.end, rectMap);
      extra.start = start;
      extra.end = end;
      warnings.push(...ws);
    }

    // Pre-build fields in Node (validates + sanitizes). We don't know baseZ
    // until the page tells us maxZ(), so we leave zIndex out here and assign
    // it page-side. We pass the pre-built fields (minus zIndex/created, which
    // are page-side concerns) as a JSON payload.
    const built = items.map((it, i) => {
      const { fields, text } = buildObjectFields(it, 0, it.parentId ?? null); // zIndex placeholder
      return { index: i, id: it.id, fields, text };
    });
    // Step 1: ONE evaluate to create ALL objects.
    // Each object gets a fresh UUID + (if it has text) a fresh docId.
    // zIndex is assigned sequentially above the current max.
    //
    // Field building (validation + extraFields sanitizing) already happened
    // in Node. The page only assigns id, docId, zIndex, created.t, documentId
    // (the page-context bits) and calls objs.add(). Core fields (type,
    // position, width, height, parentId, updated) come straight from the
    // pre-built fields and cannot be clobbered.
    const created = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const crypto = window.crypto || crypto;
          const baseZ = objs.maxZ() + 1;
          const out = [];
          const built = ${JSON.stringify(built)};
          const now = Date.now();
          for (let i = 0; i < built.length; i++) {
            const b = built[i];
            const id = b.id || crypto.randomUUID();
            const needsDoc = b.text != null && b.text !== '';
            const docId = needsDoc ? crypto.randomUUID() : null;

            const fields = {
              ...b.fields,
              documentId: docId,           // page-side: fresh UUID per text-bearing object
              zIndex: baseZ + b.index,     // page-side: real zIndex based on current maxZ
              created: { a: 0, t: now },   // page-side: timestamp near objs.add() call
            };

            objs.add(fields, id);
            out.push({ index: b.index, id, docId, text: b.text != null ? b.text : null });
          }
          return { ok: true, created: out };
        } catch (e) {
          return { __error: String(e), stack: e.stack };
        }
      })()`
    );
    if (created?.__error) {
      throw new Error(created.__error + (created.stack ? '\n' + created.stack : ''));
    }

    // Step 2: ONE pass to set text on all text-bearing objects.
    // setDocumentText already waits for each docId to materialise; calling
    // it in a tight loop is fine because backendService.add() is sync.
    for (const c of created.created) {
      if (c.text != null && c.docId) {
        await setDocumentText(session, c.docId, c.text);
      }
    }

    // Step 3: ONE flush for the entire batch (fast return; client calls
    // flushBoard if it needs sync confirmation — Option B contract).
    await flushNow(session);

    return {
      ok: true,
      created: created.created,
      count: created.created.length,
      warnings,
    };
  } finally {
    await session.release();
  }
}

/**
 * Update text on an existing sticker / shape / simple-text object.
 * Looks up the object's documentId and rewrites that document.
 */
export async function updateText(boardId, objectId, text) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Look up the object's documentId
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const docId = objs.getDocId(${JSON.stringify(objectId)});
          if (!docId) return { __error: 'object not found or has no documentId: ' + ${JSON.stringify(objectId)} };
          objs.update(${JSON.stringify(objectId)}, { updated: { a: 0, t: Date.now() } });
          return { ok: true, id: ${JSON.stringify(objectId)}, documentId: docId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);

    // Step 2: Set text using singleDocumentStore.createFromString()
    // Use replace=true to delete old content first (createFromString appends otherwise)
    await setDocumentText(session, result.documentId, text, { replace: true });
    await flushNow(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Delete an object from the board. Also clears its document if exclusive.
 */
export async function deleteObject(boardId, objectId) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
          const docId = objs.getDocId(${JSON.stringify(objectId)});
          objs.remove(${JSON.stringify(objectId)});
          if (docId) yDocs.delete(docId);
          return { ok: true, removed: ${JSON.stringify(objectId)}, removedDocument: docId || null };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Add a section header — a shape (square by default) with a text label inside.
 * shapeType: 'square' | 'circle' | 'round-rect' | 'rhombus' | 'triangle' (Holst supports more)
 */
export async function addShape(boardId, {
  text = '',
  x,
  y,
  width = 240,
  height = 48,
  shapeType = 'square',
  fillColor = 'white6',
  strokeColor = 'gray12',
  strokeWidth = 2,
  fixedSize = true,
  parentId = null,
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const fields = {
            type: 'shape',
            shapeType: ${JSON.stringify(shapeType)},
            documentId: newDocId,
            width: ${Number(width)},
            height: ${Number(height)},
            fixedSize: ${Boolean(fixedSize)},
            fillColor: { color: ${JSON.stringify(fillColor)}, opacity: 1 },
            strokeColor: { color: ${JSON.stringify(strokeColor)}, opacity: 1 },
            strokeWidth: ${Number(strokeWidth)},
            position: { x: ${Number(x)}, y: ${Number(y)} },
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);

    // Step 2: Set text in a separate evaluate
    await setDocumentText(session, result.documentId, text);
    await flushNow(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Add a simple-text label (typed via T in UI). Sized automatically by content.
 */
export async function addSimpleText(boardId, { text, x, y, parentId = null }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const fields = {
            type: 'simple-text',
            position: { x: ${Number(x)}, y: ${Number(y)} },
            documentId: newDocId,
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);

    // Step 2: Set text in a separate evaluate
    await setDocumentText(session, result.documentId, text);
    await flushNow(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Add an arrow connecting two points or objects. Each endpoint can either be
 * a free point { x, y }, attached to an object { objectId } — the anchor is
 * then auto-placed on the border side facing the other endpoint (side
 * midpoint, like the Holst UI) — or an explicit { objectId, relativePoint }.
 * Returns { ok, id, warnings }.
 */
export async function addArrow(boardId, {
  start,           // { x, y } | { objectId, relativePoint: {x, y} }
  end,
  arrowType = 'elbow',  // 'elbow' | 'straight' | 'curved'
  strokeColor = 'gray10',
  parentId = null,
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const rectMap = await fetchRectMap(session, [start?.objectId, end?.objectId]);
    const { start: resolvedStart, end: resolvedEnd, warnings } = resolveArrow(start, end, rectMap);
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const start = ${JSON.stringify(resolvedStart)};
          const end = ${JSON.stringify(resolvedEnd)};
          // Normalize endpoints to Holst format (passthrough: anchors are
          // pre-computed in Node by resolveArrow)
          function normalize(ep) {
            if (ep.objectId) {
              return {
                objectId: ep.objectId,
                point: ep.point || { x: 0, y: 0 },
                relativePoint: ep.relativePoint || { x: 0.5, y: 0.5 },
                control: ep.control ?? null,
              };
            }
            return {
              point: { x: ep.x, y: ep.y },
              relativePoint: { x: 0, y: 0 },
              control: null,
            };
          }
          const fields = {
            type: 'arrow',
            arrowType: ${JSON.stringify(arrowType)},
            strokeColor: { color: ${JSON.stringify(strokeColor)} },
            position: { x: 0, y: 0 },
            start: normalize(start),
            end: normalize(end),
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    return { ...result, warnings };
  } finally {
    await session.release();
  }
}

/**
 * Move an existing object to new coordinates. Moving a frame also moves its
 * direct children (objects with parentId === frame id) by the same delta —
 * the Holst app does the same when a frame is dragged; child coordinates
 * stay absolute.
 *
 * Persistence goes through the schema-aware direct-Y path (PATCH_HELPER):
 * frame + children are written by ONE transact with origin 'WITHOUT_HISTORY'
 * (backendService.update() would silently drop the fields). Before the
 * browser context is released, the write waits for the server ack (5s cap,
 * fallback flush — never hangs), because a direct-Y write that hasn't been
 * acked is dropped when the page goes away.
 */
export async function moveObject(boardId, objectId, { x, y }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: look up the target and, for frames, its direct children.
    const target = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const targetId = ${JSON.stringify(objectId)};
          const all = objs.list();
          const self = all.find((o) => o.id === targetId);
          const children = [];
          if (self && self.state.type === 'frame') {
            for (const o of all) {
              if (o.id !== targetId && o.state.parentId === targetId) children.push(o);
            }
          }
          return {
            ok: true,
            type: self ? self.state.type || null : null,
            position: self ? self.state.position || null : null,
            children: children.map((o) => ({ id: o.id, position: o.state.position || null })),
          };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (target?.__error) throw new Error(target.__error + (target.stack ? '\n' + target.stack : ''));

    // Step 2: compute the write set — the object itself plus, for a frame,
    // every direct child shifted by the frame's delta.
    const updates = [{ id: objectId, position: { x: Number(x), y: Number(y) } }];
    if (target && target.type === 'frame' && target.position) {
      const dx = Number(x) - target.position.x;
      const dy = Number(y) - target.position.y;
      for (const c of target.children || []) {
        const p = c.position;
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        updates.push({ id: c.id, position: { x: p.x + dx, y: p.y + dy } });
      }
    }

    // Step 3: apply all updates in ONE direct-Y transact. backendService.update()
    // cannot be used here: its 2nd argument is a history flag / throttle key,
    // not content — field writes through it silently persist nothing on both
    // board schemas. See PATCH_HELPER for the schema-aware paths.
    const result = await session.evaluate(
      `(() => {
        ${PATCH_HELPER}
        try {
          const updates = ${JSON.stringify(updates)};
          const patches = updates.map((u) => ({ id: u.id, patch: { position: u.position } }));
          const r = applyDirectPatches(patches);
          if (r.missing.includes(${JSON.stringify(objectId)})) {
            return { __error: 'object not found: ' + ${JSON.stringify(objectId)} };
          }
          return {
            ok: true,
            id: ${JSON.stringify(objectId)},
            position: { x: ${Number(x)}, y: ${Number(y)} },
            movedChildren: ${updates.length - 1},
            schema: r.schema,
            appliedCount: r.applied.length,
          };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    // Wait for the server ack before the session can be released — an
    // unacked direct-Y write is dropped on context teardown. Skipped when
    // nothing was applied (nothing to sync).
    if (result?.appliedCount > 0) await awaitPatchSynced(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Set fill / stroke color on an object that supports it (shape, sticker, arrow).
 *
 * Persistence goes through the schema-aware direct-Y path (PATCH_HELPER) and
 * waits for the server ack before the context is released — backendService
 * .update() would silently drop the fields (see PATCH_HELPER for the RCA).
 */
export async function setColor(boardId, objectId, { fillColor, strokeColor }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Build the patch in Node; the page only writes it via direct Y.
    const patch = {};
    if (fillColor) patch.fillColor = { color: fillColor, opacity: 1 };
    if (strokeColor) patch.strokeColor = { color: strokeColor, opacity: 1 };
    const result = await session.evaluate(
      `(() => {
        ${PATCH_HELPER}
        try {
          const r = applyDirectPatches([{ id: ${JSON.stringify(objectId)}, patch: ${JSON.stringify(patch)} }]);
          if (r.missing.length) return { __error: 'object not found: ' + r.missing[0] };
          return { ok: true, id: ${JSON.stringify(objectId)}, schema: r.schema, appliedCount: r.applied.length };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    if (result?.appliedCount > 0) await awaitPatchSynced(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Add a frame — a large container with a labelText (NOT a Y.Text document, just a field).
 * Frames are typically used to group content visually. Objects whose parentId
 * is this frame's id belong to it and move together with it (moveObject on a
 * frame shifts them by the same delta).
 */
export async function addFrame(boardId, {
  labelText = 'Frame',
  x,
  y,
  width = 800,
  height = 600,
  fillColor = 'white3',
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          // Frames sit BELOW everything (negative zIndex) so they don't cover content.
          const fields = {
            type: 'frame',
            width: ${Number(width)},
            height: ${Number(height)},
            labelText: ${JSON.stringify(labelText)},
            fillColor: { color: ${JSON.stringify(fillColor)} },
            position: { x: ${Number(x)}, y: ${Number(y)} },
            zIndex: objs.minZ() - 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: null,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Add a stamp (emoji or text-stamp). Default size 60×60.
 * For emoji pass any emoji char in `text` (e.g., '❤️', '🐈', '🔥').
 */
export async function addStamp(boardId, {
  text,
  x,
  y,
  width = 60,
  height = 60,
  stampType = 'textStamp',
  parentId = null,
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const fields = {
            type: 'stamp',
            data: { type: ${JSON.stringify(stampType)}, text: ${JSON.stringify(text)} },
            width: ${Number(width)},
            height: ${Number(height)},
            position: { x: ${Number(x)}, y: ${Number(y)} },
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Resize an object (shape / sticker).
 *
 * Persistence goes through the schema-aware direct-Y path (PATCH_HELPER) and
 * waits for the server ack before the context is released — backendService
 * .update() would silently drop the fields (see PATCH_HELPER for the RCA).
 */
export async function resizeObject(boardId, objectId, { width, height }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Build the patch in Node; the page only writes it via direct Y.
    const patch = {};
    if (width) patch.width = Number(width);
    if (height) patch.height = Number(height);
    const result = await session.evaluate(
      `(() => {
        ${PATCH_HELPER}
        try {
          const r = applyDirectPatches([{ id: ${JSON.stringify(objectId)}, patch: ${JSON.stringify(patch)} }]);
          if (r.missing.length) return { __error: 'object not found: ' + r.missing[0] };
          return { ok: true, id: ${JSON.stringify(objectId)}, schema: r.schema, appliedCount: r.applied.length };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    if (result?.appliedCount > 0) await awaitPatchSynced(session);
    return result;
  } finally {
    await session.release();
  }
}

export async function whoAmI() {
  const session = await browserManager.getSession();
  try {
    return await gapiInPage(session, '/gapi/current_user');
  } finally {
    await session.release();
  }
}

/**
 * Wait for all pending Yjs mutations on a board to be synced to the server.
 *
 * Write tools (addSticker, addShape, addSimpleText, updateText, etc.) call
 * `flushNow` and return immediately — they do NOT wait for sync confirmation.
 * After a batch of writes, the client should call `flushBoard(boardId)` once
 * to block until all changes are confirmed persisted.
 *
 * Re-flushes throttled updates + forces WS sync, then polls until synced
 * (or 5s timeout). Safe to call when there is nothing pending (returns fast).
 *
 * @param {string} boardId
 * @returns {Promise<{ ok: boolean, synced: boolean, boardId: string }>}
 */
export async function flushBoard(boardId) {
  const session = await getBoardSession(boardId);
  try {
    await flushNow(session);
    const synced = await awaitSynced(session);
    return { ok: true, synced, boardId };
  } finally {
    await session.release();
  }
}
