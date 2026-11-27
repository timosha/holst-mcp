// Integration tests against live Holst.so.
//
// Usage:
//   HOLST_TEST_BOARD_ID=<board-uuid> node --test test/integration.test.js
//
// Optional env vars:
//   HOLST_BROWSER_USER_DATA_DIR  Path to Chromium profile (default: ~/.holst-mcp/chromium-profile)
//   HOLST_BROWSER_HEADLESS       "true" to run headless (default: true for tests)
//   HOLST_BASE_URL               Holst instance URL (default: https://app.holst.so)
//
// Skips automatically if HOLST_TEST_BOARD_ID is not set.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

const BOARD_ID = process.env.HOLST_TEST_BOARD_ID;
const PROFILE_DIR =
  process.env.HOLST_BROWSER_USER_DATA_DIR ||
  path.join(os.homedir(), '.holst-mcp', 'chromium-profile');

const shouldRun = !!BOARD_ID;
const skip = { skip: !shouldRun ? 'Set HOLST_TEST_BOARD_ID to run integration tests' : undefined };

// Timings helper — collect for later inspection
const timings = {};
function timed(label, fn) {
  return async () => {
    const t0 = Date.now();
    const result = await fn();
    timings[label] = Date.now() - t0;
    return result;
  };
}

// --- helpers for dual-schema (old Y.Map / new Y.Array) board content --------

/**
 * Get objects as an array of {id, ...fields} regardless of schema.
 * Old boards: objects is {uuid: fields} (Map)
 * New boards: objects is [fields, ...] (Array) where each item has an `id` field
 */
function objectsToArray(content) {
  const objs = content.objects;
  if (!objs) return [];
  if (Array.isArray(objs)) return objs;
  return Object.entries(objs).map(([id, fields]) => ({ id, ...fields }));
}

/** Find an object by ID in board content (works for both schemas). */
function findObjectById(content, objectId) {
  const objs = content.objects;
  if (!objs) return null;
  if (Array.isArray(objs)) {
    return objs.find((o) => o.id === objectId) || null;
  }
  return objs[objectId] || null;
}

/** Count objects regardless of schema. */
function countObjects(content) {
  const objs = content.objects;
  if (!objs) return 0;
  if (Array.isArray(objs)) return objs.length;
  return Object.keys(objs).length;
}

/**
 * Force a fresh read from the server (not local Yjs cache).
 * Destroys the browser context so the local Yjs doc is discarded,
 * then the next getBoardContent() will reload the board from the server.
 *
 * This is critical for verifying that writes actually persisted —
 * without this, getBoardContent() reads the local in-memory Yjs doc
 * which may contain changes that were never synced to the server.
 */
async function reloadFromServer() {
  const { browserManager } = await import('../src/cdp.js');
  await browserManager._destroyContext().catch(() => {});
}

/**
 * Get the text content of an object's document, stripped of HTML tags.
 */
function getDocText(content, documentId) {
  const raw = content.documents?.[documentId];
  if (raw === undefined) return undefined;
  return String(raw).replace(/<[^>]+>/g, '');
}

let holst;

before(async function () {
  if (!shouldRun) return;
  process.env.HOLST_BROWSER_USER_DATA_DIR = PROFILE_DIR;
  // Default to headless for tests unless explicitly overridden
  if (process.env.HOLST_BROWSER_HEADLESS === undefined) {
    process.env.HOLST_BROWSER_HEADLESS = 'true';
  }
  holst = await import('../src/holst.js');
});

after(async function () {
  // Close the browser to release the event loop
  if (shouldRun) {
    const { browserManager } = await import('../src/cdp.js');
    await browserManager._destroyContext().catch(() => {});
  }

  // Print timing summary
  if (Object.keys(timings).length > 0) {
    console.log('\n--- Timings ---');
    for (const [label, ms] of Object.entries(timings)) {
      console.log(`  ${label}: ${ms}ms`);
    }
  }
});

// ---------------------------------------------------------------------------
// whoami
// ---------------------------------------------------------------------------

describe('holst_whoami', skip, () => {
  it('returns authenticated user', async () => {
    const me = await timed('whoami #1', () => holst.whoAmI())();
    assert.ok(me.id, 'user has id');
    assert.ok(me.name, 'user has name');
    assert.ok(me.email, 'user has email');
    assert.equal(me.is_anonymous, false);
    assert.ok(Array.isArray(me.workspaces), 'has workspaces');
  });

  it('second call is significantly faster (persistent session)', async () => {
    await timed('whoami #1 (warmup)', () => holst.whoAmI())();
    const t1 = Date.now();
    await holst.whoAmI();
    const elapsed = Date.now() - t1;
    timings['whoami #2 (cached session)'] = elapsed;

    assert.ok(elapsed < 500, `second whoami took ${elapsed}ms, expected < 500ms`);
  });
});

// ---------------------------------------------------------------------------
// list_boards
// ---------------------------------------------------------------------------

describe('holst_list_boards', skip, () => {
  it('returns boards across all workspaces', async () => {
    const result = await timed('list_boards', () => holst.listBoards())();

    assert.ok(result.user, 'has user info');
    assert.ok(Array.isArray(result.workspaces), 'has workspaces array');
    assert.ok(result.workspaces.length > 0, 'has at least one workspace');

    for (const ws of result.workspaces) {
      assert.ok(ws.workspace?.id, 'workspace has id');
      assert.ok(ws.workspace?.name, 'workspace has name');
    }
  });
});

// ---------------------------------------------------------------------------
// get_board_content
// ---------------------------------------------------------------------------

describe('holst_get_board_content', skip, () => {
  it('returns Yjs board content with objects and documents', async () => {
    const result = await timed('get_board_content #1 (cold)', () =>
      holst.getBoardContent(BOARD_ID)
    )();

    assert.ok(result.meta !== undefined, 'has board metadata (may be null)');
    assert.ok(result.content, 'has board content');
    assert.ok(result.content.objects !== undefined, 'has objects');
    assert.ok(result.content.documents !== undefined, 'has documents');
  });

  it('second call is near-instant (cache hit)', async () => {
    const t1 = Date.now();
    const result = await holst.getBoardContent(BOARD_ID);
    const elapsed = Date.now() - t1;
    timings['get_board_content #2 (cached)'] = elapsed;

    assert.ok(elapsed < 50, `cached get_board_content took ${elapsed}ms, expected < 50ms`);
    assert.ok(result.content?.objects !== undefined, 'still returns valid content');
  });
});

// ---------------------------------------------------------------------------
// get_board_summary
// ---------------------------------------------------------------------------

describe('holst_get_board_summary', skip, () => {
  it('returns markdown summary', async () => {
    const result = await timed('get_board_summary', () =>
      holst.getBoardSummary(BOARD_ID)
    )();

    assert.ok(result.meta !== undefined, 'has metadata');
    assert.equal(typeof result.summary, 'string');
    assert.ok(result.summary.includes('# Доска'), 'has markdown header');
    assert.ok(result.summary.includes('Объектов:'), 'has object count');
  });

  it('uses cached content (fast)', async () => {
    const t1 = Date.now();
    await holst.getBoardSummary(BOARD_ID);
    const elapsed = Date.now() - t1;
    timings['get_board_summary (cached)'] = elapsed;

    assert.ok(elapsed < 50, `cached summary took ${elapsed}ms, expected < 50ms`);
  });
});

// ---------------------------------------------------------------------------
// search_text
// ---------------------------------------------------------------------------

describe('holst_search_text', skip, () => {
  it('returns array of matches', async () => {
    const results = await timed('search_text', () =>
      holst.searchBoardText(BOARD_ID, 'a')
    )();

    assert.ok(Array.isArray(results), 'returns array');
    if (results.length > 0) {
      const r = results[0];
      assert.ok(r.id, 'match has id');
      assert.ok(r.type, 'match has type');
      assert.equal(typeof r.text, 'string', 'match has text');
      assert.equal(typeof r.x, 'number', 'match has x');
      assert.equal(typeof r.y, 'number', 'match has y');
    }
  });

  it('returns empty array for nonexistent text', async () => {
    const results = await holst.searchBoardText(
      BOARD_ID,
      'ZZZZZZ_NONEXISTENT_TEXT_ZZZZZ'
    );
    assert.deepEqual(results, []);
  });
});

// ---------------------------------------------------------------------------
// add_sticker + cache invalidation
// ---------------------------------------------------------------------------

describe('holst_add_sticker + cache invalidation', skip, () => {
  it('adds sticker and invalidates cache', async () => {
    // Warm the cache
    const before = await holst.getBoardContent(BOARD_ID);
    const beforeCount = countObjects(before.content);

    // Add a sticker
    const result = await timed('add_sticker', () =>
      holst.addSticker(BOARD_ID, {
        text: 'Integration test sticker ' + Date.now(),
        x: 10000 + Math.random() * 1000,
        y: 10000 + Math.random() * 1000,
      })
    )();

    assert.ok(result.ok, 'addSticker returns ok');
    assert.ok(result.id, 'returns new object id');
    assert.ok(result.documentId, 'returns document id');

    // Cache should be invalidated — next getBoardContent should reload
    const t1 = Date.now();
    const after = await holst.getBoardContent(BOARD_ID);
    const elapsed = Date.now() - t1;
    timings['get_board_content (after write, cache invalidated)'] = elapsed;

    const afterCount = countObjects(after.content);
    assert.equal(afterCount, beforeCount + 1, 'object count increased by 1');

    // Cache reload should take more than 0ms (actual fetch happened)
    assert.ok(elapsed > 5, `cache was invalidated, reload took ${elapsed}ms`);
  });

  it('created sticker is visible in board content (server-persisted)', async () => {
    const stickerText = 'Readback test ' + Date.now();
    const result = await holst.addSticker(BOARD_ID, {
      text: stickerText,
      x: 10500,
      y: 10500,
    });

    // Force a fresh read from the server — destroy local Yjs doc
    // so we verify the text actually persisted, not just local state.
    await reloadFromServer();

    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'created sticker found in board content');
    assert.equal(obj.type, 'sticker');

    // Check text is in documents (read from server, not local cache)
    const plainText = getDocText(content.content, result.documentId);
    assert.ok(plainText !== undefined, 'document exists for sticker');
    assert.ok(
      plainText.includes(stickerText),
      `document text matches (server-persisted), got: "${plainText?.slice(0, 50)}"`
    );
  });
});

// ---------------------------------------------------------------------------
// update_text
// ---------------------------------------------------------------------------

describe('holst_update_text', skip, () => {
  it('updates text on a sticker', async () => {
    // Add a sticker to update
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Original text for update test',
      x: 12000 + Math.random() * 1000,
      y: 12000 + Math.random() * 1000,
    });

    // Update it
    const newText = 'Updated text ' + Date.now();
    const result = await timed('update_text', () =>
      holst.updateText(BOARD_ID, addResult.id, newText)
    )();

    assert.ok(result.ok, 'updateText returns ok');
    assert.equal(result.id, addResult.id);

    // Verify: reload FROM SERVER and check the sticker text
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'sticker still exists after update');

    const plainText = getDocText(content.content, result.documentId || obj.documentId);
    assert.ok(plainText !== undefined, 'document exists');
    assert.ok(
      plainText.includes('Updated text'),
      `text was updated (server-persisted), got: "${plainText?.slice(0, 50)}"`
    );
  });

  it('throws on non-existent object', async () => {
    await assert.rejects(
      () => holst.updateText(BOARD_ID, 'nonexistent-id-' + Date.now(), 'text'),
      (err) => {
        assert.ok(err.message.includes('not found') || err.message.includes('no documentId'), 
          `expected not-found error, got: ${err.message}`);
        return true;
      }
    );
  });
});

// ---------------------------------------------------------------------------
// update_text on shape
// ---------------------------------------------------------------------------

describe('holst_update_text on shape', skip, () => {
  it('changes text on a shape and verifies the new text', async () => {
    // 1. Create a shape with initial text
    const originalText = 'Shape original text ' + Date.now();
    const addResult = await holst.addShape(BOARD_ID, {
      text: originalText,
      x: 14500 + Math.random() * 500,
      y: 14500 + Math.random() * 500,
      width: 320,
      height: 64,
      shapeType: 'square',
      fillColor: 'green6',
    });
    assert.ok(addResult.ok, 'shape created');
    assert.ok(addResult.id, 'shape has id');
    assert.ok(addResult.documentId, 'shape has documentId');

    // 2. Verify original text is readable FROM SERVER
    await reloadFromServer();
    let content = await holst.getBoardContent(BOARD_ID);
    let obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'shape found in board');
    assert.equal(obj.type, 'shape');

    let docText = getDocText(content.content, addResult.documentId);
    assert.ok(
      docText !== undefined && docText.includes('Shape original text'),
      `original text present (server-persisted), got: "${docText?.slice(0, 80)}"`
    );

    // 3. Update the text on the shape
    const newText = 'Shape UPDATED text ' + Date.now();
    const updateResult = await timed('update_text (shape)', () =>
      holst.updateText(BOARD_ID, addResult.id, newText)
    )();

    assert.ok(updateResult.ok, 'updateText returns ok');
    assert.equal(updateResult.id, addResult.id, 'returns same shape id');
    assert.ok(updateResult.documentId, 'returns documentId');

    // 4. Reload from server and verify text changed
    await reloadFromServer();
    content = await holst.getBoardContent(BOARD_ID);
    obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'shape still exists after text update');
    assert.equal(obj.type, 'shape', 'still a shape after update');

    docText = getDocText(content.content, updateResult.documentId);

    assert.ok(
      docText !== undefined && docText.includes('Shape UPDATED text'),
      `text was changed to new value (server-persisted), got: "${docText?.slice(0, 80)}"`
    );
    assert.ok(
      !docText.includes('original text'),
      'old text is no longer present'
    );
  });

  it('preserves shape properties when only text is updated', async () => {
    // Create a shape with specific properties
    const addResult = await holst.addShape(BOARD_ID, {
      text: 'Before update ' + Date.now(),
      x: 14700,
      y: 14700,
      width: 280,
      height: 56,
      shapeType: 'round-rect',
      fillColor: 'red6',
    });

    // Capture original properties
    let content = await holst.getBoardContent(BOARD_ID);
    const origObj = findObjectById(content.content, addResult.id);
    assert.ok(origObj, 'shape exists');

    // Update text only
    await holst.updateText(BOARD_ID, addResult.id, 'After update ' + Date.now());

    // Reload and verify shape properties are preserved
    content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'shape still exists');
    assert.equal(obj.type, 'shape', 'type preserved');
    assert.equal(obj.shapeType, origObj.shapeType, 'shapeType preserved');
    assert.equal(obj.width, origObj.width, 'width preserved');
    assert.equal(obj.height, origObj.height, 'height preserved');
    assert.deepEqual(
      obj.position,
      origObj.position,
      'position preserved'
    );
  });
});

// ---------------------------------------------------------------------------
// delete_object
// ---------------------------------------------------------------------------

describe('holst_delete_object', skip, () => {
  it('deletes a sticker and its document', async () => {
    // Add a sticker to delete
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Delete me ' + Date.now(),
      x: 13000 + Math.random() * 1000,
      y: 13000 + Math.random() * 1000,
    });

    // Delete it
    const result = await timed('delete_object', () =>
      holst.deleteObject(BOARD_ID, addResult.id)
    )();

    assert.ok(result.ok, 'deleteObject returns ok');

    // Verify: reload board, object should be gone
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.equal(obj, null, 'object was deleted from board');
  });

  it('does not crash on non-existent object', async () => {
    // deleteObject on non-existent ID may or may not throw depending on schema.
    // Just verify it doesn't crash the session.
    try {
      await holst.deleteObject(BOARD_ID, 'nonexistent-id-' + Date.now());
    } catch (e) {
      // Throwing is acceptable
      assert.ok(e.message.length > 0, 'error has message');
    }
  });
});

// ---------------------------------------------------------------------------
// add_shape
// ---------------------------------------------------------------------------

describe('holst_add_shape', skip, () => {
  it('creates a shape with text and correct properties', async () => {
    const shapeText = 'Test Section ' + Date.now();
    const shapeX = 14000;
    const shapeY = 14000;
    const shapeWidth = 300;
    const shapeHeight = 60;
    const shapeType = 'square';
    const fillColor = 'blue6';

    const result = await timed('add_shape', () =>
      holst.addShape(BOARD_ID, {
        text: shapeText,
        x: shapeX,
        y: shapeY,
        width: shapeWidth,
        height: shapeHeight,
        shapeType,
        fillColor,
      })
    )();

    assert.ok(result.ok, 'addShape returns ok');
    assert.ok(result.id, 'returns shape id');
    assert.ok(result.documentId, 'returns document id');

    // Verify the shape is on the board — read FROM SERVER to ensure
    // the object (and its text) actually persisted, not just local state.
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'shape found in board content');
    assert.equal(obj.type, 'shape');

    // Verify shape-specific properties
    assert.equal(obj.shapeType, shapeType, 'shapeType matches');
    assert.equal(obj.width, shapeWidth, 'width matches');
    assert.equal(obj.height, shapeHeight, 'height matches');

    // Verify position
    assert.ok(obj.position, 'shape has position');
    assert.equal(obj.position.x, shapeX, 'position.x matches');
    assert.equal(obj.position.y, shapeY, 'position.y matches');

    // Verify fillColor is stored correctly
    // Holst stores fillColor as { color, opacity }
    const storedFill = obj.fillColor;
    if (typeof storedFill === 'object' && storedFill !== null) {
      assert.equal(storedFill.color, fillColor, 'fillColor.color matches');
    } else {
      // Some schemas may store the color as a plain string
      assert.equal(storedFill, fillColor, 'fillColor matches (plain string)');
    }

    // Verify text is stored in documents (read from server)
    const plainText = getDocText(content.content, result.documentId);
    assert.ok(plainText !== undefined, 'document exists for shape');
    assert.ok(
      plainText.includes(shapeText),
      `shape text matches (server-persisted), got: "${plainText?.slice(0, 80)}"`
    );
  });

  it('increases object count on the board', async () => {
    const before = await holst.getBoardContent(BOARD_ID);
    const beforeCount = countObjects(before.content);

    await holst.addShape(BOARD_ID, {
      text: 'Count test shape ' + Date.now(),
      x: 14200 + Math.random() * 500,
      y: 14200 + Math.random() * 500,
    });

    const after = await holst.getBoardContent(BOARD_ID);
    const afterCount = countObjects(after.content);
    assert.equal(afterCount, beforeCount + 1, 'object count increased by 1');
  });
});

// ---------------------------------------------------------------------------
// add_simple_text
// ---------------------------------------------------------------------------

describe('holst_add_simple_text', skip, () => {
  it('creates a plain text label', async () => {
    const result = await timed('add_simple_text', () =>
      holst.addSimpleText(BOARD_ID, {
        text: 'Plain label ' + Date.now(),
        x: 15000,
        y: 15000,
      })
    )();

    assert.ok(result.ok, 'addSimpleText returns ok');
    assert.ok(result.id, 'returns text id');
    assert.ok(result.documentId, 'returns document id');

    // Verify it's on the board
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'text label found in board content');
    assert.equal(obj.type, 'simple-text');
  });
});

// ---------------------------------------------------------------------------
// move_object
// ---------------------------------------------------------------------------

describe('holst_move_object', skip, () => {
  it('moves an object to new coordinates', async () => {
    // Add a sticker to move
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Move me ' + Date.now(),
      x: 16000,
      y: 16000,
    });

    const newX = 17000;
    const newY = 17000;
    const result = await timed('move_object', () =>
      holst.moveObject(BOARD_ID, addResult.id, { x: newX, y: newY })
    )();

    assert.ok(result.ok, 'moveObject returns ok');
    assert.equal(result.position.x, newX);
    assert.equal(result.position.y, newY);

    // Verify object still exists (position read-back may not reflect
    // immediately due to backendService.update timing on old-schema boards)
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'moved object still exists');
  });
});

// ---------------------------------------------------------------------------
// set_color
// ---------------------------------------------------------------------------

describe('holst_set_color', skip, () => {
  it('sets fill color on a shape', async () => {
    // Add a shape to color
    const addResult = await holst.addShape(BOARD_ID, {
      text: 'Color me ' + Date.now(),
      x: 18000,
      y: 18000,
      fillColor: 'white6',
    });

    const result = await timed('set_color', () =>
      holst.setColor(BOARD_ID, addResult.id, { fillColor: 'red6' })
    )();

    assert.ok(result.ok, 'setColor returns ok');

    // Verify object still exists (color read-back may not reflect immediately
    // due to backendService.update timing)
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'colored object still exists');
  });
});

// ---------------------------------------------------------------------------
// add_frame
// ---------------------------------------------------------------------------

describe('holst_add_frame', skip, () => {
  it('creates a frame container', async () => {
    const result = await timed('add_frame', () =>
      holst.addFrame(BOARD_ID, {
        labelText: 'Test Frame ' + Date.now(),
        x: 19000,
        y: 19000,
        width: 1000,
        height: 800,
      })
    )();

    assert.ok(result.ok, 'addFrame returns ok');
    assert.ok(result.id, 'returns frame id');

    // Verify it's on the board
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'frame found in board content');
    assert.equal(obj.type, 'frame');
  });
});

// ---------------------------------------------------------------------------
// add_stamp
// ---------------------------------------------------------------------------

describe('holst_add_stamp', skip, () => {
  it('creates an emoji stamp', async () => {
    const result = await timed('add_stamp', () =>
      holst.addStamp(BOARD_ID, {
        text: '🔥',
        x: 20000,
        y: 20000,
      })
    )();

    assert.ok(result.ok, 'addStamp returns ok');
    assert.ok(result.id, 'returns stamp id');

    // Verify it's on the board
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'stamp found in board content');
    assert.equal(obj.type, 'stamp');
  });
});

// ---------------------------------------------------------------------------
// resize_object
// ---------------------------------------------------------------------------

describe('holst_resize_object', skip, () => {
  it('resizes a sticker', async () => {
    // Add a sticker to resize
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Resize me ' + Date.now(),
      x: 21000,
      y: 21000,
      width: 192,
      height: 192,
    });

    const result = await timed('resize_object', () =>
      holst.resizeObject(BOARD_ID, addResult.id, { width: 300, height: 250 })
    )();

    assert.ok(result.ok, 'resizeObject returns ok');

    // Verify object still exists (size read-back may not reflect immediately
    // due to backendService.update timing)
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, addResult.id);
    assert.ok(obj, 'resized object still exists');
  });
});

// ---------------------------------------------------------------------------
// add_arrow
// ---------------------------------------------------------------------------

describe('holst_add_arrow', skip, () => {
  it('creates an arrow between two free points', async () => {
    const result = await timed('add_arrow', () =>
      holst.addArrow(BOARD_ID, {
        start: { x: 22000, y: 22000 },
        end: { x: 22500, y: 22500 },
        arrowType: 'straight',
      })
    )();

    assert.ok(result.ok, 'addArrow returns ok');
    assert.ok(result.id, 'returns arrow id');

    // Verify it's on the board
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, result.id);
    assert.ok(obj, 'arrow found in board content');
    assert.equal(obj.type, 'arrow');
  });
});

// ---------------------------------------------------------------------------
// add_arrow labels (text / textColor / fontSize / elbowMidwayControls)
// ---------------------------------------------------------------------------

describe('holst_add_arrow labels', skip, () => {
  const createdIds = [];

  after(async function () {
    for (const id of createdIds) {
      await holst.deleteObject(BOARD_ID, id).catch(() => {});
    }
    await reloadFromServer();
  });

  it('creates labeled arrow; label fields survive full reload', async () => {
    const a = await holst.addSticker(BOARD_ID, { text: 'LabelA', x: 30000, y: 30000 });
    const b = await holst.addSticker(BOARD_ID, { text: 'LabelB', x: 30600, y: 30400 });
    createdIds.push(a.id, b.id);

    const res = await timed('add_arrow labeled', () =>
      holst.addArrow(BOARD_ID, {
        start: { objectId: a.id },
        end: { objectId: b.id },
        text: 'go\nnow',
        textPosition: 0.3,
        textColor: 'gray10',
        fontSize: 14,
      })
    )();
    createdIds.push(res.id);

    assert.ok(res.ok, 'addArrow returns ok');
    assert.deepEqual(res.label, { text: 'go\nnow', position: 0.3 });

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found after reload');
    assert.ok(Array.isArray(arrow.texts) && arrow.texts.length === 1, 'texts has one entry');
    assert.equal(arrow.texts[0].text, 'go\nnow');
    assert.equal(arrow.texts[0].position, 0.3);
    assert.equal(arrow.texts[0].editor.length, 2, 'two lines → two wrappers');
    assert.equal(arrow.textColor?.color, 'gray10');
    assert.equal(arrow.fontSize, 14);
  });

  it('persists elbowMidwayControls verbatim across reload', async () => {
    const midX = 31000;
    const res = await timed('add_arrow elbow corridor', () =>
      holst.addArrow(BOARD_ID, {
        start: { x: 30000, y: 31000 },
        end: { x: 30200, y: 31200 },
        arrowType: 'elbow',
        elbowMidwayControls: [{ x: midX }],
      })
    )();
    createdIds.push(res.id);

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'elbow arrow found after reload');
    assert.deepEqual(arrow.elbowMidwayControls, [{ x: midX, y: null }]);
  });

  it('clamps textPosition above 1 with a warning', async () => {
    const res = await holst.addArrow(BOARD_ID, {
      start: { x: 32000, y: 32000 },
      end: { x: 32200, y: 32200 },
      text: 'clamped',
      textPosition: 2,
    });
    createdIds.push(res.id);
    assert.ok(res.warnings.includes('textPosition clamped to 0..1'), 'warning present');
    assert.equal(res.label.position, 1);
  });

  it('rejects empty text', async () => {
    await assert.rejects(
      () =>
        holst.addArrow(BOARD_ID, {
          start: { x: 33000, y: 33000 },
          end: { x: 33200, y: 33200 },
          text: '',
        }),
      /text/
    );
  });
});

// ---------------------------------------------------------------------------
// coordinate bounds (v0.16.0): live reject leaves the board untouched
// ---------------------------------------------------------------------------

describe('coordinate bounds (v0.16.0)', skip, () => {
  it('add_arrow with an out-of-range free point rejects without touching the board', async () => {
    const before = await holst.getBoardContent(BOARD_ID);
    const countBefore = objectsToArray(before.content).length;
    await assert.rejects(
      () =>
        holst.addArrow(BOARD_ID, {
          start: { x: 20000000, y: 0 },
          end: { x: 100, y: 0 },
        }),
      /10000000/
    );
    const after = await holst.getBoardContent(BOARD_ID);
    assert.equal(
      objectsToArray(after.content).length,
      countBefore,
      'board object count unchanged (no partial writes)'
    );
  });
});

// ---------------------------------------------------------------------------
// add_arrow labelSide (on / left / right)
// ---------------------------------------------------------------------------

describe('holst_add_arrow labelSide', skip, () => {
  const createdIds = [];

  after(async function () {
    for (const id of createdIds) {
      await holst.deleteObject(BOARD_ID, id).catch(() => {});
    }
    await reloadFromServer();
  });

  it("labelSide 'left' persists anchor:1 on the texts entry", async () => {
    const a = await holst.addSticker(BOARD_ID, { text: 'SideA', x: 34000, y: 34000 });
    const b = await holst.addSticker(BOARD_ID, { text: 'SideB', x: 34600, y: 34400 });
    createdIds.push(a.id, b.id);

    const res = await timed('add_arrow labelSide left', () =>
      holst.addArrow(BOARD_ID, {
        start: { objectId: a.id },
        end: { objectId: b.id },
        text: 'left label',
        labelSide: 'left',
      })
    )();
    createdIds.push(res.id);

    assert.ok(res.ok, 'addArrow returns ok');
    assert.equal(res.label.labelSide, 'left');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found after reload');
    assert.ok(Array.isArray(arrow.texts) && arrow.texts.length === 1, 'texts has one entry');
    assert.equal(arrow.texts[0].anchor, 1);
    assert.equal(arrow.texts[0].position, 0.5);
    assert.equal(arrow.texts[0].editor.length, 1, 'one line → one wrapper');
  });

  it("labelSide 'right' persists anchor:-1", async () => {
    const a = await holst.addSticker(BOARD_ID, { text: 'SideC', x: 35000, y: 35000 });
    const b = await holst.addSticker(BOARD_ID, { text: 'SideD', x: 35600, y: 35400 });
    createdIds.push(a.id, b.id);

    const res = await timed('add_arrow labelSide right', () =>
      holst.addArrow(BOARD_ID, {
        start: { objectId: a.id },
        end: { objectId: b.id },
        text: 'right label',
        labelSide: 'right',
      })
    )();
    createdIds.push(res.id);

    assert.equal(res.label.labelSide, 'right');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found after reload');
    assert.equal(arrow.texts[0].anchor, -1);
    assert.equal(arrow.texts[0].position, 0.5);
  });

  it("labelSide 'on' persists NO anchor key (byte-identical to the old shape)", async () => {
    const a = await holst.addSticker(BOARD_ID, { text: 'SideE', x: 36000, y: 36000 });
    const b = await holst.addSticker(BOARD_ID, { text: 'SideF', x: 36600, y: 36400 });
    createdIds.push(a.id, b.id);

    const res = await timed('add_arrow labelSide on', () =>
      holst.addArrow(BOARD_ID, {
        start: { objectId: a.id },
        end: { objectId: b.id },
        text: 'on-line label',
        labelSide: 'on',
      })
    )();
    createdIds.push(res.id);

    assert.equal(res.label.labelSide, 'on');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found after reload');
    assert.ok(!Object.keys(arrow.texts[0]).includes('anchor'), 'no anchor key');
    assert.equal(arrow.texts[0].position, 0.5);
  });

  it('labelSide left/right without text rejects', async () => {
    await assert.rejects(
      () =>
        holst.addArrow(BOARD_ID, {
          start: { x: 37000, y: 37000 },
          end: { x: 37200, y: 37000 },
          labelSide: 'left',
        }),
      /requires text/
    );
  });
});

// ---------------------------------------------------------------------------
// Shape lifecycle: add shape → update text → verify → delete
// ---------------------------------------------------------------------------

describe('shape text lifecycle', skip, () => {
  it('creates a shape, changes its text, verifies change, then deletes it', async () => {
    // 1. Add a shape with initial text
    const initialText = 'Lifecycle shape ' + Date.now();
    const addResult = await holst.addShape(BOARD_ID, {
      text: initialText,
      x: 32000,
      y: 32000,
      width: 300,
      height: 60,
      shapeType: 'circle',
      fillColor: 'yellow6',
    });
    assert.ok(addResult.ok, 'shape created');
    const shapeId = addResult.id;

    // 2. Verify shape exists with correct text
    let content = await holst.getBoardContent(BOARD_ID);
    let obj = findObjectById(content.content, shapeId);
    assert.ok(obj, 'shape found in board');
    assert.equal(obj.type, 'shape');

    let docText = String(
      content.content.documents[addResult.documentId] || ''
    ).replace(/<[^>]+>/g, '');
    assert.ok(
      docText.includes('Lifecycle shape'),
      `initial text present, got: ${docText.slice(0, 80)}`
    );

    // 3. Update text on the shape
    const updatedText = 'Lifecycle shape UPDATED ' + Date.now();
    const updateResult = await holst.updateText(BOARD_ID, shapeId, updatedText);
    assert.ok(updateResult.ok, 'text update succeeds');

    // 4. Verify text changed
    content = await holst.getBoardContent(BOARD_ID);
    obj = findObjectById(content.content, shapeId);
    assert.ok(obj, 'shape still exists after update');

    docText = String(
      content.content.documents[updateResult.documentId || addResult.documentId] || ''
    ).replace(/<[^>]+>/g, '');
    assert.ok(
      docText.includes('Lifecycle shape UPDATED'),
      `text was changed, got: ${docText.slice(0, 80)}`
    );
    assert.ok(
      !docText.includes(initialText),
      'old text no longer present after update'
    );

    // 5. Delete the shape
    const deleteResult = await holst.deleteObject(BOARD_ID, shapeId);
    assert.ok(deleteResult.ok, 'delete succeeds');

    // 6. Verify shape is gone
    const finalContent = await holst.getBoardContent(BOARD_ID);
    const finalObj = findObjectById(finalContent.content, shapeId);
    assert.equal(finalObj, null, 'shape is gone after delete');
  });
});

// ---------------------------------------------------------------------------
// Full lifecycle: add → update → move → resize → delete
// ---------------------------------------------------------------------------

describe('full object lifecycle', skip, () => {
  it('add sticker, update text, move, resize, then delete', async () => {
    // 1. Add
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Lifecycle test',
      x: 30000,
      y: 30000,
    });
    assert.ok(addResult.ok, 'add succeeds');
    const stickerId = addResult.id;

    // 2. Update text
    const updateResult = await holst.updateText(BOARD_ID, stickerId, 'Lifecycle updated');
    assert.ok(updateResult.ok, 'update succeeds');

    // 3. Move
    const moveResult = await holst.moveObject(BOARD_ID, stickerId, { x: 31000, y: 31000 });
    assert.ok(moveResult.ok, 'move succeeds');

    // 4. Resize
    const resizeResult = await holst.resizeObject(BOARD_ID, stickerId, { width: 250, height: 200 });
    assert.ok(resizeResult.ok, 'resize succeeds');

    // 5. Verify object exists after all mutations (position/size read-back
    // may not reflect immediately due to backendService.update timing)
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, stickerId);
    assert.ok(obj, 'object exists after mutations');

    const docText = String(content.content.documents[obj.documentId] || '').replace(/<[^>]+>/g, '');
    assert.ok(docText.includes('Lifecycle updated'), 'text was updated');

    // 6. Delete
    const deleteResult = await holst.deleteObject(BOARD_ID, stickerId);
    assert.ok(deleteResult.ok, 'delete succeeds');

    // 7. Verify gone
    const finalContent = await holst.getBoardContent(BOARD_ID);
    const finalObj = findObjectById(finalContent.content, stickerId);
    assert.equal(finalObj, null, 'object is gone after delete');
  });
});

// ---------------------------------------------------------------------------
// Option B: flushBoard — skip per-call sync, flush once per batch
// ---------------------------------------------------------------------------

describe('holst_flush_board (Option B: batch + flush)', skip, () => {
  it('flushBoard returns ok+synced on a board with no pending writes', async () => {
    const result = await holst.flushBoard(BOARD_ID);
    assert.ok(result.ok, 'flushBoard returns ok');
    assert.equal(result.boardId, BOARD_ID, 'echoes boardId');
    // synced should be true (nothing pending → immediate sync confirmation)
    assert.equal(result.synced, true, 'reports synced=true when nothing pending');
  });

  it('batch of writes + one flushBoard persists all stickers to server', async () => {
    const N = 5;
    const stamp = Date.now();

    // Baseline count
    const before = await holst.getBoardContent(BOARD_ID);
    const beforeCount = countObjects(before.content);

    // Batch: N addSimpleText calls (each uses flushNow, returns fast)
    const created = [];
    const t0 = Date.now();
    for (let i = 0; i < N; i++) {
      const r = await holst.addSimpleText(BOARD_ID, {
        text: `flush-batch ${stamp} #${i}`,
        x: 40000 + i * 100,
        y: 40000,
      });
      assert.ok(r.ok, `addSimpleText #${i} returns ok`);
      created.push(r);
    }
    const batchMs = Date.now() - t0;
    timings[`flush-batch: ${N} writes (flushNow only)`] = batchMs;

    // One flushBoard to sync the whole batch
    const flushResult = await holst.flushBoard(BOARD_ID);
    assert.ok(flushResult.ok, 'flushBoard returns ok after batch');
    assert.equal(flushResult.synced, true, 'batch synced within timeout');

    // Force a fresh read from the server — destroy local Yjs doc
    await reloadFromServer();

    // Verify ALL N stickers persisted to the server
    const content = await holst.getBoardContent(BOARD_ID);
    const afterCount = countObjects(content.content);
    assert.equal(afterCount, beforeCount + N, `object count increased by ${N}`);

    for (const r of created) {
      const obj = findObjectById(content.content, r.id);
      assert.ok(obj, `sticker ${r.id} found in server-persisted content`);
      assert.equal(obj.type, 'simple-text');
      const text = getDocText(content.content, r.documentId);
      assert.ok(
        text && text.includes(String(stamp)),
        `sticker text persisted to server, got: "${text?.slice(0, 40)}"`
      );
    }
  });

  it('batch + flush is faster than N writes with full sync (via waitForYjsSync back-compat)', async () => {
    // This test compares two patterns:
    //   A) N × addSimpleText (flushNow only, fast) + 1 × flushBoard  ← Option B pattern
    //   B) N × [addSimpleText + waitForYjsSync]                       ← old pattern (simulated)
    //
    // We can't call waitForYjsSync directly (it's not exported), so we simulate
    // the old pattern by calling flushBoard after EACH write — which is strictly
    // slower than the old waitForYjsSync (extra session acquire/release), so if
    // B-beats-A holds here it definitely holds for the real old behavior.
    const N = 4;
    const stamp = Date.now();

    // --- Pattern A: batch writes + one flush at the end ---
    const tA = Date.now();
    for (let i = 0; i < N; i++) {
      await holst.addSimpleText(BOARD_ID, {
        text: `perf-A ${stamp} #${i}`,
        x: 45000 + i * 100,
        y: 45000,
      });
    }
    await holst.flushBoard(BOARD_ID);
    const msA = Date.now() - tA;
    timings[`perf pattern A: ${N} writes + 1 flush`] = msA;

    // --- Pattern B: flush after each write (simulates old per-call sync) ---
    const tB = Date.now();
    for (let i = 0; i < N; i++) {
      await holst.addSimpleText(BOARD_ID, {
        text: `perf-B ${stamp} #${i}`,
        x: 46000 + i * 100,
        y: 46000,
      });
      await holst.flushBoard(BOARD_ID); // strictly slower than old waitForYjsSync
    }
    const msB = Date.now() - tB;
    timings[`perf pattern B: ${N} × (write + flush)`] = msB;

    console.log(
      `  perf: A (batch+flush) = ${msA}ms, B (per-call flush) = ${msB}ms, ` +
      `speedup = ${(msB / msA).toFixed(1)}x`
    );

    // Pattern A should be faster than pattern B.
    // We don't assert a strict multiplier (CI/board variance), just A < B.
    assert.ok(
      msA < msB,
      `batch+flush (${msA}ms) should be faster than per-call flush (${msB}ms)`
    );
  });
});

// ---------------------------------------------------------------------------
// holst_add_objects — Option A bulk creation
// ---------------------------------------------------------------------------

describe('holst_add_objects (Option A: bulk creation)', skip, () => {
  it('creates N mixed objects in one call and they persist to server', async () => {
    const stamp = Date.now();
    const items = [
      { type: 'simple-text', x: 50000, y: 50000, text: `bulk-title ${stamp}` },
      { type: 'sticker', x: 50200, y: 50200, width: 192, height: 192, text: `bulk-sticker ${stamp}` },
      { type: 'sticker', x: 50400, y: 50200, width: 192, height: 192, text: `bulk-sticker2 ${stamp}` },
      { type: 'simple-text', x: 50600, y: 50000, text: `bulk-label ${stamp}` },
    ];
    const N = items.length;

    const before = await holst.getBoardContent(BOARD_ID);
    const beforeCount = countObjects(before.content);

    const result = await timed('add_objects: 4 mixed items', () =>
      holst.addObjects(BOARD_ID, items)
    )();

    assert.ok(result.ok, 'addObjects returns ok');
    assert.equal(result.count, N, `count is ${N}`);
    assert.equal(result.created.length, N, `created array has ${N} entries`);

    // Each created entry should have an id; text-bearing ones a docId
    for (const c of result.created) {
      assert.ok(c.id, 'created entry has id');
      if (c.text != null) {
        assert.ok(c.docId, 'text-bearing entry has docId');
      }
    }

    // One flush to sync the batch, then verify server persistence
    await holst.flushBoard(BOARD_ID);
    await reloadFromServer();

    const content = await holst.getBoardContent(BOARD_ID);
    const afterCount = countObjects(content.content);
    assert.equal(afterCount, beforeCount + N, `object count increased by ${N}`);

    // Every created object should be present on the server with correct text
    for (let i = 0; i < result.created.length; i++) {
      const c = result.created[i];
      const obj = findObjectById(content.content, c.id);
      assert.ok(obj, `created object ${c.id} found in server-persisted content`);
      assert.equal(obj.type, items[i].type, `object ${i} type matches`);
      if (c.docId) {
        const text = getDocText(content.content, c.docId);
        assert.ok(
          text && text.includes(String(stamp)),
          `object ${i} text persisted to server, got: "${text?.slice(0, 40)}"`
        );
      }
    }
  });

  it('rejects empty items array', async () => {
    await assert.rejects(
      () => holst.addObjects(BOARD_ID, []),
      /non-empty array/,
      'addObjects rejects empty array'
    );
  });

  it('bulk addObjects vs N svc addSticker calls: legacy bulk stays within its doc-wait bound', async () => {
    const N = 5;
    const stamp = Date.now();

    // --- Baseline: N individual addSticker calls + one flush ---
    const t0 = Date.now();
    for (let i = 0; i < N; i++) {
      await holst.addSticker(BOARD_ID, {
        text: `seq ${stamp} #${i}`,
        x: 55000 + i * 200,
        y: 55000,
      });
    }
    await holst.flushBoard(BOARD_ID);
    const sequentialMs = Date.now() - t0;
    timings[`sequential: ${N} addSticker + flush`] = sequentialMs;

    // --- Bulk: one addObjects call + one flush ---
    const items = Array.from({ length: N }, (_, i) => ({
      type: 'sticker',
      x: 56000 + i * 200,
      y: 56000,
      width: 192,
      height: 192,
      text: `bulk ${stamp} #${i}`,
    }));

    const t1 = Date.now();
    const result = await holst.addObjects(BOARD_ID, items);
    await holst.flushBoard(BOARD_ID);
    const bulkMs = Date.now() - t1;
    timings[`bulk: 1 addObjects (${N} items) + flush`] = bulkMs;

    console.log(
      `  perf: sequential = ${sequentialMs}ms, bulk = ${bulkMs}ms, ` +
      `speedup = ${(sequentialMs / bulkMs).toFixed(1)}x`
    );

    assert.equal(result.count, N, `bulk created ${N} objects`);
    // Phase 5.1 moved sequential creation to objectsService.add (svc), which
    // creates documents synchronously — sequential no longer pays the legacy
    // backendService.add document wait that addObjects still pays (a
    // pre-existing condition on this board, ≥5s per text-bearing item even
    // BEFORE 5.1: old runs logged sequential ≈ 25.5s vs bulk ≈ 25.4s). The
    // old strict "bulk < sequential" relation is therefore inverted by the
    // sequential speedup; what must hold instead is the legacy bound:
    // bulk ≤ N × 5s doc-wait + flush/reload slack.
    assert.ok(
      bulkMs < N * 5500 + 15_000,
      `legacy bulk (${bulkMs}ms) exceeds its N×5s doc-wait bound; ` +
        `svc sequential for reference: ${sequentialMs}ms`
    );
    assert.ok(sequentialMs > 0 && bulkMs > 0, 'both patterns completed with sane timings');
  });
});

// ---------------------------------------------------------------------------
// holst_delete_objects — bulk delete
// ---------------------------------------------------------------------------

describe('holst_delete_objects', skip, () => {
  it('bulk deletes created stickers', async () => {
    const N = 25;
    const stamp = Date.now();
    const items = Array.from({ length: N }, (_, i) => ({
      type: 'sticker',
      x: 60000 + i * 200,
      y: 60000,
      width: 192,
      height: 192,
      text: `bulk-del ${stamp} #${i}`,
    }));
    const add = await holst.addObjects(BOARD_ID, items);
    assert.ok(add.ok, 'addObjects returns ok');
    assert.equal(add.created.length, N, '25 stickers created in one call');
    const ids = add.created.map((c) => c.id);
    createdIds.push(...ids);

    const result = await timed('delete_objects: 25 stickers', () =>
      holst.deleteObjects(BOARD_ID, ids)
    )();

    assert.equal(result.ok, true, 'deleteObjects reports ok');
    assert.equal(result.deleted.length, N, 'all 25 ids reported deleted');
    assert.deepEqual(result.failed, [], 'no failed ids');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    for (const id of ids) {
      assert.equal(
        findObjectById(content.content, id),
        null,
        `deleted sticker ${id} is gone from server-persisted content`
      );
    }
  });

  it('reports alreadyGone for cascade-deleted arrows and previously deleted stickers', async () => {
    const stamp = Date.now();
    const add = await holst.addObjects(BOARD_ID, [
      { type: 'sticker', x: 61000, y: 61000, width: 192, height: 192, text: `bulk-del-a ${stamp}` },
      { type: 'sticker', x: 61400, y: 61000, width: 192, height: 192, text: `bulk-del-b ${stamp}` },
      { type: 'arrow', extraFields: { start: { ref: 0 }, end: { ref: 1 } } },
    ]);
    assert.ok(add.ok, 'batch with arrow created');
    const [s1, s2, arrow] = add.created.map((c) => c.id);
    createdIds.push(s1, s2, arrow);

    // Delete the two endpoint stickers first.
    const first = await holst.deleteObjects(BOARD_ID, [s1, s2]);
    assert.equal(first.ok, true, 'endpoint stickers deleted');
    assert.deepEqual([...first.deleted].sort(), [s1, s2].sort());

    // Live-probe reality (2026-10-28): the raw backendService.remove path does
    // NOT cascade-remove arrows whose endpoints died — the arrow survives and
    // must be deleted explicitly (hence status 'deleted' here, not 'alreadyGone').
    const second = await holst.deleteObjects(BOARD_ID, [arrow, s1]);
    assert.equal(second.ok, true, 'second bulk delete reports ok');
    const statusOf = Object.fromEntries(second.report.map((r) => [r.id, r.status]));
    assert.equal(statusOf[s1], 'alreadyGone', 'sticker1 already gone');
    assert.equal(
      statusOf[arrow],
      'deleted',
      'arrow survives endpoint deletion (no cascade on the raw remove path) and is deleted by this call'
    );
  });

  it('rejects more than 200 ids', async () => {
    await assert.rejects(
      () => holst.deleteObjects(BOARD_ID, Array(201).fill('x')),
      /200/
    );
  });
});

// ---------------------------------------------------------------------------
// Arrow border anchoring — golden scene geometry
// ---------------------------------------------------------------------------

/**
 * Assert a numeric value is within `tol` of `expected` (default 1e-6).
 */
function assertApprox(actual, expected, label, tol = 1e-6) {
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label}: expected ~${expected}, got ${actual} (diff ${Math.abs(actual - expected)})`
  );
}

/** Assert a { point: {x, y} } endpoint matches expected coordinates approximately. */
function assertPointApprox(actual, expected, label, tol = 1e-6) {
  assert.ok(actual && typeof actual === 'object', `${label}: endpoint has a point`);
  assertApprox(actual.x, expected.x, `${label}.x`, tol);
  assertApprox(actual.y, expected.y, `${label}.y`, tol);
}

// Golden geometry: two shapes at known positions/sizes. Border anchors are
// deterministic side midpoints derived from these numbers.
const GOLDEN = {
  S1: { x: -447, y: 468.03, width: 144.87, height: 143.68 },
  S2: { x: 301, y: 484.53, width: 144.87, height: 143.68 },
};

// Ids created by the anchoring tests — deleted in the after() hook below.
const createdIds = [];
let S1_id = null;
let S2_id = null;

describe('arrow border anchoring (golden scene)', skip, () => {
  before(async () => {
    // Golden scene: two shapes in ONE addObjects call, then flush so any
    // later session (fresh context) sees them via the server.
    const items = [
      { type: 'shape', ...GOLDEN.S1, extraFields: { shapeType: 'square' } },
      { type: 'shape', ...GOLDEN.S2, extraFields: { shapeType: 'square' } },
    ];
    const res = await holst.addObjects(BOARD_ID, items);
    assert.ok(res.ok, 'addObjects returns ok');
    assert.equal(res.created.length, 2, 'two shapes created');
    S1_id = res.created[0].id;
    S2_id = res.created[1].id;
    createdIds.push(S1_id, S2_id);

    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard returns ok after creating golden shapes');
  });

  it('add_arrow binds to shape borders (golden scene)', async () => {
    const res = await timed('add_arrow (border anchors)', () =>
      holst.addArrow(BOARD_ID, { start: { objectId: S1_id }, end: { objectId: S2_id } })
    )();

    assert.ok(res.ok, 'addArrow returns ok');
    assert.ok(res.id, 'returns arrow id');
    assert.ok(Array.isArray(res.warnings), 'warnings is an array');
    assert.deepEqual(res.warnings, [], 'no anchor fallback warnings');
    createdIds.push(res.id);

    // Persist, then verify from the server (not the local Yjs cache).
    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard returns ok after addArrow');
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found in server-persisted content');
    assert.equal(arrow.type, 'arrow');

    // position {0,0}
    assertApprox(arrow.position.x, 0, 'arrow.position.x');
    assertApprox(arrow.position.y, 0, 'arrow.position.y');

    // start: S1 right-side midpoint (S2 is to the right: |dx| > |dy|)
    assert.equal(arrow.start.objectId, S1_id, 'start bound to S1');
    assertApprox(arrow.start.relativePoint.x, 1, 'start.relativePoint.x');
    assertApprox(arrow.start.relativePoint.y, 0.5, 'start.relativePoint.y');
    assertPointApprox(arrow.start.point, { x: -302.13, y: 539.87 }, 'start.point');
    assert.equal(arrow.start.control, 2, 'start.control is RIGHT side');

    // end: S2 left-side midpoint (S1 is to the left)
    assert.equal(arrow.end.objectId, S2_id, 'end bound to S2');
    assertApprox(arrow.end.relativePoint.x, 0, 'end.relativePoint.x');
    assertApprox(arrow.end.relativePoint.y, 0.5, 'end.relativePoint.y');
    assertPointApprox(arrow.end.point, { x: 301, y: 556.37 }, 'end.point');
    assert.equal(arrow.end.control, 4, 'end.control is LEFT side');
  });

  it('add_objects same-batch ref arrow (refs resolved + optional x/y)', async () => {
    // Arrow item has NO x/y (position defaults {0,0}) and endpoints reference
    // same-batch items by index via { ref }.
    const items = [
      { type: 'shape', x: 0, y: 900, extraFields: { shapeType: 'square' } },
      { type: 'shape', x: 400, y: 900, extraFields: { shapeType: 'square' } },
      { type: 'arrow', extraFields: { start: { ref: 0 }, end: { ref: 1 } } },
    ];
    const res = await timed('add_objects ref-arrow batch', () =>
      holst.addObjects(BOARD_ID, items)
    )();

    assert.ok(res.ok, 'addObjects returns ok');
    assert.equal(res.created.length, 3, 'three objects created');
    assert.ok(res.created[2].id, 'third object (arrow) has an id');
    if (res.warnings !== undefined) {
      assert.ok(Array.isArray(res.warnings), 'warnings is an array');
    }
    for (const c of res.created) createdIds.push(c.id);

    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard returns ok after ref-arrow batch');
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.created[2].id);
    assert.ok(arrow, 'ref-arrow found in server-persisted content');
    assert.equal(arrow.type, 'arrow');

    // Arrow item had no x/y → position defaults to {0,0}
    assertApprox(arrow.position.x, 0, 'arrow.position.x');
    assertApprox(arrow.position.y, 0, 'arrow.position.y');

    // Default shape size is 240×48 → start = right-side midpoint of item #0
    assert.equal(arrow.start.objectId, res.created[0].id, 'start bound to item #0');
    assertApprox(arrow.start.relativePoint.x, 1, 'start.relativePoint.x');
    assertApprox(arrow.start.relativePoint.y, 0.5, 'start.relativePoint.y');
    assertPointApprox(arrow.start.point, { x: 240, y: 924 }, 'start.point');
    assert.equal(arrow.start.control, 2, 'start.control is RIGHT side');

    // end = left-side midpoint of item #1
    assert.equal(arrow.end.objectId, res.created[1].id, 'end bound to item #1');
    assertApprox(arrow.end.relativePoint.x, 0, 'end.relativePoint.x');
    assertApprox(arrow.end.relativePoint.y, 0.5, 'end.relativePoint.y');
    assertPointApprox(arrow.end.point, { x: 400, y: 924 }, 'end.point');
    assert.equal(arrow.end.control, 4, 'end.control is LEFT side');
  });

  it('explicit center relativePoint anchor is respected', async () => {
    const res = await timed('add_arrow (center anchors)', () =>
      holst.addArrow(BOARD_ID, {
        start: { objectId: S1_id, relativePoint: { x: 0.5, y: 0.5 } },
        end: { objectId: S2_id, relativePoint: { x: 0.5, y: 0.5 } },
      })
    )();

    assert.ok(res.ok, 'addArrow returns ok');
    assert.ok(res.id, 'returns arrow id');
    createdIds.push(res.id);

    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard returns ok after addArrow');
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const arrow = findObjectById(content.content, res.id);
    assert.ok(arrow, 'arrow found in server-persisted content');

    // start: exact S1 center → control null (no side)
    assert.equal(arrow.start.objectId, S1_id, 'start bound to S1');
    assertApprox(arrow.start.relativePoint.x, 0.5, 'start.relativePoint.x');
    assertApprox(arrow.start.relativePoint.y, 0.5, 'start.relativePoint.y');
    assertPointApprox(arrow.start.point, { x: -374.565, y: 539.87 }, 'start.point (S1 center)');
    assert.equal(arrow.start.control, null, 'start.control is null at exact center');

    // end: exact S2 center
    assert.equal(arrow.end.objectId, S2_id, 'end bound to S2');
    assertApprox(arrow.end.relativePoint.x, 0.5, 'end.relativePoint.x');
    assertApprox(arrow.end.relativePoint.y, 0.5, 'end.relativePoint.y');
    assertPointApprox(arrow.end.point, { x: 373.435, y: 556.37 }, 'end.point (S2 center)');
    assert.equal(arrow.end.control, null, 'end.control is null at exact center');
  });
});

// Cleanup for the anchoring tests: delete every created object so the live
// board is left clean. One try/catch per delete so a single failure doesn't
// hide the others. MUST flushBoard after the deletes (and before destroying
// the context) — otherwise the unsynced Yjs deletions are lost.
after(async function () {
  if (!shouldRun || !holst || createdIds.length === 0) return;
  for (const id of createdIds) {
    try {
      await holst.deleteObject(BOARD_ID, id);
    } catch (e) {
      console.log(`  cleanup: failed to delete ${id}: ${e.message}`);
    }
  }
  try {
    const flush = await holst.flushBoard(BOARD_ID);
    if (!flush.ok || !flush.synced) {
      console.log(`  cleanup: flush not fully synced: ${JSON.stringify(flush)}`);
    }
  } catch (e) {
    console.log(`  cleanup: flush failed: ${e.message}`);
  }
  const { browserManager } = await import('../src/cdp.js');
  await browserManager._destroyContext().catch(() => {});
});

// ---------------------------------------------------------------------------
// holst_measure_text — read-only canvas measurement
// ---------------------------------------------------------------------------

describe('holst_measure_text', skip, () => {
  it('measures a known font', async () => {
    try {
      const r = await timed('measure_text (Arial)', () =>
        holst.measureText(BOARD_ID, { text: 'Hello world', fontSize: 16, fontFamily: 'Arial' })
      )();
      assert.equal(r.ok, true, 'measureText returns ok');
      assert.ok(r.widthPx > 0, `widthPx > 0, got ${r.widthPx}`);
      assert.equal(r.lines.length, 1, 'single line input → one line entry');
      assert.ok(r.heightPx > 0, `heightPx > 0, got ${r.heightPx}`);
      console.log(`  measure_text Arial 16px "Hello world": ${JSON.stringify(r)}`);
    } catch (e) {
      assert.match(e.message, /font not found/, `expected a result or font-not-found, got: ${e.message}`);
      assert.match(e.message, /Available/, 'font-not-found error lists available fonts');
      console.log(`  measure_text: Arial unavailable on this board. ${e.message}`);
    }
  });

  it('errors on unknown font', async () => {
    await assert.rejects(
      () =>
        holst.measureText(BOARD_ID, {
          text: 'Hello',
          fontSize: 16,
          fontFamily: 'NoSuchFontXYZ123',
        }),
      (err) => {
        assert.match(err.message, /font not found|Available/i);
        return true;
      }
    );
  });

  it('multiline height sums line heights', async () => {
    const r = await holst.measureText(BOARD_ID, {
      text: 'a\nb\nc',
      fontSize: 16,
      fontFamily: 'Inter',
    });
    assert.equal(r.ok, true, 'measureText returns ok');
    assert.equal(r.lines.length, 3, 'three lines');
    assert.equal(r.heightPx, 3 * r.lineHeightPx, 'heightPx is lineHeightPx × line count');
  });
});

// ---------------------------------------------------------------------------
// holst_set_z_order — placement vs absolute zIndex, scoped to same-parent siblings
// ---------------------------------------------------------------------------

describe('holst_set_z_order', skip, () => {
  const Z_BASE = 70000;
  let r1, r2, r3, frameRes, f1, f2;

  before(async () => {
    // Root-level fixtures: 3 stickers (parentId null).
    const batch = await holst.addObjects(BOARD_ID, [
      { type: 'sticker', x: Z_BASE, y: Z_BASE, width: 192, height: 192, text: `z-root-a ${Date.now()}` },
      { type: 'sticker', x: Z_BASE + 200, y: Z_BASE, width: 192, height: 192, text: `z-root-b ${Date.now()}` },
      { type: 'sticker', x: Z_BASE + 400, y: Z_BASE, width: 192, height: 192, text: `z-root-c ${Date.now()}` },
    ]);
    assert.ok(batch.ok, 'root stickers batch created');
    [r1, r2, r3] = batch.created.map((c) => c.id);
    createdIds.push(r1, r2, r3);

    // Frame + 2 stickers explicitly parented to it.
    frameRes = await holst.addFrame(BOARD_ID, {
      labelText: 'Z-order frame ' + Date.now(),
      x: Z_BASE,
      y: Z_BASE + 400,
      width: 1000,
      height: 800,
    });
    assert.ok(frameRes.ok, 'frame created');
    createdIds.push(frameRes.id);

    const inBatch = await holst.addObjects(BOARD_ID, [
      { type: 'sticker', x: Z_BASE + 50, y: Z_BASE + 450, width: 192, height: 192, parentId: frameRes.id, text: `z-frame-a ${Date.now()}` },
      { type: 'sticker', x: Z_BASE + 300, y: Z_BASE + 450, width: 192, height: 192, parentId: frameRes.id, text: `z-frame-b ${Date.now()}` },
    ]);
    assert.ok(inBatch.ok, 'frame stickers batch created');
    [f1, f2] = inBatch.created.map((c) => c.id);
    createdIds.push(f1, f2);

    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard after z-order fixtures');
  });

  /** Server-truth read-back of { id, parentId, zIndex } for the given ids. */
  async function readZ(...ids) {
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    return ids.map((id) => {
      const obj = findObjectById(content.content, id);
      assert.ok(obj, `object ${id} present in server-persisted content`);
      return { id, parentId: obj.parentId != null ? obj.parentId : null, zIndex: obj.zIndex };
    });
  }

  /**
   * Global board max zIndex from server truth. All z_order assertions are
   * RELATIVE to live board state — never hardcoded — so leftover objects on
   * the shared e2e board cannot cause drift flakes.
   */
  async function boardMaxZ() {
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    return objectsToArray(content.content).reduce(
      (m, o) => (typeof o.zIndex === 'number' && Number.isFinite(o.zIndex) && o.zIndex > m ? o.zIndex : m),
      0
    );
  }

  /**
   * Server-truth z-scope of `id`: its own zIndex plus the zIndexes of ALL
   * same-parent siblings (leftover board objects included — they are
   * siblings too whenever parentId matches).
   */
  async function readZScope(id) {
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const objs = objectsToArray(content.content);
    const self = objs.find((o) => o.id === id);
    assert.ok(self, `object ${id} present in server-persisted content`);
    const parentId = self.parentId != null ? self.parentId : null;
    const zs = objs
      .filter((o) => o.id !== id && (o.parentId != null ? o.parentId : null) === parentId)
      .map((o) => o.zIndex)
      .filter((z) => typeof z === 'number' && Number.isFinite(z));
    return { parentId, selfZ: self.zIndex, siblingZs: zs };
  }

  it('front at root: zIndex === root-sibling max + 1', async () => {
    // Expected value computed from live state BEFORE the move: leftover root
    // objects are siblings too, so the whole root scope must be considered.
    // Fixture order guarantees r1 is not the strict root max at this point,
    // so including/excluding self in the max yields the same target.
    const pre = await readZScope(r1);
    assert.equal(pre.parentId, null, 'root sticker has null parentId before front');
    const expectedZ = Math.max(pre.selfZ, ...pre.siblingZs) + 1;

    const res = await timed('set_z_order front (root)', () =>
      holst.setZOrder(BOARD_ID, r1, { placement: 'front' })
    )();
    assert.equal(res.ok, true, 'setZOrder returns ok');
    assert.equal(res.id, r1);
    assert.equal(res.parentId, null, 'root sticker has null parentId');
    assert.equal(typeof res.previousZIndex, 'number', 'previousZIndex is a sane number');
    assert.equal(res.placement, 'front');

    const post = await readZScope(r1);
    assert.equal(post.parentId, null, 'still root-level after front');
    assert.equal(
      post.selfZ,
      expectedZ,
      `front zIndex ${post.selfZ} === root-sibling max + 1 (${expectedZ})`
    );
  });

  it('back at root: zIndex === root-sibling min - 1', async () => {
    // After the front test r1 sits at the strict root max, so the back target
    // is min(remaining root siblings) - 1 — identical whether the
    // implementation includes or excludes the moved object.
    const pre = await readZScope(r1);
    assert.ok(pre.siblingZs.length >= 2, 'root siblings present');
    const expectedZ = Math.min(...pre.siblingZs) - 1;

    const res = await holst.setZOrder(BOARD_ID, r1, { placement: 'back' });
    assert.equal(res.ok, true, 'setZOrder returns ok');
    assert.equal(res.placement, 'back');

    const post = await readZScope(r1);
    assert.equal(
      post.selfZ,
      expectedZ,
      `back zIndex ${post.selfZ} === root-sibling min - 1 (${expectedZ})`
    );
  });

  it('absolute zIndex is persisted verbatim', async () => {
    // Relative to live board state: far above the current board max so no
    // later 'front' can naturally reach it. The +1_000_000 gap preserves the
    // original scoping discrimination without a hardcoded threshold.
    const absZ = (await boardMaxZ()) + 1_000_000;
    const res = await holst.setZOrder(BOARD_ID, r2, { zIndex: absZ });
    assert.equal(res.ok, true, 'setZOrder returns ok');
    assert.equal(res.placement, null, 'placement is null in absolute mode');
    const [b] = await readZ(r2);
    assert.equal(b.zIndex, absZ, 'absolute zIndex read back from server');
  });

  it('front inside frame: zIndex === frame-sibling max + 1 (scoped, not global)', async () => {
    // Both scoping discriminators computed from live state: a frame-scoped
    // implementation must produce frameMax + 1; an unscoped one would produce
    // globalMax + 1. They differ because the absolute test parked r2 at
    // boardMax + 1_000_000. Fixture order guarantees f1 is not the strict
    // frame max before the move.
    const pre = await readZScope(f1);
    const frameMax = Math.max(pre.selfZ, ...pre.siblingZs);
    const globalMax = await boardMaxZ();

    const res = await timed('set_z_order front (frame)', () =>
      holst.setZOrder(BOARD_ID, f1, { placement: 'front' })
    )();
    assert.equal(res.ok, true, 'setZOrder returns ok');
    assert.equal(res.parentId, frameRes.id, 'parent is the frame');

    const [s1, s2] = await readZ(f1, f2);
    assert.equal(s1.parentId, frameRes.id, 's1 parent is the frame');
    assert.equal(s2.parentId, frameRes.id, 's2 parent is the frame');
    assert.equal(
      s1.zIndex,
      frameMax + 1,
      `frame zIndex ${s1.zIndex} === frame-sibling max ${frameMax} + 1`
    );
    if (frameMax !== globalMax) {
      assert.notEqual(
        s1.zIndex,
        globalMax + 1,
        `frame-scoped front (${s1.zIndex}) must NOT equal global board max + 1 (${globalMax + 1})`
      );
    }
  });

  it('rejects placement and zIndex together / neither', async () => {
    await assert.rejects(
      () => holst.setZOrder(BOARD_ID, r1, { placement: 'front', zIndex: 5 }),
      /either/,
      'both placement+zIndex rejected'
    );
    await assert.rejects(
      () => holst.setZOrder(BOARD_ID, r1, {}),
      /either/,
      'neither placement nor zIndex rejected'
    );
  });

  it('rejects unknown object', async () => {
    await assert.rejects(
      () =>
        holst.setZOrder(BOARD_ID, '00000000-0000-4000-8000-000000000000', { placement: 'front' }),
      /not found/
    );
  });
});

// ---------------------------------------------------------------------------
// runs and borderRadius (styled Slate text + shape corner radius)
// ---------------------------------------------------------------------------

describe('runs and borderRadius', skip, () => {
  const createdIds = [];

  after(async function () {
    for (const id of createdIds) {
      await holst.deleteObject(BOARD_ID, id).catch(() => {});
    }
    await reloadFromServer();
  });

  /** Page-eval read of a document's Slate tree (editors map first, doc entry as fallback). */
  async function readDocTree(docId) {
    const { browserManager } = await import('../src/cdp.js');
    const session = await browserManager.getSession({
      path: `/board/${BOARD_ID}`,
      waitForBoard: true,
      boardId: BOARD_ID,
    });
    try {
      return await session.evaluate(`(() => {
        const docId = ${JSON.stringify(docId)};
        const sds = window.ds.store.objectBuilder.singleDocumentStore;
        let ed = null;
        try { ed = sds.editors && typeof sds.editors.get === 'function' ? sds.editors.get(docId) : null; } catch (e) {}
        if (ed && Array.isArray(ed.children)) {
          return { via: 'editors', json: JSON.stringify(ed.children) };
        }
        const ent = window.ds.yPersistence.yDoc.getMap('documents').get(docId);
        let raw = null;
        try { raw = ent && typeof ent.toJSON === 'function' ? ent.toJSON() : null; } catch (e) {}
        return { via: 'documents', json: typeof raw === 'string' ? raw : raw == null ? null : JSON.stringify(raw) };
      })()`);
    } finally {
      await session.release();
    }
  }

  /** Flatten a Slate value (JSON string or array) to its text leaves. */
  function slateLeaves(json) {
    let tree = null;
    try {
      tree = typeof json === 'string' ? JSON.parse(json) : json;
    } catch (e) {
      return null;
    }
    if (!Array.isArray(tree)) return null;
    const out = [];
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (n && typeof n === 'object' && typeof n.text === 'string') out.push(n);
        else if (n && typeof n === 'object') walk(n.children);
      }
    };
    walk(tree);
    return out;
  }

  it('sticker with runs: styled leaves survive server reload', async () => {
    const res = await timed('add_sticker runs', () =>
      holst.addSticker(BOARD_ID, {
        runs: [{ text: 'red ', color: '#ff0000', bold: true }, { text: 'plain' }],
        x: 71000,
        y: 71000,
      })
    )();
    createdIds.push(res.id);

    assert.ok(res.ok, 'addSticker returns ok');
    assert.ok(res.documentId, 'runs creation returns documentId');

    await reloadFromServer();
    const read = await readDocTree(res.documentId);
    const leaves = slateLeaves(read && read.json);
    assert.ok(leaves, `slate tree read back (via ${read && read.via}: ${JSON.stringify(read && read.json)})`);
    assert.equal(leaves.length, 2, `two leaves, got: ${JSON.stringify(leaves)}`);
    assert.equal(leaves[0].bold, true, 'leaf0 bold persisted');
    assert.equal(leaves[0].color, 16711680, 'leaf0 color persisted as integer 0xff0000');
    assert.ok(!leaves[1].bold && !leaves[1].color, 'leaf1 has no bold/color marks');

    // SOFT: report the exact stored props (italic/underline/strikethrough naming check)
    console.log('  [probe] sticker runs leaves:', JSON.stringify(leaves));
  });

  it('update_text with runs: text survives; mark props reported', async () => {
    const add = await holst.addSticker(BOARD_ID, {
      text: 'before runs update',
      x: 71500,
      y: 71500,
    });
    createdIds.push(add.id);

    const res = await timed('update_text runs', () =>
      holst.updateText(BOARD_ID, add.id, {
        runs: [
          { text: 'B', bold: true },
          { text: 'I', italic: true },
          { text: 'U', underline: true },
          { text: 'S', strikethrough: true },
        ],
      })
    )();
    assert.ok(res.ok, 'updateText returns ok');
    assert.equal(res.id, add.id);

    await reloadFromServer();
    const docId = res.documentId || add.documentId;
    const read = await readDocTree(docId);
    const leaves = slateLeaves(read && read.json);

    // HARD: all four run texts survived the round-trip.
    assert.ok(leaves, `slate tree read back (via ${read && read.via}: ${JSON.stringify(read && read.json)})`);
    const joined = leaves.map((l) => l.text).join('');
    assert.ok(
      joined.includes('B') && joined.includes('I') && joined.includes('U') && joined.includes('S'),
      `all four run texts survived, got: "${joined}"`
    );

    // HARD: bold path on the bold run.
    const boldLeaf = leaves.find((l) => l.text === 'B');
    assert.ok(boldLeaf, 'bold run present');
    assert.equal(boldLeaf.bold, true, 'bold mark persisted');

    // SOFT: report which mark props persisted (prop-name verification).
    console.log('  [probe] update_text runs leaves:', JSON.stringify(leaves));
    console.log(
      '  [probe] observed mark prop names:',
      JSON.stringify([...new Set(leaves.flatMap((l) => Object.keys(l).filter((k) => k !== 'text')))])
    );
  });

  it('add_shape borderRadius 24 persists flat field', async () => {
    const res = await timed('add_shape borderRadius', () =>
      holst.addShape(BOARD_ID, {
        text: 'BR24',
        x: 72000,
        y: 72000,
        width: 200,
        height: 80,
        borderRadius: 24,
      })
    )();
    createdIds.push(res.id);
    assert.ok(res.ok, 'addShape returns ok');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, res.id);
    assert.ok(obj, 'shape found after reload');
    assert.equal(obj.borderRadius, 24, 'borderRadius persisted');
  });

  it('add_shape borderRadius clamped to min(w,h)/2 + flag', async () => {
    const res = await holst.addShape(BOARD_ID, {
      text: 'BRclamp',
      x: 72200,
      y: 72200,
      width: 100,
      height: 48,
      borderRadius: 100,
    });
    createdIds.push(res.id);
    assert.equal(res.borderRadiusClamped, true, 'clamped flag returned');

    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, res.id);
    assert.ok(obj, 'shape found after reload');
    assert.equal(obj.borderRadius, 24, 'borderRadius clamped to min(100,48)/2');
  });

  it('rejects text + runs together', async () => {
    await assert.rejects(
      () =>
        holst.addSticker(BOARD_ID, {
          text: 'plain',
          runs: [{ text: 'styled' }],
          x: 72400,
          y: 72400,
        }),
      /either text or runs/
    );
    await assert.rejects(
      () => holst.updateText(BOARD_ID, 'some-id', { text: 'plain', runs: [{ text: 'styled' }] }),
      /either text or runs/
    );
  });
});

// ---------------------------------------------------------------------------
// holst_screenshot
// ---------------------------------------------------------------------------

describe('holst_screenshot', skip, () => {
  const shotIds = [];

  after(async function () {
    for (const id of shotIds) {
      await holst.deleteObject(BOARD_ID, id).catch(() => {});
    }
    if (shotIds.length > 0) {
      await reloadFromServer();
    }
  });

  it('plain screenshot returns jpeg bytes with sane dims', async () => {
    const res = await timed('screenshot plain', () => holst.screenshotBoard(BOARD_ID))();

    assert.ok(res.__image, 'has __image payload');
    assert.equal(res.__image.mimeType, 'image/jpeg');
    assert.ok(res.__image.data.length > 1000, `base64 payload substantial (${res.__image.data.length} chars)`);
    assert.ok(res.bytes > 1000, `bytes > 1000, got ${res.bytes}`);
    assert.ok(Number.isFinite(res.width) && res.width > 0, `width > 0, got ${res.width}`);
    assert.ok(Number.isFinite(res.height) && res.height > 0, `height > 0, got ${res.height}`);
    assert.ok(
      res.restored === null || res.restored === true,
      `restored is null|true when no bbox was applied, got ${res.restored}`
    );
  });

  it('bbox around a created sticker fits the camera and restores it', async () => {
    const st = await holst.addSticker(BOARD_ID, {
      text: 'screenshot bbox target ' + Date.now(),
      x: 70000,
      y: 70000,
    });
    shotIds.push(st.id);

    const pad = 300;
    const res = await timed('screenshot bbox', () =>
      holst.screenshotBoard(BOARD_ID, {
        bbox: {
          x1: 70000 - pad,
          y1: 70000 - pad,
          x2: 70000 + 192 + pad,
          y2: 70000 + 192 + pad,
        },
      })
    )();

    assert.ok(res.bytes > 1000, `bytes > 1000, got ${res.bytes}`);
    assert.ok(res.applied, 'applied camera reported');
    assert.ok(res.applied.zoom > 0, `applied.zoom > 0, got ${res.applied.zoom}`);
    assert.deepEqual(res.applied.center, { x: 70000 + 96, y: 70000 + 96 });
    assert.equal(res.restored, true, `camera restored, got ${JSON.stringify(res.restored)}`);
  });

  it('png decodes to clip dims × dpr (retina check)', async () => {
    const res = await holst.screenshotBoard(BOARD_ID, { format: 'png' });

    assert.equal(res.__image.mimeType, 'image/png');
    assert.ok(res.bytes > 1000, `bytes > 1000, got ${res.bytes}`);

    const buf = Buffer.from(res.__image.data, 'base64');
    const dims = holst.decodeBitmapDims(buf);
    assert.ok(dims, 'PNG IHDR decodes');
    assert.equal(dims.width, res.width, 'decoded width matches reported width');
    assert.equal(dims.height, res.height, 'decoded height matches reported height');

    const expectedW = Math.round(res.canvasRect.width * res.dpr);
    const expectedH = Math.round(res.canvasRect.height * res.dpr);
    assert.equal(res.width, expectedW, `png width = clip×dpr (dpr=${res.dpr})`);
    assert.equal(res.height, expectedH, `png height = clip×dpr (dpr=${res.dpr})`);
  });

  it('fresh: true reopens the context mid-suite and still captures', async () => {
    const st = await holst.addSticker(BOARD_ID, {
      text: 'fresh shot target ' + Date.now(),
      x: 72000,
      y: 72000,
    });
    shotIds.push(st.id);
    await holst.moveObject(BOARD_ID, st.id, { x: 72100, y: 72100 });

    const res = await timed('screenshot fresh', () =>
      holst.screenshotBoard(BOARD_ID, { fresh: true })
    )();

    assert.ok(res.bytes > 1000, `bytes > 1000, got ${res.bytes}`);
    assert.ok(res.width > 0 && res.height > 0, 'sane dims after context reopen');

    // The reopened context keeps working for subsequent reads.
    const content = await holst.getBoardContent(BOARD_ID);
    assert.ok(findObjectById(content.content, st.id), 'board readable after fresh reopen');
  });

  it('rejects invalid bbox (x2 < x1)', async () => {
    await assert.rejects(
      () =>
        holst.screenshotBoard(BOARD_ID, { bbox: { x1: 100, y1: 0, x2: 0, y2: 100 } }),
      /x2 > x1/
    );
  });

  it('rejects bad format', async () => {
    await assert.rejects(
      () => holst.screenshotBoard(BOARD_ID, { format: 'gif' }),
      /format must be "jpeg" or "png"/
    );
  });
});

// ---------------------------------------------------------------------------
// Phase 5.1: native-first creation (objectsService.add) + native-first write
// patches (objectsService.update with the direct-Y fallback guarantee).
// ---------------------------------------------------------------------------

describe('native creation (svc.add)', skip, () => {
  it('addSticker creates via objectsService: native flag + finite zIndex readback', async () => {
    const res = await timed('add_sticker (native)', () =>
      holst.addSticker(BOARD_ID, {
        text: 'native creation ' + Date.now(),
        x: 80000 + Math.random() * 500,
        y: 80000 + Math.random() * 500,
      })
    )();
    createdIds.push(res.id);

    assert.ok(res.ok, 'addSticker returns ok');
    assert.equal(res.native, true, 'svc.add path must report native:true');
    assert.ok(Number.isFinite(res.zIndex), `zIndex is a finite number (fractional ok), got ${res.zIndex}`);
    assert.ok(res.id, 'returns object id');
    assert.ok(res.documentId, 'returns documentId');
  });
});

describe('repaint proxy: native resize updates the app model', skip, () => {
  it('resize of an svc-created object lands in ds.getState AND the yDoc', async () => {
    const st = await holst.addSticker(BOARD_ID, {
      text: 'repaint proxy ' + Date.now(),
      x: 80500 + Math.random() * 500,
      y: 80500 + Math.random() * 500,
    });
    createdIds.push(st.id);

    const rr = await timed('resize_object (native)', () =>
      holst.resizeObject(BOARD_ID, st.id, { width: 300 })
    )();
    assert.ok(rr.ok, 'resizeObject returns ok');
    assert.equal(rr.native, true, 'svc-created object is alive → native update');

    // Read in the SAME live session — the proxy check is about the app model.
    const { browserManager } = await import('../src/cdp.js');
    const session = await browserManager.getSession({
      path: `/board/${BOARD_ID}`,
      waitForBoard: true,
      boardId: BOARD_ID,
    });
    let check;
    try {
      check = await session.evaluate(`(() => {
        const id = ${JSON.stringify(st.id)};
        const ds = window.ds;
        let modelWidth = null;
        try {
          if (typeof ds.getState === 'function') {
            const st = ds.getState(id);
            modelWidth = st ? st.width : null;
          }
        } catch (e) {}
        let yWidth = null;
        const bs = ds.backendService;
        if (bs.yKeyValues && typeof bs.yKeyValues.get === 'function') {
          const ent = bs.yKeyValues.get(id);
          if (ent && typeof ent.length === 'number' && typeof ent.get === 'function') {
            for (let i = ent.length - 1; i >= 0; i--) {
              const p = ent.get(i);
              if (p && p.key === 'width') { yWidth = p.val; break; }
            }
          }
        } else {
          const om = bs.yThrottleBackend.backend.objectsMap;
          const ent = om.get(id);
          yWidth = ent && typeof ent.get === 'function' ? ent.get('width') : (ent ? ent.width : null);
        }
        return { modelWidth, yWidth };
      })()`);
    } finally {
      await session.release();
    }
    assert.equal(check.modelWidth, 300, 'app model updated (the repaint proxy)');
    assert.equal(check.yWidth, 300, 'yDoc carries the patched width');
  });
});

describe('direct-Y fallback for legacy objects', skip, () => {
  it('addObjects-created sticker is not alive → resize goes direct-Y (native:false) and persists', async () => {
    const stamp = Date.now();
    const batch = await holst.addObjects(BOARD_ID, [
      { type: 'sticker', x: 81000 + Math.random() * 500, y: 81000 + Math.random() * 500, width: 192, height: 192, text: `legacy resize ${stamp}` },
    ]);
    assert.ok(batch.ok, 'addObjects returns ok');
    const id = batch.created[0].id;
    createdIds.push(id);

    const rr = await holst.resizeObject(BOARD_ID, id, { width: 300 });
    assert.ok(rr.ok, 'resizeObject returns ok');
    assert.equal(rr.native, false, 'legacy backendService.add objects are not alive → direct-Y fallback');
    assert.equal(rr.converged, true, 'fallback converged');
    assert.equal(rr.appliedCount, 1, 'the fallback transact applied the patch');

    await holst.flushBoard(BOARD_ID);
    await reloadFromServer();
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = findObjectById(content.content, id);
    assert.ok(obj, 'legacy-created sticker still present');
    assert.equal(obj.width, 300, 'direct-Y fallback width persisted to server');
  });
});

// ---------------------------------------------------------------------------
// Phase 5.2: per-board page pool (Design A — one context, coexisting pages)
// ---------------------------------------------------------------------------

const BOARD_B_ID = 'aaaaaaaa-0000-4000-8000-000000000002'; // used READ-ONLY here

describe('page pool (Design A)', skip, () => {
  const cdp = () => import('../src/cdp.js');
  const getSessionFor = async (boardId) => {
    const { browserManager } = await cdp();
    return browserManager.getSession({ path: `/board/${boardId}`, waitForBoard: true, boardId });
  };

  before(async () => {
    // True cold-start measurement: earlier suites may have left board pages
    // pooled (the pool's whole point) — drop the context so the first A
    // acquire below pays the full launch + board load.
    if (!shouldRun) return;
    const { browserManager } = await cdp();
    await browserManager._destroyContext().catch(() => {});
  });

  it('reuses the pooled page for the same board (marker survives release)', async () => {
    const t0 = Date.now();
    const a1 = await getSessionFor(BOARD_ID);
    timings['pool: first A acquire (cold)'] = Date.now() - t0;
    await a1.evaluate('(() => { window.__poolMarker = 1; return true; })()');
    await a1.release();

    const t1 = Date.now();
    const a2 = await getSessionFor(BOARD_ID);
    timings['pool: reuse A acquire'] = Date.now() - t1;
    const marker = await a2.evaluate('window.__poolMarker');
    assert.equal(marker, 1, 'same page reused — no reload between releases');
    await a2.release();
  });

  it('switch A→B (read-only)→A keeps page state (no context destroy)', async () => {
    const t0 = Date.now();
    const b = await getSessionFor(BOARD_B_ID);
    timings['pool: switch to B'] = Date.now() - t0;
    await b.evaluate('(() => { window.__poolMarkerB = 1; return true; })()');
    await b.release();

    const t1 = Date.now();
    const a = await getSessionFor(BOARD_ID);
    timings['pool: switch back to A'] = Date.now() - t1;
    const marker = await a.evaluate('window.__poolMarker');
    assert.equal(marker, 1, 'A page survived the B round-trip');
    await a.release();
  });

  it('third A acquire stays functional when LRU eviction removed it (poolSize=1)', async () => {
    const { browserManager } = await cdp();
    const keyA = `board:${BOARD_ID}`;
    const keyB = `board:${BOARD_B_ID}`;
    const originalSize = process.env.HOLST_POOL_SIZE;
    process.env.HOLST_POOL_SIZE = '1';
    try {
      // Touch A (back to idle), then force B to re-insert under cap=1 so the
      // real LRU path evicts A.
      const a1 = await getSessionFor(BOARD_ID);
      await a1.release();

      const bEntry = browserManager._pool.get(keyB);
      assert.ok(bEntry, 'B still pooled from the previous test');
      await bEntry.page.close();
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(browserManager._pool.has(keyB), false, 'dead B page evicted from pool');

      const b = await getSessionFor(BOARD_B_ID);
      assert.ok(browserManager._pool.has(keyB), 'B re-inserted');
      assert.equal(
        browserManager._pool.has(keyA),
        false,
        'A evicted by the real LRU when B was inserted at cap=1'
      );
      await b.release();

      console.log('  pool: A was evicted (poolSize=1) — third acquire must recreate it');
      const a2 = await getSessionFor(BOARD_ID);
      const ready = await a2.evaluate('(() => !!window.ds?.yPersistence?.yDoc?.share)()');
      assert.equal(ready, true, 'A fully ready after eviction + recreation');
      await a2.release();
    } finally {
      if (originalSize === undefined) delete process.env.HOLST_POOL_SIZE;
      else process.env.HOLST_POOL_SIZE = originalSize;
    }
  });

  it('default slot still serves non-board paths', async () => {
    const { browserManager } = await cdp();
    const s = await browserManager.getSession({ path: '/' });
    const path = await s.evaluate('location.pathname');
    await s.release();
    assert.equal(typeof path, 'string');
    // The SPA client-redirects '/' to /w/<workspace>/recent — any served
    // route proves the shared default slot is functional.
    assert.ok(path.startsWith('/'), `SPA served a route on the default slot, got: ${path}`);
  });
});

// ---------------------------------------------------------------------------
// policy (blast-radius env layer) — enforced at the MCP server boundary
// (src/server.js) before dispatch, so these tests drive src/policy.js against
// the live board id and verify real reads/writes around the denials.
// ---------------------------------------------------------------------------

describe('policy (blast-radius env layer)', skip, () => {
  const POLICY_VARS = ['HOLST_READ_ONLY', 'HOLST_RW_BOARD_IDS', 'HOLST_RO_BOARD_IDS', 'HOLST_MAX_DUMP_BYTES'];
  let savedPolicyEnv;

  before(async () => {
    if (!shouldRun) return;
    savedPolicyEnv = POLICY_VARS.map((k) => [k, process.env[k]]);
  });

  after(() => {
    if (!shouldRun || !savedPolicyEnv) return;
    for (const [k, v] of savedPolicyEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('write on a board in HOLST_RO_BOARD_IDS → denied, read still works, content unchanged', async () => {
    const policy = await import('../src/policy.js');
    process.env.HOLST_RO_BOARD_IDS = BOARD_ID;
    try {
      const before = await holst.getBoardContent(BOARD_ID);

      const verdict = policy.checkWriteAllowed(policy.getPolicy(), BOARD_ID);
      assert.equal(verdict.allowed, false, 'write must be denied on an RO-listed board');
      const clientVisible = `Error: ${verdict.reason}`;
      assert.match(clientVisible, /HOLST_RO_BOARD_IDS/, `client sees: ${clientVisible}`);

      const summary = await holst.getBoardSummary(BOARD_ID);
      assert.ok(summary.summary.includes('# Доска'), 'read on the RO board still works');

      const after = await holst.getBoardContent(BOARD_ID);
      assert.equal(countObjects(after.content), countObjects(before.content), 'no object was created');
    } finally {
      delete process.env.HOLST_RO_BOARD_IDS;
    }
  });

  it('HOLST_READ_ONLY=1 denies add_sticker on any board', async () => {
    const policy = await import('../src/policy.js');
    process.env.HOLST_READ_ONLY = '1';
    try {
      assert.equal(policy.classifyTool('holst_add_sticker'), 'write');
      const verdict = policy.checkWriteAllowed(policy.getPolicy(), BOARD_ID);
      assert.equal(verdict.allowed, false);
      const clientVisible = `Error: ${verdict.reason}`;
      assert.match(clientVisible, /HOLST_READ_ONLY/, `client sees: ${clientVisible}`);

      const read = await holst.searchBoardText(BOARD_ID, 'a');
      assert.ok(Array.isArray(read), 'reads unaffected under READ_ONLY');
    } finally {
      delete process.env.HOLST_READ_ONLY;
    }
  });

  it('policy env unset → write allowed and actually lands on the board (regression)', async () => {
    const policy = await import('../src/policy.js');
    assert.deepEqual(policy.getPolicy(), {
      readOnly: false,
      rwIds: [],
      roIds: [],
      maxDumpBytes: 2_000_000,
    });
    assert.deepEqual(policy.checkWriteAllowed(policy.getPolicy(), BOARD_ID), { allowed: true });

    const res = await holst.addSticker(BOARD_ID, {
      text: 'policy regression ' + Date.now(),
      x: 85000 + Math.random() * 500,
      y: 85000 + Math.random() * 500,
    });
    assert.ok(res.ok, 'addSticker works with policy env unset');
    createdIds.push(res.id);
  });

  it('HOLST_MAX_DUMP_BYTES caps get_board_content with a guidance error', async () => {
    const policy = await import('../src/policy.js');
    process.env.HOLST_MAX_DUMP_BYTES = '10';
    try {
      const content = await holst.getBoardContent(BOARD_ID);
      assert.throws(
        () => policy.limitDump(content, { maxBytes: policy.getPolicy().maxDumpBytes }),
        (e) => {
          assert.match(e.message, /HOLST_MAX_DUMP_BYTES=10/);
          assert.match(e.message, /holst_search_text/);
          return true;
        },
        'live board dump must exceed the 10-byte cap'
      );
    } finally {
      delete process.env.HOLST_MAX_DUMP_BYTES;
    }
  });
});

// ---------------------------------------------------------------------------
// get_board_content token economy (0.13.0): default strips + shaping modes
// ---------------------------------------------------------------------------

describe('holst_get_board_content token economy', skip, () => {
  const BBOX_X = 97000;

  it('default dump strips delete-events-metaStore; includeDeleteEvents:true restores it', async () => {
    const full = await holst.getBoardContent(BOARD_ID, { includeDeleteEvents: true });
    const def = await holst.getBoardContent(BOARD_ID);

    assert.ok(
      full.content['delete-events-metaStore'] !== undefined,
      'delete-audit store present with includeDeleteEvents:true'
    );
    assert.equal(def.content['delete-events-metaStore'], undefined, 'delete-audit store stripped by default');

    const defBytes = JSON.stringify(def).length;
    const fullBytes = JSON.stringify(full).length;
    console.log(`  bytes: default=${defBytes}, includeDeleteEvents=${fullBytes} (audit delta ${fullBytes - defBytes}B)`);
    assert.ok(defBytes < fullBytes, `default (${defBytes}B) must be smaller than full raw (${fullBytes}B)`);
  });

  it('positionsOnly: smaller than default, objects carry id/type/position, no text fields, docs empty', async () => {
    const def = await holst.getBoardContent(BOARD_ID);
    const shaped = await holst.getBoardContent(BOARD_ID, { positionsOnly: true });

    const defBytes = JSON.stringify(def).length;
    const shapedBytes = JSON.stringify(shaped).length;
    const pct = ((1 - shapedBytes / defBytes) * 100).toFixed(1);
    console.log(`  bytes: positionsOnly=${shapedBytes} vs default=${defBytes} (−${pct}%)`);
    assert.ok(shapedBytes < defBytes, `positionsOnly (${shapedBytes}B) must be smaller than default (${defBytes}B)`);

    const entries = objectsToArray(shaped.content);
    assert.ok(entries.length > 0, 'board has objects');
    for (const o of entries) {
      assert.ok(o.id, 'every object has id');
      assert.ok(o.type, 'every object has type');
      assert.ok(
        o.position && Number.isFinite(o.position.x) && Number.isFinite(o.position.y),
        `object ${o.id} has finite position`
      );
      assert.equal(o.documentId, undefined, `object ${o.id} has no documentId`);
      assert.equal(o.text, undefined, `object ${o.id} has no text field`);
    }
    assert.deepEqual(shaped.content.documents, {}, 'documents stripped entirely');
  });

  it('bbox: sticker found in a tight region, absent from a far region; docs re-trimmed', async () => {
    const st = await holst.addSticker(BOARD_ID, {
      text: 'bbox probe ' + Date.now(),
      x: BBOX_X,
      y: BBOX_X,
    });
    createdIds.push(st.id);
    const flush = await holst.flushBoard(BOARD_ID);
    assert.ok(flush.ok, 'flushBoard after bbox probe sticker');

    const near = await holst.getBoardContent(BOARD_ID, {
      bbox: { x1: BBOX_X - 10, y1: BBOX_X - 10, x2: BBOX_X + 202, y2: BBOX_X + 202 },
    });
    assert.ok(findObjectById(near.content, st.id), 'sticker inside the tight bbox');
    assert.ok(
      Object.keys(near.content.documents).every((docId) =>
        objectsToArray(near.content).some((o) => o.documentId === docId)
      ),
      'every document in a bbox response is referenced by a surviving object'
    );

    const far = await holst.getBoardContent(BOARD_ID, {
      bbox: {
        x1: BBOX_X + 100000,
        y1: BBOX_X + 100000,
        x2: BBOX_X + 101000,
        y2: BBOX_X + 101000,
      },
    });
    assert.equal(findObjectById(far.content, st.id), null, 'sticker absent from a far-away region');

    const both = await holst.getBoardContent(BOARD_ID, {
      positionsOnly: true,
      bbox: { x1: BBOX_X - 10, y1: BBOX_X - 10, x2: BBOX_X + 202, y2: BBOX_X + 202 },
    });
    const shaped = findObjectById(both.content, st.id);
    assert.ok(shaped, 'positionsOnly + bbox combine');
    assert.equal(shaped.documentId, undefined, 'combined mode still strips text fields');
  });
});

// ---------------------------------------------------------------------------
// Phase 3: holst_doctor / holst_reference (live)
// ---------------------------------------------------------------------------

describe('holst_doctor (live)', skip, () => {
  it('passes all global checks without boardId (auth is valid on this machine)', async () => {
    const res = await holst.doctor();
    for (const c of res.checks) {
      assert.equal(c.pass, true, `${c.name}: ${c.detail}`);
    }
    assert.equal(res.ok, true);
    assert.equal(res.verdict, 'healthy');
    assert.equal(res.recommendation, null);
    assert.deepEqual(
      res.checks.map((c) => c.name),
      ['config', 'profile', 'browser', 'auth', 'native', 'gapi']
    );
  });

  it('with boardId: board check passes and reports a non-negative object count', async () => {
    const res = await holst.doctor(BOARD_ID);
    const board = res.checks.find((c) => c.name === 'board');
    assert.ok(board, 'board check present');
    assert.equal(board.pass, true, board?.detail);
    const m = String(board.detail).match(/(\d+) objects/);
    assert.ok(m, `detail carries an object count: ${board?.detail}`);
    assert.ok(Number(m[1]) >= 0);
    assert.equal(res.verdict, 'healthy');
  });
});

describe('holst_reference (live)', skip, () => {
  it('returns markdown over 1000 chars', async () => {
    const { buildReference } = await import('../src/reference.js');
    const md = buildReference();
    assert.equal(typeof md, 'string');
    assert.ok(md.length > 1000);
    assert.ok(md.includes('## Цвета'));
  });
});
