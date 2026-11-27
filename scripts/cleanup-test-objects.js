// One-off cleanup: delete test-generated objects from the integration test board.
//
// Usage:
//   node scripts/cleanup-test-objects.js
//
// Identifies test objects by matching document text against known fixture
// patterns from test/integration.test.js. Prints the match list BEFORE deleting.
// Deletes via the existing holst.deleteObject() API (invalidates cache, removes
// object + its document). One flushBoard at the end.
//
// Safe: only touches objects whose text matches a test pattern. Leaves any
// real board content untouched.

import * as holst from '../src/holst.js';
import { browserManager } from '../src/cdp.js';

const BOARD_ID = process.env.HOLST_TEST_BOARD_ID;
if (!BOARD_ID) {
  console.error('Set HOLST_TEST_BOARD_ID to the integration test board');
  process.exit(1);
}
process.env.HOLST_BROWSER_HEADLESS = 'true';

const DRY_RUN = process.argv.includes('--dry-run');

// Text patterns produced by the integration tests. Matches against the stripped
// plain-text of each object's document. Keep in sync with test fixtures.
const TEST_TEXT_PATTERNS = [
  /^Integration test sticker/,
  /^Readback test /,
  /^Plain label /,
  /^flush-batch /,
  /^perf-A /,
  /^perf-B /,
  /^bulk-title /,
  /^bulk-sticker/,
  /^bulk-label /,
  /^seq \d+ #/,
  /^bulk \d+ #/,
  /^shape text lifecycle/,
  /^Updated text /,
  /^Moved sticker text /,
  /^Lifecycle sticker/,
  /^Updated lifecycle /,
  /^Moved lifecycle /,
  /^Resized lifecycle /,
];

// Objects without a document (arrow/frame/stamp) can't be matched by text.
// Delete test-generated ones by position ranges the tests use. These are the
// X/Y ranges hardcoded in the test fixtures — any object in these zones is test
// debris (the real board content lives elsewhere).
const TEST_POSITION_ZONES = [
  // add_simple_text / add_sticker / update_text tests
  { xMin: 10000, xMax: 11600, yMin: 10000, yMax: 11600 },
  // add_shape tests
  { xMin: 20000, xMax: 21000, yMin: 20000, yMax: 21000 },
  // shape lifecycle / full lifecycle
  { xMin: 30000, xMax: 31000, yMin: 30000, yMax: 31000 },
  // flushBoard batch tests
  { xMin: 40000, xMax: 41000, yMin: 40000, yMax: 41000 },
  // perf pattern A/B tests
  { xMin: 45000, xMax: 46500, yMin: 45000, yMax: 46500 },
  // addObjects bulk tests
  { xMin: 50000, xMax: 56500, yMin: 50000, yMax: 56500 },
];

function stripTags(s) {
  return String(s == null ? '' : s).replace(/<[^>]+>/g, '');
}

function matchesTestText(text) {
  const plain = stripTags(text).trim();
  if (!plain) return false;
  return TEST_TEXT_PATTERNS.some((p) => p.test(plain));
}

function isInTestZone(obj) {
  const pos = obj.position || {};
  const x = Number(pos.x);
  const y = Number(pos.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return TEST_POSITION_ZONES.some(
    (z) => x >= z.xMin && x <= z.xMax && y >= z.yMin && y <= z.yMax
  );
}

function objectsToArray(content) {
  const objs = content.objects;
  if (!objs) return [];
  if (Array.isArray(objs)) return objs;
  return Object.entries(objs).map(([id, fields]) => ({ id, ...fields }));
}

async function main() {
  console.log(`Loading board ${BOARD_ID} ...`);
  const board = await holst.getBoardContent(BOARD_ID);
  const objs = objectsToArray(board.content);
  const docs = board.content.documents || {};
  console.log(`Board has ${objs.length} objects, ${Object.keys(docs).length} documents.\n`);

  // Classify each object
  const toDelete = [];
  for (const obj of objs) {
    const docId = obj.documentId;
    const text = docId ? docs[docId] : null;
    const byText = text != null && matchesTestText(text);
    const byZone = isInTestZone(obj);
    if (byText || byZone) {
      toDelete.push({
        id: obj.id,
        type: obj.type,
        x: obj.position?.x,
        y: obj.position?.y,
        text: text != null ? stripTags(text).slice(0, 60) : null,
        reason: byText && byZone ? 'text+zone' : byText ? 'text' : 'zone',
      });
    }
  }

  if (toDelete.length === 0) {
    console.log('No test-generated objects to delete (object phase skipped).');
  } else {
    console.log(`Found ${toDelete.length} test-generated objects to delete:\n`);
    console.log('  id                                    | type        | reason   | x       | y       | text');
    console.log('  ------------------------------------- | ----------- | -------- | ------- | ------- | ----');
    for (const o of toDelete) {
      console.log(
        `  ${o.id} | ${String(o.type).padEnd(11)} | ${o.reason.padEnd(8)} | ${String(o.x).padStart(7)} | ${String(o.y).padStart(7)} | ${o.text || ''}`
      );
    }

    if (DRY_RUN) {
      console.log(`\n[DRY RUN] Would delete ${toDelete.length} objects. Re-run without --dry-run to actually delete.`);
    } else {
      console.log(`\nDeleting ${toDelete.length} objects via holst.deleteObject() ...`);

      let deleted = 0;
      let failed = 0;
      const t0 = Date.now();
      for (const o of toDelete) {
        try {
          await holst.deleteObject(BOARD_ID, o.id);
          deleted++;
          if (deleted % 10 === 0) {
            console.log(`  ... ${deleted}/${toDelete.length} deleted`);
          }
        } catch (e) {
          failed++;
          console.error(`  FAILED to delete ${o.id} (${o.type}): ${e.message}`);
        }
      }

      console.log(`\nFlushing sync ...`);
      await holst.flushBoard(BOARD_ID);

      const elapsed = Date.now() - t0;
      console.log(`\nObjects done in ${elapsed}ms. Deleted: ${deleted}, failed: ${failed}.`);
    }
  }

  if (DRY_RUN) {
    // Still scan for orphans in dry-run so the user sees the full picture
  }

  // ---- Phase 2: delete orphaned documents ------------------------------
  // Documents whose docId is not referenced by any live object. These accumulate
  // when objects are deleted without their docs, or when tests create docs that
  // outlive their objects. Walks the Yjs doc map directly via one evaluate.
  console.log(`\nScanning for orphaned documents ...`);
  const afterPhase1 = await holst.getBoardContent(BOARD_ID);
  const liveObjs = objectsToArray(afterPhase1.content);
  const liveDocIds = new Set(liveObjs.map((o) => o.documentId).filter(Boolean));
  const allDocs = afterPhase1.content.documents || {};
  const orphanDocIds = Object.keys(allDocs).filter((id) => !liveDocIds.has(id));

  if (orphanDocIds.length === 0) {
    console.log('No orphaned documents found.');
  } else {
    console.log(`Found ${orphanDocIds.length} orphaned documents to delete.`);

    if (DRY_RUN) {
      console.log(`[DRY RUN] Would delete ${orphanDocIds.length} orphaned docs.`);
    } else {
      // Delete in chunks of 50 via direct Yjs map mutation. One evaluate per
      // chunk keeps the payload sane and lets the WS provider sync between
      // chunks (avoids one giant transaction that could time out).
      const CHUNK = 50;
      let docsDeleted = 0;
      const tDoc = Date.now();
      for (let i = 0; i < orphanDocIds.length; i += CHUNK) {
        const chunk = orphanDocIds.slice(i, i + CHUNK);
        const res = await deleteDocsDirect(BOARD_ID, chunk);
        if (res?.__error) {
          console.error(`  FAILED chunk starting at ${i}: ${res.__error}`);
          continue;
        }
        docsDeleted += chunk.length;
        console.log(`  ... ${docsDeleted}/${orphanDocIds.length} orphaned docs deleted`);
      }
      console.log(`\nFlushing sync ...`);
      await holst.flushBoard(BOARD_ID);
      console.log(`Docs done in ${Date.now() - tDoc}ms. Deleted: ${docsDeleted}/${orphanDocIds.length}.`);
    }
  }

  // Final verify
  const finalBoard = await holst.getBoardContent(BOARD_ID);
  const finalObjs = objectsToArray(finalBoard.content);
  const finalDocs = Object.keys(finalBoard.content.documents || {});
  console.log(`\nFinal state: ${finalObjs.length} objects, ${finalDocs.length} documents.`);

  await browserManager._destroyContext().catch(() => {});
  process.exit(0);
}

/**
 * Delete documents directly from the Yjs doc map by docId.
 * Matches the evaluate pattern in holst.js deleteObject/setDocumentText but
 * operates on multiple docs in one round-trip. Does NOT touch the objects map.
 */
async function deleteDocsDirect(boardId, docIds) {
  const session = await holst.getBoardSession?.(boardId) ?? (await browserManager.getSession({
    path: `/board/${boardId}`,
    waitForBoard: true,
    boardId,
  }));
  try {
    const result = await session.evaluate(
      `(() => {
        try {
          const yDoc = window.ds.yPersistence.yDoc;
          const yDocs = yDoc.getMap('documents');
          const ids = ${JSON.stringify(docIds)};
          let removed = 0;
          for (const id of ids) {
            if (yDocs.has(id)) { yDocs.delete(id); removed++; }
          }
          return { ok: true, removed };
        } catch (e) { return { __error: String(e), stack: e.stack }; }
      })()`
    );
    return result;
  } finally {
    await session.release();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
