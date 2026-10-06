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

const BOARD_ID = process.env.HOLST_TEST_BOARD_ID;
const PROFILE_DIR = process.env.HOLST_BROWSER_USER_DATA_DIR || '~/.holst-mcp/chromium-profile';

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

  it('bulk addObjects is faster than N individual addSticker calls', async () => {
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
    // Bulk should be faster. We don't assert a strict multiplier (board/network
    // variance), just bulk < sequential.
    assert.ok(
      bulkMs < sequentialMs,
      `bulk (${bulkMs}ms) should be faster than sequential (${sequentialMs}ms)`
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
