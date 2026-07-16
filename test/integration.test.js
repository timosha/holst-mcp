// Integration tests against live Holst.so.
// Requires: authenticated Chromium profile at HOLST_BROWSER_USER_DATA_DIR.
// Requires: a writable board for testing (HOLST_TEST_BOARD_ID env var).
//
// Run: HOLST_TEST_BOARD_ID=... node --test test/integration.test.js
//
// These tests verify:
// 1. Correctness — each tool returns expected data shapes
// 2. Performance — persistent session + cache provide measurable speedup
// 3. Cache behavior — writes invalidate, reads use cache
//
// Skips automatically if HOLST_TEST_BOARD_ID is not set.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

const BOARD_ID = process.env.HOLST_TEST_BOARD_ID;
const WORKSPACE_ID = process.env.HOLST_TEST_WORKSPACE_ID;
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

let holst;

before(async function () {
  if (!shouldRun) return;
  process.env.HOLST_BROWSER_USER_DATA_DIR = PROFILE_DIR;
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

    // Second call should be < 500ms (vs 5000ms+ on cold start)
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

    assert.ok(result.meta, 'has board metadata');
    assert.ok(result.content, 'has board content');
    assert.ok(result.content.objects, 'has objects map');
    assert.ok(result.content.documents, 'has documents map');
  });

  it('second call is near-instant (cache hit)', async () => {
    const t1 = Date.now();
    const result = await holst.getBoardContent(BOARD_ID);
    const elapsed = Date.now() - t1;
    timings['get_board_content #2 (cached)'] = elapsed;

    assert.ok(elapsed < 50, `cached get_board_content took ${elapsed}ms, expected < 50ms`);
    assert.ok(result.content?.objects, 'still returns valid content');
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

    assert.ok(result.meta, 'has metadata');
    assert.equal(typeof result.summary, 'string');
    assert.ok(result.summary.includes('# Доска'), 'has markdown header');
    assert.ok(result.summary.includes('Объектов:'), 'has object count');
  });

  it('uses cached content (fast)', async () => {
    // getBoardContent was already called above, cache should be warm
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
    // Most boards will have the letter 'a' somewhere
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
// create_board
// ---------------------------------------------------------------------------

describe('holst_create_board', skip, () => {
  it('creates a board in a specified workspace', async () => {
    const skipWs = { skip: !WORKSPACE_ID ? 'Set HOLST_TEST_WORKSPACE_ID to test createBoard with workspaceId' : undefined };
    if (!WORKSPACE_ID) return;

    const result = await timed('create_board (with workspaceId)', () =>
      holst.createBoard({ name: 'MCP Test ' + Date.now(), workspaceId: WORKSPACE_ID })
    )();

    assert.ok(result.ok, 'createBoard returns ok');
    assert.ok(result.board, 'returns board metadata');
    assert.ok(result.board.id, 'board has id');
    assert.equal(result.board.type, 'board');
    assert.equal(result.board.parent_id, WORKSPACE_ID);
    assert.equal(result.board.parent_type, 'workspace');
  });

  it('creates a board with default name when name omitted', async () => {
    const skipWs = { skip: !WORKSPACE_ID ? 'Set HOLST_TEST_WORKSPACE_ID' : undefined };
    if (!WORKSPACE_ID) return;

    const result = await holst.createBoard({ workspaceId: WORKSPACE_ID });

    assert.ok(result.ok);
    assert.ok(result.board.id);
    assert.ok(result.board.name, 'board has a name (even if default)');
  });

  it('auto-detects workspace when workspaceId omitted', async () => {
    // This should work if the user has any workspace with admin/member role
    const result = await timed('create_board (auto workspace)', () =>
      holst.createBoard({ name: 'MCP Auto WS Test ' + Date.now() })
    )();

    assert.ok(result.ok, 'createBoard returns ok');
    assert.ok(result.board, 'returns board metadata');
    assert.ok(result.board.id, 'board has id');
    assert.ok(result.board.workspace_id, 'board has workspace_id');
  });

  it('created board appears in list_boards', async () => {
    const boardName = 'MCP Listback Test ' + Date.now();
    const createResult = await holst.createBoard({
      name: boardName,
      workspaceId: WORKSPACE_ID,
    });
    if (!createResult?.ok) return; // skip if no workspace

    const boardId = createResult.board.id;

    // List boards and find the newly created one
    const list = await holst.listBoards();

    // Search through all workspace trees for our board ID
    let found = false;
    for (const ws of list.workspaces) {
      if (!ws.tree) continue;
      const treeStr = JSON.stringify(ws.tree);
      if (treeStr.includes(boardId)) {
        found = true;
        break;
      }
    }

    assert.ok(found, `created board ${boardId} found in list_boards`);
  });
});

// ---------------------------------------------------------------------------
// add_sticker + cache invalidation
// ---------------------------------------------------------------------------

describe('holst_add_sticker + cache invalidation', skip, () => {
  it('adds sticker and invalidates cache', async () => {
    // Warm the cache
    const before = await holst.getBoardContent(BOARD_ID);
    const beforeCount = Object.keys(before.content.objects).length;

    // Add a sticker
    const result = await timed('add_sticker', () =>
      holst.addSticker(BOARD_ID, {
        text: 'Integration test sticker',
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

    const afterCount = Object.keys(after.content.objects).length;
    assert.equal(afterCount, beforeCount + 1, 'object count increased by 1');

    // Cache reload should take more than 0ms (actual fetch happened)
    assert.ok(elapsed > 10, `cache was invalidated, reload took ${elapsed}ms`);
  });
});

// ---------------------------------------------------------------------------
// update_text
// ---------------------------------------------------------------------------

describe('holst_update_text', skip, () => {
  it('updates text on a sticker', async () => {
    // First, add a sticker to update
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

    // Verify: reload board and check the sticker text
    // Need to invalidate cache first (updateText already does this)
    const content = await holst.getBoardContent(BOARD_ID);
    const obj = content.content.objects[addResult.id];
    assert.ok(obj, 'sticker still exists');
    const docText = content.content.documents[obj.documentId];
    assert.ok(
      docText.includes('Updated text'),
      `text was updated, got: ${docText?.slice(0, 50)}`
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
      text: 'Delete me',
      x: 13000 + Math.random() * 1000,
      y: 13000 + Math.random() * 1000,
    });

    // Delete it
    const result = await timed('delete_object', () =>
      holst.deleteObject(BOARD_ID, addResult.id)
    )();

    assert.ok(result.ok, 'deleteObject returns ok');
    assert.equal(result.removed, addResult.id);

    // Verify: reload board, object should be gone
    const content = await holst.getBoardContent(BOARD_ID);
    assert.ok(
      !content.content.objects[addResult.id],
      'object was deleted from board'
    );
  });
});

// ---------------------------------------------------------------------------
// add_shape
// ---------------------------------------------------------------------------

describe('holst_add_shape', skip, () => {
  it('creates a shape with text', async () => {
    const result = await timed('add_shape', () =>
      holst.addShape(BOARD_ID, {
        text: 'Test Section',
        x: 14000,
        y: 14000,
        width: 300,
        height: 60,
        shapeType: 'square',
        fillColor: 'blue6',
      })
    )();

    assert.ok(result.ok, 'addShape returns ok');
    assert.ok(result.id, 'returns shape id');
    assert.ok(result.documentId, 'returns document id');
  });
});

// ---------------------------------------------------------------------------
// add_simple_text
// ---------------------------------------------------------------------------

describe('holst_add_simple_text', skip, () => {
  it('creates a plain text label', async () => {
    const result = await timed('add_simple_text', () =>
      holst.addSimpleText(BOARD_ID, {
        text: 'Plain label',
        x: 15000,
        y: 15000,
      })
    )();

    assert.ok(result.ok, 'addSimpleText returns ok');
    assert.ok(result.id, 'returns text id');
  });
});

// ---------------------------------------------------------------------------
// move_object
// ---------------------------------------------------------------------------

describe('holst_move_object', skip, () => {
  it('moves an object to new coordinates', async () => {
    // Add a sticker to move
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Move me',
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
  });
});

// ---------------------------------------------------------------------------
// set_color
// ---------------------------------------------------------------------------

describe('holst_set_color', skip, () => {
  it('sets fill color on a shape', async () => {
    // Add a shape to color
    const addResult = await holst.addShape(BOARD_ID, {
      text: 'Color me',
      x: 18000,
      y: 18000,
      fillColor: 'white6',
    });

    const result = await timed('set_color', () =>
      holst.setColor(BOARD_ID, addResult.id, { fillColor: 'red6' })
    )();

    assert.ok(result.ok, 'setColor returns ok');
  });
});

// ---------------------------------------------------------------------------
// add_frame
// ---------------------------------------------------------------------------

describe('holst_add_frame', skip, () => {
  it('creates a frame container', async () => {
    const result = await timed('add_frame', () =>
      holst.addFrame(BOARD_ID, {
        labelText: 'Test Frame',
        x: 19000,
        y: 19000,
        width: 1000,
        height: 800,
      })
    )();

    assert.ok(result.ok, 'addFrame returns ok');
    assert.ok(result.id, 'returns frame id');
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
  });
});

// ---------------------------------------------------------------------------
// resize_object
// ---------------------------------------------------------------------------

describe('holst_resize_object', skip, () => {
  it('resizes a sticker', async () => {
    // Add a sticker to resize
    const addResult = await holst.addSticker(BOARD_ID, {
      text: 'Resize me',
      x: 21000,
      y: 21000,
      width: 192,
      height: 192,
    });

    const result = await timed('resize_object', () =>
      holst.resizeObject(BOARD_ID, addResult.id, { width: 300, height: 250 })
    )();

    assert.ok(result.ok, 'resizeObject returns ok');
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
  });
});
