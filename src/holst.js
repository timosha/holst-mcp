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
 *   objs.getGeometry(ids)    — { [id]: {x,y,width,height,parentId,type} | null }
 *                              for the given ids (parentId/type power the
 *                              arrow auto-parent rule; rect powers anchoring)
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
            out[id] = {
              x: p.x,
              y: p.y,
              width: s.width,
              height: s.height,
              parentId: s.parentId != null ? s.parentId : null,
              type: s.type || null,
            };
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

// -- geometric auto-parenting (frames) ----------------------------------------

/**
 * True when point (cx, cy) lies inside the frame's bounds (inclusive edges).
 * Frames arrive as { id, x, y, width, height, zIndex } with finite numbers.
 * Exported for unit tests; injected into page evals via FRAME_PICK_HELPERS
 * (single source of truth — the page gets the stringified Node source).
 */
export function frameContains(f, cx, cy) {
  return (
    Number.isFinite(f.x) &&
    Number.isFinite(f.y) &&
    Number.isFinite(f.width) &&
    Number.isFinite(f.height) &&
    cx >= f.x &&
    cx <= f.x + f.width &&
    cy >= f.y &&
    cy <= f.y + f.height
  );
}

/**
 * Pick the frame containing point (cx, cy): candidates are frames with valid
 * geometry ({ id, x, y, width, height, zIndex }). The winner is the
 * SMALLEST-AREA containing frame; on an area tie the frame with the HIGHER
 * zIndex wins. Returns the frame id, or null when no frame contains the point.
 *
 * This mirrors what the Holst UI does when an object is dropped inside a
 * frame: it becomes a child of the innermost frame under the drop point.
 *
 * Exported for unit tests; injected into page evals via FRAME_PICK_HELPERS.
 */
export function pickContainingFrameId(frames, cx, cy) {
  let best = null;
  for (const f of frames || []) {
    if (!f || typeof f !== 'object' || f.id == null) continue;
    if (!frameContains(f, cx, cy)) continue;
    if (f.width <= 0 || f.height <= 0) continue;
    const area = f.width * f.height;
    const z = Number.isFinite(f.zIndex) ? f.zIndex : 0;
    if (!best || area < best.area || (area === best.area && z > best.z)) {
      best = { id: f.id, area, z };
    }
  }
  return best ? best.id : null;
}

/**
 * frameOf(o) for the arrow auto-parent rule: an object belongs to its
 * parentId frame when it has one; a frame belongs to itself; anything else
 * (including missing objects) belongs to no frame.
 */
export function frameOfObject(o) {
  if (!o || typeof o !== 'object') return null;
  if (o.parentId != null) return o.parentId;
  return o.type === 'frame' ? o.id : null;
}

/**
 * Arrow auto-parent rule: an arrow attaches to a frame ONLY when both its
 * endpoints resolve to objects whose frameOf() is the same non-null frame.
 * Cross-frame and free-point arrows stay top-level. Returns the frame id or
 * null.
 */
export function arrowAutoParentId(startOwner, endOwner) {
  const sf = frameOfObject(startOwner);
  const ef = frameOfObject(endOwner);
  if (sf == null || ef == null || sf !== ef) return null;
  return sf;
}

/**
 * In-page helper: collect all frames with valid geometry from an objects
 * accessor ({ list() -> [{ id, state }] }). Only used inside page evals (via
 * FRAME_PICK_HELPERS) but defined in Node so the injected source stays in
 * sync with the rest of the auto-parenting logic.
 */
function collectFrames(objs) {
  const frames = [];
  for (const { id, state } of objs.list()) {
    const s = state || {};
    if (s.type !== 'frame') continue;
    const p = s.position || {};
    if (
      !Number.isFinite(p.x) || !Number.isFinite(p.y) ||
      !Number.isFinite(s.width) || !Number.isFinite(s.height)
    ) {
      continue;
    }
    frames.push({ id, x: p.x, y: p.y, width: s.width, height: s.height, zIndex: s.zIndex });
  }
  return frames;
}

/**
 * Page snippet injected into evals that need geometric auto-parenting. The
 * function sources are stringified from the Node implementations above, so
 * there is exactly one implementation of the containment / smallest-area /
 * tie-break rules.
 */
const FRAME_PICK_HELPERS = `
  const collectFrames = ${collectFrames.toString()};
  const frameContains = ${frameContains.toString()};
  const pickContainingFrameId = ${pickContainingFrameId.toString()};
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
 * Read board geometry ({x,y,width,height,parentId,type}|null) for the given
 * object ids in ONE page evaluate. Missing ids are absent from the result;
 * readers treat that as null. Any failure (unknown schema, evaluate throw)
 * yields an empty map, so arrow anchoring degrades to the center fallback
 * and auto-parenting degrades to top-level instead of failing the write.
 *
 * @returns {Promise<Map<string, {x,y,width,height,parentId,type}|null>>}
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

// -- raw-Y object reads (getBoardContent) -------------------------------------

/**
 * Fold a NEW-schema object entry into a plain fields object.
 *
 * The new-schema entry (`backendService.yKeyValues.get(id)`) is a Y.Array of
 * { key, val } pairs; its toJSON() renders `[{ key, val }, ...]`. Pairs are
 * folded with LAST-WINS: the facade's set(key, value) deletes the old pair
 * and pushes a new one, so the last pair for a key is the latest write.
 * A plain fields object (old-schema entry or already-folded input) passes
 * through unchanged.
 *
 * Exported for unit tests; injected into page evals via RAW_OBJECTS_HELPERS
 * (single source of truth — the page gets the stringified Node source).
 */
export function foldKvEntry(entry) {
  if (Array.isArray(entry)) {
    const obj = {};
    for (const kv of entry) {
      if (kv && typeof kv === 'object' && Object.prototype.hasOwnProperty.call(kv, 'key')) {
        obj[kv.key] = kv.val;
      }
    }
    return obj;
  }
  return entry && typeof entry === 'object' ? entry : null;
}

/**
 * Read the raw { key, val } pairs off a NEW-schema kv entry WITHOUT trusting
 * the entry's toJSON(): like the old-schema field maps, the entry's toJSON()
 * can be overridden by the app model and omit fields written outside the
 * model (e.g. MCP-written parentId). Raw Y accessors (length + positional
 * get) are NOT overridden, so they expose the stored pairs. Plain arrays pass
 * through unchanged; per-slot read failures are skipped; a plain object
 * (mock/simple entry) keeps the JSON-path fallback.
 *
 * Exported for unit tests; injected into page evals via RAW_OBJECTS_HELPERS
 * (single source of truth — the page gets the stringified Node source).
 */
export function rawKvPairs(ent) {
  if (Array.isArray(ent)) return ent;
  if (ent && typeof ent === 'object') {
    let n = null;
    try {
      n = ent.length;
    } catch (e) {
      n = null;
    }
    if (typeof n === 'number' && typeof ent.get === 'function') {
      const pairs = [];
      for (let i = 0; i < n; i++) {
        try {
          pairs.push(ent.get(i));
        } catch (e) {
          // skip unreadable slot
        }
      }
      return pairs;
    }
  }
  return ent && typeof ent.toJSON === 'function' ? ent.toJSON() : ent;
}

/**
 * In-page helper: ONE single-pass dump of the board's objects straight from
 * the raw Y structures — the exact structures the MCP write paths (add via
 * backendService.add, patches via PATCH_HELPER) mutate, so what is read here
 * is what the server persists after sync.
 *
 * WHY NOT yDoc.toJSON() alone: on live pages the model dump does not ingest
 * parentId-style fields written outside the app's state model (raw Y and the
 * server both carry the correct value — proven by reload-based probes), so
 * freshly created/patched objects misreport parentId as null. Positions and
 * colors read fine; the divergence is specific to fields written outside the
 * model.
 *
 * Schema-aware (same detection order as PATCH_HELPER):
 *   - NEW schema — `bs.yKeyValues` (id -> {key,val} entry): pairs are read
 *     via raw Y accessors (length + positional get — NOT the possibly
 *     model-overridden toJSON, see rawKvPairs) and folded last-wins via
 *     foldKvEntry.
 *   - OLD schema — `bs.yThrottleBackend.backend.objectsMap` (id -> field
 *     Y.Map): each entry is read via RAW Y.Map accessors (keys()/get()).
 *     The entry is a CUSTOM Y type (ctor 'rf') whose toJSON() is OVERRIDDEN
 *     to render the app MODEL state — which lacks fields written outside the
 *     model (e.g. MCP-written parentId) — while keys()/get() return the raw
 *     storage. Plain objects (mock/simple entries) keep the JSON fallback.
 *
 * Performance: one in-page pass over all objects; no per-object evaluates.
 * Returns { schema, objects } where objects is { id: plainFields }.
 */
export function collectRawObjects(base) {
  const out = {};
  const ds = typeof window !== 'undefined' ? window.ds : undefined;
  const bs = ds && ds.backendService;
  if (!bs) return { schema: 'unknown', objects: out };
  const schemaOf = () => {
    if (bs.yKeyValues && typeof bs.yKeyValues.get === 'function') return 'yKeyValues';
    const tb = bs.yThrottleBackend;
    if (tb && tb.backend && tb.backend.objectsMap && typeof tb.backend.objectsMap.get === 'function') {
      return 'objectsMap';
    }
    return 'unknown';
  };
  // NEW schema: backendService.yKeyValues — id -> kv entry ({key,val} pairs).
  const kv = bs.yKeyValues;
  if (kv && typeof kv.get === 'function') {
    let ids = null;
    try {
      if (typeof kv.keys === 'function') ids = Array.from(kv.keys());
    } catch (e) {
      ids = null;
    }
    if ((!ids || ids.length === 0) && typeof kv.forEach === 'function' && typeof kv.size === 'number') {
      const collected = [];
      try {
        kv.forEach((_, k) => { collected.push(k); });
        ids = collected;
      } catch (e) {
        ids = null;
      }
    }
    if (!ids) {
      // Fallback: the model dump knows every object id (its parentId may be
      // stale, but the id set is complete).
      const baseObjects = base && base.objects;
      ids = baseObjects && typeof baseObjects === 'object' ? Object.keys(baseObjects) : [];
    }
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      let ent = null;
      try {
        ent = kv.get(id);
      } catch (e) {
        ent = null;
      }
      if (ent == null) continue;
      const folded = foldKvEntry(rawKvPairs(ent));
      if (folded) out[id] = folded;
    }
    return { schema: schemaOf(), objects: out };
  }
  // OLD schema: yThrottleBackend.backend.objectsMap — id -> field Y.Map.
  const tb = bs.yThrottleBackend;
  const om = tb && tb.backend && tb.backend.objectsMap;
  if (om && typeof om.keys === 'function') {
    let ids = [];
    try {
      ids = Array.from(om.keys());
    } catch (e) {
      ids = [];
    }
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      let ent = null;
      try {
        ent = om.get(id);
      } catch (e) {
        ent = null;
      }
      if (ent == null) continue;
      // Read via RAW Y.Map accessors: the entry is a custom Y type ('rf')
      // whose toJSON() is overridden to render the app MODEL state — which
      // omits fields written outside the model (e.g. MCP-written parentId) —
      // while the standard Y.Map accessors keys()/get() are NOT overridden
      // and expose the raw storage. Per-key exceptions are skipped.
      let plain = null;
      if (typeof ent.keys === 'function' && typeof ent.get === 'function') {
        plain = {};
        let ks = [];
        try {
          ks = Array.from(ent.keys());
        } catch (e) {
          ks = [];
        }
        for (let k = 0; k < ks.length; k++) {
          try {
            const v = ent.get(ks[k]);
            if (v !== undefined) plain[ks[k]] = v;
          } catch (e) {
            // skip unreadable key
          }
        }
      } else {
        // Plain object (mock/simple entry): keep the JSON-path fallback.
        plain = ent && typeof ent.toJSON === 'function' ? ent.toJSON() : ent;
      }
      if (plain && typeof plain === 'object') out[id] = plain;
    }
    return { schema: schemaOf(), objects: out };
  }
  return { schema: schemaOf(), objects: out };
}

/**
 * Page snippet injecting the raw-Y read helpers (stringified Node sources,
 * same pattern as FRAME_PICK_HELPERS — one implementation, used in-page).
 */
const RAW_OBJECTS_HELPERS = `
  const foldKvEntry = ${foldKvEntry.toString()};
  const rawKvPairs = ${rawKvPairs.toString()};
  const collectRawObjects = ${collectRawObjects.toString()};
`;

/**
 * Overlay the raw-Y object truth onto the model-state dump (yDoc.toJSON()).
 *
 * Pragmatic merge per the fix contract: the model dump stays the base and
 * each object's fields are OVERRIDDEN with the raw Y values (raw wins,
 * field-by-field). Everything except `content.objects` passes through the
 * model dump EXACTLY as before (documents, task-card-statusesStore,
 * delete-events-metaStore, ...). When the raw dump is unavailable or empty
 * the model dump is returned as-is (degraded to the old behavior, never
 * worse).
 *
 * `objects` is normalized to { id: fields } either way: base entries that
 * render as {key,val} pair arrays (new-schema stores) are folded too, and an
 * array-of-entries base (with `id` fields) is accepted. Exported for unit
 * tests.
 *
 * @param {object} base       — yDoc.toJSON() (model state)
 * @param {object} rawObjects — { id: plainFields | [{key,val},...] } raw-Y dump
 * @returns {object} content with corrected objects
 */
export function mergeRawObjects(base, rawObjects) {
  const content = base && typeof base === 'object' ? { ...base } : {};
  const raw = rawObjects && typeof rawObjects === 'object' ? rawObjects : {};
  const rawIds = Object.keys(raw);
  if (rawIds.length === 0) return content;

  const baseObjects = {};
  const b = content.objects;
  if (b && typeof b === 'object') {
    if (Array.isArray(b)) {
      for (const entry of b) {
        if (entry && typeof entry === 'object' && entry.id != null) {
          baseObjects[entry.id] = foldKvEntry(entry);
        }
      }
    } else {
      for (const id of Object.keys(b)) {
        baseObjects[id] = foldKvEntry(b[id]);
      }
    }
  }
  const objects = { ...baseObjects };
  for (const id of rawIds) {
    const baseFields = objects[id] && typeof objects[id] === 'object' ? objects[id] : {};
    const rawFields = foldKvEntry(raw[id]);
    if (rawFields) objects[id] = { ...baseFields, ...rawFields };
  }
  content.objects = objects;
  return content;
}

/**
 * Get full board content: { documents: { docId: text }, objects: { oid: { type,
 * position, documentId, parentId, ... } }, ... } plus the other Yjs stores.
 *
 * The `objects` section reflects RAW Y truth (see collectRawObjects): the
 * model dump (yDoc.toJSON()) is the base and every object's fields are
 * overridden with the raw Y values, so freshly MCP-created/patched objects
 * report the parentId (and every other field) the server holds after sync —
 * matching what reload-based probes read. Non-object stores pass through
 * EXACTLY as the model dump rendered them.
 *
 * getBoardSummary / searchBoardText build on this, so they inherit the fix.
 * The boardCache stores the CORRECTED content; TTL/invalidation unchanged.
 */
export async function getBoardContent(boardId) {
  const cached = getCachedBoard(boardId);
  if (cached) return { meta: cached.meta, content: cached.content };

  const session = await getBoardSession(boardId);
  try {
    const meta = await gapiInPage(session, `/gapi/channel/${boardId}`).catch(() => null);
    const dump = await session.evaluate(
      `(() => {
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const base = yDoc.toJSON();
          ${RAW_OBJECTS_HELPERS}
          return { base, ...collectRawObjects(base) };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (dump?.__error) throw new Error(dump.__error + (dump.stack ? '\n' + dump.stack : ''));
    const content = mergeRawObjects(dump.base, dump.objects);
    const result = { meta, content };
    boardCache.set(boardId, meta, content);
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
 *
 * When no explicit parentId is passed, the sticker is auto-parented to the
 * smallest frame containing its center (computed in the same evaluate from
 * the current board state); an explicit parentId always wins.
 */
export async function addSticker(boardId, { text, x, y, width = 192, height = 192, color = 'yellow', parentId = null }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object (backendService.add() creates an empty document)
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          // Auto-parent: smallest frame containing the object center. The
          // explicit literal is kept inline (parentId: <json> || autoParentId)
          // so an explicit parentId wins and stays greppable in the eval.
          const explicitParentId = ${JSON.stringify(parentId || null)};
          let autoParentId = explicitParentId;
          if (explicitParentId == null) {
            const cx = ${Number(x) + (width || 192) / 2};
            const cy = ${Number(y) + (height || 192) / 2};
            autoParentId = pickContainingFrameId(collectFrames(objs), cx, cy);
          }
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
            parentId: ${JSON.stringify(parentId || null)} || autoParentId,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null };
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
 * Nominal sizes used for batch rect computation (arrow anchoring) and by the
 * geometric auto-parent rule (itemRect). Types with no predictable size
 * (simple-text) are absent — they fall back to the generic 192x192 box.
 */
const DEFAULT_SIZE = {
  shape: { width: 240, height: 48 },
  sticker: { width: 192, height: 192 },
  frame: { width: 800, height: 600 },
  stamp: { width: 60, height: 60 },
};

/**
 * Nominal rect for an addObjects item, used by the geometric auto-parent
 * rule (center containment). Mirrors the arrow-anchoring DEFAULT_SIZE map:
 * type defaults where the item omits width/height, and a 192x192 fallback
 * for types with no predictable size (simple-text). Returns null when x/y
 * are not finite numbers.
 *
 * @param {object} it — addObjects item
 * @returns {{ x, y, width, height } | null}
 */
function itemRect(it) {
  const def = DEFAULT_SIZE[it.type];
  const width = it.width != null ? Number(it.width) : def ? def.width : undefined;
  const height = it.height != null ? Number(it.height) : def ? def.height : undefined;
  const x = Number(it.x);
  const y = Number(it.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, width: width || 192, height: height || 192 };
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
 * Geometric auto-parenting: items WITHOUT an explicit parentId attach to the
 * smallest frame containing their center — candidates are the board's frames
 * plus frames from earlier items of the same batch (an item created before a
 * frame in the batch is never parented to it). Frames themselves are never
 * auto-parented. Arrows attach only when both endpoints land in the same
 * frame (see addArrow). The response items echo the effective `parentId`.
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

    // Geometric auto-parenting descriptors, computed per item in Node:
    //   - explicit parentId (string; {ref} already resolved above) always
    //     wins — kind 'none';
    //   - frame items are NEVER auto-parented (they stay root) but register
    //     themselves as candidates for LATER items — kind 'frame-self';
    //   - other items carry a nominal rect (itemRect) and use the
    //     smallest-containing-frame-by-center rule — kind 'center';
    //   - arrows use the both-ends-same-frame rule — kind 'arrow'.
    // The actual frame lookups happen IN the creation evaluate (one
    // round-trip): frames come from the live board state plus frames from
    // earlier batch items; external arrow-endpoint owners are read from the
    // board in the same eval.
    const built = items.map((it, i) => {
      const explicit = typeof it.parentId === 'string' && it.parentId !== '' ? it.parentId : null;
      const { fields, text } = buildObjectFields(it, 0, explicit); // zIndex placeholder
      let auto;
      if (it.type === 'frame') {
        auto = { kind: 'frame-self', rect: itemRect(it) };
      } else if (it.type === 'arrow') {
        auto = explicit != null ? { kind: 'none' } : { kind: 'arrow' };
      } else {
        auto = explicit != null ? { kind: 'none' } : { kind: 'center', rect: itemRect(it) };
      }
      return { index: i, id: it.id, fields, text, auto };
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
    //
    // Geometric auto-parenting also runs HERE (one round-trip): items whose
    // auto descriptor is 'center' attach to the smallest frame containing
    // their center among board frames + frames from earlier batch items;
    // 'arrow' items use the both-ends rule; frames themselves never attach.
    const created = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        try {
          const objs = getObjectsAccessor();
          const crypto = window.crypto || crypto;
          const baseZ = objs.maxZ() + 1;
          const out = [];
          const built = ${JSON.stringify(built)};
          const now = Date.now();

          // -- geometric auto-parenting (no explicit parentId) --
          const frameOf = (o) =>
            o && o.parentId != null ? o.parentId : o && o.type === 'frame' ? o.id : null;
          const extIds = new Set(${JSON.stringify(externalIds)});
          const extOwners = {};
          if (extIds.size) {
            for (const { id, state } of objs.list()) {
              if (!extIds.has(id)) continue;
              const s = state || {};
              extOwners[id] = { parentId: s.parentId != null ? s.parentId : null, type: s.type || null };
            }
          }
          // Pass 1 (in order): frames + center-rule items. A frame created
          // earlier in the batch becomes a candidate for LATER items only.
          const frames = collectFrames(objs);
          const batchFrames = [];
          const itemFrameOf = {};
          for (const b of built) {
            const kind = b.auto ? b.auto.kind : 'none';
            if (kind === 'frame-self') {
              itemFrameOf[b.id] = b.fields.parentId || b.id;
              if (b.auto.rect) batchFrames.push({ id: b.id, ...b.auto.rect, zIndex: b.index });
            } else if (kind === 'center') {
              let p = b.fields.parentId || null;
              if (!p && b.auto.rect) {
                p = pickContainingFrameId(
                  frames.concat(batchFrames),
                  b.auto.rect.x + b.auto.rect.width / 2,
                  b.auto.rect.y + b.auto.rect.height / 2
                );
              }
              b.fields.parentId = p;
              itemFrameOf[b.id] = p;
            } else if (kind === 'arrow') {
              itemFrameOf[b.id] = null;
            } else {
              itemFrameOf[b.id] = b.fields.parentId || null;
            }
          }
          // Pass 2: arrows — both endpoints must land in the same frame.
          for (const b of built) {
            if (!b.auto || b.auto.kind !== 'arrow') continue;
            let p = b.fields.parentId || null;
            if (!p) {
              const ownerFrame = (id) =>
                id != null && Object.prototype.hasOwnProperty.call(itemFrameOf, id)
                  ? itemFrameOf[id]
                  : frameOf(extOwners[id]);
              const sf = b.fields.start && b.fields.start.objectId != null ? ownerFrame(b.fields.start.objectId) : null;
              const ef = b.fields.end && b.fields.end.objectId != null ? ownerFrame(b.fields.end.objectId) : null;
              if (sf != null && sf === ef) p = sf;
            }
            b.fields.parentId = p;
          }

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
            out.push({ index: b.index, id, docId, text: b.text != null ? b.text : null, parentId: fields.parentId || null });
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
 *
 * When no explicit parentId is passed, the shape is auto-parented to the
 * smallest frame containing its center (see addSticker).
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
        ${FRAME_PICK_HELPERS}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const explicitParentId = ${JSON.stringify(parentId || null)};
          let autoParentId = explicitParentId;
          if (explicitParentId == null) {
            const cx = ${Number(x) + (width || 192) / 2};
            const cy = ${Number(y) + (height || 192) / 2};
            autoParentId = pickContainingFrameId(collectFrames(objs), cx, cy);
          }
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
            parentId: ${JSON.stringify(parentId || null)} || autoParentId,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null };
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
 *
 * When no explicit parentId is passed, the label is auto-parented to the
 * smallest frame containing its center. simple-text has no predictable
 * width/height, so a nominal 192x192 box is used for the center.
 */
export async function addSimpleText(boardId, { text, x, y, parentId = null }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const explicitParentId = ${JSON.stringify(parentId || null)};
          let autoParentId = explicitParentId;
          if (explicitParentId == null) {
            // nominal 192x192 box (auto-sized content, matches the generic fallback)
            const cx = ${Number(x) + 192 / 2};
            const cy = ${Number(y) + 192 / 2};
            autoParentId = pickContainingFrameId(collectFrames(objs), cx, cy);
          }
          const fields = {
            type: 'simple-text',
            position: { x: ${Number(x)}, y: ${Number(y)} },
            documentId: newDocId,
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)} || autoParentId,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null };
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
 *
 * Auto-parenting (no explicit parentId): the arrow attaches to a frame only
 * when BOTH endpoints resolve to objects that belong to the same frame
 * (frameOf(o) = o.parentId, or the object itself when it is a frame).
 * Cross-frame and free-point arrows stay top-level. An explicit parentId
 * always wins.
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
    const anchorIds = [start?.objectId, end?.objectId];
    const rectMap = await fetchRectMap(session, anchorIds);
    const { start: resolvedStart, end: resolvedEnd, warnings } = resolveArrow(start, end, rectMap);
    // Arrow auto-parent: frameOf() of both endpoint owners must match. Owner
    // info (parentId/type) rides in the SAME geometry read as the anchors.
    const ownerOf = (id) => (id != null && rectMap.has(id) ? rectMap.get(id) : null);
    const autoParentId = arrowAutoParentId(
      ownerOf(start?.objectId),
      ownerOf(end?.objectId)
    );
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
            parentId: ${JSON.stringify(parentId || autoParentId)},
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, parentId: ${JSON.stringify(parentId || autoParentId)} };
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
 * Geometric re-parenting (non-frame, non-arrow targets): the object attaches
 * to the smallest frame containing its NEW center, and detaches (parentId
 * set to null) when its new center leaves the bounds of its current parent
 * frame. Moving within the same parent changes nothing. Frames skip this
 * logic entirely (their children move with them); arrows are never
 * re-parented by a move.
 *
 * Persistence goes through the schema-aware direct-Y path (PATCH_HELPER):
 * the position patch and the (optional) parentId patch are written by ONE
 * transact with origin 'WITHOUT_HISTORY' (backendService.update() would
 * silently drop the fields). Before the browser context is released, the
 * write waits for the server ack (5s cap, fallback flush — never hangs),
 * because a direct-Y write that hasn't been acked is dropped when the page
 * goes away.
 *
 * The response includes `reparented: { from, to }` — present ONLY when the
 * re-parenting decision changed the parentId.
 */
export async function moveObject(boardId, objectId, { x, y }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: look up the target (with its current parentId/size) and, for
    // frames, its direct children; also collect all frames for the
    // re-parenting decision.
    const target = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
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
          const frames = collectFrames(objs).filter((f) => f.id !== targetId);
          const st = self ? self.state || {} : {};
          return {
            ok: true,
            type: self ? st.type || null : null,
            position: self ? st.position || null : null,
            parentId: st.parentId != null ? st.parentId : null,
            width: Number.isFinite(st.width) ? st.width : null,
            height: Number.isFinite(st.height) ? st.height : null,
            children: children.map((o) => ({ id: o.id, position: o.state.position || null })),
            frames,
          };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (target?.__error) throw new Error(target.__error + (target.stack ? '\n' + target.stack : ''));

    // Step 2: compute the write set — the object itself plus, for a frame,
    // every direct child shifted by the frame's delta. Non-frame, non-arrow
    // targets also get a re-parenting decision against the new center.
    const updates = [{ id: objectId, position: { x: Number(x), y: Number(y) } }];
    let reparented = null;
    if (target && target.type && target.type !== 'frame' && target.type !== 'arrow') {
      const w = target.width || 192;
      const h = target.height || 192;
      const cx = Number(x) + w / 2;
      const cy = Number(y) + h / 2;
      const cur = target.parentId != null ? target.parentId : null;
      const G = pickContainingFrameId(target.frames || [], cx, cy);
      if (G != null && G !== cur) {
        // Attach (or re-attach) to the smallest frame containing the new center.
        reparented = { from: cur, to: G };
        updates[0].parentId = G;
      } else if (G == null && cur != null) {
        // No frame contains the new center: detach when the center left the
        // current parent's bounds (still inside the parent → no-op).
        const P = (target.frames || []).find((f) => f.id === cur);
        if (P && !frameContains(P, cx, cy)) {
          reparented = { from: cur, to: null };
          updates[0].parentId = null;
        }
      }
    }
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
    // board schemas. See PATCH_HELPER for the schema-aware paths. The
    // (optional) parentId patch rides in the SAME transact as the position.
    const result = await session.evaluate(
      `(() => {
        ${PATCH_HELPER}
        try {
          const updates = ${JSON.stringify(updates)};
          const patches = updates.map((u) => {
            const patch = { position: u.position };
            if (Object.prototype.hasOwnProperty.call(u, 'parentId')) patch.parentId = u.parentId;
            return { id: u.id, patch };
          });
          const r = applyDirectPatches(patches);
          if (r.missing.includes(${JSON.stringify(objectId)})) {
            return { __error: 'object not found: ' + ${JSON.stringify(objectId)} };
          }
          const out = {
            ok: true,
            id: ${JSON.stringify(objectId)},
            position: { x: ${Number(x)}, y: ${Number(y)} },
            movedChildren: ${updates.length - 1},
            schema: r.schema,
            appliedCount: r.applied.length,
          };
          const rp = ${JSON.stringify(reparented)};
          if (rp) out.reparented = rp;
          return out;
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
 *
 * When no explicit parentId is passed, the stamp is auto-parented to the
 * smallest frame containing its center (see addSticker).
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
        ${FRAME_PICK_HELPERS}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const explicitParentId = ${JSON.stringify(parentId || null)};
          let autoParentId = explicitParentId;
          if (explicitParentId == null) {
            const cx = ${Number(x) + (width || 192) / 2};
            const cy = ${Number(y) + (height || 192) / 2};
            autoParentId = pickContainingFrameId(collectFrames(objs), cx, cy);
          }
          const fields = {
            type: 'stamp',
            data: { type: ${JSON.stringify(stampType)}, text: ${JSON.stringify(text)} },
            width: ${Number(width)},
            height: ${Number(height)},
            position: { x: ${Number(x)}, y: ${Number(y)} },
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)} || autoParentId,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, parentId: autoParentId || null };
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
