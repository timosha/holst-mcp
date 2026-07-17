// Holst-specific helpers: open Chromium session, run /gapi/* with bearer, dump yDoc, etc.

import { browserManager } from './cdp.js';
import {
  createBoardCache,
  buildBoardSummary,
  searchInBoardContent,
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
 *   objs.getDocId(objectId)  — get the documentId field of an object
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
      add(fields, id) {
        backend.add(fields, false, id);
      },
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
    };
  }
`;

function invalidateBoardCache(boardId) {
  boardCache.invalidate(boardId);
}

function getCachedBoard(boardId) {
  return boardCache.get(boardId);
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
export async function addSticker(boardId, { text, x, y, width = 192, height = 192, color = 'yellow' }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const Yjs = window.Yjs;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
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
            parentId: null,
          };
          const yText = new Yjs.Text();
          yText.insert(0, ${JSON.stringify(text)});
          yDocs.set(newDocId, yText);
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error + (result.stack ? '\n' + result.stack : ''));
    return result;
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
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const Yjs = window.Yjs;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
          const docId = objs.getDocId(${JSON.stringify(objectId)});
          if (!docId) return { __error: 'object not found or has no documentId: ' + ${JSON.stringify(objectId)} };
          const yText = yDocs.get(docId);
          if (yText && typeof yText.delete === 'function' && typeof yText.insert === 'function') {
            if (yText.length > 0) yText.delete(0, yText.length);
            yText.insert(0, ${JSON.stringify(text)});
          } else {
            const fresh = new Yjs.Text();
            fresh.insert(0, ${JSON.stringify(text)});
            yDocs.set(docId, fresh);
          }
          objs.update(${JSON.stringify(objectId)}, { updated: { a: 0, t: Date.now() } });
          return { ok: true, id: ${JSON.stringify(objectId)}, documentId: docId };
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
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const Yjs = window.Yjs;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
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
            parentId: null,
          };
          const yText = new Yjs.Text();
          yText.insert(0, ${JSON.stringify(text)});
          yDocs.set(newDocId, yText);
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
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
 * Add a simple-text label (typed via T in UI). Sized automatically by content.
 */
export async function addSimpleText(boardId, { text, x, y }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const Yjs = window.Yjs;
          const objs = getObjectsAccessor();
          const yDocs = yDoc.getMap('documents');
          const newId = (window.crypto || crypto).randomUUID();
          const newDocId = (window.crypto || crypto).randomUUID();
          const fields = {
            type: 'simple-text',
            position: { x: ${Number(x)}, y: ${Number(y)} },
            documentId: newDocId,
            zIndex: objs.maxZ() + 1,
            created: { a: 0, t: Date.now() },
            updated: null,
            parentId: null,
          };
          const yText = new Yjs.Text();
          yText.insert(0, ${JSON.stringify(text)});
          yDocs.set(newDocId, yText);
          objs.add(fields, newId);
          return { ok: true, id: newId, documentId: newDocId };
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
 * Add an arrow connecting two points. Each endpoint can either be a free point {x, y}
 * or attached to an object: { objectId, relativePoint: {x, y} } where relativePoint
 * is normalized 0..1 within the object's bounds.
 */
export async function addArrow(boardId, {
  start,           // { x, y } | { objectId, relativePoint: {x, y} }
  end,
  arrowType = 'elbow',  // 'elbow' | 'straight' | 'curved'
  strokeColor = 'gray10',
}) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const Yjs = window.Yjs;
          const objs = getObjectsAccessor();
          const newId = (window.crypto || crypto).randomUUID();
          const start = ${JSON.stringify(start)};
          const end = ${JSON.stringify(end)};
          // Normalize endpoints to Holst format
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
 * Move an existing object to new coordinates.
 */
export async function moveObject(boardId, objectId, { x, y }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          objs.update(${JSON.stringify(objectId)}, {
            position: { x: ${Number(x)}, y: ${Number(y)} },
            updated: { a: 0, t: Date.now() },
          });
          return { ok: true, id: ${JSON.stringify(objectId)}, position: { x: ${Number(x)}, y: ${Number(y)} } };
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
 * Set fill / stroke color on an object that supports it (shape, sticker, arrow).
 */
export async function setColor(boardId, objectId, { fillColor, strokeColor }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const update = {};
          ${fillColor ? `update.fillColor = { color: ${JSON.stringify(fillColor)}, opacity: 1 };` : ''}
          ${strokeColor ? `update.strokeColor = { color: ${JSON.stringify(strokeColor)}, opacity: 1 };` : ''}
          update.updated = { a: 0, t: Date.now() };
          objs.update(${JSON.stringify(objectId)}, update);
          return { ok: true, id: ${JSON.stringify(objectId)} };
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
 * Add a frame — a large container with a labelText (NOT a Y.Text document, just a field).
 * Frames are typically used to group content visually.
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
 * Resize an object (shape / sticker).
 */
export async function resizeObject(boardId, objectId, { width, height }) {
  invalidateBoardCache(boardId);
  const session = await getBoardSession(boardId);
  try {
    const result = await session.evaluate(
      `(() => {
        ${OBJECTS_HELPER}
        try {
          const objs = getObjectsAccessor();
          const update = {};
          ${width ? `update.width = ${Number(width)};` : ''}
          ${height ? `update.height = ${Number(height)};` : ''}
          update.updated = { a: 0, t: Date.now() };
          objs.update(${JSON.stringify(objectId)}, update);
          return { ok: true, id: ${JSON.stringify(objectId)} };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    if (result?.__error) throw new Error(result.__error);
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
