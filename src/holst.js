// Holst-specific helpers: open Chromium session, run /gapi/* with bearer, dump yDoc, etc.

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

import { browserManager, checkSessionAlive } from './cdp.js';
import { getHolstConfig } from './config.js';
import { getPolicy } from './policy.js';
import {
  createBoardCache,
  createGapiCache,
  buildBoardSummary,
  searchInBoardContent,
  resolveArrow,
} from './logic.js';

// -- board content cache ----------------------------------------------------

const boardCache = createBoardCache();

// gapi GET cache: keyed by token hash + endpoint URL, so a relogin token never
// reads another token's entries; the whole cache is also cleared on token change.

const gapiCache = createGapiCache(getHolstConfig().gapiCacheTtlMs);
let gapiLastTokenHash = null;
// Timestamp of the last successful authenticated /gapi response — lets the
// server layer report how long the session had been working when it dies.
let gapiLastAuthOkAt = 0;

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
 * In-page removal primitive shared by deleteObject and deleteObjects (injected
 * into evals via DELETE_HELPER). Must go through backendService.remove:
 * objectsService.update/remove are silent no-ops for objects created via raw
 * backendService.add (ds.getState(id) is undefined), so the app-level service
 * path cannot be used. Mirrors deleteObject's cascade cleanup: the object's
 * document is deleted from the 'documents' Y.Map alongside the object.
 * Returns { id, status: 'deleted', removedDocument } or
 * { id, status: 'alreadyGone' } when the id is absent from current object
 * storage (already deleted or cascade-removed).
 */
function removeObjectInPage(objs, yDocs, id) {
  let present = false;
  for (const { id: oid } of objs.list()) {
    if (oid === id) {
      present = true;
      break;
    }
  }
  if (!present) return { id, status: 'alreadyGone' };
  const docId = objs.getDocId(id);
  objs.remove(id);
  if (docId) yDocs.delete(docId);
  return { id, status: 'deleted', removedDocument: docId || null };
}

// Page snippet injecting the shared removal primitive (same pattern as
// FRAME_PICK_HELPERS — one implementation, used in-page).
const DELETE_HELPER = `
  const removeObjectInPage = ${removeObjectInPage.toString()};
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

/**
 * RCA doctrine (Phase 5.1): the native path (objectsService.update →
 * dataService.update) is an OPTIMIZATION — it is the only field write that
 * also updates the app model (window.ds.getState), so the canvas repaints.
 * Direct-Y is the GUARANTEE — any field that does not converge through the
 * native path within the poll window MUST be rewritten by the direct-Y
 * transact, and objects that are not alive (ds.getState(id) undefined —
 * everything created via the legacy backendService.add path, incl. addObjects
 * batches and arrows) go straight to direct-Y.
 *
 * nativeUpdateOrPatchInPage(updates, timeoutMs), updates = [{ id, patch }]:
 *   - alive && objectsService.update available → svc.update(id, patch), then
 *     poll (≤ timeoutMs, default 1500ms) until every patched key reads back
 *     from the raw yObj storage (the same dual-schema sources PATCH_HELPER
 *     writes);
 *   - everything not converged (not alive / svc threw / poll expired — for
 *     native results only the still-mismatched keys) is rewritten by
 *     applyDirectPatches in ONE WITHOUT_HISTORY transact.
 * Returns { ok, results: [{ id, native, converged, keys?, fields?, schema?,
 * missing?, error? }] }; `ok` is false when an id is absent from raw storage
 * entirely (neither alive nor in yKeyValues/objectsMap).
 */
const NATIVE_UPDATE_HELPER = `
  async function nativeUpdateOrPatchInPage(updates, timeoutMs) {
    const ds = window.ds;
    const app = ds && ds.store && ds.store.objectBuilder &&
      typeof ds.store.objectBuilder.getApp === 'function'
      ? ds.store.objectBuilder.getApp()
      : null;
    const objectsService =
      app && app.objectsService && typeof app.objectsService.update === 'function' ? app.objectsService : null;
    const hasGetState = typeof (ds && ds.getState) === 'function';
    const aliveOf = (id) => {
      try { return hasGetState && !!ds.getState(id); } catch (e) { return false; }
    };
    const readField = (id, k) => {
      const bs = ds && ds.backendService;
      if (bs && bs.yKeyValues && typeof bs.yKeyValues.get === 'function') {
        const ent = bs.yKeyValues.get(id);
        if (ent && typeof ent.length === 'number' && typeof ent.get === 'function') {
          for (let i = ent.length - 1; i >= 0; i--) {
            let p = null;
            try { p = ent.get(i); } catch (e) { p = null; }
            if (p && p.key === k) return p.val;
          }
          return undefined;
        }
        if (ent && typeof ent.toJSON === 'function') {
          try { const o = ent.toJSON(); return o ? o[k] : undefined; } catch (e) { return undefined; }
        }
        return ent ? ent[k] : undefined;
      }
      const tb = bs && bs.yThrottleBackend;
      const om = tb && tb.backend && tb.backend.objectsMap;
      if (om && typeof om.get === 'function') {
        const ent = om.get(id);
        if (ent && typeof ent.get === 'function') {
          try { return ent.get(k); } catch (e) { return undefined; }
        }
        return ent ? ent[k] : undefined;
      }
      return undefined;
    };
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const results = [];
    for (const u of updates) {
      if (objectsService && aliveOf(u.id)) {
        try {
          objectsService.update(u.id, u.patch);
          results.push({ id: u.id, native: true, converged: false, keys: Object.keys(u.patch) });
        } catch (e) {
          results.push({ id: u.id, native: false, converged: false, error: String(e) });
        }
      } else {
        results.push({ id: u.id, native: false, converged: false });
      }
    }
    const patchesById = new Map(updates.map((u) => [u.id, u.patch]));
    const deadline = Date.now() + (typeof timeoutMs === 'number' ? timeoutMs : 1500);
    for (;;) {
      let pending = false;
      for (const r of results) {
        if (!r.native || r.converged) continue;
        const patch = patchesById.get(r.id);
        let ok = true;
        for (const k of r.keys) {
          if (!same(readField(r.id, k), patch[k])) { ok = false; break; }
        }
        if (ok) r.converged = true;
        else pending = true;
      }
      if (!pending || Date.now() >= deadline) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    const fb = [];
    for (const r of results) {
      if (r.converged) continue;
      const patch = patchesById.get(r.id);
      const missingKeys = r.native
        ? (r.keys || []).filter((k) => !same(readField(r.id, k), patch[k]))
        : Object.keys(patch);
      if (!missingKeys.length) { r.converged = true; continue; }
      const sub = {};
      for (const k of missingKeys) sub[k] = patch[k];
      fb.push({ id: r.id, patch: sub });
    }
    if (fb.length) {
      const wr = applyDirectPatches(fb);
      const appliedOf = {};
      for (const a of wr.applied) appliedOf[a.id] = a.fields;
      for (const r of results) {
        if (r.converged) continue;
        if (appliedOf[r.id]) {
          r.fields = appliedOf[r.id];
          r.schema = wr.schema;
          r.converged = true;
          r.native = false;
        } else {
          r.missing = true;
        }
      }
    }
    return { ok: results.every((r) => !r.missing), results };
  }
`;

const SVC_READBACK_HELPER = `
  function svcZIndexReadback(svc, newId) {
    let z = null;
    try {
      const st = svc && typeof svc.get === 'function' ? svc.get(newId) : null;
      if (st && typeof st === 'object' && typeof st.zIndex === 'number') z = st.zIndex;
    } catch (e) { z = null; }
    if (z == null && typeof window.ds.getState === 'function') {
      try {
        const st = window.ds.getState(newId);
        if (st && typeof st === 'object' && typeof st.zIndex === 'number') z = st.zIndex;
      } catch (e) { z = null; }
    }
    return z;
  }
`;

export function patchNeedsDirectY(patch) {
  return (
    patch != null &&
    typeof patch === 'object' &&
    Object.prototype.hasOwnProperty.call(patch, 'parentId')
  );
}

/**
 * ONE-eval native-first write: svc.update for alive objects, dual-schema
 * convergence poll, direct-Y transact fallback for anything not converged.
 * Callers follow with awaitPatchSynced (covers both the native debounce and
 * the fallback transact).
 */
export async function nativeUpdateOrPatch(session, updates, { convergeTimeoutMs = 1500 } = {}) {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new Error('nativeUpdateOrPatch: updates must be a non-empty array of { id, patch }');
  }
  const res = await session.evaluate(
    `(async () => {
      ${PATCH_HELPER}
      ${NATIVE_UPDATE_HELPER}
      try {
        return await nativeUpdateOrPatchInPage(${JSON.stringify(updates)}, ${JSON.stringify(convergeTimeoutMs)});
      } catch (e) { return { __error: String(e), stack: e.stack }; }
    })()`,
    { awaitPromise: true }
  );
  if (res?.__error) throw new Error(res.__error + (res.stack ? '\n' + res.stack : ''));
  const native = res.results.length > 0 && res.results.every((r) => r.native && r.converged);
  const converged = res.results.every((r) => r.converged);
  const missing = res.results.find((r) => r.missing);
  return { ...res, native, converged, missingId: missing ? missing.id : null };
}

async function directPatchSingle(session, objectId, patch) {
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
}

async function ensureNativeZIndex(session, result) {
  if (!result || !result.native || Number.isFinite(result.zIndex)) return result;
  const deadline = Date.now() + 1000;
  for (;;) {
    await new Promise((r) => setTimeout(r, 50));
    const z = await session
      .evaluate(
        `(() => {
          ${SVC_READBACK_HELPER}
          try {
            const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
            return svcZIndexReadback(svc, ${JSON.stringify(result.id)});
          } catch (e) { return null; }
        })()`
      )
      .catch(() => null);
    if (Number.isFinite(z)) {
      result.zIndex = z;
      return result;
    }
    if (Date.now() >= deadline) return result;
  }
}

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
 * Validate `runs` — styled text fragments for the text tools. Array 1..50;
 * each item an object with a non-empty `text` string (≤ 2000 chars total
 * across runs); optional `color` must match #RRGGBB; optional boolean marks
 * bold/italic/underline/strikethrough. Exported for unit tests.
 */
export function validateRuns(runs) {
  if (!Array.isArray(runs)) {
    throw new Error(`runs must be an array, got ${typeof runs}`);
  }
  if (runs.length < 1 || runs.length > 50) {
    throw new Error(`runs must contain between 1 and 50 items, got ${runs.length}`);
  }
  let total = 0;
  for (const run of runs) {
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      throw new Error('each run must be an object with a text field');
    }
    if (typeof run.text !== 'string' || run.text.length === 0) {
      throw new Error('run text must be a non-empty string');
    }
    total += run.text.length;
    if (run.color != null && !/^#[0-9a-fA-F]{6}$/.test(run.color)) {
      throw new Error('run color must be #RRGGBB');
    }
    for (const mark of ['bold', 'italic', 'underline', 'strikethrough']) {
      if (run[mark] != null && typeof run[mark] !== 'boolean') {
        throw new Error(`run ${mark} must be a boolean`);
      }
    }
  }
  if (total > 2000) {
    throw new Error(`total text across runs is limited to 2000 characters, got ${total}`);
  }
  return runs;
}

/**
 * Map runs to Slate leaf nodes 1:1 (no adjacent-run merging): boolean marks
 * become `true`, color becomes INTEGER 0xRRGGBB — the app's Slate leaves
 * store integers, not strings. Exported for unit tests.
 */
export function runsToSlateNodes(runs) {
  return runs.map((run) => {
    const node = { text: run.text };
    if (run.bold) node.bold = true;
    if (run.italic) node.italic = true;
    if (run.underline) node.underline = true;
    if (run.strikethrough) node.strikethrough = true;
    if (run.color) node.color = parseInt(run.color.slice(1), 16);
    return node;
  });
}

/**
 * Shared text/runs guard for the text tools: the two input forms are
 * mutually exclusive and runs are validated.
 */
function splitTextAndRuns(text, runs) {
  const hasText = text != null && text !== '';
  if (runs != null && hasText) {
    throw new Error('provide either text or runs, not both');
  }
  if (runs != null) {
    validateRuns(runs);
    return { text: null, runs };
  }
  return { text: hasText ? text : null, runs: null };
}

/**
 * Write Slate leaf nodes into a document by docId via
 * singleDocumentStore.createFromJSON(docId, { children: <JSON string> }).
 * RCA: createFromString() is the HTML path and drops leaf colors — only the
 * direct-Slate path preserves styled leaves (bold / integer 0xRRGGBB color).
 * RCA (live probe 2026-10-28): the store's isValidJsonState guard SILENTLY
 * drops flat leaf arrays — the children JSON must be the app-shaped value
 * (wrapper → paragraph → leaves), then the leaves themselves carry the marks.
 * createFromJSON works on a freshly created object's documentId WITHOUT the
 * documents-map entry existing. It INSERTS, so replace mirrors
 * setDocumentText: delete the document entry first, then write.
 */
async function setDocumentRuns(session, docId, nodes, { replace = false } = {}) {
  if (replace) {
    await session.evaluate(
      `(() => {
        const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
        yDocs.delete(${JSON.stringify(docId)});
      })()`
    );
    await new Promise((r) => setTimeout(r, 200));
  }
  const value = [
    {
      type: 'wrapper',
      key: randomUUID(),
      children: [{ type: 'paragraph', key: randomUUID(), children: nodes }],
    },
  ];
  const result = await session.evaluate(
    `(() => {
      try {
        const sds = window.ds.store.objectBuilder.singleDocumentStore;
        sds.createFromJSON(${JSON.stringify(docId)}, { children: ${JSON.stringify(JSON.stringify(value))} });
        return { ok: true };
      } catch (e) { return { __error: String(e), stack: e.stack }; }
    })()`
  );
  if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));
  return result;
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
 * RCA (2026-11-27, silent text-loss class): the old implementation polled up
 * to 5s for the document entry to be created by backendService.add(). On
 * current app builds that async creation NEVER fires for page-invented
 * documentIds (probe: every poll burned the full 5s), and on boards where the
 * entries DO materialize the poll can succeed while the entry is still
 * mid-initialization — createFromString() then appends into a document the
 * initializer subsequently resets, and the text is silently lost. The write
 * is now deterministic: delete any existing entry first (so createFromString
 * always INSERTS fresh — it creates the entry itself when absent, verified by
 * probe), then write + read the content back in one eval. `replace` keeps its
 * meaning for updateText and only forces the delete+settle even when the
 * probe says the entry is absent.
 *
 * @returns {{ ok: true, verified: boolean, hadEntry: boolean }} — verified is
 *   false when the read-back could not confirm the written text; callers that
 *   care (addObjects) surface a warning instead of failing silently.
 */
async function setDocumentText(session, docId, text, { replace = false } = {}) {
  // Step 1: probe + delete any existing entry. Yjs map delete on a missing
  // key is a no-op, so this is safe for fresh docIds too.
  const probe = await session.evaluate(
    `(() => {
      const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
      const had = yDocs.has(${JSON.stringify(docId)});
      if (had) yDocs.delete(${JSON.stringify(docId)});
      return { had };
    })()`
  );
  const hadEntry = probe?.had === true;
  if (hadEntry) {
    // Give the app's observers a beat to react to the deletion before the
    // entry is re-created (same settle the replace path always used).
    await new Promise((r) => setTimeout(r, 200));
  } else if (replace) {
    await new Promise((r) => setTimeout(r, 200));
  }

  // Step 2: write + read back in the SAME eval — atomic from the app's POV,
  // no window where an empty entry is visible to the initializer.
  const result = await session.evaluate(
    `(() => {
      try {
        const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
        const sds = window.ds.store.objectBuilder.singleDocumentStore;
        sds.createFromString(${JSON.stringify(docId)}, ${JSON.stringify(text)});
        let content = null;
        const v = yDocs.get(${JSON.stringify(docId)});
        if (v) {
          try { content = JSON.stringify(v.toJSON()); } catch (e) {
            try { content = String(v); } catch (e2) { content = null; }
          }
        }
        return { ok: true, has: yDocs.has(${JSON.stringify(docId)}), content };
      } catch (e) { return { __error: String(e), stack: e.stack }; }
    })()`
  );
  if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));
  const expected = JSON.stringify(text);
  const verified =
    result.has === true &&
    typeof result.content === 'string' &&
    (result.content === expected || result.content.includes(text));
  return { ok: true, verified, hadEntry };
}

/**
 * Read back document contents for a set of docIds in ONE eval.
 * @returns {Object<string, { has: boolean, content: string|null }>}
 */
async function readDocContents(session, docIds) {
  const result = await session.evaluate(
    `(() => {
      const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
      const out = {};
      for (const docId of ${JSON.stringify(docIds)}) {
        let content = null;
        const v = yDocs.get(docId);
        if (v) {
          try { content = JSON.stringify(v.toJSON()); } catch (e) {
            try { content = String(v); } catch (e2) { content = null; }
          }
        }
        out[docId] = { has: yDocs.has(docId), content };
      }
      return out;
    })()`
  );
  return result && typeof result === 'object' ? result : {};
}

/**
 * Durability predicate for a batch text target: the entry must exist and (for
 * non-empty text) its read-back content must contain the expected text. Empty
 * docs (needsEmptyDoc) only require the entry to exist.
 */
function docContentOk(t, r) {
  if (!r || r.has !== true) return false;
  if (t.text === '') return true;
  const expected = JSON.stringify(t.text);
  return typeof r.content === 'string' && (r.content === expected || r.content.includes(t.text));
}

/**
 * Batch durability pass for addObjects text writes: read back every doc in
 * ONE eval, re-write (delete-first) the ones that lost their content, then
 * re-check. Never throws on mismatch — the caller decides how to report.
 *
 * @param {Array<{index: number, docId: string, text: string}>} targets
 * @returns {Promise<Array<{index: number, docId: string, text: string}>>}
 *   targets that STILL fail the check after the heal
 */
async function verifyAndHealDocs(session, targets) {
  if (!targets.length) return [];
  const read1 = await readDocContents(session, targets.map((t) => t.docId));
  const bad = targets.filter((t) => !docContentOk(t, read1[t.docId]));
  if (!bad.length) return [];
  for (const t of bad) await setDocumentText(session, t.docId, t.text);
  const read2 = await readDocContents(session, bad.map((t) => t.docId));
  return bad.filter((t) => !docContentOk(t, read2[t.docId]));
}

/**
 * Typed auth failure: the session exists locally but the server rejected it
 * (HTTP 401, or the "not authenticated" localStorage guard). The server layer
 * retries exactly once: invalidate the browser context, clear the gapi cache,
 * and re-enter the launch flow whose real probe re-opens the login window.
 */
export class HolstAuthError extends Error {
  constructor(message, { status, body } = {}) {
    super(message);
    this.name = 'HolstAuthError';
    this.status = status;
    this.body = body;
  }
}

export function isAuthError(e) {
  return e instanceof HolstAuthError;
}

const NOT_AUTHENTICATED_RE = /not authenticated|no token in localStorage/;

function clipBody(body) {
  return typeof body === 'string' ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300);
}

/**
 * Eval inside the page: extract auth token from localStorage and run an authenticated fetch
 * against an /gapi/* endpoint. Returns parsed JSON or text.
 */
export async function gapiInPage(session, url) {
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
  if (v && v.__error) {
    if (NOT_AUTHENTICATED_RE.test(v.__error)) throw new HolstAuthError(v.__error);
    throw new Error(v.__error);
  }
  if (v && v.__status === 401) {
    throw new HolstAuthError(`Holst API 401: ${clipBody(v.__body)}`, { status: 401, body: v.__body });
  }
  if (v && v.__status >= 400) {
    throw new Error(`Holst API ${v.__status}: ${typeof v.__body === 'string' ? v.__body.slice(0, 200) : JSON.stringify(v.__body).slice(0, 300)}`);
  }
  gapiLastAuthOkAt = Date.now();
  return v?.__body;
}

async function gapiTokenHashInPage(session) {  const v = await session.evaluate(
    `(() => {
      try {
        const auth = JSON.parse(localStorage.getItem('social-auth-store') || '{}');
        const token = auth.token;
        if (!token) return { __error: "Holst is not authenticated: no token in localStorage['social-auth-store'].token" };
        let h = 5381;
        for (let i = 0; i < token.length; i++) h = ((h << 5) + h + token.charCodeAt(i)) | 0;
        return { __hash: token.length + ':' + (h >>> 0).toString(36) };
      } catch (e) {
        return { __error: 'invalid JSON in localStorage[social-auth-store]' };
      }
    })()`
  );
  if (v && v.__error) {
    if (NOT_AUTHENTICATED_RE.test(v.__error)) throw new HolstAuthError(v.__error);
    throw new Error(v.__error);
  }
  return v.__hash;
}

/** ms timestamp of the last successful authenticated /gapi response (0 = never). */
export function getLastAuthOkAt() {
  return gapiLastAuthOkAt;
}

/** Clear the gapi GET cache and the remembered token hash (after a relogin). */
export function resetGapiCache() {
  gapiCache.clear();
  gapiLastTokenHash = null;
}

async function cachedGapiGet(session, url) {
  const tokenHash = await gapiTokenHashInPage(session);
  if (tokenHash !== gapiLastTokenHash) {
    gapiCache.clear();
    gapiLastTokenHash = tokenHash;
  }
  const hit = gapiCache.get(url, tokenHash);
  if (hit !== null) return hit;
  const body = await gapiInPage(session, url);
  gapiCache.set(url, tokenHash, body);
  return body;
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
    const me = await cachedGapiGet(session, '/gapi/current_user');
    const workspaces = me?.workspaces || [];
    const recent = await cachedGapiGet(session, '/gapi/recent/channels').catch(() => []);
    const trees = [];
    for (const ws of workspaces) {
      try {
        const tree = await cachedGapiGet(session, `/gapi/workspace/${ws.id}/tree`);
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

// -- token-economy shaping (Phase 2) ------------------------------------------
//
// Pure Node-side transformers over the MERGED dump structure (the `content`
// object getBoardContent returns). The composition applied by getBoardContent:
//   stripAuditStores → dropOrphanDocuments → (toPositionsOnly | filterObjectsByBbox)
// (filterObjectsByBbox re-drops orphan documents itself, so a bbox filter over
// a positionsOnly shape stays consistent).

const AUDIT_STORE_KEY = 'delete-events-metaStore';

// -- coordinate bounds (v0.16.0 hardening) ------------------------------------
//
// ONE essential note: every board-space coordinate accepted by write tools is
// bounded to ±10000000 INCLUSIVE (and relativePoint to [0..1]) by these pure
// validators, applied Node-side BEFORE any page eval / session work so a
// rejected call can never produce partial writes. Mirrors upstream #62/#68/#69.

export function assertCoord(n, name) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < -10000000 || n > 10000000) {
    throw new Error(`${name} must be a finite number within ±10000000, got ${String(n)}`);
  }
  return n;
}

export function assertRelativePoint(p, name) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    throw new Error(`${name} must be an object { x, y }, got ${JSON.stringify(p)}`);
  }
  for (const k of ['x', 'y']) {
    const v = p[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
      throw new Error(`${name}.${k} must be a finite number within [0..1], got ${String(v)}`);
    }
  }
  return p;
}

export function assertMidwayControl(item, index, kind) {
  const at = `${kind}MidwayControls[${index}]`;
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    throw new Error(`${at} must be an object`);
  }
  if (kind === 'midway') {
    assertCoord(item.x, `${at}.x`);
    assertCoord(item.y, `${at}.y`);
    return item;
  }
  if (kind === 'elbow') {
    const hasX = item.x != null;
    const hasY = item.y != null;
    if (hasX === hasY) {
      throw new Error(`${at} must have exactly one of x or y`);
    }
    const v = assertCoord(Number(hasX ? item.x : item.y), `${at}.${hasX ? 'x' : 'y'}`);
    return hasX ? { x: v, y: null } : { x: null, y: v };
  }
  throw new Error(`assertMidwayControl: kind must be "midway" or "elbow", got ${JSON.stringify(kind)}`);
}

function assertArrowEndpoint(ep, name) {
  if (ep == null || typeof ep !== 'object') return;
  if (ep.objectId != null) {
    if (ep.relativePoint != null) assertRelativePoint(ep.relativePoint, `${name}.relativePoint`);
    return;
  }
  if (ep.point && typeof ep.point === 'object') {
    if (ep.point.x != null) assertCoord(Number(ep.point.x), `${name}.point.x`);
    if (ep.point.y != null) assertCoord(Number(ep.point.y), `${name}.point.y`);
    if (ep.relativePoint != null) assertRelativePoint(ep.relativePoint, `${name}.relativePoint`);
    return;
  }
  if (ep.x != null) assertCoord(Number(ep.x), `${name}.x`);
  if (ep.y != null) assertCoord(Number(ep.y), `${name}.y`);
}

export function validateBbox(bbox) {
  if (!bbox || typeof bbox !== 'object' || Array.isArray(bbox)) {
    throw new Error('bbox must be an object { x1, y1, x2, y2 }');
  }
  for (const k of ['x1', 'y1', 'x2', 'y2']) {
    if (!Number.isFinite(bbox[k])) {
      throw new Error(`bbox.${k} must be a finite number, got ${JSON.stringify(bbox[k])}`);
    }
  }
  for (const k of ['x1', 'y1', 'x2', 'y2']) assertCoord(bbox[k], `bbox.${k}`);
  if (bbox.x2 <= bbox.x1) throw new Error(`bbox.x2 must be > bbox.x1, got x1=${bbox.x1} x2=${bbox.x2}`);
  if (bbox.y2 <= bbox.y1) throw new Error(`bbox.y2 must be > bbox.y1, got y1=${bbox.y1} y2=${bbox.y2}`);
  return bbox;
}

export function stripAuditStores(dump, { includeDeleteEvents = false } = {}) {
  if (includeDeleteEvents || !dump || typeof dump !== 'object') return dump;
  if (!Object.prototype.hasOwnProperty.call(dump, AUDIT_STORE_KEY)) return dump;
  const out = { ...dump };
  delete out[AUDIT_STORE_KEY];
  return out;
}

export function dropOrphanDocuments(dump) {
  if (!dump || typeof dump !== 'object') return dump;
  const documents = dump.documents;
  if (!documents || typeof documents !== 'object') return dump;
  const referenced = new Set();
  const objects = dump.objects;
  if (objects && typeof objects === 'object') {
    for (const id of Object.keys(objects)) {
      const o = objects[id];
      if (o && typeof o === 'object' && typeof o.documentId === 'string' && o.documentId) {
        referenced.add(o.documentId);
      }
    }
  }
  const kept = {};
  let changed = false;
  for (const docId of Object.keys(documents)) {
    if (referenced.has(docId)) kept[docId] = documents[docId];
    else changed = true;
  }
  if (!changed) return dump;
  return { ...dump, documents: kept };
}

function arrowEndpointBounds(o) {
  const sp = o.start && typeof o.start === 'object' ? o.start.point : null;
  const ep = o.end && typeof o.end === 'object' ? o.end.point : null;
  if (
    sp && ep &&
    Number.isFinite(sp.x) && Number.isFinite(sp.y) &&
    Number.isFinite(ep.x) && Number.isFinite(ep.y)
  ) {
    return {
      x1: Math.min(sp.x, ep.x),
      y1: Math.min(sp.y, ep.y),
      x2: Math.max(sp.x, ep.x),
      y2: Math.max(sp.y, ep.y),
    };
  }
  return null;
}

// Arrow representation decision (positionsOnly): an arrow's real geometry
// lives in start.point/end.point (position is the {0,0} trap), so the shape
// carries the endpoint bounding box — position {x: minX, y: minY} and
// width/height = max-min — keeping every object locatable by plain rect math.
export function toPositionsOnly(dump) {
  if (!dump || typeof dump !== 'object') return dump;
  const objects = dump.objects && typeof dump.objects === 'object' ? dump.objects : {};
  const out = {};
  for (const id of Object.keys(objects)) {
    const o = objects[id];
    if (!o || typeof o !== 'object') continue;
    const shaped = { id, type: o.type };
    const bb = o.type === 'arrow' ? arrowEndpointBounds(o) : null;
    if (bb) {
      shaped.position = { x: bb.x1, y: bb.y1 };
      shaped.width = bb.x2 - bb.x1;
      shaped.height = bb.y2 - bb.y1;
    } else {
      shaped.position = o.position;
      if (o.width !== undefined) shaped.width = o.width;
      if (o.height !== undefined) shaped.height = o.height;
    }
    if (o.parentId !== undefined) shaped.parentId = o.parentId;
    if (o.zIndex !== undefined) shaped.zIndex = o.zIndex;
    out[id] = shaped;
  }
  return { ...dump, objects: out, documents: {} };
}

export function filterObjectsByBbox(dump, bbox) {
  validateBbox(bbox);
  if (!dump || typeof dump !== 'object') return dump;
  const objects = dump.objects && typeof dump.objects === 'object' ? dump.objects : {};
  const out = {};
  for (const id of Object.keys(objects)) {
    const o = objects[id];
    if (o && typeof o === 'object' && bboxIntersects(o, bbox)) out[id] = o;
  }
  return dropOrphanDocuments({ ...dump, objects: out });
}

function bboxIntersects(o, bbox) {
  if (o.type === 'arrow') {
    const sp = o.start && typeof o.start === 'object' ? o.start.point : null;
    const ep = o.end && typeof o.end === 'object' ? o.end.point : null;
    if (
      sp && ep &&
      Number.isFinite(sp.x) && Number.isFinite(sp.y) &&
      Number.isFinite(ep.x) && Number.isFinite(ep.y)
    ) {
      return (
        (sp.x >= bbox.x1 && sp.x <= bbox.x2 && sp.y >= bbox.y1 && sp.y <= bbox.y2) ||
        (ep.x >= bbox.x1 && ep.x <= bbox.x2 && ep.y >= bbox.y1 && ep.y <= bbox.y2)
      );
    }
  }
  const p = o.position;
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return false;
  const w = Number.isFinite(o.width) ? o.width : 0;
  const h = Number.isFinite(o.height) ? o.height : 0;
  return p.x <= bbox.x2 && p.x + w >= bbox.x1 && p.y <= bbox.y2 && p.y + h >= bbox.y1;
}

function shapeBoardContent(content, { positionsOnly, bbox, includeDeleteEvents }) {
  let out = stripAuditStores(content, { includeDeleteEvents });
  if (!includeDeleteEvents) out = dropOrphanDocuments(out);
  if (positionsOnly) out = toPositionsOnly(out);
  if (bbox) out = filterObjectsByBbox(out, bbox);
  return out;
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
 * opts (all optional):
 *   positionsOnly       — objects shaped to { id, type, position, width,
 *                         height, parentId, zIndex }; documents stripped.
 *   bbox                — { x1, y1, x2, y2 } filter; frames intersect by rect
 *                         and their children are NOT auto-included; arrows
 *                         match when either endpoint lies inside.
 *   includeDeleteEvents — keep the delete-audit store and orphan documents
 *                         (full raw dump).
 * Default (no opts): delete-events-metaStore stripped and orphan documents
 * dropped. The cache stores the RAW merged content; shaping is applied per
 * call, so every opts combination reads from the same cache entry.
 *
 * getBoardSummary / searchBoardText build on this, so they inherit the fix.
 */
export async function getBoardContent(boardId, opts = {}) {
  if (opts == null || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('opts must be an object');
  }
  if (opts.positionsOnly !== undefined && opts.positionsOnly !== null && typeof opts.positionsOnly !== 'boolean') {
    throw new Error(`opts.positionsOnly must be a boolean, got ${typeof opts.positionsOnly}`);
  }
  if (
    opts.includeDeleteEvents !== undefined &&
    opts.includeDeleteEvents !== null &&
    typeof opts.includeDeleteEvents !== 'boolean'
  ) {
    throw new Error(`opts.includeDeleteEvents must be a boolean, got ${typeof opts.includeDeleteEvents}`);
  }
  if (opts.bbox !== undefined && opts.bbox !== null) validateBbox(opts.bbox);

  const { meta, content } = await loadBoardContent(boardId);
  return {
    meta,
    content: shapeBoardContent(content, {
      positionsOnly: Boolean(opts.positionsOnly),
      bbox: opts.bbox || null,
      includeDeleteEvents: Boolean(opts.includeDeleteEvents),
    }),
  };
}

async function loadBoardContent(boardId) {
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
    boardCache.set(boardId, meta, content);
    return { meta, content };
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

export function normalizeFontFamily(s) {
  return String(s).toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function buildFontSpec({ fontSize, fontFamily, bold = false, italic = false }) {
  const style = italic ? 'italic' : 'normal';
  const weight = bold ? '700' : '400';
  return `${style} ${weight} ${fontSize}px "${fontFamily}"`;
}

export async function measureText(boardId, spec) {
  if (typeof spec?.text !== 'string' || spec.text.length === 0) {
    throw new Error('measureText: text must be a non-empty string');
  }
  const fontSize = Number(spec.fontSize);
  if (!Number.isFinite(fontSize) || fontSize < 1 || fontSize > 1000) {
    throw new Error(
      `measureText: fontSize must be a finite number in [1..1000], got ${JSON.stringify(spec.fontSize)}`
    );
  }
  if (spec.letterSpacing != null) {
    const ls = Number(spec.letterSpacing);
    if (!Number.isFinite(ls) || ls < -10 || ls > 100) {
      throw new Error(
        `measureText: letterSpacing must be a finite number in [-10..100], got ${JSON.stringify(spec.letterSpacing)}`
      );
    }
  }
  if (typeof spec.fontFamily !== 'string' || spec.fontFamily.length === 0) {
    throw new Error('measureText: fontFamily must be a non-empty string');
  }
  const params = {
    text: spec.text,
    fontSize,
    fontFamily: spec.fontFamily,
    bold: Boolean(spec.bold),
    italic: Boolean(spec.italic),
    letterSpacing: spec.letterSpacing != null ? Number(spec.letterSpacing) : null,
  };
  const session = await getBoardSession(boardId);
  try {
    const expr = `(async () => {
      const normalizeFontFamily = ${normalizeFontFamily.toString()};
      const buildFontSpec = ${buildFontSpec.toString()};
      const p = ${JSON.stringify(params)};
      try {
        const wanted = normalizeFontFamily(p.fontFamily);
        const families = [];
        const seen = new Set();
        for (const f of Array.from(document.fonts)) {
          const fam = String(f.family || '').replace(/^['"]|['"]$/g, '');
          const norm = normalizeFontFamily(fam);
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          families.push(fam);
          if (norm !== wanted) continue;
          const fontSpec = buildFontSpec({ fontSize: p.fontSize, fontFamily: fam, bold: p.bold, italic: p.italic });
          await document.fonts.load(fontSpec, p.text.slice(0, 100));
          if (document.fonts.check && !document.fonts.check(fontSpec)) {
            return { __error: 'refusing to measure in a substitute font: ' + fontSpec };
          }
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d');
          ctx.font = fontSpec;
          if (p.letterSpacing != null) {
            try {
              ctx.letterSpacing = p.letterSpacing + 'px';
            } catch (e) {
              return { __error: 'letterSpacing not supported in this renderer' };
            }
          }
          const lines = p.text.split('\\n');
          const metrics = lines.map((ln) => ctx.measureText(ln));
          const a = metrics[0].fontBoundingBoxAscent;
          const d = metrics[0].fontBoundingBoxDescent;
          if (a === undefined || d === undefined) {
            return { __error: 'fontBoundingBox metrics unavailable' };
          }
          const lineHeightPx = a + d;
          return {
            ok: true,
            fontFamily: fam,
            widthPx: Math.max(...metrics.map((m) => m.width)),
            lineHeightPx,
            heightPx: lineHeightPx * lines.length,
            lines: lines.map((ln, i) => ({ text: ln, widthPx: metrics[i].width })),
          };
        }
        const available = families.slice(0, 20).join(', ');
        return { __error: 'font not found: ' + p.fontFamily + '. Available: ' + available };
      } catch (e) {
        return { __error: String(e), stack: e.stack };
      }
    })()`;
    const res = await session.evaluate(expr, { awaitPromise: true });
    if (res && res.__error) throw new Error(res.__error);
    return res;
  } finally {
    await session.release();
  }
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
export async function addSticker(boardId, { text, runs, x, y, width = 192, height = 192, color = 'yellow', parentId = null }) {
  const tr = splitTextAndRuns(text, runs);
  assertCoord(Number(x), 'addSticker: x');
  assertCoord(Number(y), 'addSticker: y');
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object (backendService.add() creates an empty document)
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        ${SVC_READBACK_HELPER}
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
          const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
          if (svc && typeof svc.add === 'function') {
            // RCA: svc.add owns zIndex (fractional, via zIndexService) and
            // created.a (session counter) — creation fields must NOT carry
            // them or the app model sees conflicting values.
            svc.add({
              type: 'sticker',
              documentId: newDocId,
              position: { x: ${Number(x)}, y: ${Number(y)} },
              width: ${Number(width)},
              height: ${Number(height)},
              textScale: 0.7346875,
              parentId: ${JSON.stringify(parentId || null)} || autoParentId,
            }, newId);
            return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, zIndex: svcZIndexReadback(svc, newId), native: true };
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
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, native: false };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));
    await ensureNativeZIndex(session, result);

    // Step 2: Set text in a SEPARATE evaluate call — this ensures the text
    // mutation happens AFTER backendService.add() has finished creating the
    // empty document, so our mutation isn't overwritten.
    if (tr.runs) {
      await setDocumentRuns(session, result.documentId, runsToSlateNodes(tr.runs));
      await awaitPatchSynced(session);
    } else {
      await setDocumentText(session, result.documentId, tr.text);
      await flushNow(session);
    }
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

// Holst object types outside ALLOWED_OBJECT_TYPES that callers actually try to
// pass — each gets an actionable rejection message instead of the generic
// allowed-types error.
const UNSUPPORTED_OBJECT_TYPE_HINTS = new Map([
  [
    'table',
    'the live client stores table cells inside the table object (column-N/row-N keys), ' +
      'which differs from its own import path — writing tables blind is unsafe; create tables via the Holst UI',
  ],
  ['table-cell', 'table cells belong to their parent table; create the table via the Holst UI'],
  ['image', 'images are not supported by add_objects'],
  ['link', 'embedded links are not supported by add_objects'],
  ['drawing', 'drawings are not supported by add_objects'],
  ['group', 'groups are not supported by add_objects'],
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

// ---------------------------------------------------------------------------
// Holst client render contract (extracted from the app.holst.so bundle).
//
// The client validates EVERY object state with a per-type zod schema on load
// (DataService.stateIsValid → filterIncorrectCreates over
// backendService.getCurrentState()) and SILENTLY DROPS objects that fail.
// Observed schema requirements (2026-11):
//   - every object:  type:string, position:{x,y}, zIndex:number, parentId?/linkTo?
//   - shape:         documentId:string (NOT null!), width:number, height:number,
//                    fixedSize:boolean, shapeType:string, lineHeight?
//   - arrow:         start/end endpoints, arrowType:string (no fixedSize/doc needed)
// An object that fails validation still lives in the raw Yjs store (so
// get_board_content sees it), but it never reaches the render model:
// window.objects lacks it, and arrows anchored to it log
// "ArrowObject: draw: arrow ends are not valid" and are not drawn either.
// ---------------------------------------------------------------------------

/**
 * The renderer's shape-kind map (client module "HolstShapeKind") has no entry
 * for legacy/aliased names — an unknown kind falls back to a square draw, and
 * historically-documented names like "round-rect" never existed client-side.
 * Map the old MCP-documented aliases to the real client enum.
 */
const SHAPE_TYPE_ALIASES = new Map([
  ['round-rect', 'roundedRectangle'],
  ['rounded-rect', 'roundedRectangle'],
  ['rectangle', 'roundedRectangle'],
  ['rect', 'roundedRectangle'],
  ['circle', 'ellipse'],
  ['rhombus', 'diamond'],
]);

export function normalizeShapeType(shapeType) {
  if (typeof shapeType !== 'string' || shapeType.length === 0) return shapeType;
  return SHAPE_TYPE_ALIASES.get(shapeType) ?? shapeType;
}

/**
 * The full shape-kind enum of the Holst client (module "HolstShapeKind",
 * extracted from the app.holst.so bundle 2026-11-07; verified against a
 * specimen set of every kind drawn on a live board). Unknown kinds do NOT
 * fail the client's load-time schema (shapeType is validated as a plain
 * string), but the renderer's shape-kind map has no entry for them — they
 * fall back to a SQUARE draw. Callers should warn when a kind is not in
 * this set.
 *
 * Groups: 19 basic, 25 flowchart-*, 18 bpmn-*.
 */
export const SHAPE_KINDS = new Set([
  // basic
  'square',
  'roundedRectangle',
  'ellipse',
  'triangle',
  'diamond',
  'basic-speech-bubble',
  'rightParallelogram',
  'leftParallelogram',
  'basic-star',
  'basic-arrow-right',
  'basic-arrow-left',
  'basic-arrow-left-right',
  'basic-pentagon',
  'basic-hexagon',
  'basic-octagon',
  'basic-trapezoid',
  'invertedTriangle',
  'basic-cross',
  'basic-cloud',
  // flowchart-*
  'flowchart-process',
  'flowchart-decision',
  'flowchart-terminator',
  'flowchart-predefined-process',
  'flowchart-document',
  'flowchart-multiple-documents',
  'flowchart-manual-input',
  'flowchart-preparation',
  'flowchart-data',
  'flowchart-database',
  'flowchart-direct-access-storage',
  'flowchart-internal-storage',
  'flowchart-manual-operation',
  'flowchart-delay',
  'flowchart-stored-data',
  'flowchart-merge',
  'flowchart-connector',
  'flowchart-or',
  'flowchart-summing-junction',
  'flowchart-display',
  'flowchart-off-page-connector',
  'flowchart-left-curly-brace-annotation',
  'flowchart-right-curly-brace-annotation',
  'flowchart-comment',
  'flowchart-note',
  // bpmn-*
  'bpmn-task',
  'bpmn-transaction',
  'bpmn-event-subprocess',
  'bpmn-call-activity',
  'bpmn-event-start',
  'bpmn-event-start-non-interrupting',
  'bpmn-event-intermediate',
  'bpmn-event-intermediate-non-interrupting',
  'bpmn-event-end',
  'bpmn-conversation',
  'bpmn-call-conversation',
  'bpmn-gateway',
  'bpmn-data-object',
  'bpmn-data-store',
  'bpmn-empty-pool',
  'bpmn-group',
  'bpmn-annotation',
  'bpmn-message',
]);

/**
 * Holst stores colors as {color, opacity}. App-created objects always carry
 * opacity; write {color:"x"} objects diverge from that format. Accept the
 * string form too (as documented for extraFields).
 */
export function normalizeColorField(value) {
  if (value == null) return value;
  if (typeof value === 'string') return { color: value, opacity: 1 };
  if (typeof value === 'object' && !Array.isArray(value) && value.opacity === undefined) {
    return { ...value, opacity: 1 };
  }
  return value;
}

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
 * @returns {{ fields: object, docId: string|null, text: string|null, arrowLabel: object|null, warnings: string[] }}
 *   arrowLabel is non-null only for arrows with label inputs (see extractArrowLabel)
 */
export function buildObjectFields(item, zIndex, parentId = null) {
  if (!item || typeof item !== 'object') {
    throw new Error(`buildObjectFields: item must be an object, got ${typeof item}`);
  }
  // Known Holst object types that add_objects deliberately does not support —
  // reject with an actionable message instead of the generic allowed-types
  // error. 'table' is the case users actually hit: the LIVE table format
  // (cells embedded as column-N/row-N keys on the table object) differs from
  // the client's import path (separate table-cell objects with rowId/columnId),
  // so writing tables blind would produce objects the renderer may not bind.
  const unsupportedHint = UNSUPPORTED_OBJECT_TYPE_HINTS.get(item.type);
  if (unsupportedHint) {
    throw new Error(`buildObjectFields: ${item.type} is not supported by add_objects — ${unsupportedHint}`);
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
  assertCoord(x, `buildObjectFields: item.x (type ${item.type})`);
  assertCoord(y, `buildObjectFields: item.y (type ${item.type})`);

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
  const typeWarnings = [];
  validateAndNormalizeTypeFields(item.type, safeExtra, text, typeWarnings);

  // Stamps carry their content in `data.text`, never in a Yjs document
  // (addStamp never calls setDocumentText). If the caller used the top-level
  // `text` convenience form, validateAndNormalizeTypeFields already folded it
  // into `data.text` — so we must clear `text` here to prevent addObjects
  // from creating a spurious document for the stamp.
  if (item.type === 'stamp') {
    text = null;
  }

  // Arrow labels are NOT documents: the label lives in the `texts` field and
  // is written by a post-creation direct-Y patch (see extractArrowLabel).
  // Clear `text` so addObjects does not create a document the arrow never
  // renders (and never displays).
  let arrowLabel = null;
  if (item.type === 'arrow') {
    arrowLabel = extractArrowLabel(safeExtra, text, typeWarnings);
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

  return { fields, docId, text, arrowLabel, warnings: typeWarnings };
}

/**
 * Per-type required-field validation and convenience normalization for
 * buildObjectFields. Mutates `safeExtra` in place to fill in defaults that
 * the dedicated add* functions would have set.
 *
 * Throws on genuinely missing required fields. The goal is parity with the
 * dedicated functions: if addStamp always sets `data`, then addObjects must
 * too — either from the caller's extraFields, from the convenience `text`
 *
 * @param {object} safeExtra — sanitized extraFields (mutated in place)
 * @param {string|null} text — the item's text (for stamp convenience form)
 * @param {string[]} [warnings] — collect non-fatal notes (unknown shapeType
 *   kinds that will draw as a square fallback, borderRadius normalization)
 */
function validateAndNormalizeTypeFields(type, safeExtra, text, warnings = []) {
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
      safeExtra.shapeType = normalizeShapeType(safeExtra.shapeType);
      // The client's zod schema REQUIRES fixedSize:boolean on shapes — an
      // object without it is silently dropped on board load (renders in the
      // writing session, vanishes after reload). Default to the addShape /
      // UI-created value.
      if (safeExtra.fixedSize === undefined) safeExtra.fixedSize = true;
      if (safeExtra.fillColor !== undefined) safeExtra.fillColor = normalizeColorField(safeExtra.fillColor);
      if (safeExtra.strokeColor !== undefined) safeExtra.strokeColor = normalizeColorField(safeExtra.strokeColor);
      if (safeExtra.textColor !== undefined) safeExtra.textColor = normalizeColorField(safeExtra.textColor);
      // Client render contract: the roundedRectangle kind ignores an explicit
      // borderRadius (it always draws min(w,h)/6); only `square` honors a
      // caller radius (capsule max min(w,h)/2). The client itself normalizes
      // roundedRectangle+radius to square on creation — mirror that.
      if (safeExtra.borderRadius != null && safeExtra.shapeType === 'roundedRectangle') {
        safeExtra.shapeType = 'square';
        warnings.push(
          'borderRadius: shapeType "roundedRectangle" ignores an explicit radius in the Holst client — normalized to "square" so the radius applies'
        );
      }
      // Unknown kinds pass the client's load-time schema but draw as a square
      // fallback — warn so the caller can fix the name.
      if (!SHAPE_KINDS.has(safeExtra.shapeType)) {
        warnings.push(
          `shapeType ${JSON.stringify(safeExtra.shapeType)} is not in the Holst client's HolstShapeKind enum — ` +
            'the object will pass validation but draw as a square fallback; see SHAPE_KINDS for the valid names'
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
      assertArrowEndpoint(safeExtra.start, 'buildObjectFields: arrow start');
      assertArrowEndpoint(safeExtra.end, 'buildObjectFields: arrow end');
      safeExtra.start = normalizeArrowEndpoint(safeExtra.start);
      safeExtra.end = normalizeArrowEndpoint(safeExtra.end);
      if (safeExtra.arrowType == null) safeExtra.arrowType = 'elbow';
      if (safeExtra.strokeColor !== undefined) safeExtra.strokeColor = normalizeColorField(safeExtra.strokeColor);
      if (safeExtra.textColor !== undefined) safeExtra.textColor = normalizeColorField(safeExtra.textColor);
      // Label keys (text/texts/textColor/fontSize/textRotated/textPosition/
      // labelSide) are accepted and handled by extractArrowLabel in
      // buildObjectFields: they must NOT go into the creation payload (the
      // client drops them there; a stray `text` field even pollutes the
      // object) — they are written by a post-creation direct-Y patch, the
      // same mechanism as addArrow.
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
 * Arrow labels: an arrow item may carry `text` (extraFields or top-level)
 * plus `textPosition` / `textColor` / `fontSize` / `textRotated` / `labelSide`
 * — they are normalized like addArrow and written by a post-creation
 * direct-Y patch (label fields are silently dropped by the creation payload).
 * The response item echoes `label: { text, position }` for labeled arrows.
 *
 * Text durability: every text write is delete-first + insert + read-back
 * verified (setDocumentText RCA), re-checked after the batch flush; anything
 * that cannot be verified is reported in `warnings` — text loss is never
 * silent.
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

  // Coordinate bounds, fail-fast BEFORE any page eval / session work: range-
  // check x/y of every spec and arrow endpoints/relativePoints. Absent values
  // keep their existing buildObjectFields errors.
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'arrow') {
      const extra = it.extraFields && typeof it.extraFields === 'object' ? it.extraFields : {};
      assertArrowEndpoint(extra.start, `addObjects: items[${i}].start`);
      assertArrowEndpoint(extra.end, `addObjects: items[${i}].end`);
      continue;
    }
    if (it.x != null) assertCoord(Number(it.x), `addObjects: items[${i}].x`);
    if (it.y != null) assertCoord(Number(it.y), `addObjects: items[${i}].y`);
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
      const { fields, text, arrowLabel, warnings: buildWarnings } = buildObjectFields(it, 0, explicit); // zIndex placeholder
      for (const w of buildWarnings) warnings.push(`items[${i}]: ${w}`);
      let auto;
      if (it.type === 'frame') {
        auto = { kind: 'frame-self', rect: itemRect(it) };
      } else if (it.type === 'arrow') {
        auto = explicit != null ? { kind: 'none' } : { kind: 'arrow' };
      } else {
        auto = explicit != null ? { kind: 'none' } : { kind: 'center', rect: itemRect(it) };
      }
      return { index: i, id: it.id, fields, text, auto, arrowLabel };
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
            // The client's zod schema requires documentId to be a STRING for
            // shapes AND simple-texts — documentId:null fails safeParse and
            // the object is silently dropped on the next board load. Both
            // types therefore ALWAYS get a document; textless ones get an
            // empty document (created in step 2 below) so the text editor
            // behaves like on UI-created objects.
            const needsEmptyDoc =
              !needsDoc && (b.fields.type === 'shape' || b.fields.type === 'simple-text');
            const docId = needsDoc || needsEmptyDoc ? crypto.randomUUID() : null;

            const fields = {
              ...b.fields,
              documentId: docId,           // page-side: fresh UUID per text-bearing object
              zIndex: baseZ + b.index,     // page-side: real zIndex based on current maxZ
              created: { a: 0, t: now },   // page-side: timestamp near objs.add() call
            };

            objs.add(fields, id);
            out.push({
              index: b.index,
              id,
              docId,
              text: b.text != null ? b.text : null,
              needsEmptyDoc,
              parentId: fields.parentId || null,
            });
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

    // Step 2: text writes — setDocumentText is delete-first + insert +
    // read-back verified (see its RCA). Collect the text-bearing targets for
    // the batch verification passes below.
    const docTargets = [];
    for (const c of created.created) {
      if (c.text != null && c.docId) {
        docTargets.push({ index: c.index, docId: c.docId, text: c.text });
        await setDocumentText(session, c.docId, c.text);
      } else if (c.needsEmptyDoc && c.docId) {
        // Textless shape: the client requires documentId:string; materialise
        // an empty document so the state matches UI-created shapes.
        await setDocumentText(session, c.docId, '');
      }
    }

    // Step 2.5: arrow labels — the creation payload silently drops label
    // fields (RCA v0.5.0), so they are written by ONE direct-Y patch pass,
    // exactly like addArrow does for single arrows.
    const labeled = built.filter((b) => b.arrowLabel);
    if (labeled.length) {
      const labelUpdates = labeled.map((b) => ({
        id: b.id,
        patch: {
          texts: b.arrowLabel.texts,
          ...(b.arrowLabel.textColor != null ? { textColor: b.arrowLabel.textColor } : {}),
          ...(b.arrowLabel.fontSize != null ? { fontSize: b.arrowLabel.fontSize } : {}),
          ...(b.arrowLabel.textRotated != null ? { textRotated: b.arrowLabel.textRotated } : {}),
        },
      }));
      const patchRes = await session.evaluate(
        `(() => {
          ${PATCH_HELPER}
          try {
            const r = applyDirectPatches(${JSON.stringify(labelUpdates)});
            if (r.missing.length) return { __error: 'addObjects: labeled arrow missing from yDoc storage after creation: ' + r.missing[0] };
            return { ok: true, applied: r.applied.length };
          } catch (e) { return { __error: String(e), stack: e.stack }; }
        })()`
      );
      if (patchRes?.__error) throw new Error(patchRes.__error + (patchRes.stack ? '\n' + patchRes.stack : ''));
      await awaitPatchSynced(session);
      // Echo the label back on the matching response item (like addArrow).
      for (const b of labeled) {
        const c = created.created.find((x) => x.index === b.index);
        if (c && b.arrowLabel.echo) c.label = b.arrowLabel.echo;
      }
    }

    // Step 3: durability pass right after the writes — read back every text
    // doc, re-write (delete-first) any entry that lost its content.
    let residual = new Map();
    for (const t of await verifyAndHealDocs(session, docTargets)) residual.set(t.index, t);

    // Step 4: ONE flush for the entire batch (fast return; client calls
    // flushBoard if it needs sync confirmation — Option B contract).
    await flushNow(session);

    // Step 5: delayed durability checks. The app's async document pipeline
    // can drain SECONDS after the writes and re-initialize (empty) a freshly
    // inserted entry — observed 2026-11-27: a verified shape text vanished
    // within a few seconds of the call. Settle, heal, settle, then a final
    // read-only check; anything still failing is REPORTED in warnings —
    // text loss is never silent.
    if (docTargets.length) {
      await new Promise((r) => setTimeout(r, 1500));
      residual = new Map();
      for (const t of await verifyAndHealDocs(session, docTargets)) residual.set(t.index, t);
      await new Promise((r) => setTimeout(r, 1500));
      const finalRead = await readDocContents(session, docTargets.map((t) => t.docId));
      residual = new Map(
        docTargets.filter((t) => !docContentOk(t, finalRead[t.docId])).map((t) => [t.index, t])
      );
    }
    for (const t of residual.values()) {
      warnings.push(
        `items[${t.index}]: text could not be verified on the board after retries — ` +
          'call holst_update_text for this object to restore its content'
      );
    }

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
 * Accepts a plain text string (back-compat) or { text, runs } — the two
 * forms are mutually exclusive.
 */
export async function updateText(boardId, objectId, textOrOpts) {
  const opts = typeof textOrOpts === 'string' ? { text: textOrOpts } : textOrOpts || {};
  const tr = splitTextAndRuns(opts.text, opts.runs);
  if (tr.runs == null && tr.text == null) {
    throw new Error('updateText: provide either text or runs');
  }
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

    // Step 2: replace the document content (createFromString/createFromJSON
    // append, so the old document entry is deleted first)
    if (tr.runs) {
      await setDocumentRuns(session, result.documentId, runsToSlateNodes(tr.runs), { replace: true });
      await awaitPatchSynced(session);
      return { ...result, runsApplied: true };
    }
    await setDocumentText(session, result.documentId, tr.text, { replace: true });
    await flushNow(session);
    return result;
  } finally {
    await session.release();
  }
}

/**
 * Split ids into chunks of at most `size` (default 10). Pure helper, exported
 * for unit tests; deleteObjects chunks its id list with it.
 */
export function chunkIds(ids, size = 10) {
  if (!Array.isArray(ids)) {
    throw new Error(`chunkIds: ids must be an array, got ${typeof ids}`);
  }
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`chunkIds: size must be an integer >= 1, got ${JSON.stringify(size)}`);
  }
  const out = [];
  for (let i = 0; i < ids.length; i += size) {
    out.push(ids.slice(i, i + size));
  }
  return out;
}

/**
 * Merge per-chunk delete results into one report. Pure helper, exported for
 * unit tests. Each chunk result is { results: [{ id, status, error? }] } with
 * status 'deleted' | 'alreadyGone' | 'failed'. Returns
 * { ok, deleted, alreadyGone, failed, report }: report is the full per-id
 * array in input order (dedup-free), failed entries carry their error string.
 */
export function mergeDeleteReports(chunkResults) {
  const report = [];
  const deleted = [];
  const alreadyGone = [];
  const failed = [];
  for (const chunk of Array.isArray(chunkResults) ? chunkResults : []) {
    for (const r of Array.isArray(chunk?.results) ? chunk.results : []) {
      report.push(r);
      if (r.status === 'deleted') deleted.push(r.id);
      else if (r.status === 'alreadyGone') alreadyGone.push(r.id);
      else failed.push(r.id);
    }
  }
  return { ok: failed.length === 0, deleted, alreadyGone, failed, report };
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
        ${DELETE_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
          const r = removeObjectInPage(objs, yDocs, ${JSON.stringify(objectId)});
          return { ok: true, removed: r.id, removedDocument: r.removedDocument || null };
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
 * Bulk delete up to 200 objects per call. Shares deleteObject's in-page
 * removal path (DELETE_HELPER), chunked at 10 ids per evaluate with a 120ms
 * pause between ids. After all chunks the write waits for the server ack
 * (bounded, 5s cap — must never hang) before the context is released.
 * Returns mergeDeleteReports' shape: { ok, deleted, alreadyGone, failed,
 * report }; duplicates in the request keep the status of the first occurrence.
 */
export async function deleteObjects(boardId, ids) {
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== 'string' || id.length === 0)
  ) {
    throw new Error('ids must be a non-empty array of object ids');
  }
  if (ids.length > 200) {
    throw new Error('batch delete limit is 200 objects per call');
  }

  const unique = [...new Set(ids)];

  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const chunkResults = [];
    for (const chunk of chunkIds(unique, 10)) {
      const res = await session.evaluate(
        `(async () => {
          ${OBJECTS_HELPER}
          ${DELETE_HELPER}
          const ids = ${JSON.stringify(chunk)};
          const objs = getObjectsAccessor();
          const yDocs = window.ds.yPersistence.yDoc.getMap('documents');
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const results = [];
          for (let i = 0; i < ids.length; i++) {
            try {
              results.push(removeObjectInPage(objs, yDocs, ids[i]));
            } catch (e) {
              const msg = String((e && e.message) || e);
              results.push({ id: ids[i], status: 'failed', error: msg.split('\\n')[0] });
            }
            if (i < ids.length - 1) await sleep(120);
          }
          return { results };
        })()`,
        { awaitPromise: true }
      );
      chunkResults.push(res);
    }
    await awaitPatchSynced(session);
    const merged = mergeDeleteReports(chunkResults);
    const byId = new Map(merged.report.map((r) => [r.id, r]));
    const report = ids.map((id) => byId.get(id) || { id, status: 'failed', error: 'no result' });
    return mergeDeleteReports([{ results: report }]);
  } finally {
    await session.release();
  }
}

/**
 * Add a section header — a shape (square by default) with a text label inside.
 * shapeType uses the client's HolstShapeKind enum (see SHAPE_KINDS): 'square' |
 * 'roundedRectangle' | 'ellipse' | 'triangle' | 'diamond' | 'basic-speech-bubble' |
 * flowchart-* / bpmn-* и др. Legacy aliases ('round-rect', 'circle', 'rhombus',
 * 'rect') are auto-mapped; unknown kinds draw as a square fallback (the result
 * carries a shapeTypeWarning). An explicit borderRadius on a roundedRectangle is
 * normalized to shapeType 'square' (the client ignores radii on roundedRectangle);
 * the result carries borderRadiusNormalizedToSquare.
 *
 * When no explicit parentId is passed, the shape is auto-parented to the
 * smallest frame containing its center (see addSticker).
 */
export async function addShape(boardId, {
  text = '',
  runs,
  x,
  y,
  width = 240,
  height = 48,
  shapeType: rawShapeType = 'square',
  fillColor = 'white6',
  strokeColor = 'gray12',
  strokeWidth = 2,
  fixedSize = true,
  borderRadius = null,
  parentId = null,
}) {
  const shapeType = normalizeShapeType(rawShapeType);
  const tr = splitTextAndRuns(text, runs);
  assertCoord(Number(x), 'addShape: x');
  assertCoord(Number(y), 'addShape: y');
  let borderRadiusClamped = false;
  let borderRadiusValue = null;
  if (borderRadius != null) {
    const requested = Number(borderRadius);
    const maxR = Math.min(Number(width), Number(height)) / 2;
    borderRadiusValue = Math.max(0, Math.min(requested, maxR));
    borderRadiusClamped = borderRadiusValue !== requested;
  }
  // Client render contract: the roundedRectangle kind ignores an explicit
  // borderRadius (fixed min(w,h)/6) — only `square` honors a caller radius.
  // The client itself normalizes roundedRectangle+radius to square on
  // creation, so mirror that here.
  let borderRadiusNormalized = false;
  let effShapeType = shapeType;
  if (borderRadiusValue != null && effShapeType === 'roundedRectangle') {
    effShapeType = 'square';
    borderRadiusNormalized = true;
  }
  const shapeTypeWarning = SHAPE_KINDS.has(effShapeType)
    ? null
    : `shapeType ${JSON.stringify(effShapeType)} is not in the Holst client's HolstShapeKind enum — ` +
      'the object will pass validation but draw as a square fallback; see SHAPE_KINDS for the valid names';
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        ${SVC_READBACK_HELPER}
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
          const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
          if (svc && typeof svc.add === 'function') {
            svc.add({
              type: 'shape',
              shapeType: ${JSON.stringify(effShapeType)},
              documentId: newDocId,
              width: ${Number(width)},
              height: ${Number(height)},
              fixedSize: ${Boolean(fixedSize)},
              fillColor: { color: ${JSON.stringify(fillColor)}, opacity: 1 },
              strokeColor: { color: ${JSON.stringify(strokeColor)}, opacity: 1 },
              strokeWidth: ${Number(strokeWidth)},
              ${borderRadiusValue != null ? `borderRadius: ${JSON.stringify(borderRadiusValue)},` : ''}
              position: { x: ${Number(x)}, y: ${Number(y)} },
              parentId: ${JSON.stringify(parentId || null)} || autoParentId,
            }, newId);
            return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, zIndex: svcZIndexReadback(svc, newId), native: true };
          }
          const fields = {
            type: 'shape',
            shapeType: ${JSON.stringify(effShapeType)},
            documentId: newDocId,
            width: ${Number(width)},
            height: ${Number(height)},
            fixedSize: ${Boolean(fixedSize)},
            fillColor: { color: ${JSON.stringify(fillColor)}, opacity: 1 },
            strokeColor: { color: ${JSON.stringify(strokeColor)}, opacity: 1 },
            strokeWidth: ${Number(strokeWidth)},
            ${borderRadiusValue != null ? `borderRadius: ${JSON.stringify(borderRadiusValue)},` : ''}
            position: { x: ${Number(x)}, y: ${Number(y)} },
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || null)} || autoParentId,
          };
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, native: false };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    if (borderRadiusNormalized) result.borderRadiusNormalizedToSquare = true;
    if (shapeTypeWarning) result.shapeTypeWarning = shapeTypeWarning;
    await ensureNativeZIndex(session, result);

    // Step 2: Set text in a separate evaluate
    if (tr.runs) {
      await setDocumentRuns(session, result.documentId, runsToSlateNodes(tr.runs));
      await awaitPatchSynced(session);
    } else {
      await setDocumentText(session, result.documentId, tr.text);
      await flushNow(session);
    }
    if (borderRadiusClamped) result.borderRadiusClamped = true;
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
export async function addSimpleText(boardId, { text, runs, x, y, parentId = null }) {
  const tr = splitTextAndRuns(text, runs);
  assertCoord(Number(x), 'addSimpleText: x');
  assertCoord(Number(y), 'addSimpleText: y');
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: Create the object
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        ${SVC_READBACK_HELPER}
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
          const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
          if (svc && typeof svc.add === 'function') {
            svc.add({
              type: 'simple-text',
              position: { x: ${Number(x)}, y: ${Number(y)} },
              documentId: newDocId,
              parentId: ${JSON.stringify(parentId || null)} || autoParentId,
            }, newId);
            return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, zIndex: svcZIndexReadback(svc, newId), native: true };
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
          return { ok: true, id: newId, documentId: newDocId, parentId: autoParentId || null, native: false };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    await ensureNativeZIndex(session, result);

    // Step 2: Set text in a separate evaluate
    if (tr.runs) {
      await setDocumentRuns(session, result.documentId, runsToSlateNodes(tr.runs));
      await awaitPatchSynced(session);
    } else {
      await setDocumentText(session, result.documentId, tr.text);
      await flushNow(session);
    }
    return result;
  } finally {
    await session.release();
  }
}

// -- arrow labels & elbow corridors -------------------------------------------

/** Clamp a number into [0..1]; non-finite input falls back (0 is a VALID position — isFinite, never truthiness). */
export function clamp01(n, fallback = 0.5) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(1, Math.max(0, v));
}

/** Slate editor structure for an arrow label: one wrapper (with one paragraph) per line of text. */
export function buildSlateEditor(text) {
  return String(text)
    .split('\n')
    .map((line) => ({
      type: 'wrapper',
      key: randomUUID(),
      children: [
        {
          type: 'paragraph',
          key: randomUUID(),
          children: [{ text: line }],
        },
      ],
    }));
}

/**
 * labelSide → renderer `anchor` on the arrow texts entry: undefined/'on' →
 * undefined (key omitted — byte-identical to the on-line label), 'left' → 1,
 * 'right' → -1. Sides are relative to the arrow's start→end direction.
 * Anything else throws. Exported for unit tests.
 */
export function labelSideToAnchor(labelSide) {
  if (labelSide == null || labelSide === 'on') return undefined;
  if (labelSide === 'left') return 1;
  if (labelSide === 'right') return -1;
  throw new Error(`labelSide must be "on", "left" or "right", got ${JSON.stringify(labelSide)}`);
}

/** Build the `texts` field for an arrow label (single entry, position clamped to 0..1).
 *  A finite non-zero `anchor` is written onto the entry as-is; anything else omits the key. */
export function buildArrowTexts(text, position = 0.5, anchor) {
  const entry = {
    position: clamp01(position, 0.5),
    id: randomUUID(),
    text: String(text),
    editor: buildSlateEditor(text),
  };
  if (Number.isFinite(anchor) && anchor !== 0) entry.anchor = anchor;
  return [entry];
}

/**
 * Pull arrow-label inputs out of the creation fields and normalize them the
 * same way addArrow does. Accepted inputs (all optional, in extraFields
 * unless noted): `text` (also accepted top-level, extraFields wins), `texts`
 * (raw label entries array — advanced form, passed through as-is),
 * `textPosition`, `textColor`, `fontSize`, `textRotated`, `labelSide`.
 *
 * Mutates safeExtra to strip the label keys (the creation payload drops them
 * silently, and a stray `text` field pollutes the object) and returns
 * `{ texts, textColor?, fontSize?, textRotated?, echo? }` for the
 * post-creation direct-Y patch, or null when the arrow carries no label.
 * Validation errors throw BEFORE any write reaches the board.
 */
function extractArrowLabel(safeExtra, topLevelText, warnings = []) {
  const labelKeys = ['texts', 'text', 'textColor', 'fontSize', 'textRotated', 'textPosition', 'labelSide'];
  try {
    const rawTexts = safeExtra.texts;
    if (rawTexts !== undefined && !Array.isArray(rawTexts)) {
      throw new Error('arrow.texts must be an array of label entries when provided');
    }
    const text = safeExtra.text != null ? safeExtra.text : topLevelText;
    const hasText = typeof text === 'string' && text.length > 0;
    if (!hasText && rawTexts == null) {
      const stray = labelKeys.filter((k) => k !== 'text' && safeExtra[k] !== undefined);
      if (stray.length) {
        warnings.push(`arrow.${stray.join('/')} ignored (no label text)`);
      }
      return null;
    }
    const label = {};
    if (rawTexts != null) {
      label.texts = rawTexts;
    } else {
      if (text.length > 500) {
        throw new Error('arrow label text must be a non-empty string of at most 500 characters');
      }
      let anchor;
      if (safeExtra.labelSide != null) {
        try {
          anchor = labelSideToAnchor(safeExtra.labelSide);
        } catch (e) {
          throw new Error(`arrow.labelSide: ${e.message}`);
        }
      }
      const requestedPos = safeExtra.textPosition != null ? Number(safeExtra.textPosition) : 0.5;
      if (!Number.isFinite(requestedPos)) {
        throw new Error(
          `arrow.textPosition must be a finite number, got ${JSON.stringify(safeExtra.textPosition)}`
        );
      }
      label.texts = buildArrowTexts(text, requestedPos, anchor);
      label.echo = { text, position: clamp01(requestedPos, 0.5) };
      if (safeExtra.labelSide != null) label.echo.labelSide = safeExtra.labelSide;
    }
    if (safeExtra.textColor != null) {
      // validateAndNormalizeTypeFields already folded a color NAME into
      // { color, opacity } for arrows — accept both shapes here.
      let tc = safeExtra.textColor;
      if (typeof tc === 'string') {
        tc = { color: tc, opacity: 1 };
      } else if (tc && typeof tc === 'object' && typeof tc.color === 'string') {
        tc = { color: tc.color, opacity: tc.opacity != null ? tc.opacity : 1 };
      } else {
        throw new Error('arrow.textColor must be a color name string (same vocabulary as strokeColor)');
      }
      label.textColor = tc;
    }
    if (safeExtra.fontSize != null) {
      const fs = Number(safeExtra.fontSize);
      if (!Number.isFinite(fs) || fs < 1 || fs > 200) {
        throw new Error('arrow.fontSize must be a finite number in [1..200]');
      }
      label.fontSize = fs;
    }
    if (safeExtra.textRotated != null) label.textRotated = Boolean(safeExtra.textRotated);
    return label;
  } finally {
    for (const k of labelKeys) delete safeExtra[k];
  }
}

/**
 * Validate + normalize elbowMidwayControls (elbow corridor lines): each item
 * must carry EXACTLY ONE of x (vertical corridor at x) / y (horizontal
 * corridor at y) as a finite number; the other side is normalized to null.
 */
export function validateElbowMidwayControls(list) {
  if (!Array.isArray(list)) {
    throw new Error('elbowMidwayControls must be an array');
  }
  if (list.length > 100) {
    throw new Error('elbowMidwayControls is limited to 100 items');
  }
  return list.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('elbowMidwayControls items must have exactly one of x or y');
    }
    const hasX = item.x != null;
    const hasY = item.y != null;
    if (hasX === hasY) {
      throw new Error('elbowMidwayControls items must have exactly one of x or y');
    }
    const v = assertCoord(
      Number(hasX ? item.x : item.y),
      `elbowMidwayControls[${index}].${hasX ? 'x' : 'y'}`
    );
    return hasX ? { x: v, y: null } : { x: null, y: v };
  });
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
  text,            // optional label (≤ 500 chars, '\n' = line break)
  textPosition,    // optional 0..1 along the arrow (default 0.5)
  textColor,       // optional label color name (same vocabulary as strokeColor)
  fontSize,        // optional 1..200
  textRotated,     // optional boolean
  labelSide,       // optional 'on' | 'left' | 'right' — label side vs the start→end direction
  elbowMidwayControls, // optional [{ x|null, y|null }] elbow corridors
}) {
  const hasLabel = text != null;
  if (hasLabel && (typeof text !== 'string' || text.length === 0 || text.length > 500)) {
    throw new Error('addArrow: text must be a non-empty string of at most 500 characters');
  }
  if (fontSize != null) {
    const fs = Number(fontSize);
    if (!Number.isFinite(fs) || fs < 1 || fs > 200) {
      throw new Error('addArrow: fontSize must be a finite number in [1..200]');
    }
  }
  if (textColor != null && typeof textColor !== 'string') {
    throw new Error('addArrow: textColor must be a color name string (same vocabulary as strokeColor)');
  }
  const labelAnchor = labelSideToAnchor(labelSide);
  if (labelAnchor != null && !hasLabel) {
    throw new Error('labelSide left/right requires text');
  }
  const midway = elbowMidwayControls != null ? validateElbowMidwayControls(elbowMidwayControls) : null;
  const requestedPos = textPosition != null ? Number(textPosition) : 0.5;
  const labelPosition = clamp01(requestedPos, 0.5);
  const posClamped = hasLabel && textPosition != null && labelPosition !== requestedPos;
  assertArrowEndpoint(start, 'addArrow: start');
  assertArrowEndpoint(end, 'addArrow: end');
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const anchorIds = [start?.objectId, end?.objectId];
    const rectMap = await fetchRectMap(session, anchorIds);
    const { start: resolvedStart, end: resolvedEnd, warnings } = resolveArrow(start, end, rectMap);
    if (posClamped) warnings.push('textPosition clamped to 0..1');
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
            strokeColor: { color: ${JSON.stringify(strokeColor)}, opacity: 1 },
            position: { x: 0, y: 0 },
            start: normalize(start),
            end: normalize(end),
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: ${JSON.stringify(parentId || autoParentId)},
          };
          const midway = ${JSON.stringify(midway && midway.length ? midway : null)};
          if (midway) fields.elbowMidwayControls = midway;
          objs.add(fields, newId);
          return { ok: true, id: newId, parentId: ${JSON.stringify(parentId || autoParentId)} };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    if (hasLabel) {
      // RCA (v0.5.0 silent-drop class): texts/textColor/fontSize/textRotated
      // are silently dropped when passed inside the backendService.add
      // creation payload — they MUST be written by a SEPARATE direct-Y
      // transact (WITHOUT_HISTORY) after the creation flush. Verified to
      // survive full context reload byte-for-byte. elbowMidwayControls is
      // the exception: it survives INSIDE the creation payload.
      const patch = { texts: buildArrowTexts(text, labelPosition, labelAnchor) };
      if (textColor != null) patch.textColor = { color: textColor, opacity: 1 };
      if (fontSize != null) patch.fontSize = Number(fontSize);
      if (textRotated != null) patch.textRotated = Boolean(textRotated);
      const patchRes = await session.evaluate(
        `(() => {
          ${PATCH_HELPER}
          try {
            const r = applyDirectPatches([{ id: ${JSON.stringify(result.id)}, patch: ${JSON.stringify(patch)} }]);
            if (r.missing.length) return { __error: 'addArrow: labeled arrow missing from yDoc storage after creation: ' + r.missing[0] };
            return { ok: true, schema: r.schema, appliedCount: r.applied.length };
          } catch (e) { return { __error: String(e), stack: e.stack }; }
        })()`
      );
      if (patchRes?.__error) throw new Error(patchRes.__error + (patchRes.stack ? '\n' + patchRes.stack : ''));
      await awaitPatchSynced(session);
      const label = { text, position: labelPosition };
      if (labelSide != null) label.labelSide = labelSide;
      return { ...result, warnings, label };
    }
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
  assertCoord(Number(x), 'moveObject: x');
  assertCoord(Number(y), 'moveObject: y');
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
    // Build the patch in Node; the page only writes it.
    const patch = {};
    if (fillColor) patch.fillColor = { color: fillColor, opacity: 1 };
    if (strokeColor) patch.strokeColor = { color: strokeColor, opacity: 1 };
    if (patchNeedsDirectY(patch)) {
      return { ...(await directPatchSingle(session, objectId, patch)), native: false };
    }
    const r = await nativeUpdateOrPatch(session, [{ id: objectId, patch }]);
    if (r.missingId) throw new Error('object not found: ' + r.missingId);
    await awaitPatchSynced(session);
    const applied = r.results.filter((x) => x.fields);
    return {
      ok: true,
      id: objectId,
      schema: applied.length ? applied[applied.length - 1].schema : undefined,
      appliedCount: applied.length,
      native: r.native,
      converged: r.converged,
    };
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
  assertCoord(Number(x), 'addFrame: x');
  assertCoord(Number(y), 'addFrame: y');
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${SVC_READBACK_HELPER}
        try {
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
          if (svc && typeof svc.add === 'function') {
            svc.add({
              type: 'frame',
              width: ${Number(width)},
              height: ${Number(height)},
              labelText: ${JSON.stringify(labelText)},
              fillColor: { color: ${JSON.stringify(fillColor)} },
              position: { x: ${Number(x)}, y: ${Number(y)} },
              parentId: null,
            }, newId);
            return { ok: true, id: newId, parentId: null, zIndex: svcZIndexReadback(svc, newId), native: true };
          }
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
          return { ok: true, id: newId, parentId: null, native: false };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    await ensureNativeZIndex(session, result);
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
  assertCoord(Number(x), 'addStamp: x');
  assertCoord(Number(y), 'addStamp: y');
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        ${FRAME_PICK_HELPERS}
        ${SVC_READBACK_HELPER}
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
          const svc = window.ds?.store?.objectBuilder?.getApp?.()?.objectsService;
          if (svc && typeof svc.add === 'function') {
            svc.add({
              type: 'stamp',
              data: { type: ${JSON.stringify(stampType)}, text: ${JSON.stringify(text)} },
              width: ${Number(width)},
              height: ${Number(height)},
              position: { x: ${Number(x)}, y: ${Number(y)} },
              parentId: ${JSON.stringify(parentId || null)} || autoParentId,
            }, newId);
            return { ok: true, id: newId, parentId: autoParentId || null, zIndex: svcZIndexReadback(svc, newId), native: true };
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
          return { ok: true, id: newId, parentId: autoParentId || null, native: false };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
    await ensureNativeZIndex(session, result);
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
    // Build the patch in Node; the page only writes it.
    const patch = {};
    if (width) patch.width = Number(width);
    if (height) patch.height = Number(height);
    if (patchNeedsDirectY(patch)) {
      return { ...(await directPatchSingle(session, objectId, patch)), native: false };
    }
    const r = await nativeUpdateOrPatch(session, [{ id: objectId, patch }]);
    if (r.missingId) throw new Error('object not found: ' + r.missingId);
    await awaitPatchSynced(session);
    const applied = r.results.filter((x) => x.fields);
    return {
      ok: true,
      id: objectId,
      schema: applied.length ? applied[applied.length - 1].schema : undefined,
      appliedCount: applied.length,
      native: r.native,
      converged: r.converged,
    };
  } finally {
    await session.release();
  }
}

/**
 * Compute the zIndex that puts a target in front of / behind its same-parent
 * siblings. Pure function, exported for unit tests.
 *
 * @param {number[]} siblingZIndexes — zIndex values of the target's
 *   same-parent siblings, EXCLUDING the target (caller filters)
 * @param {'front'|'back'} placement
 * @returns {number} max + 1 ('front'), min - 1 ('back'), 0 when no siblings
 */
export function computeSiblingZIndex(siblingZIndexes, placement) {
  if (placement !== 'front' && placement !== 'back') {
    throw new Error('placement must be "front" or "back"');
  }
  const zs = Array.isArray(siblingZIndexes) ? siblingZIndexes : [];
  if (zs.length === 0) return 0;
  return placement === 'front' ? Math.max(...zs) + 1 : Math.min(...zs) - 1;
}

/**
 * Set an object's z-order. Exactly one argument decides the new zIndex:
 *   - placement 'front' | 'back' — relative to the object's SAME-PARENT
 *     siblings only (an object inside a frame competes with that frame's
 *     children, never with the whole board); or
 *   - an absolute zIndex in [-10000000..10000000].
 *
 * Persistence goes through the schema-aware direct-Y path (PATCH_HELPER) and
 * waits for the server ack before the context is released — same write path
 * as moveObject / resizeObject / setColor.
 */
export async function setZOrder(boardId, objectId, { placement, zIndex } = {}) {
  const hasPlacement = placement != null;
  const hasZIndex = zIndex != null;
  if (hasPlacement === hasZIndex) {
    throw new Error('provide either placement or zIndex, not both / neither');
  }
  if (hasPlacement && placement !== 'front' && placement !== 'back') {
    throw new Error('placement must be "front" or "back"');
  }
  let targetZ = null;
  if (hasZIndex) {
    targetZ = Number(zIndex);
    if (!Number.isFinite(targetZ) || targetZ < -10_000_000 || targetZ > 10_000_000) {
      throw new Error(
        `zIndex must be a finite number in [-10000000..10000000], got ${JSON.stringify(zIndex)}`
      );
    }
  }

  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    // Step 1: ONE read eval — target { id, parentId, zIndex } plus the
    // same-parent sibling list (parentId null = root group), excluding the
    // target itself and objects without a numeric zIndex.
    const read = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const targetId = ${JSON.stringify(objectId)};
          const all = objs.list();
          const self = all.find((o) => o.id === targetId);
          if (!self) return { target: null, siblings: [] };
          const st = self.state || {};
          const parentId = st.parentId != null ? st.parentId : null;
          const siblings = [];
          for (const o of all) {
            if (o.id === targetId) continue;
            const s = o.state || {};
            if ((s.parentId != null ? s.parentId : null) !== parentId) continue;
            if (typeof s.zIndex !== 'number') continue;
            siblings.push({ id: o.id, zIndex: s.zIndex });
          }
          return {
            target: { id: targetId, parentId, zIndex: typeof st.zIndex === 'number' ? st.zIndex : null },
            siblings,
          };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (read?.__error) throw new Error(read.__error + (read.stack ? '\n' + read.stack : ''));
    if (!read.target) throw new Error('object not found: ' + objectId);

    // Step 2: compute the patch in Node; native-first write with the direct-Y
    // guarantee (same routing as resizeObject / setColor).
    const patch = {
      zIndex: hasPlacement
        ? computeSiblingZIndex(read.siblings.map((s) => s.zIndex), placement)
        : targetZ,
    };
    let native = false;
    let converged = true;
    if (patchNeedsDirectY(patch)) {
      await directPatchSingle(session, objectId, patch);
    } else {
      const r = await nativeUpdateOrPatch(session, [{ id: objectId, patch }]);
      if (r.missingId) throw new Error('object not found: ' + r.missingId);
      await awaitPatchSynced(session);
      native = r.native;
      converged = r.converged;
    }
    return {
      ok: true,
      id: objectId,
      parentId: read.target.parentId,
      previousZIndex: read.target.zIndex,
      zIndex: patch.zIndex,
      placement: placement ?? null,
      native,
      converged,
    };
  } finally {
    await session.release();
  }
}

export async function whoAmI() {
  const session = await browserManager.getSession();
  try {
    return await cachedGapiGet(session, '/gapi/current_user');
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

// -- doctor (diagnostics, never throws) ---------------------------------------

/**
 * Fix hints per failing check; the FIRST failing check's hint becomes the
 * top-level `recommendation`.
 */
const DOCTOR_RECOMMENDATIONS = {
  config: 'fix HOLST_* env vars',
  profile: 'close other browser windows using this profile / remove stale SingletonLock',
  auth: 'login required: run with visible window or use bin/open-holst-browser.sh',
  session: 'server rejected this device session — log in again in the Holst window',
  native: 'app bundle changed — legacy write path in effect',
  gapi: 'check network/HOLST_BASE_URL',
  board: 'board may not exist or is not shared with this account',
};

// In-page probes for the doctor. Distinct __doctor* markers keep the fake
// sessions in unit tests unambiguous.
const DOCTOR_AUTH_PROBE = `(() => {
  try {
    const auth = JSON.parse(localStorage.getItem('social-auth-store') || '{}');
    return { __doctorAuth: { token: Boolean(auth.token) }, __doctorUa: String(navigator.userAgent) };
  } catch (e) {
    return { __doctorAuth: { token: false } };
  }
})()`;

const DOCTOR_NATIVE_PROBE = `(() => {
  let ok = false;
  let ds = false;
  try {
    ds = typeof window.ds !== 'undefined' && window.ds != null;
    ok = typeof window.ds?.store?.objectBuilder?.getApp?.()?.objectsService?.update === 'function';
  } catch (e) {
    ok = false;
  }
  return { __doctorNative: ok, __doctorDs: ds };
})()`;

function nativeCheck(probe) {
  const native = Boolean(probe?.__doctorNative);
  return {
    name: 'native',
    pass: native,
    detail: native
      ? 'objectsService available (native writes)'
      : 'objectsService unavailable — legacy direct-Y writes only',
  };
}

/**
 * SingletonLock state without mutating anything (unlike
 * clearStaleSingletonLocks): { present, stale, owner } — stale means the
 * recorded owner PID is dead and the lock will be auto-cleaned at launch.
 */
function inspectSingletonLock(userDataDir) {
  const lockPath = join(userDataDir, 'SingletonLock');
  let raw;
  try {
    raw = readlinkSync(lockPath); // macOS/Linux: symlink -> "hostname-pid"
  } catch (e) {
    if (e.code === 'ENOENT') return { present: false, stale: false, owner: null };
    try {
      raw = readFileSync(lockPath, 'utf8'); // rare: regular file fallback
    } catch {
      return { present: true, stale: false, owner: null, unreadable: true };
    }
  }
  const [lockHost, pidPart] = String(raw).trim().split(/-(?=\d+$)/);
  const pid = Number(pidPart);
  if (!Number.isInteger(pid) || pid <= 0) {
    return { present: true, stale: false, owner: null };
  }
  let alive = true;
  try {
    process.kill(pid, 0); // liveness probe
  } catch (e) {
    alive = e.code === 'EPERM'; // ESRCH → dead; EPERM etc. → assume alive
  }
  return { present: true, stale: !alive, owner: pid, host: lockHost || null };
}

function doctorDetail(e) {
  return String(e?.message ?? e).split('\n', 1)[0];
}

/**
 * Diagnostics for humans and agents. NEVER throws: every check is wrapped and
 * yields { name, pass, detail }. Without boardId — global checks only; with
 * boardId — additionally the board readiness gate + object count.
 *
 * Checks:
 *   config  — env parse (getHolstConfig) + policy summary
 *   profile — user-data dir presence + SingletonLock state (a lock held by a
 *             LIVE owner fails only when no browser context is alive; our own
 *             running context legitimately holds the lock)
 *   browser — context / page-pool status (informational: the context launches
 *             on demand, so "not launched yet" is healthy)
 *   auth    — token presence in localStorage['social-auth-store'] + the real
 *             server-side session state (/gapi/csrf_token isAnonymous) and
 *             the UA the page reports
 *   session — the current device entry from /gapi/session/list
 *   native  — objectsService.update availability (native write path)
 *   gapi    — /gapi/current_user reachability (cache bypass)
 *   board   — (boardId only) yDoc share gate + object count
 *
 * @param {string} [boardId]
 * @returns {Promise<{ ok: boolean, checks: Array<{ name: string, pass: boolean, detail: string }>, verdict: 'healthy'|'degraded', recommendation: string|null }>}
 */
export async function doctor(boardId) {
  const checks = [];

  try {
    const config = getHolstConfig();
    const policy = getPolicy();
    checks.push({
      name: 'config',
      pass: true,
      detail:
        `baseUrl=${config.baseUrl}, headless=${config.browserHeadless}, poolSize=${config.poolSize}, ` +
        `poolTtlMs=${config.poolTtlMs}, gapiCacheTtlMs=${config.gapiCacheTtlMs}; ` +
        `policy: ${policy.readOnly ? 'read-only' : 'read-write'}, rw=${policy.rwIds.length}, ` +
        `ro=${policy.roIds.length}, maxDumpBytes=${policy.maxDumpBytes}`,
    });
  } catch (e) {
    checks.push({ name: 'config', pass: false, detail: doctorDetail(e) });
  }

  let status = { contextAlive: false, poolKeys: [], poolSizes: 0 };
  let browserCheckPushed = false;
  try {
    status = browserManager.getStatus();
  } catch (e) {
    checks.push({ name: 'browser', pass: false, detail: doctorDetail(e) });
    browserCheckPushed = true;
  }

  try {
    const dir = getHolstConfig().browserUserDataDir;
    const dirPresent = existsSync(dir);
    const lock = dirPresent ? inspectSingletonLock(dir) : { present: false, stale: false };
    const lockOurs = lock.present && !lock.stale && status.contextAlive;
    const lockText = !lock.present
      ? 'absent'
      : lock.unreadable
        ? 'present (unreadable)'
        : lock.owner == null
          ? 'present (owner unknown)'
          : lock.stale
            ? `present, owner ${lock.owner} DEAD (stale — auto-cleaned at launch)`
            : lockOurs
              ? `present, owner ${lock.owner} alive (browser context in use)`
              : `present, owner ${lock.owner} alive (foreign browser window?)`;
    checks.push({
      name: 'profile',
      pass: dirPresent && (lock.present ? lock.stale || lockOurs || lock.unreadable : true),
      detail: `${dir}: dir ${dirPresent ? 'present' : 'MISSING'}, SingletonLock: ${lockText}`,
    });
  } catch (e) {
    checks.push({ name: 'profile', pass: false, detail: doctorDetail(e) });
  }

  if (!browserCheckPushed) {
    checks.push({
      name: 'browser',
      pass: true,
      detail:
        (status.contextAlive ? 'context alive' : 'context not launched yet (created on demand)') +
        `, pool: ${status.poolSizes} page(s)` +
        (status.poolKeys.length ? ` [${status.poolKeys.join(', ')}]` : ''),
    });
  }

  let session = null;
  try {
    session = await browserManager.getSession({ path: '/' });
  } catch (e) {
    checks.push({ name: 'auth', pass: false, detail: `no session: ${doctorDetail(e)}` });
  }
  if (session) {
    try {
      const probe = await session.evaluate(DOCTOR_AUTH_PROBE);
      const tokenPresent = Boolean(probe?.__doctorAuth?.token);
      let aliveText = 'server session check failed';
      let alive = false;
      try {
        const status = await checkSessionAlive(session);
        alive = Boolean(status.ok && status.alive);
        aliveText = status.ok
          ? status.alive
            ? 'server session alive (isAnonymous=false)'
            : 'server session ANONYMOUS (isAnonymous=true)'
          : 'server session check failed';
      } catch {
        // keep the default text — the auth probe already ran
      }
      const ua = typeof probe?.__doctorUa === 'string' ? probe.__doctorUa : 'unknown UA';
      checks.push({
        name: 'auth',
        pass: tokenPresent && alive,
        detail: `${tokenPresent ? 'token present' : 'no token (login required)'}; ${aliveText}; UA: ${ua}`,
      });
    } catch (e) {
      checks.push({ name: 'auth', pass: false, detail: doctorDetail(e) });
    }

    try {
      const sessions = await gapiInPage(session, '/gapi/session/list');
      const current = Array.isArray(sessions) ? sessions.find((s) => s && s.isCurrent === true) : null;
      if (!current) {
        checks.push({ name: 'session', pass: false, detail: 'no isCurrent entry in /gapi/session/list' });
      } else {
        const loc = current.location || {};
        checks.push({
          name: 'session',
          pass: true,
          detail:
            `device: ${current.deviceName ?? 'unknown'} / ${current.deviceOS ?? 'unknown'}; ` +
            `location: ${loc.city ?? 'unknown'}, ${loc.country ?? 'unknown'}; ` +
            `start: ${current.startTime ?? 'unknown'}; lastActive: ${current.lastActiveAt ?? 'unknown'}`,
        });
      }
    } catch (e) {
      checks.push({ name: 'session', pass: false, detail: doctorDetail(e) });
    }

    if (boardId == null || boardId === '') {
      try {
        const probe = await session.evaluate(DOCTOR_NATIVE_PROBE);
        // The editor (window.ds) only boots on BOARD pages — on the home page
        // the check is unevaluatable, not failed (bundle drift on an editor
        // context still fails in the board flow).
        if (!probe?.__doctorDs) {
          checks.push({
            name: 'native',
            pass: true,
            detail:
              'skipped: the home page does not boot the editor (window.ds) — pass boardId to check the native write path',
          });
        } else {
          checks.push(nativeCheck(probe));
        }
      } catch (e) {
        checks.push({ name: 'native', pass: false, detail: doctorDetail(e) });
      }
    }

    try {
      const me = await gapiInPage(session, '/gapi/current_user');
      const who = String(me?.email || me?.name || (me ? JSON.stringify(me) : '')).slice(0, 100);
      checks.push({ name: 'gapi', pass: Boolean(me), detail: who || 'empty response' });
    } catch (e) {
      checks.push({ name: 'gapi', pass: false, detail: doctorDetail(e) });
    }

    await session.release().catch(() => {});
  }

  if (boardId != null && boardId !== '') {
    try {
      const boardSession = await getBoardSession(boardId);
      let probe = null;
      try {
        probe = await boardSession.evaluate(DOCTOR_NATIVE_PROBE);
      } catch {
        probe = null;
      }
      await boardSession.release();
      checks.push(nativeCheck(probe));
      const { content } = await getBoardContent(boardId);
      const objects = content && content.objects && typeof content.objects === 'object' ? content.objects : {};
      const count = Array.isArray(objects) ? objects.length : Object.keys(objects).length;
      checks.push({ name: 'board', pass: true, detail: `board ready, ${count} objects` });
    } catch (e) {
      checks.push({ name: 'board', pass: false, detail: doctorDetail(e) });
    }
  }

  const failed = checks.find((c) => !c.pass);
  const ok = !failed;
  return {
    ok,
    checks,
    verdict: ok ? 'healthy' : 'degraded',
    recommendation: failed ? DOCTOR_RECOMMENDATIONS[failed.name] || null : null,
  };
}

export function clampZoom(z) {
  const v = Number(z);
  if (!Number.isFinite(v)) return 1;
  return Math.min(10, Math.max(0.01, v));
}

export function computeCameraFit(bbox, viewport, pad = 0.12) {
  const w = (bbox.x2 - bbox.x1) * (1 + 2 * pad);
  const h = (bbox.y2 - bbox.y1) * (1 + 2 * pad);
  const zoom = clampZoom(Math.min(viewport.width / w, viewport.height / h));
  return {
    center: { x: (bbox.x1 + bbox.x2) / 2, y: (bbox.y1 + bbox.y2) / 2 },
    zoom,
    w,
    h,
  };
}

export function decodeBitmapDims(buf) {
  if (!buf || buf.length < 10) return null;
  if (buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    if (buf.length < 24) return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    for (let i = 2; i + 9 <= buf.length; i++) {
      if (buf[i] !== 0xff) continue;
      const marker = buf[i + 1];
      if (
        marker === 0xc0 || marker === 0xc1 || marker === 0xc2 ||
        marker === 0xc3 || marker === 0xc9
      ) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
    }
  }
  return null;
}

// RCA: the camera fit/restore cycle mutates shared page state
// (navigationService zoom/center), so concurrent screenshotBoard calls must
// not interleave their fit and restore phases — serialise the whole body.
let screenshotChain = Promise.resolve();

async function screenshotBoardImpl(boardId, opts) {
  const format = opts.format != null ? opts.format : 'jpeg';
  if (format !== 'jpeg' && format !== 'png') {
    throw new Error(`screenshotBoard: format must be "jpeg" or "png", got ${JSON.stringify(format)}`);
  }
  let quality = opts.quality != null ? opts.quality : 85;
  if (format === 'jpeg' && (!Number.isInteger(quality) || quality < 1 || quality > 100)) {
    throw new Error(`screenshotBoard: quality must be an integer in [1..100], got ${JSON.stringify(opts.quality)}`);
  }
  if (opts.bbox != null) {
    const b = opts.bbox;
    const finite =
      b && typeof b === 'object' &&
      Number.isFinite(b.x1) && Number.isFinite(b.y1) &&
      Number.isFinite(b.x2) && Number.isFinite(b.y2);
    if (!finite) {
      throw new Error('screenshotBoard: bbox must be { x1, y1, x2, y2 } with finite numbers');
    }
    for (const k of ['x1', 'y1', 'x2', 'y2']) assertCoord(b[k], `screenshotBoard: bbox.${k}`);
    if (b.x2 <= b.x1 || b.y2 <= b.y1) {
      throw new Error(`screenshotBoard: bbox must satisfy x2 > x1 and y2 > y1, got ${JSON.stringify(b)}`);
    }
  }
  const fresh = Boolean(opts.fresh);
  const bbox = opts.bbox || null;

  if (fresh) {
    await browserManager._destroyContext();
  }

  const session = await getBoardSession(boardId);
  let applied = null;
  let restored = null;
  try {
    const canvasState = await session.evaluate(
      `(() => {
        try {
          const app = window.ds?.store?.objectBuilder?.getApp?.();
          const nav = app?.navigationService;
          if (!nav) return { __error: 'navigation service unavailable' };
          const canvases = Array.from(document.querySelectorAll('canvas'));
          let board = null;
          for (const c of canvases) {
            if (!board || c.offsetWidth * c.offsetHeight > board.offsetWidth * board.offsetHeight) board = c;
          }
          if (!board) return { __error: 'no canvas element found' };
          const rect = board.getBoundingClientRect();
          let vp = null;
          try {
            // Live build: nav.center is the camera-center accessor; the
            // visible-world rect (viewportRect) is the fallback (center =
            // x+w/2, y+h/2). getStoredViewportRect() renders {} here.
            const c = nav.center;
            if (c && c.x != null && c.y != null) {
              vp = { x: c.x, y: c.y };
            } else {
              const r = nav.viewportRect;
              if (r && r.x != null && r.width != null) {
                vp = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
              }
            }
          } catch {}
          return {
            canvasRect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
            dpr: window.devicePixelRatio || 1,
            viewport: vp,
            zoom: typeof nav.zoom === 'number' ? nav.zoom : null,
          };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (canvasState?.__error) {
      throw new Error(canvasState.__error + (canvasState.stack ? '\n' + canvasState.stack : ''));
    }

    const { canvasRect, dpr } = canvasState;
    const beforeZoom = Number.isFinite(canvasState.zoom) ? canvasState.zoom : null;
    const beforeCenter =
      canvasState.viewport && canvasState.viewport.x != null && canvasState.viewport.y != null
        ? { x: canvasState.viewport.x, y: canvasState.viewport.y }
        : null;

    if (bbox) {
      const fit = computeCameraFit(bbox, { width: canvasRect.width, height: canvasRect.height });
      const applyRes = await session.evaluate(
        `(() => {
          try {
            const app = window.ds?.store?.objectBuilder?.getApp?.();
            const nav = app?.navigationService;
            if (!nav) return { __error: 'navigation service unavailable' };
            nav.setViewportCenter(${fit.center.x}, ${fit.center.y});
            if (typeof nav.setZoomManual === 'function') nav.setZoomManual(${fit.zoom});
            else if (typeof nav.setZoom === 'function') nav.setZoom(${fit.zoom});
            return { ok: true };
          } catch (e) { return { __error: String(e), stack: e.stack }; }
        })()`
      );
      if (applyRes?.__error) {
        throw new Error(applyRes.__error + (applyRes.stack ? '\n' + applyRes.stack : ''));
      }
      await new Promise((r) => setTimeout(r, 700));
      applied = { center: { x: fit.center.x, y: fit.center.y }, zoom: fit.zoom };
    }

    let buf;
    try {
      buf = await session.screenshot({
        clip: { x: canvasRect.x, y: canvasRect.y, width: canvasRect.width, height: canvasRect.height },
        type: format,
        ...(format === 'jpeg' ? { quality } : {}),
        animations: 'disabled',
        caret: 'hide',
      });
    } finally {
      if (bbox) {
        // RCA: nav.zoom is a getter-only prototype accessor — a bare write is
        // a silent no-op, so the camera goes back via setViewportCenter +
        // setZoomManual/setZoom, never via a nav.zoom assignment.
        try {
          const restoreRes = await session.evaluate(
            `(() => {
              try {
                const app = window.ds?.store?.objectBuilder?.getApp?.();
                const nav = app?.navigationService;
                if (!nav) return { __error: 'navigation service unavailable' };
                ${beforeCenter ? `nav.setViewportCenter(${beforeCenter.x}, ${beforeCenter.y});` : ''}
                ${beforeZoom != null ? `if (typeof nav.setZoomManual === 'function') nav.setZoomManual(${beforeZoom}); else if (typeof nav.setZoom === 'function') nav.setZoom(${beforeZoom});` : ''}
                return { ok: true };
              } catch (e) { return { __error: String(e), stack: e.stack }; }
            })()`
          );
          if (restoreRes?.__error) throw new Error(restoreRes.__error);
          await new Promise((r) => setTimeout(r, 700));
          if (beforeCenter) {
            const state = await session.evaluate(
              `(() => {
                try {
                  const app = window.ds?.store?.objectBuilder?.getApp?.();
                  const nav = app?.navigationService;
                  if (!nav) return { __error: 'navigation service unavailable' };
                  let x = null;
                  let y = null;
                  try {
                    const c = nav.center;
                    if (c && c.x != null && c.y != null) {
                      x = c.x;
                      y = c.y;
                    } else {
                      const r = nav.viewportRect;
                      if (r && r.x != null && r.width != null) {
                        x = r.x + r.width / 2;
                        y = r.y + r.height / 2;
                      }
                    }
                  } catch {}
                  return { zoom: typeof nav.zoom === 'number' ? nav.zoom : null, x, y };
                } catch (e) { return { __error: String(e), stack: e.stack }; }
              })()`
            );
            if (state?.__error) throw new Error(state.__error);
            if (state && beforeZoom != null && state.zoom != null && state.x != null && state.y != null) {
              const zoomOk = Math.abs(state.zoom - beforeZoom) <= 1e-6;
              const centerOk =
                Math.abs(state.x - beforeCenter.x) <= 0.01 &&
                Math.abs(state.y - beforeCenter.y) <= 0.01;
              restored = zoomOk && centerOk;
            } else {
              restored = false;
            }
          }
        } catch {
          restored = false;
        }
      }
    }

    const dims = decodeBitmapDims(buf) || {
      width: Math.round(canvasRect.width * dpr),
      height: Math.round(canvasRect.height * dpr),
    };
    return {
      __image: {
        data: buf.toString('base64'),
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
      },
      width: dims.width,
      height: dims.height,
      bytes: buf.length,
      dpr,
      canvasRect,
      restored,
      applied: applied ?? null,
    };
  } finally {
    await session.release();
  }
}

export function screenshotBoard(boardId, opts = {}) {
  const run = screenshotChain.then(() => screenshotBoardImpl(boardId, opts));
  screenshotChain = run.catch(() => {});
  return run;
}
