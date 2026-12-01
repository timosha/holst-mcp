// Unit tests for pure logic — no browser, no Holst, no network.
// Run: node --test test/unit.test.js

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  createBoardCache,
  createGapiCache,
  stripTags,
  flattenBoardItems,
  findNearestSection,
  buildBoardSummary,
  searchInBoardContent,
  computeBorderAnchor,
  deriveAnchorFromRelative,
  resolveArrow,
  withAuthRetry,
} from '../src/logic.js';
import {
  assertCoord,
  assertRelativePoint,
  assertMidwayControl,
  buildObjectFields,
  clamp01,
  buildSlateEditor,
  buildArrowTexts,
  labelSideToAnchor,
  validateRuns,
  runsToSlateNodes,
  validateElbowMidwayControls,
  computeSiblingZIndex,
  addArrow,
  addObjects,
  addShape,
  addSimpleText,
  addStamp,
  addSticker,
  moveObject,
  resizeObject,
  setColor,
  setZOrder,
  nativeUpdateOrPatch,
  patchNeedsDirectY,
  frameContains,
  pickContainingFrameId,
  frameOfObject,
  arrowAutoParentId,
  getBoardContent,
  mergeRawObjects,
  stripAuditStores,
  dropOrphanDocuments,
  toPositionsOnly,
  filterObjectsByBbox,
  validateBbox,
  foldKvEntry,
  collectRawObjects,
  normalizeFontFamily,
  buildFontSpec,
  normalizeShapeType,
  normalizeColorField,
  SHAPE_KINDS,
  chunkIds,
  mergeDeleteReports,
  clampZoom,
  computeCameraFit,
  decodeBitmapDims,
  doctor,
  HolstAuthError,
  isAuthError,
  gapiInPage,
  getLastAuthOkAt,
  resetGapiCache,
} from '../src/holst.js';
import {
  BrowserManager,
  browserManager,
  buildLaunchOptions,
  checkSessionAlive,
  clearStaleSingletonLocks,
  formatUserAgent,
  parseChromiumVersionFromPlist,
  poolKeyFor,
  probeAuthToken,
  evictIfNeeded,
  armTtl,
  clearTtl,
  clearPool,
  resolveBrowserUserAgent,
  singleFlight,
} from '../src/cdp.js';
import { log, resetLogCacheForTests } from '../src/log.js';
import { getHolstConfig, DEFAULT_POOL_SIZE, DEFAULT_POOL_TTL_MS } from '../src/config.js';
import { buildReference, buildUsageDoc } from '../src/reference.js';
import { createServer } from '../src/server.js';
import {
  parseIdList,
  getPolicy,
  classifyTool,
  checkWriteAllowed,
  limitDump,
  sanitizeError,
  DEFAULT_MAX_DUMP_BYTES,
} from '../src/policy.js';

// cdp.js routes its launch/auth events through log(), whose default sink is
// ~/.holst-mcp/server.log — unit tests must NEVER write there. Resolve the
// sink to "off" before anything can log; the log() suite re-enables a temp
// file via resetLogCacheForTests and restores it afterwards.
process.env.HOLST_LOG_FILE = 'off';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

function makeBoard(opts = {}) {
  const {
    shapes = [],
    stickers = [],
    texts = [],
    arrows = [],
    extraObjects = {},
    extraDocs = {},
  } = opts;

  const objects = {};
  const documents = {};

  for (const s of shapes) {
    const id = s.id || `shape-${Math.random().toString(36).slice(2, 8)}`;
    const docId = s.docId || `doc-${id}`;
    objects[id] = {
      type: 'shape',
      shapeType: s.shapeType || 'square',
      documentId: docId,
      position: { x: s.x, y: s.y },
      width: s.width ?? 240,
      height: s.height ?? 48,
      ...s.extra,
    };
    documents[docId] = s.text || '';
  }

  for (const s of stickers) {
    const id = s.id || `sticker-${Math.random().toString(36).slice(2, 8)}`;
    const docId = s.docId || `doc-${id}`;
    objects[id] = {
      type: 'sticker',
      documentId: docId,
      position: { x: s.x, y: s.y },
      width: s.width ?? 192,
      height: s.height ?? 192,
      ...s.extra,
    };
    documents[docId] = s.text || '';
  }

  for (const t of texts) {
    const id = t.id || `text-${Math.random().toString(36).slice(2, 8)}`;
    const docId = t.docId || `doc-${id}`;
    objects[id] = {
      type: 'simple-text',
      documentId: docId,
      position: { x: t.x, y: t.y },
      ...t.extra,
    };
    documents[docId] = t.text || '';
  }

  for (const a of arrows) {
    const id = a.id || `arrow-${Math.random().toString(36).slice(2, 8)}`;
    objects[id] = {
      type: 'arrow',
      position: { x: 0, y: 0 },
      start: { point: { x: a.x1, y: a.y1 } },
      end: { point: { x: a.x2, y: a.y2 } },
      ...a.extra,
    };
  }

  Object.assign(objects, extraObjects);
  Object.assign(documents, extraDocs);

  return { objects, documents };
}

// ---------------------------------------------------------------------------
// stripTags
// ---------------------------------------------------------------------------

describe('stripTags', () => {
  it('strips HTML tags', () => {
    assert.equal(stripTags('<p>Hello</p>'), 'Hello');
    assert.equal(stripTags('<b>bold</b> <i>italic</i>'), 'bold italic');
  });

  it('handles empty/null/undefined', () => {
    assert.equal(stripTags(''), '');
    assert.equal(stripTags(null), '');
    assert.equal(stripTags(undefined), '');
  });

  it('handles plain text', () => {
    assert.equal(stripTags('no tags here'), 'no tags here');
  });

  it('handles nested tags', () => {
    assert.equal(stripTags('<div><span>nested</span></div>'), 'nested');
  });

  it('trims whitespace', () => {
    assert.equal(stripTags('  <p>  spaced  </p>  '), 'spaced');
  });
});

// ---------------------------------------------------------------------------
// flattenBoardItems
// ---------------------------------------------------------------------------

describe('flattenBoardItems', () => {
  it('flattens objects with resolved text', () => {
    const board = makeBoard({
      shapes: [{ id: 's1', x: 100, y: 200, text: 'Section' }],
      stickers: [{ id: 'st1', x: 110, y: 250, text: 'Note' }],
    });

    const items = flattenBoardItems(board);
    assert.equal(items.length, 2);

    const shape = items.find((i) => i.id === 's1');
    assert.equal(shape.type, 'shape');
    assert.equal(shape.x, 100);
    assert.equal(shape.y, 200);
    assert.equal(shape.text, 'Section');

    const sticker = items.find((i) => i.id === 'st1');
    assert.equal(sticker.type, 'sticker');
    assert.equal(sticker.text, 'Note');
  });

  it('handles missing documents', () => {
    const board = {
      objects: { o1: { type: 'sticker', position: { x: 0, y: 0 } } },
      documents: {},
    };
    const items = flattenBoardItems(board);
    assert.equal(items.length, 1);
    assert.equal(items[0].text, '');
  });

  it('handles empty board', () => {
    assert.deepEqual(flattenBoardItems({ objects: {}, documents: {} }), []);
    assert.deepEqual(flattenBoardItems({}), []);
  });

  it('handles missing position', () => {
    const board = {
      objects: { o1: { type: 'sticker', documentId: 'd1' } },
      documents: { d1: 'text' },
    };
    const items = flattenBoardItems(board);
    assert.equal(items[0].x, 0);
    assert.equal(items[0].y, 0);
  });
});

// ---------------------------------------------------------------------------
// buildObjectFields
// ---------------------------------------------------------------------------
//
// Regression coverage for the 2026-07-17 board-corruption bug, where an item
// with missing `type` and null `x`/`y` produced a malformed object that
// crashed Firefox's renderer. buildObjectFields must reject such inputs and
// must never let extraFields clobber core fields.

describe('buildObjectFields', () => {
  // --- happy paths: each object type produces correct fields ---

  it('builds a sticker with default textScale', () => {
    const { fields, docId, text } = buildObjectFields(
      { type: 'sticker', x: 100, y: 200, text: 'hello' },
      5
    );
    assert.equal(fields.type, 'sticker');
    assert.deepEqual(fields.position, { x: 100, y: 200 });
    assert.equal(fields.width, 192);
    assert.equal(fields.height, 192);
    assert.equal(fields.zIndex, 5);
    assert.equal(fields.textScale, 0.7346875);
    assert.equal(fields.updated, null);
    assert.equal(fields.parentId, null);
    assert.equal(docId, null); // real docId is generated page-side
    assert.equal(text, 'hello');
    assert.ok(fields.created && typeof fields.created.t === 'number');
  });

  it('builds a shape with extraFields (shapeType, fillColor, strokeColor)', () => {
    const { fields } = buildObjectFields(
      {
        type: 'shape',
        x: 10,
        y: 20,
        width: 240,
        height: 48,
        extraFields: {
          shapeType: 'roundedRectangle',
          fillColor: { color: 'blue6', opacity: 1 },
          strokeColor: { color: 'gray12', opacity: 1 },
          strokeWidth: 2,
          fixedSize: true,
        },
      },
      1
    );
    assert.equal(fields.type, 'shape');
    assert.equal(fields.shapeType, 'roundedRectangle');
    assert.deepEqual(fields.fillColor, { color: 'blue6', opacity: 1 });
    assert.deepEqual(fields.strokeColor, { color: 'gray12', opacity: 1 });
    assert.equal(fields.strokeWidth, 2);
    assert.equal(fields.fixedSize, true);
    assert.equal(fields.width, 240);
    assert.equal(fields.height, 48);
    assert.equal(fields.zIndex, 1);
  });

  it('shape: defaults fixedSize to true (client zod schema drops shapes without it)', () => {
    const { fields } = buildObjectFields(
      { type: 'shape', x: 1, y: 2, extraFields: { shapeType: 'roundedRectangle' } },
      0
    );
    assert.equal(fields.fixedSize, true);
  });

  it('shape: maps legacy shapeType aliases to the client HolstShapeKind enum', () => {
    const cases = [
      ['round-rect', 'roundedRectangle'],
      ['circle', 'ellipse'],
      ['rhombus', 'diamond'],
      ['rect', 'roundedRectangle'],
      ['square', 'square'],
      ['triangle', 'triangle'],
    ];
    for (const [legacy, expected] of cases) {
      const { fields } = buildObjectFields(
        { type: 'shape', x: 1, y: 2, extraFields: { shapeType: legacy } },
        0
      );
      assert.equal(fields.shapeType, expected, `${legacy} -> ${expected}`);
    }
  });

  it('shape: normalizes colors to the app {color, opacity} format (string form too)', () => {
    const { fields } = buildObjectFields(
      {
        type: 'shape',
        x: 1,
        y: 2,
        extraFields: { fillColor: 'blue6', strokeColor: { color: 'gray12' } },
      },
      0
    );
    assert.deepEqual(fields.fillColor, { color: 'blue6', opacity: 1 });
    assert.deepEqual(fields.strokeColor, { color: 'gray12', opacity: 1 });
  });

  it('normalizeShapeType and normalizeColorField edge cases', () => {
    assert.equal(normalizeShapeType('round-rect'), 'roundedRectangle');
    assert.equal(normalizeShapeType('basic-hexagon'), 'basic-hexagon');
    assert.equal(normalizeShapeType(undefined), undefined);
    assert.deepEqual(normalizeColorField('blue6'), { color: 'blue6', opacity: 1 });
    assert.deepEqual(normalizeColorField({ color: 'blue6' }), { color: 'blue6', opacity: 1 });
    assert.deepEqual(normalizeColorField({ color: 'blue6', opacity: 0.5 }), { color: 'blue6', opacity: 0.5 });
    assert.equal(normalizeColorField(null), null);
    assert.deepEqual(normalizeColorField({ color: 'blue6', opacity: 1 }), { color: 'blue6', opacity: 1 });
  });

  it('SHAPE_KINDS holds the full client HolstShapeKind enum (62 kinds)', () => {
    assert.equal(SHAPE_KINDS.size, 62);
    for (const k of [
      'square',
      'roundedRectangle',
      'ellipse',
      'triangle',
      'diamond',
      'basic-hexagon',
      'flowchart-process',
      'flowchart-off-page-connector',
      'bpmn-task',
      'bpmn-message',
    ]) {
      assert.ok(SHAPE_KINDS.has(k), k);
    }
    // legacy aliases are NOT kinds themselves
    assert.ok(!SHAPE_KINDS.has('round-rect'));
    assert.ok(!SHAPE_KINDS.has('circle'));
    assert.ok(!SHAPE_KINDS.has('rhombus'));
  });

  it('shape: borderRadius on roundedRectangle normalizes to square (client contract)', () => {
    const { fields, warnings } = buildObjectFields(
      {
        type: 'shape',
        x: 0,
        y: 0,
        extraFields: { shapeType: 'roundedRectangle', borderRadius: 24 },
      },
      0
    );
    assert.equal(fields.shapeType, 'square');
    assert.equal(fields.borderRadius, 24);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /normalized to "square"/);
  });

  it('shape: borderRadius on square keeps the kind and warns nothing', () => {
    const { fields, warnings } = buildObjectFields(
      {
        type: 'shape',
        x: 0,
        y: 0,
        extraFields: { shapeType: 'square', borderRadius: 24 },
      },
      0
    );
    assert.equal(fields.shapeType, 'square');
    assert.deepEqual(warnings, []);
  });

  it('shape: unknown kind passes but collects a soft warning', () => {
    const { fields, warnings } = buildObjectFields(
      { type: 'shape', x: 0, y: 0, extraFields: { shapeType: 'totally-unknown' } },
      0
    );
    assert.equal(fields.shapeType, 'totally-unknown');
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not in the Holst client's HolstShapeKind enum/);
  });

  it('shape: known kinds (incl. aliases and bpmn/flowchart) warn nothing', () => {
    for (const kind of ['square', 'bpmn-gateway', 'flowchart-merge', 'circle', 'rhombus', 'round-rect']) {
      const { warnings } = buildObjectFields({ type: 'shape', x: 0, y: 0, extraFields: { shapeType: kind } }, 0);
      assert.deepEqual(warnings, [], kind);
    }
  });

  it('rejects unsupported Holst types with an actionable hint (table)', () => {
    assert.throws(
      () => buildObjectFields({ type: 'table', x: 0, y: 0 }, 0),
      /table is not supported by add_objects/
    );
    assert.throws(
      () => buildObjectFields({ type: 'table-cell', x: 0, y: 0 }, 0),
      /table cells belong to their parent table/
    );
  });

  it('builds a frame with labelText and fillColor from extraFields', () => {
    const { fields, text } = buildObjectFields(
      {
        type: 'frame',
        x: 1000,
        y: 1000,
        extraFields: { labelText: 'Sprint 1', fillColor: { color: 'white3' } },
      },
      10
    );
    assert.equal(fields.type, 'frame');
    assert.deepEqual(fields.position, { x: 1000, y: 1000 });
    assert.equal(fields.labelText, 'Sprint 1');
    assert.deepEqual(fields.fillColor, { color: 'white3' });
    // frames default to 192x192 (addObjects default); addFrame() sets 800x600
    // itself — addObjects does not know per-type defaults.
    assert.equal(fields.width, 192);
    assert.equal(fields.height, 192);
    assert.equal(fields.zIndex, 10);
    assert.equal(text, null); // frames have no document text
  });

  it('builds an arrow with start/end in extraFields', () => {
    const { fields, text } = buildObjectFields(
      {
        type: 'arrow',
        x: 0,
        y: 0,
        extraFields: {
          arrowType: 'straight',
          strokeColor: { color: 'gray10' },
          start: { objectId: 'a', relativePoint: { x: 1, y: 0.5 } },
          end: { objectId: 'b', relativePoint: { x: 0, y: 0.5 } },
        },
      },
      3
    );
    assert.equal(fields.type, 'arrow');
    assert.equal(fields.arrowType, 'straight');
    assert.deepEqual(fields.strokeColor, { color: 'gray10', opacity: 1 });
    assert.deepEqual(fields.start.objectId, 'a');
    assert.deepEqual(fields.end.objectId, 'b');
    assert.equal(text, null);
  });

  it('builds a simple-text and a stamp', () => {
    const { fields: textFields, text: t1 } = buildObjectFields(
      { type: 'simple-text', x: 5, y: 6, text: 'label' },
      0
    );
    assert.equal(textFields.type, 'simple-text');
    assert.deepEqual(textFields.position, { x: 5, y: 6 });
    assert.equal(t1, 'label');

    const { fields: stampFields, text: t2 } = buildObjectFields(
      { type: 'stamp', x: 7, y: 8, extraFields: { data: { type: 'textStamp', text: '🔥' } } },
      0
    );
    assert.equal(stampFields.type, 'stamp');
    assert.deepEqual(stampFields.data, { type: 'textStamp', text: '🔥' });
    assert.equal(t2, null);
  });

  // --- validation: the regression cases ---

  it('throws on missing type', () => {
    assert.throws(
      () => buildObjectFields({ x: 0, y: 0 }, 0),
      /invalid or missing type/
    );
  });

  it('throws on invalid type', () => {
    assert.throws(
      () => buildObjectFields({ type: 'button', x: 0, y: 0 }, 0),
      /invalid or missing type "button"/
    );
  });

  it('throws on null x (the exact 2026-07-17 corruption case)', () => {
    assert.throws(
      () => buildObjectFields({ type: 'frame', x: null, y: null }, 0),
      /item\.x must be a finite number, got null/
    );
  });

  it('throws on null y even when x is valid', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: 100, y: null }, 0),
      /item\.y must be a finite number, got null/
    );
  });

  it('throws on null x even when y is valid', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: null, y: 100 }, 0),
      /item\.x must be a finite number, got null/
    );
  });

  it('throws on undefined x (Number(undefined) === NaN case)', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: undefined, y: 0 }, 0),
      /item\.x must be a finite number, got undefined/
    );
  });

  it('throws on undefined y', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: 10 }, 0),
      /item\.y must be a finite number, got undefined/
    );
  });

  it('throws on NaN x (Number(undefined) case)', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: undefined, y: 0 }, 0),
      /item\.x must be a finite number, got undefined/
    );
  });

  it('throws on string x', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: 'abc', y: 0 }, 0),
      /item\.x must be a finite number, got "abc"/
    );
  });

  it('throws on Infinity x', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: Infinity, y: 0 }, 0),
      /item\.x must be a finite number/
    );
  });

  it('throws on non-object item', () => {
    assert.throws(() => buildObjectFields(null, 0), /item must be an object/);
    assert.throws(() => buildObjectFields('sticker', 0), /item must be an object/);
    assert.throws(() => buildObjectFields(undefined, 0), /item must be an object/);
  });

  // --- extraFields sanitizing: core fields cannot be clobbered ---

  it('strips `type` from extraFields (core wins)', () => {
    const { fields } = buildObjectFields(
      {
        type: 'sticker',
        x: 0,
        y: 0,
        extraFields: { type: 'shape' }, // attempt to clobber
      },
      0
    );
    assert.equal(fields.type, 'sticker', 'core type must win');
  });

  it('strips `position` from extraFields (core wins)', () => {
    const { fields } = buildObjectFields(
      {
        type: 'sticker',
        x: 100,
        y: 200,
        extraFields: { position: { x: null, y: null } }, // the exact corruption payload
      },
      0
    );
    assert.deepEqual(fields.position, { x: 100, y: 200 }, 'core position must win');
  });

  it('strips zIndex, width, height, documentId, created, updated, parentId from extraFields', () => {
    const { fields } = buildObjectFields(
      {
        type: 'sticker',
        x: 1,
        y: 2,
        width: 50,
        height: 60,
        extraFields: {
          zIndex: 999,
          width: 666,
          height: 777,
          documentId: 'fake',
          created: { a: 1, t: 1 },
          updated: { a: 1, t: 1 },
          parentId: 'fake-parent',
        },
      },
      42
    );
    assert.equal(fields.zIndex, 42, 'core zIndex must win');
    assert.equal(fields.width, 50, 'core width (from item) must win');
    assert.equal(fields.height, 60, 'core height (from item) must win');
    assert.equal(fields.documentId, null, 'documentId is page-side, must be null here');
    assert.equal(fields.parentId, null, 'parentId must be null when no explicit parentId is passed');
    assert.equal(fields.updated, null, 'updated must be null');
    assert.ok(fields.created && fields.created.a === 0, 'created must be core value');
  });

  it('sets fields.parentId from the explicit argument', () => {
    const { fields } = buildObjectFields({ type: 'sticker', x: 0, y: 0 }, 0, 'frame-abc');
    assert.equal(fields.parentId, 'frame-abc');
  });

  it('explicit parentId argument wins over extraFields.parentId (which is still stripped)', () => {
    const { fields } = buildObjectFields(
      { type: 'sticker', x: 0, y: 0, extraFields: { parentId: 'fake-parent' } },
      0,
      'real-frame'
    );
    assert.equal(fields.parentId, 'real-frame', 'explicit parentId wins');
  });

  it('preserves non-reserved extraFields (fillColor, strokeColor, labelText, etc.)', () => {
    const { fields } = buildObjectFields(
      {
        type: 'shape',
        x: 0,
        y: 0,
        extraFields: {
          fillColor: { color: 'red6' },
          strokeColor: { color: 'gray12' },
          strokeWidth: 4,
          shapeType: 'circle',
          fixedSize: false,
          labelText: 'keep me',
        },
      },
      0
    );
    assert.deepEqual(fields.fillColor, { color: 'red6', opacity: 1 });
    assert.deepEqual(fields.strokeColor, { color: 'gray12', opacity: 1 });
    assert.equal(fields.strokeWidth, 4);
    assert.equal(fields.shapeType, 'ellipse', 'legacy alias circle maps to the client enum');
    assert.equal(fields.fixedSize, false, 'caller override must win');
    assert.equal(fields.labelText, 'keep me');
  });

  it('handles missing extraFields gracefully', () => {
    const { fields } = buildObjectFields({ type: 'sticker', x: 0, y: 0 }, 0);
    assert.equal(fields.type, 'sticker');
    assert.deepEqual(fields.position, { x: 0, y: 0 });
    assert.equal(fields.textScale, 0.7346875);
  });

  it('handles non-object extraFields gracefully', () => {
    const { fields } = buildObjectFields(
      { type: 'sticker', x: 0, y: 0, extraFields: 'garbage' },
      0
    );
    assert.equal(fields.type, 'sticker');
    assert.deepEqual(fields.position, { x: 0, y: 0 });
  });

  it('preserves caller-supplied textScale for sticker (does not overwrite)', () => {
    const { fields } = buildObjectFields(
      { type: 'sticker', x: 0, y: 0, extraFields: { textScale: 1.0 } },
      0
    );
    assert.equal(fields.textScale, 1.0, 'caller override must win');
  });

  it('coerces numeric-string x/y that parse finite (e.g. "100")', () => {
    // Number("100") === 100, which is finite — accepted. This is the existing
    // coercion behavior; the check is finite-ness, not strict typeof === 'number'.
    const { fields } = buildObjectFields(
      { type: 'sticker', x: '100', y: '200' },
      0
    );
    assert.deepEqual(fields.position, { x: 100, y: 200 });
  });

  // --- per-type required-field validation (the stamp `data` regression) ---
  //
  // These mirror the defaults the dedicated add* functions (addStamp, addShape,
  // addArrow, addFrame) set themselves. addObjects previously skipped these,
  // so a stamp without `data` / shape without `shapeType` / etc. produced a
  // malformed object that crashed Firefox. buildObjectFields must either fill
  // in the default or throw.

  describe('stamp `data` validation', () => {
    it('builds a stamp from `data` in extraFields', () => {
      const { fields, text } = buildObjectFields(
        {
          type: 'stamp',
          x: 10,
          y: 20,
          extraFields: { data: { type: 'textStamp', text: '🔥' } },
        },
        0
      );
      assert.deepEqual(fields.data, { type: 'textStamp', text: '🔥' });
      assert.equal(text, null, 'stamp has no document text');
    });

    it('builds a stamp from top-level `text` (convenience form)', () => {
      // The natural caller shape: { type: 'stamp', x, y, text: '🔥' }.
      // buildObjectFields should auto-construct data: { type: 'textStamp', text }.
      const { fields, text } = buildObjectFields(
        { type: 'stamp', x: 10, y: 20, text: '🔥' },
        0
      );
      assert.deepEqual(fields.data, { type: 'textStamp', text: '🔥' });
      assert.equal(text, null, 'text is folded into data, not kept as document text');
    });

    it('throws when stamp has neither `data` nor `text` (the 2026-07-17 regression)', () => {
      assert.throws(
        () => buildObjectFields({ type: 'stamp', x: 10, y: 20 }, 0),
        /stamp requires `data` in extraFields .* or a top-level `text` field; got neither/
      );
    });

    it('throws when stamp.data is not { type, text }', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'stamp', x: 0, y: 0, extraFields: { data: 'garbage' } },
            0
          ),
        /stamp\.data must be \{ type: string, text: string \}/
      );
    });

    it('throws when stamp.data is an object without text', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'stamp', x: 0, y: 0, extraFields: { data: { type: 'textStamp' } } },
            0
          ),
        /stamp\.data must be \{ type: string, text: string \}/
      );
    });

    it('prefers explicit `data` over convenience `text` when both are present', () => {
      const { fields } = buildObjectFields(
        {
          type: 'stamp',
          x: 0,
          y: 0,
          text: 'ignored',
          extraFields: { data: { type: 'textStamp', text: 'used' } },
        },
        0
      );
      assert.deepEqual(fields.data, { type: 'textStamp', text: 'used' });
    });
  });

  describe('shape `shapeType` validation', () => {
    it('defaults shapeType to "square" when not provided (matches addShape)', () => {
      const { fields } = buildObjectFields(
        { type: 'shape', x: 0, y: 0, extraFields: { fillColor: { color: 'white6' } } },
        0
      );
      assert.equal(fields.shapeType, 'square');
      assert.deepEqual(fields.fillColor, { color: 'white6', opacity: 1 });
    });

    it('maps legacy caller-supplied shapeType to the client enum', () => {
      const { fields } = buildObjectFields(
        { type: 'shape', x: 0, y: 0, extraFields: { shapeType: 'round-rect' } },
        0
      );
      assert.equal(fields.shapeType, 'roundedRectangle');
    });

    it('throws when shapeType is not a string', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'shape', x: 0, y: 0, extraFields: { shapeType: 42 } },
            0
          ),
        /shape\.shapeType must be a string/
      );
    });
  });

  describe('arrow `start`/`end` validation', () => {
    it('normalizes object-attached endpoints (fills point, relativePoint, control)', () => {
      const { fields } = buildObjectFields(
        {
          type: 'arrow',
          x: 0,
          y: 0,
          extraFields: {
            start: { objectId: 'a', relativePoint: { x: 1, y: 0.5 } },
            end: { objectId: 'b', relativePoint: { x: 0, y: 0.5 } },
          },
        },
        0
      );
      assert.deepEqual(fields.start, {
        objectId: 'a',
        point: { x: 0, y: 0 },
        relativePoint: { x: 1, y: 0.5 },
        control: null,
      });
      assert.deepEqual(fields.end, {
        objectId: 'b',
        point: { x: 0, y: 0 },
        relativePoint: { x: 0, y: 0.5 },
        control: null,
      });
    });

    it('normalizes free-point endpoints ({ x, y } → point + relativePoint:{0,0})', () => {
      const { fields } = buildObjectFields(
        {
          type: 'arrow',
          x: 0,
          y: 0,
          extraFields: {
            start: { x: 100, y: 200 },
            end: { x: 300, y: 400 },
          },
        },
        0
      );
      assert.deepEqual(fields.start, {
        point: { x: 100, y: 200 },
        relativePoint: { x: 0, y: 0 },
        control: null,
      });
      assert.deepEqual(fields.end, {
        point: { x: 300, y: 400 },
        relativePoint: { x: 0, y: 0 },
        control: null,
      });
    });

    it('defaults object-attached relativePoint to {0.5, 0.5} (matches addArrow)', () => {
      const { fields } = buildObjectFields(
        {
          type: 'arrow',
          x: 0,
          y: 0,
          extraFields: {
            start: { objectId: 'a' },
            end: { objectId: 'b' },
          },
        },
        0
      );
      assert.deepEqual(fields.start.relativePoint, { x: 0.5, y: 0.5 });
      assert.deepEqual(fields.end.relativePoint, { x: 0.5, y: 0.5 });
    });

    it('defaults arrowType to "elbow" when not provided (matches addArrow)', () => {
      const { fields } = buildObjectFields(
        {
          type: 'arrow',
          x: 0,
          y: 0,
          extraFields: { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } },
        },
        0
      );
      assert.equal(fields.arrowType, 'elbow');
    });

    it('throws when start is missing', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'arrow', x: 0, y: 0, extraFields: { end: { x: 1, y: 1 } } },
            0
          ),
        /arrow requires `start` in extraFields/
      );
    });

    it('throws when end is missing', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'arrow', x: 0, y: 0, extraFields: { start: { x: 0, y: 0 } } },
            0
          ),
        /arrow requires `end` in extraFields/
      );
    });

    it('throws when free-point endpoint is missing x/y', () => {
      assert.throws(
        () =>
          buildObjectFields(
            {
              type: 'arrow',
              x: 0,
              y: 0,
              extraFields: { start: { x: 0 }, end: { x: 1, y: 1 } },
            },
            0
          ),
        /arrow endpoint must have either \{ objectId, relativePoint \} or \{ x, y \}/
      );
    });

    it('preserves caller-supplied arrowType and strokeColor', () => {
      const { fields } = buildObjectFields(
        {
          type: 'arrow',
          x: 0,
          y: 0,
          extraFields: {
            start: { x: 0, y: 0 },
            end: { x: 1, y: 1 },
            arrowType: 'straight',
            strokeColor: { color: 'gray10' },
          },
        },
        0
      );
      assert.equal(fields.arrowType, 'straight');
      assert.deepEqual(fields.strokeColor, { color: 'gray10', opacity: 1 });
    });
  });

  describe('arrow labels via extraFields (post-creation patch, v0.19.0)', () => {
    const base = { type: 'arrow', x: 0, y: 0, extraFields: { start: { x: 0, y: 0 }, end: { x: 1, y: 1 } } };

    it('extraFields.text builds a label; text/texts stay out of the creation fields', () => {
      const { fields, text, arrowLabel } = buildObjectFields({
        ...base,
        extraFields: { ...base.extraFields, text: 'Ответы заказчика' },
      });
      assert.equal(text, null, 'no document text for arrows');
      assert.equal(fields.text, undefined, 'stray text field removed from creation payload');
      assert.equal(fields.texts, undefined, 'texts not in creation payload');
      assert.ok(arrowLabel, 'arrowLabel returned');
      assert.equal(arrowLabel.texts.length, 1);
      assert.equal(arrowLabel.texts[0].text, 'Ответы заказчика');
      assert.equal(arrowLabel.texts[0].position, 0.5);
      assert.deepEqual(arrowLabel.echo, { text: 'Ответы заказчика', position: 0.5 });
      assert.equal(arrowLabel.textColor, undefined);
    });

    it('top-level text on an arrow becomes the label too', () => {
      const { text, arrowLabel } = buildObjectFields({
        type: 'arrow',
        x: 0,
        y: 0,
        text: 'label from top level',
        extraFields: { ...base.extraFields },
      });
      assert.equal(text, null);
      assert.equal(arrowLabel.texts[0].text, 'label from top level');
      assert.equal(arrowLabel.echo.text, 'label from top level');
    });

    it('extraFields.text wins over top-level text', () => {
      const { arrowLabel } = buildObjectFields({
        type: 'arrow',
        x: 0,
        y: 0,
        text: 'ignored',
        extraFields: { ...base.extraFields, text: 'wins' },
      });
      assert.equal(arrowLabel.echo.text, 'wins');
    });

    it('textPosition and labelSide are normalized like addArrow', () => {
      const { arrowLabel } = buildObjectFields({
        ...base,
        extraFields: { ...base.extraFields, text: 'x', textPosition: 0.3, labelSide: 'left' },
      });
      assert.equal(arrowLabel.texts[0].position, 0.3);
      assert.equal(arrowLabel.texts[0].anchor, 1);
      assert.deepEqual(arrowLabel.echo, { text: 'x', position: 0.3, labelSide: 'left' });
    });

    it('textColor / fontSize / textRotated ride the patch, not the creation payload', () => {
      const { fields, arrowLabel } = buildObjectFields({
        ...base,
        extraFields: {
          ...base.extraFields,
          text: 'x',
          textColor: 'red6',
          fontSize: 14,
          textRotated: true,
        },
      });
      assert.deepEqual(arrowLabel.textColor, { color: 'red6', opacity: 1 });
      assert.equal(arrowLabel.fontSize, 14);
      assert.equal(arrowLabel.textRotated, true);
      assert.equal(fields.textColor, undefined);
      assert.equal(fields.fontSize, undefined);
      assert.equal(fields.textRotated, undefined);
    });

    it('raw texts array passes through as-is (advanced form)', () => {
      const raw = [{ position: 0.7, id: 'fixed-id', text: 'raw' }];
      const { arrowLabel } = buildObjectFields({
        ...base,
        extraFields: { ...base.extraFields, texts: raw },
      });
      assert.equal(arrowLabel.texts, raw);
      assert.equal(arrowLabel.echo, undefined);
    });

    it('texts must be an array when provided', () => {
      assert.throws(
        () => buildObjectFields({ ...base, extraFields: { ...base.extraFields, texts: 'nope' } }),
        /arrow\.texts must be an array/
      );
    });

    it('label text over 500 characters throws', () => {
      assert.throws(
        () => buildObjectFields({ ...base, extraFields: { ...base.extraFields, text: 'a'.repeat(501) } }),
        /at most 500 characters/
      );
    });

    it('invalid labelSide throws with the field name', () => {
      assert.throws(
        () => buildObjectFields({ ...base, extraFields: { ...base.extraFields, text: 'x', labelSide: 'diagonal' } }),
        /arrow\.labelSide/
      );
    });

    it('non-finite textPosition throws', () => {
      assert.throws(
        () => buildObjectFields({ ...base, extraFields: { ...base.extraFields, text: 'x', textPosition: 'abc' } }),
        /arrow\.textPosition must be a finite number/
      );
    });

    it('fontSize out of range throws', () => {
      assert.throws(
        () => buildObjectFields({ ...base, extraFields: { ...base.extraFields, text: 'x', fontSize: 0 } }),
        /arrow\.fontSize must be a finite number in \[1\.\.200\]/
      );
    });

    it('label options without text are ignored with a warning', () => {
      const { arrowLabel, warnings } = buildObjectFields({
        ...base,
        extraFields: { ...base.extraFields, textColor: 'red6', fontSize: 12 },
      });
      assert.equal(arrowLabel, null);
      assert.ok(warnings.some((w) => /arrow\.textColor\/fontSize ignored \(no label text\)/.test(w)), JSON.stringify(warnings));
    });

    it('textless arrow stays label-free (no warnings, no doc text)', () => {
      const { text, arrowLabel, warnings } = buildObjectFields({ ...base });
      assert.equal(text, null);
      assert.equal(arrowLabel, null);
      assert.deepEqual(warnings, []);
    });
  });

  describe('frame `labelText` validation', () => {
    it('defaults labelText to "Frame" when not provided (matches addFrame)', () => {
      const { fields } = buildObjectFields(
        { type: 'frame', x: 1000, y: 1000, extraFields: { fillColor: { color: 'white3' } } },
        0
      );
      assert.equal(fields.labelText, 'Frame');
      assert.deepEqual(fields.fillColor, { color: 'white3' });
    });

    it('preserves caller-supplied labelText', () => {
      const { fields } = buildObjectFields(
        { type: 'frame', x: 0, y: 0, extraFields: { labelText: 'Sprint 1' } },
        0
      );
      assert.equal(fields.labelText, 'Sprint 1');
    });

    it('throws when labelText is not a string', () => {
      assert.throws(
        () =>
          buildObjectFields(
            { type: 'frame', x: 0, y: 0, extraFields: { labelText: 42 } },
            0
          ),
        /frame\.labelText must be a string/
      );
    });
  });

  describe('sticker and simple-text need no type-specific fields', () => {
    it('sticker with only core fields is valid (textScale auto-defaulted)', () => {
      const { fields } = buildObjectFields({ type: 'sticker', x: 0, y: 0 }, 0);
      assert.equal(fields.type, 'sticker');
      assert.equal(fields.textScale, 0.7346875);
    });

    it('simple-text with only core fields is valid', () => {
      const { fields, text } = buildObjectFields(
        { type: 'simple-text', x: 0, y: 0, text: 'hello' },
        0
      );
      assert.equal(fields.type, 'simple-text');
      assert.equal(text, 'hello');
    });
  });
});

// ---------------------------------------------------------------------------
// findNearestSection
// ---------------------------------------------------------------------------

describe('findNearestSection', () => {
  it('finds section directly above sticker', () => {
    const sections = [{ id: 's1', x: 100, y: 200, text: 'Header' }];
    const sticker = { x: 110, y: 250 };
    const result = findNearestSection(sections, sticker);
    assert.equal(result.id, 's1');
  });

  it('returns null when no section nearby', () => {
    const sections = [{ id: 's1', x: 1000, y: 200, text: 'Far' }];
    const sticker = { x: 0, y: 250 };
    assert.equal(findNearestSection(sections, sticker), null);
  });

  it('rejects section below sticker (dy < -50)', () => {
    const sections = [{ id: 's1', x: 100, y: 400, text: 'Below' }];
    const sticker = { x: 100, y: 200 };
    assert.equal(findNearestSection(sections, sticker), null);
  });

  it('rejects section too far below (dy > 800)', () => {
    const sections = [{ id: 's1', x: 100, y: 0, text: 'Above' }];
    const sticker = { x: 100, y: 900 };
    assert.equal(findNearestSection(sections, sticker), null);
  });

  it('rejects section too far horizontally (dx > 600)', () => {
    const sections = [{ id: 's1', x: 0, y: 200, text: 'Far H' }];
    const sticker = { x: 700, y: 250 };
    assert.equal(findNearestSection(sections, sticker), null);
  });

  it('picks closest when multiple sections nearby', () => {
    const sections = [
      { id: 'far', x: 100, y: 200, text: 'Far' },
      { id: 'near', x: 105, y: 210, text: 'Near' },
    ];
    const sticker = { x: 106, y: 220 };
    const result = findNearestSection(sections, sticker);
    assert.equal(result.id, 'near');
  });

  it('handles empty sections array', () => {
    assert.equal(findNearestSection([], { x: 0, y: 0 }), null);
  });
});

// ---------------------------------------------------------------------------
// buildBoardSummary
// ---------------------------------------------------------------------------

describe('buildBoardSummary', () => {
  it('generates markdown with sections and stickers', () => {
    const board = makeBoard({
      shapes: [{ id: 's1', x: 100, y: 200, text: 'TODO' }],
      stickers: [{ id: 'st1', x: 110, y: 250, text: 'Task A' }],
    });

    const { meta, summary } = buildBoardSummary({ name: 'Test Board' }, board, 'board-1');
    assert.equal(meta.name, 'Test Board');
    assert.ok(summary.includes('# Доска «Test Board»'));
    assert.ok(summary.includes('## TODO'));
    assert.ok(summary.includes('- **[sticker]** Task A'));
  });

  it('groups multiple stickers under one section', () => {
    const board = makeBoard({
      shapes: [{ id: 's1', x: 100, y: 200, text: 'Ideas' }],
      stickers: [
        { id: 'st1', x: 110, y: 250, text: 'Idea 1' },
        { id: 'st2', x: 110, y: 350, text: 'Idea 2' },
      ],
    });

    const { summary } = buildBoardSummary(null, board, 'b1');
    assert.ok(summary.includes('## Ideas'));
    assert.ok(summary.includes('Idea 1'));
    assert.ok(summary.includes('Idea 2'));
  });

  it('puts ungrouped stickers in orphan section', () => {
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 5000, y: 5000, text: 'Lonely' }],
    });

    const { summary } = buildBoardSummary(null, board, 'b1');
    assert.ok(summary.includes('⚠ Не отнесённые к секциям'));
    assert.ok(summary.includes('Lonely'));
  });

  it('handles empty board', () => {
    const board = { objects: {}, documents: {} };
    const { summary } = buildBoardSummary({ name: 'Empty' }, board, 'b1');
    assert.ok(summary.includes('# Доска «Empty»'));
    assert.ok(summary.includes('Объектов:** 0'));
  });

  it('uses boardId as fallback when meta is null', () => {
    const board = { objects: {}, documents: {} };
    const { summary } = buildBoardSummary(null, board, 'fallback-id');
    assert.ok(summary.includes('# Доска «fallback-id»'));
  });

  it('counts object types correctly', () => {
    const board = makeBoard({
      shapes: [{ x: 0, y: 0, text: 'S' }],
      stickers: [{ x: 10, y: 10, text: 'St' }],
      texts: [{ x: 20, y: 20, text: 'Tx' }],
      arrows: [{ x1: 0, y1: 0, x2: 100, y2: 100 }],
    });

    const { summary } = buildBoardSummary(null, board, 'b1');
    assert.ok(summary.includes('стикеров: 1'));
    assert.ok(summary.includes('секций: 1'));
    assert.ok(summary.includes('текстовых меток: 1'));
    assert.ok(summary.includes('стрелок: 1'));
  });

  it('handles sections with no children', () => {
    const board = makeBoard({
      shapes: [{ id: 's1', x: 100, y: 200, text: 'Empty Section' }],
      stickers: [{ id: 'st1', x: 5000, y: 5000, text: 'Far away' }],
    });

    const { summary } = buildBoardSummary(null, board, 'b1');
    assert.ok(summary.includes('## Empty Section'));
    assert.ok(summary.includes('_(нет вложенных стикеров)_'));
  });
});

// ---------------------------------------------------------------------------
// searchInBoardContent
// ---------------------------------------------------------------------------

describe('searchInBoardContent', () => {
  it('finds matching text in stickers', () => {
    const board = makeBoard({
      stickers: [
        { id: 'st1', x: 0, y: 0, text: 'Hello World' },
        { id: 'st2', x: 100, y: 100, text: 'Goodbye' },
      ],
    });

    const results = searchInBoardContent(board, 'hello');
    assert.equal(results.length, 1);
    assert.equal(results[0].id, 'st1');
    assert.equal(results[0].text, 'Hello World');
  });

  it('is case-insensitive', () => {
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 0, y: 0, text: 'UPPER' }],
    });

    assert.equal(searchInBoardContent(board, 'upper').length, 1);
    assert.equal(searchInBoardContent(board, 'UPPER').length, 1);
    assert.equal(searchInBoardContent(board, 'UpPeR').length, 1);
  });

  it('searches shapes and simple-text too', () => {
    const board = makeBoard({
      shapes: [{ id: 's1', x: 0, y: 0, text: 'Section Header' }],
      texts: [{ id: 't1', x: 0, y: 0, text: 'Label text' }],
    });

    assert.equal(searchInBoardContent(board, 'section').length, 1);
    assert.equal(searchInBoardContent(board, 'label').length, 1);
  });

  it('returns empty for no matches', () => {
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 0, y: 0, text: 'Hello' }],
    });
    assert.deepEqual(searchInBoardContent(board, 'nonexistent'), []);
  });

  it('handles empty board', () => {
    assert.deepEqual(searchInBoardContent({ objects: {}, documents: {} }, 'test'), []);
    assert.deepEqual(searchInBoardContent({}, 'test'), []);
  });

  it('truncates long text to 300 chars', () => {
    const longText = 'A'.repeat(500);
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 0, y: 0, text: longText }],
    });

    const results = searchInBoardContent(board, 'a');
    assert.equal(results.length, 1);
    assert.equal(results[0].text.length, 303); // 300 + '...'
    assert.ok(results[0].text.endsWith('...'));
  });

  it('strips HTML tags before matching', () => {
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 0, y: 0, text: '<b>Bold</b> text' }],
    });

    const results = searchInBoardContent(board, 'bold');
    assert.equal(results.length, 1);
    assert.equal(results[0].text, 'Bold text');
  });

  it('includes position in results', () => {
    const board = makeBoard({
      stickers: [{ id: 'st1', x: 42, y: 99, text: 'Found' }],
    });

    const [result] = searchInBoardContent(board, 'found');
    assert.equal(result.x, 42);
    assert.equal(result.y, 99);
  });
});

// ---------------------------------------------------------------------------
// createGapiCache
// ---------------------------------------------------------------------------

describe('createGapiCache', () => {
  it('returns null for missing endpoint', () => {
    const cache = createGapiCache();
    assert.equal(cache.get('/gapi/current_user', 'tok1'), null);
  });

  it('stores and retrieves data within TTL', () => {
    const cache = createGapiCache(60_000);
    cache.set('/gapi/current_user', 'tok1', { id: 'u1' });
    cache._advanceTime('/gapi/current_user', 'tok1', 10_000);
    assert.deepEqual(cache.get('/gapi/current_user', 'tok1'), { id: 'u1' });
  });

  it('expires entries after TTL', () => {
    const cache = createGapiCache(60_000);
    cache.set('/gapi/current_user', 'tok1', { id: 'u1' });

    cache._advanceTime('/gapi/current_user', 'tok1', 60_001);

    assert.equal(cache.get('/gapi/current_user', 'tok1'), null);
  });

  it('isolates keys per endpoint', () => {
    const cache = createGapiCache();
    cache.set('/gapi/current_user', 'tok1', { id: 'u1' });
    cache.set('/gapi/recent/channels', 'tok1', []);

    assert.deepEqual(cache.get('/gapi/current_user', 'tok1'), { id: 'u1' });
    assert.deepEqual(cache.get('/gapi/recent/channels', 'tok1'), []);
    assert.equal(cache.get('/gapi/workspace/ws1/tree', 'tok1'), null);
  });

  it('does not serve entries across tokens', () => {
    const cache = createGapiCache();
    cache.set('/gapi/current_user', 'tok1', { id: 'u1' });

    assert.equal(cache.get('/gapi/current_user', 'tok2'), null);

    cache.set('/gapi/current_user', 'tok2', { id: 'u2' });
    assert.deepEqual(cache.get('/gapi/current_user', 'tok1'), { id: 'u1' });
    assert.deepEqual(cache.get('/gapi/current_user', 'tok2'), { id: 'u2' });
  });
});

// ---------------------------------------------------------------------------
// createBoardCache
// ---------------------------------------------------------------------------

describe('createBoardCache', () => {
  it('returns null for missing board', () => {
    const cache = createBoardCache();
    assert.equal(cache.get('nonexistent'), null);
  });

  it('stores and retrieves board content', () => {
    const cache = createBoardCache();
    const meta = { name: 'Test' };
    const content = { objects: { o1: { type: 'sticker' } }, documents: {} };
    cache.set('b1', meta, content);

    const result = cache.get('b1');
    assert.deepEqual(result.meta, meta);
    assert.deepEqual(result.content, content);
  });

  it('invalidates specific board', () => {
    const cache = createBoardCache();
    cache.set('b1', { name: 'A' }, { objects: {} });
    cache.set('b2', { name: 'B' }, { objects: {} });

    cache.invalidate('b1');
    assert.equal(cache.get('b1'), null);
    assert.ok(cache.get('b2'));
  });

  it('clears all boards', () => {
    const cache = createBoardCache();
    cache.set('b1', {}, {});
    cache.set('b2', {}, {});

    cache.clear();
    assert.equal(cache.size, 0);
  });

  it('expires entries after TTL', () => {
    const cache = createBoardCache();
    cache.set('b1', { name: 'Test' }, { objects: {} });

    // Simulate time passage beyond TTL
    cache._advanceTime('b1', 31_000);

    assert.equal(cache.get('b1'), null);
  });

  it('does not expire entries within TTL', () => {
    const cache = createBoardCache();
    cache.set('b1', { name: 'Test' }, { objects: {} });

    cache._advanceTime('b1', 10_000);

    assert.ok(cache.get('b1'));
  });

  it('tracks size', () => {
    const cache = createBoardCache();
    assert.equal(cache.size, 0);
    cache.set('b1', {}, {});
    cache.set('b2', {}, {});
    assert.equal(cache.size, 2);
    cache.invalidate('b1');
    assert.equal(cache.size, 1);
  });

  it('overwrites existing entry on re-set', () => {
    const cache = createBoardCache();
    cache.set('b1', { name: 'Old' }, { objects: { o1: {} } });
    cache.set('b1', { name: 'New' }, { objects: { o2: {} } });

    const result = cache.get('b1');
    assert.equal(result.meta.name, 'New');
    assert.ok(result.content.objects.o2);
    assert.ok(!result.content.objects.o1);
  });
});

// ---------------------------------------------------------------------------
// deleteObjects helpers: chunkIds / mergeDeleteReports
// ---------------------------------------------------------------------------

describe('deleteObjects helpers', () => {
  describe('chunkIds', () => {
    it('splits exactly divisible id lists into full chunks', () => {
      const ids = Array.from({ length: 20 }, (_, i) => `id-${i}`);
      assert.deepEqual(chunkIds(ids, 10), [ids.slice(0, 10), ids.slice(10)]);
    });

    it('keeps the remainder as a smaller trailing chunk', () => {
      const ids = Array.from({ length: 25 }, (_, i) => `id-${i}`);
      const chunks = chunkIds(ids, 10);
      assert.equal(chunks.length, 3);
      assert.equal(chunks[0].length, 10);
      assert.equal(chunks[1].length, 10);
      assert.equal(chunks[2].length, 5);
      assert.deepEqual(chunks.flat(), ids);
    });

    it('size 1 yields one id per chunk', () => {
      assert.deepEqual(chunkIds(['a', 'b', 'c'], 1), [['a'], ['b'], ['c']]);
    });

    it('empty input produces no chunks (empty-array handling lives in deleteObjects)', () => {
      assert.deepEqual(chunkIds([], 10), []);
    });

    it('rejects size < 1 and non-integer size', () => {
      assert.throws(() => chunkIds(['a'], 0), /size must be an integer >= 1/);
      assert.throws(() => chunkIds(['a'], -1), /size must be an integer >= 1/);
      assert.throws(() => chunkIds(['a'], 1.5), /size must be an integer >= 1/);
    });

    it('rejects non-array ids', () => {
      assert.throws(() => chunkIds('a,b,c', 10), /ids must be an array/);
      assert.throws(() => chunkIds(null, 10), /ids must be an array/);
    });
  });

  describe('mergeDeleteReports', () => {
    it('merges mixed statuses into the right buckets with ok=false', () => {
      const merged = mergeDeleteReports([
        { results: [{ id: 'a', status: 'deleted' }, { id: 'b', status: 'alreadyGone' }] },
        { results: [{ id: 'c', status: 'failed', error: 'boom' }] },
      ]);
      assert.equal(merged.ok, false);
      assert.deepEqual(merged.deleted, ['a']);
      assert.deepEqual(merged.alreadyGone, ['b']);
      assert.deepEqual(merged.failed, ['c']);
      assert.equal(merged.report.length, 3);
      assert.equal(merged.report[2].error, 'boom');
    });

    it('ok=true when every id is deleted or alreadyGone', () => {
      const merged = mergeDeleteReports([
        { results: [{ id: 'a', status: 'deleted' }] },
        { results: [{ id: 'b', status: 'alreadyGone' }] },
      ]);
      assert.equal(merged.ok, true);
      assert.deepEqual(merged.failed, []);
    });

    it('preserves input order in report (dedup-free)', () => {
      const entries = [
        { id: 'x', status: 'deleted' },
        { id: 'y', status: 'deleted' },
        { id: 'x', status: 'alreadyGone' },
      ];
      const merged = mergeDeleteReports([{ results: entries }]);
      assert.deepEqual(merged.report, entries);
      assert.deepEqual(merged.deleted, ['x', 'y']);
      assert.deepEqual(merged.alreadyGone, ['x']);
    });

    it('handles empty input', () => {
      const merged = mergeDeleteReports([]);
      assert.equal(merged.ok, true);
      assert.deepEqual(merged.deleted, []);
      assert.deepEqual(merged.alreadyGone, []);
      assert.deepEqual(merged.failed, []);
      assert.deepEqual(merged.report, []);
    });
  });
});

// ---------------------------------------------------------------------------
// computeSiblingZIndex
// ---------------------------------------------------------------------------

describe('computeSiblingZIndex', () => {
  it('returns 0 for an empty sibling list', () => {
    assert.equal(computeSiblingZIndex([], 'front'), 0);
    assert.equal(computeSiblingZIndex([], 'back'), 0);
  });

  it('front = max + 1', () => {
    assert.equal(computeSiblingZIndex([5, 3, 8], 'front'), 9);
  });

  it('back = min - 1', () => {
    assert.equal(computeSiblingZIndex([5, 3, 8], 'back'), 2);
  });

  it('single sibling: front +1 / back -1 around it', () => {
    assert.equal(computeSiblingZIndex([4], 'front'), 5);
    assert.equal(computeSiblingZIndex([4], 'back'), 3);
  });

  it('duplicate zIndex values do not shift the result', () => {
    assert.equal(computeSiblingZIndex([4, 4], 'front'), 5);
    assert.equal(computeSiblingZIndex([4, 4], 'back'), 3);
  });

  it('negative zIndex values work', () => {
    assert.equal(computeSiblingZIndex([-5, -2], 'front'), -1);
    assert.equal(computeSiblingZIndex([-5, -2], 'back'), -6);
  });

  it('throws on invalid placement', () => {
    assert.throws(() => computeSiblingZIndex([1, 2], 'middle'), /placement must be "front" or "back"/);
    assert.throws(() => computeSiblingZIndex([1, 2], undefined), /placement must be "front" or "back"/);
  });
});

// ---------------------------------------------------------------------------
// clearStaleSingletonLocks
// ---------------------------------------------------------------------------

describe('clearStaleSingletonLocks', () => {
  const DEAD_PID = 999_999_999; // beyond every known pid_max → ESRCH
  let dir;

  // lstat, not exists: existsSync follows symlinks and reports false for
  // dangling test symlinks whose target path does not really exist.
  const lockExists = (name) => lstatSync(join(dir, name), { throwIfNoEntry: false }) !== undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
  });

  const makeDir = () => {
    dir = mkdtempSync(join(tmpdir(), 'holst-lock-test-'));
    return dir;
  };

  it('removes all three singleton files when the lock PID is dead (local hostname)', () => {
    const d = makeDir();
    symlinkSync(`${hostname()}-${DEAD_PID}`, join(d, 'SingletonLock'));
    writeFileSync(join(d, 'SingletonCookie'), 'junk');
    writeFileSync(join(d, 'SingletonSocket'), 'junk');

    clearStaleSingletonLocks(d);

    assert.equal(lockExists('SingletonLock'), false);
    assert.equal(lockExists('SingletonCookie'), false);
    assert.equal(lockExists('SingletonSocket'), false);
  });

  it('keeps the lock when the owner PID is alive', () => {
    const d = makeDir();
    symlinkSync(`${hostname()}-${process.pid}`, join(d, 'SingletonLock'));
    writeFileSync(join(d, 'SingletonCookie'), 'junk');

    clearStaleSingletonLocks(d);

    assert.equal(lockExists('SingletonLock'), true);
    assert.equal(lockExists('SingletonCookie'), true);
  });

  it('keeps the lock when the hostname does not match this machine (remote lock)', () => {
    const d = makeDir();
    symlinkSync(`some-other-host-${DEAD_PID}`, join(d, 'SingletonLock'));
    writeFileSync(join(d, 'SingletonCookie'), 'junk');

    clearStaleSingletonLocks(d);

    assert.equal(lockExists('SingletonLock'), true);
    assert.equal(lockExists('SingletonCookie'), true);
  });

  it('handles the regular-file fallback with a dead PID', () => {
    const d = makeDir();
    writeFileSync(join(d, 'SingletonLock'), `${hostname()}-${DEAD_PID}\n`);

    clearStaleSingletonLocks(d);

    assert.equal(lockExists('SingletonLock'), false);
  });

  it('leaves everything alone when the lock content has no PID', () => {
    const d = makeDir();
    symlinkSync('garbage', join(d, 'SingletonLock'));
    writeFileSync(join(d, 'SingletonCookie'), 'junk');

    clearStaleSingletonLocks(d);

    assert.equal(lockExists('SingletonLock'), true);
    assert.equal(lockExists('SingletonCookie'), true);
  });

  it('is a no-op when no lock exists', () => {
    const d = makeDir();
    assert.doesNotThrow(() => clearStaleSingletonLocks(d));
  });
});

// ---------------------------------------------------------------------------
// getHolstConfig: browserHeadless env parsing
// ---------------------------------------------------------------------------

describe('browserHeadless env parsing', () => {
  const ORIGINAL = process.env.HOLST_BROWSER_HEADLESS;

  afterEach(() => {
    if (ORIGINAL === undefined) {
      delete process.env.HOLST_BROWSER_HEADLESS;
    } else {
      process.env.HOLST_BROWSER_HEADLESS = ORIGINAL;
    }
  });

  const headlessWith = (value) => {
    if (value === undefined) {
      delete process.env.HOLST_BROWSER_HEADLESS;
    } else {
      process.env.HOLST_BROWSER_HEADLESS = value;
    }
    return getHolstConfig().browserHeadless;
  };

  it('defaults to true when unset (headless is the resting mode)', () => {
    assert.equal(headlessWith(undefined), true);
  });

  it('stays true for "true" and "1"', () => {
    assert.equal(headlessWith('true'), true);
    assert.equal(headlessWith('1'), true);
  });

  it('is false for "false" and "0"', () => {
    assert.equal(headlessWith('false'), false);
    assert.equal(headlessWith('0'), false);
  });

  it('is case-insensitive for the opt-out ("FALSE", "False")', () => {
    assert.equal(headlessWith('FALSE'), false);
    assert.equal(headlessWith('False'), false);
  });

  it('treats any other value as headless', () => {
    assert.equal(headlessWith('no'), true);
    assert.equal(headlessWith('off'), true);
  });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Arrow label helpers: clamp01 / buildSlateEditor / buildArrowTexts /
// validateElbowMidwayControls
// ---------------------------------------------------------------------------

describe('arrow text helpers', () => {
  const UUID_RE = /^[0-9a-f-]{36}$/;

  describe('buildSlateEditor', () => {
    it('single line → one wrapper holding one paragraph with the line text', () => {
      const ed = buildSlateEditor('hello');
      assert.equal(ed.length, 1);
      assert.equal(ed[0].type, 'wrapper');
      assert.match(ed[0].key, UUID_RE);
      assert.equal(ed[0].children.length, 1);
      assert.equal(ed[0].children[0].type, 'paragraph');
      assert.match(ed[0].children[0].key, UUID_RE);
      assert.deepEqual(ed[0].children[0].children, [{ text: 'hello' }]);
    });

    it('multiline → one wrapper per line with matching paragraph text', () => {
      const ed = buildSlateEditor('a\nbb\nccc');
      assert.equal(ed.length, 3);
      assert.deepEqual(
        ed.map((w) => w.children[0].children[0].text),
        ['a', 'bb', 'ccc']
      );
      for (const w of ed) {
        assert.equal(w.type, 'wrapper');
        assert.match(w.key, UUID_RE);
        assert.equal(w.children[0].type, 'paragraph');
        assert.match(w.children[0].key, UUID_RE);
      }
    });
  });

  describe('buildArrowTexts', () => {
    it('defaults position to 0.5 and preserves text', () => {
      const [t] = buildArrowTexts('hi');
      assert.equal(t.position, 0.5);
      assert.equal(t.text, 'hi');
      assert.match(t.id, UUID_RE);
      assert.equal(t.editor.length, 1);
    });

    it('clamps out-of-range positions', () => {
      assert.equal(buildArrowTexts('x', 2)[0].position, 1);
      assert.equal(buildArrowTexts('x', -1)[0].position, 0);
    });

    it('keeps 0 and 1 exactly (isFinite check, not truthiness)', () => {
      assert.equal(buildArrowTexts('x', 0)[0].position, 0);
      assert.equal(buildArrowTexts('x', 1)[0].position, 1);
    });

    it('writes anchor:1 exactly when a side anchor is passed', () => {
      const [t] = buildArrowTexts('hi', 0.5, 1);
      assert.equal(t.anchor, 1);
      assert.deepEqual(Object.keys(t).sort(), ['anchor', 'editor', 'id', 'position', 'text']);
      assert.equal(buildArrowTexts('hi', 0.5, -1)[0].anchor, -1);
    });

    it('omits the anchor key without an anchor (on-line label)', () => {
      const [t] = buildArrowTexts('hi');
      assert.deepEqual(Object.keys(t).sort(), ['editor', 'id', 'position', 'text']);
      assert.ok(!('anchor' in buildArrowTexts('hi', 0.5, 0)[0]));
      assert.ok(!('anchor' in buildArrowTexts('hi', 0.5, NaN)[0]));
    });
  });

  describe('labelSideToAnchor', () => {
    it('maps left→1, right→-1; on/undefined → undefined', () => {
      assert.equal(labelSideToAnchor('left'), 1);
      assert.equal(labelSideToAnchor('right'), -1);
      assert.equal(labelSideToAnchor('on'), undefined);
      assert.equal(labelSideToAnchor(undefined), undefined);
    });

    it('throws on anything else', () => {
      assert.throws(() => labelSideToAnchor('top'), /labelSide must be/);
      assert.throws(() => labelSideToAnchor(1), /labelSide must be/);
    });
  });

  describe('validateElbowMidwayControls', () => {
    it('normalizes { x } to { x, y: null } and { y } to { x: null, y }', () => {
      assert.deepEqual(validateElbowMidwayControls([{ x: 5 }]), [{ x: 5, y: null }]);
      assert.deepEqual(validateElbowMidwayControls([{ y: 7 }]), [{ x: null, y: 7 }]);
    });

    it('rejects items with both x and y', () => {
      assert.throws(() => validateElbowMidwayControls([{ x: 5, y: 7 }]), /exactly one of x or y/);
    });

    it('rejects items with neither x nor y', () => {
      assert.throws(() => validateElbowMidwayControls([{}]), /exactly one of x or y/);
    });

    it('rejects more than 100 items', () => {
      const many = Array.from({ length: 101 }, () => ({ x: 1 }));
      assert.throws(() => validateElbowMidwayControls(many), /limited to 100/);
    });

    it('rejects non-array input', () => {
      assert.throws(() => validateElbowMidwayControls({ x: 1 }), /must be an array/);
    });
  });

  describe('clamp01', () => {
    it('clamps into 0..1 and falls back on non-finite input', () => {
      assert.equal(clamp01(0.25), 0.25);
      assert.equal(clamp01(2), 1);
      assert.equal(clamp01(-3), 0);
      assert.equal(clamp01(NaN), 0.5);
      assert.equal(clamp01('nope'), 0.5);
    });
  });
});

// ---------------------------------------------------------------------------
// Coordinate bounds (v0.16.0): assertCoord / assertRelativePoint /
// assertMidwayControl + application-level fail-fast checks
// ---------------------------------------------------------------------------

describe('coordinate bounds', () => {
  describe('assertCoord', () => {
    it('accepts finite values within ±10000000 inclusive', () => {
      assert.equal(assertCoord(-10000000, 'x'), -10000000);
      assert.equal(assertCoord(0, 'x'), 0);
      assert.equal(assertCoord(10000000, 'x'), 10000000);
    });

    it('rejects just outside the bound', () => {
      assert.throws(
        () => assertCoord(-10000000.001, 'start.x'),
        /start\.x must be a finite number within ±10000000, got -10000000\.001/
      );
      assert.throws(
        () => assertCoord(10000000.001, 'end.y'),
        /end\.y must be a finite number within ±10000000, got 10000000\.001/
      );
    });

    it('rejects NaN, Infinity and non-numbers; the message names the field', () => {
      assert.throws(
        () => assertCoord(NaN, 'moveObject: x'),
        /moveObject: x must be a finite number within ±10000000, got NaN/
      );
      assert.throws(() => assertCoord(Infinity, 'x'), /x must be a finite number within ±10000000/);
      assert.throws(() => assertCoord(-Infinity, 'x'), /x must be a finite number within ±10000000/);
      assert.throws(() => assertCoord('5', 'x'), /x must be a finite number within ±10000000, got 5/);
    });
  });

  describe('assertRelativePoint', () => {
    it('accepts 0 and 1 inclusive', () => {
      assert.deepEqual(assertRelativePoint({ x: 0, y: 0 }, 'rp'), { x: 0, y: 0 });
      assert.deepEqual(assertRelativePoint({ x: 1, y: 1 }, 'rp'), { x: 1, y: 1 });
    });

    it('rejects values outside [0..1]', () => {
      assert.throws(
        () => assertRelativePoint({ x: -0.1, y: 0.5 }, 'start.relativePoint'),
        /start\.relativePoint\.x must be a finite number within \[0\.\.1\], got -0\.1/
      );
      assert.throws(
        () => assertRelativePoint({ x: 0.5, y: 1.1 }, 'end.relativePoint'),
        /end\.relativePoint\.y must be a finite number within \[0\.\.1\], got 1\.1/
      );
    });

    it('rejects non-objects and non-finite components', () => {
      assert.throws(() => assertRelativePoint(null, 'rp'), /rp must be an object/);
      assert.throws(() => assertRelativePoint('nope', 'rp'), /rp must be an object/);
      assert.throws(
        () => assertRelativePoint({ x: NaN, y: 0 }, 'rp'),
        /rp\.x must be a finite number within \[0\.\.1\]/
      );
    });
  });

  describe('assertMidwayControl', () => {
    it('midway: requires both x and y within ±10000000', () => {
      assert.deepEqual(assertMidwayControl({ x: 1, y: 2 }, 0, 'midway'), { x: 1, y: 2 });
      assert.throws(
        () => assertMidwayControl({ x: 2e7, y: 0 }, 0, 'midway'),
        /midwayMidwayControls\[0\]\.x must be a finite number within ±10000000/
      );
      assert.throws(
        () => assertMidwayControl({ x: 0, y: null }, 1, 'midway'),
        /midwayMidwayControls\[1\]\.y must be a finite number within ±10000000, got null/
      );
    });

    it('elbow: exactly one of x/y, the other null, finite value bounded', () => {
      assert.deepEqual(assertMidwayControl({ x: 5 }, 0, 'elbow'), { x: 5, y: null });
      assert.deepEqual(assertMidwayControl({ y: 7 }, 0, 'elbow'), { x: null, y: 7 });
      assert.throws(
        () => assertMidwayControl({ x: 2e7 }, 0, 'elbow'),
        /elbowMidwayControls\[0\]\.x must be a finite number within ±10000000/
      );
      assert.throws(
        () => assertMidwayControl({ y: -2e7 }, 3, 'elbow'),
        /elbowMidwayControls\[3\]\.y must be a finite number within ±10000000/
      );
      assert.throws(() => assertMidwayControl({ x: 5, y: 7 }, 0, 'elbow'), /exactly one of x or y/);
      assert.throws(() => assertMidwayControl({}, 0, 'elbow'), /exactly one of x or y/);
    });
  });

  it('validateElbowMidwayControls bounds the finite corridor value (one-null shape still enforced)', () => {
    assert.deepEqual(validateElbowMidwayControls([{ x: 10000000 }]), [{ x: 10000000, y: null }]);
    assert.throws(
      () => validateElbowMidwayControls([{ x: 20000000 }]),
      /elbowMidwayControls\[0\]\.x must be a finite number within ±10000000/
    );
    assert.throws(() => validateElbowMidwayControls([{ x: 5, y: 7 }]), /exactly one of x or y/);
    assert.throws(() => validateElbowMidwayControls([{}]), /exactly one of x or y/);
  });

  it('buildObjectFields rejects out-of-range x/y (existing null/NaN messages unchanged)', () => {
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: 2e7, y: 0 }, 0),
      /item\.x \(type sticker\) must be a finite number within ±10000000, got 20000000/
    );
    assert.throws(
      () => buildObjectFields({ type: 'shape', x: 0, y: -2e7 }, 0),
      /item\.y \(type shape\) must be a finite number within ±10000000/
    );
    assert.throws(
      () => buildObjectFields({ type: 'sticker', x: null, y: 0 }, 0),
      /item\.x must be a finite number, got null/
    );
  });
});

// Arrow anchors: computeBorderAnchor / deriveAnchorFromRelative / resolveArrow
// ---------------------------------------------------------------------------
//
// Golden rects extracted (via get_board_content) from a board where the user
// drew the two arrows MANUALLY in the Holst UI — these are the exact border
// anchors the UI produced. Control codes: top=1, right=2, bottom=3, left=4.

const GOLDEN_A = { x: -447, y: -131.97, width: 144.87, height: 143.68 };
const GOLDEN_B = { x: 301, y: -115.47, width: 144.87, height: 143.68 };

/** deep-equal with a tolerance for numbers (golden rects carry float dust). */
function assertClose(actual, expected, eps = 1e-6) {
  if (typeof expected === 'number' && typeof actual === 'number') {
    assert.ok(
      Math.abs(actual - expected) <= eps,
      `expected ${actual} to be within ${eps} of ${expected}`
    );
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `expected array, got ${typeof actual}`);
    assert.equal(actual.length, expected.length);
    expected.forEach((v, i) => assertClose(actual[i], v, eps));
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `expected object, got ${typeof actual}`);
    for (const k of Object.keys(expected)) assertClose(actual[k], expected[k], eps);
    return;
  }
  assert.deepStrictEqual(actual, expected);
}

// T1–T7: computeBorderAnchor

describe('computeBorderAnchor', () => {
  it('T1: golden A → B anchors on the RIGHT side midpoint (matches manually drawn arrow)', () => {
    assertClose(
      computeBorderAnchor(GOLDEN_A, { x: 373.435, y: -43.63 }),
      { relativePoint: { x: 1, y: 0.5 }, point: { x: -302.13, y: -60.13 }, control: 2 }
    );
  });

  it('T2: golden B → A anchors on the LEFT side midpoint', () => {
    assertClose(
      computeBorderAnchor(GOLDEN_B, { x: -374.565, y: -60.13 }),
      { relativePoint: { x: 0, y: 0.5 }, point: { x: 301, y: -43.63 }, control: 4 }
    );
  });

  it('T3: target below center → BOTTOM side', () => {
    assertClose(
      computeBorderAnchor({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 350 }),
      { relativePoint: { x: 0.5, y: 1 }, point: { x: 50, y: 100 }, control: 3 }
    );
  });

  it('T4: target above center → TOP side', () => {
    assertClose(
      computeBorderAnchor({ x: 0, y: 300, width: 100, height: 100 }, { x: 50, y: 50 }),
      { relativePoint: { x: 0.5, y: 0 }, point: { x: 50, y: 300 }, control: 1 }
    );
  });

  it('T5: exact 45° tie resolves to RIGHT (|dx| >= |dy|)', () => {
    assertClose(
      computeBorderAnchor({ x: 0, y: 0, width: 100, height: 100 }, { x: 150, y: 150 }),
      { relativePoint: { x: 1, y: 0.5 }, point: { x: 100, y: 50 }, control: 2 }
    );
  });

  it('T6: target at rect center → null (no side to pick)', () => {
    assert.equal(
      computeBorderAnchor({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 50 }),
      null
    );
  });

  it('T7: zero-width rect → RIGHT with degenerate relativePoint {0.5, 0.5}', () => {
    assertClose(
      computeBorderAnchor({ x: 0, y: 0, width: 0, height: 100 }, { x: 50, y: 50 }),
      { relativePoint: { x: 0.5, y: 0.5 }, point: { x: 0, y: 50 }, control: 2 }
    );
  });

  it('guards non-finite rects', () => {
    assert.equal(computeBorderAnchor(null, { x: 1, y: 1 }), null);
    assert.equal(
      computeBorderAnchor({ x: NaN, y: 0, width: 10, height: 10 }, { x: 1, y: 1 }),
      null
    );
  });
});

// T8–T13: deriveAnchorFromRelative

describe('deriveAnchorFromRelative', () => {
  it('T8: golden A rel {0.5, 1} → bottom-center point, control 3', () => {
    assertClose(
      deriveAnchorFromRelative(GOLDEN_A, { x: 0.5, y: 1 }),
      { relativePoint: { x: 0.5, y: 1 }, point: { x: -374.565, y: 11.71 }, control: 3 }
    );
  });

  it('T9: golden B rel {0.5, 0} → top-center point, control 1', () => {
    assertClose(
      deriveAnchorFromRelative(GOLDEN_B, { x: 0.5, y: 0 }),
      { relativePoint: { x: 0.5, y: 0 }, point: { x: 373.435, y: -115.47 }, control: 1 }
    );
  });

  it('T10: rel {1, 1} on {0,0,100,100} → point {100,100}, control 2 (right wins the corner)', () => {
    assert.deepEqual(deriveAnchorFromRelative({ x: 0, y: 0, width: 100, height: 100 }, { x: 1, y: 1 }), {
      relativePoint: { x: 1, y: 1 },
      point: { x: 100, y: 100 },
      control: 2,
    });
  });

  it('T11: rel {0.25, 0.5} → point {25,50}, control 4 (left is nearest)', () => {
    assert.deepEqual(deriveAnchorFromRelative({ x: 0, y: 0, width: 100, height: 100 }, { x: 0.25, y: 0.5 }), {
      relativePoint: { x: 0.25, y: 0.5 },
      point: { x: 25, y: 50 },
      control: 4,
    });
  });

  it('T12: rel {0.5, 0.5} → center point, control null', () => {
    assert.deepEqual(deriveAnchorFromRelative({ x: 0, y: 0, width: 100, height: 100 }, { x: 0.5, y: 0.5 }), {
      relativePoint: { x: 0.5, y: 0.5 },
      point: { x: 50, y: 50 },
      control: null,
    });
  });

  it('T13: rel {1.2, -0.1} clamps to {1, 0}', () => {
    const r = deriveAnchorFromRelative({ x: 0, y: 0, width: 100, height: 100 }, { x: 1.2, y: -0.1 });
    assert.deepEqual(r.relativePoint, { x: 1, y: 0 });
  });

  it('non-finite rel components default to 0.5', () => {
    const r = deriveAnchorFromRelative({ x: 0, y: 0, width: 100, height: 100 }, { x: 'x', y: NaN });
    assert.deepEqual(r.relativePoint, { x: 0.5, y: 0.5 });
    assert.equal(r.control, null);
  });
});

// T14–T16: resolveArrow

describe('resolveArrow', () => {
  const goldenMap = () => new Map([['A', GOLDEN_A], ['B', GOLDEN_B]]);

  it('T14: attached start auto-anchors LEFT facing a free end; free end passes through', () => {
    // Free end sits clearly left of A's center (-374.565) so the facing side is LEFT.
    const { start, end, warnings } = resolveArrow(
      { objectId: 'A' },
      { x: -1000, y: -60 },
      goldenMap()
    );
    assertClose(start, {
      objectId: 'A',
      point: { x: -447, y: -60.13 },
      relativePoint: { x: 0, y: 0.5 },
      control: 4,
    });
    assert.deepEqual(end, {
      point: { x: -1000, y: -60 },
      relativePoint: { x: 0, y: 0 },
      control: null,
    });
    assert.deepEqual(warnings, []);
  });

  it('T15: dangling objectId falls back to {0.5,0.5} center anchor with warnings, never throws', () => {
    const { start, end, warnings } = resolveArrow(
      { objectId: 'A' },
      { objectId: 'B' },
      new Map([['A', GOLDEN_A]])
    );
    assert.equal(end.objectId, 'B');
    assert.deepEqual(end, {
      objectId: 'B',
      point: { x: 0, y: 0 },
      relativePoint: { x: 0.5, y: 0.5 },
      control: null,
    });
    // start auto-anchoring degrades to A's center (peer has no geometry)
    assertClose(start, {
      objectId: 'A',
      point: { x: -374.565, y: -60.13 },
      relativePoint: { x: 0.5, y: 0.5 },
      control: null,
    });
    assert.equal(warnings.length, 2);
    assert.match(warnings.join('\n'), /objectId "B"/);
  });

  it('T16: start === end on the same object → both fall back with warnings, no throw', () => {
    const { start, end, warnings } = resolveArrow(
      { objectId: 'A' },
      { objectId: 'A' },
      goldenMap()
    );
    assert.equal(start.objectId, 'A');
    assert.equal(end.objectId, 'A');
    assert.deepEqual(start.relativePoint, { x: 0.5, y: 0.5 });
    assert.deepEqual(end.relativePoint, { x: 0.5, y: 0.5 });
    assert.equal(start.control, null);
    assert.equal(end.control, null);
    assert.equal(warnings.length, 2);
  });

  it('explicit numeric relativePoint derives point/control; clamped values warn', () => {
    const { start, warnings } = resolveArrow(
      { objectId: 'A', relativePoint: { x: 1.5, y: 0.5 } },
      { x: 0, y: 0 },
      goldenMap()
    );
    assertClose(start, {
      objectId: 'A',
      point: { x: -302.13, y: -60.13 },
      relativePoint: { x: 1, y: 0.5 },
      control: 2,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /clamped/);
  });

  it('non-numeric relativePoint is ignored with a warning and auto-anchoring takes over', () => {
    const { start, warnings } = resolveArrow(
      { objectId: 'A', relativePoint: { x: 'left', y: null } },
      { x: 400, y: -60 },
      goldenMap()
    );
    assert.equal(start.control, 2); // auto: right side faces the free point
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /not numeric/);
  });

  it('throws on an endpoint with neither objectId nor finite x/y', () => {
    assert.throws(
      () => resolveArrow({ x: 0 }, { x: 1, y: 2 }, goldenMap()),
      /start endpoint must have either/
    );
  });
});

// ---------------------------------------------------------------------------
// addArrow / addObjects against a fake board session
// ---------------------------------------------------------------------------

describe('arrow anchoring through the write path (fake session)', () => {
  const ID_A = '11111111-1111-4111-8111-111111111111';
  const ID_B = '22222222-2222-4222-8222-222222222222';

  // Installs a fake browser session: geometry evaluates return the golden
  // rect map, write evaluates capture their payload and echo the pre-assigned
  // ids back (mirroring the page-side loop). Returns an undo function.
  function installFakeSession({ geometry = {}, writable = true } = {}) {
    const calls = [];
    const session = {
      evaluate: async (expr) => {
        calls.push(expr);
        // The call site is `getObjectsAccessor().getGeometry(...)` — the helper
        // DEFINITION (embedded in every expr) has no dot before getGeometry.
        if (expr.includes('.getGeometry(')) return { ...geometry };
        const m = expr.match(/const built = (\[.*?\]);/s);
        const built = m ? JSON.parse(m[1]) : [];
        return {
          ok: true,
          id: writable ? 'arrow-1' : undefined,
          created: built.map((b) => ({
            index: b.index,
            id: b.id || `fake-${b.index}`,
            docId: null,
            text: b.text != null ? b.text : null,
          })),
        };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      calls,
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  // T17
  it('add_arrow with bare objectIds writes golden border anchors, position {0,0}, no warnings', async () => {
    const { calls, restore } = installFakeSession({
      geometry: { [ID_A]: GOLDEN_A, [ID_B]: GOLDEN_B },
    });
    try {
      const result = await addArrow('board-1', {
        start: { objectId: ID_A },
        end: { objectId: ID_B },
      });
      assert.deepEqual(result.warnings, []);
      assert.equal(result.ok, true);
      assert.equal(calls.length, 2);

      const write = calls[1];
      const m = write.match(/const start = (.+?);\s*const end = (.+?);/s);
      assert.ok(m, 'write payload must embed the resolved endpoints');
      const start = JSON.parse(m[1]);
      const end = JSON.parse(m[2]);
      assertClose(start, {
        objectId: ID_A,
        point: { x: -302.13, y: -60.13 },
        relativePoint: { x: 1, y: 0.5 },
        control: 2,
      });
      assertClose(end, {
        objectId: ID_B,
        point: { x: 301, y: -43.63 },
        relativePoint: { x: 0, y: 0.5 },
        control: 4,
      });
      assert.ok(write.includes("position: { x: 0, y: 0 }"), 'arrow position must stay {0,0}');
    } finally {
      restore();
    }
  });

  it('add_arrow with a dangling objectId still writes and reports a warning', async () => {
    const { calls, restore } = installFakeSession({
      geometry: { [ID_A]: GOLDEN_A }, // ID_B missing on the board
    });
    try {
      const result = await addArrow('board-1', {
        start: { objectId: ID_A },
        end: { objectId: ID_B },
      });
      assert.equal(result.ok, true);
      assert.equal(result.warnings.length, 2);
      assert.match(result.warnings.join('\n'), new RegExp(`objectId "${ID_B}"`));
      const m = calls[1].match(/const end = (.+?);/s);
      const end = JSON.parse(m[1]);
      assert.deepEqual(end, {
        objectId: ID_B,
        point: { x: 0, y: 0 },
        relativePoint: { x: 0.5, y: 0.5 },
        control: null,
      });
    } finally {
      restore();
    }
  });

  it('add_arrow: labelSide left/right without text throws before any page eval', async () => {
    await assert.rejects(
      () =>
        addArrow('board-1', {
          start: { x: 0, y: 0 },
          end: { x: 100, y: 0 },
          labelSide: 'left',
        }),
      /labelSide left\/right requires text/
    );
    await assert.rejects(
      () =>
        addArrow('board-1', {
          start: { x: 0, y: 0 },
          end: { x: 100, y: 0 },
          labelSide: 'nope',
          text: 'hi',
        }),
      /labelSide must be/
    );
  });

  // T18
  it('add_objects resolves {ref} endpoints in the same batch with border anchors', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      const result = await addObjects('board-1', [
        { type: 'shape', x: 0, y: 0, width: 240, height: 48, text: 'A' },
        { type: 'shape', x: 400, y: 0, width: 240, height: 48, text: 'B' },
        { type: 'arrow', extraFields: { start: { ref: 0 }, end: { ref: 1 } } },
      ]);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.created.length, 3);
      const [idA, idB] = [result.created[0].id, result.created[1].id];

      const write = calls[0];
      assert.ok(write.includes(idA) && write.includes(idB), 'write evaluate must receive pre-assigned item ids');
      const built = JSON.parse(write.match(/const built = (\[.*?\]);/s)[1]);
      const arrow = built[2].fields;
      assert.equal(arrow.start.objectId, idA);
      assert.equal(arrow.end.objectId, idB);
      assertClose(arrow.start, {
        objectId: idA,
        point: { x: 240, y: 24 },
        relativePoint: { x: 1, y: 0.5 },
        control: 2,
      });
      assertClose(arrow.end, {
        objectId: idB,
        point: { x: 400, y: 24 },
        relativePoint: { x: 0, y: 0.5 },
        control: 4,
      });
      assert.ok(!('ref' in built[2].fields.start));
    } finally {
      restore();
    }
  });

  it('add_objects surfaces buildObjectFields warnings with item indexes', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      const result = await addObjects('board-1', [
        { type: 'shape', x: 0, y: 0, extraFields: { shapeType: 'totally-unknown' } },
        { type: 'shape', x: 10, y: 0, extraFields: { shapeType: 'roundedRectangle', borderRadius: 24 } },
      ]);
      assert.equal(result.warnings.length, 2);
      assert.match(result.warnings[0], /items\[0\].*not in the Holst client's HolstShapeKind enum/);
      assert.match(result.warnings[1], /items\[1\].*normalized to "square"/);
      const built = JSON.parse(calls[0].match(/const built = (\[.*?\]);/s)[1]);
      assert.equal(built[0].fields.shapeType, 'totally-unknown');
      assert.equal(built[1].fields.shapeType, 'square');
      assert.equal(built[1].fields.borderRadius, 24);
    } finally {
      restore();
    }
  });

  it('add_objects rejects tables with an actionable hint before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () => addObjects('board-1', [{ type: 'table', x: 0, y: 0 }]),
        /table is not supported by add_objects/
      );
      assert.equal(calls.length, 0, 'must fail fast before any page evaluate');
    } finally {
      restore();
    }
  });

  it('add_shape: borderRadius on roundedRectangle writes square + carries the flag', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      const result = await addShape('board-1', {
        text: 'card',
        x: 10,
        y: 10,
        shapeType: 'round-rect',
        borderRadius: 16,
      });
      assert.equal(result.ok, true);
      assert.equal(result.borderRadiusNormalizedToSquare, true, 'legacy alias round-rect → roundedRectangle → square');
      assert.equal(result.borderRadiusClamped, undefined, '16 < min(240,48)/2 — no clamp');
      assert.ok(!('shapeTypeWarning' in result));
      const write = calls.find((c) => c.includes("type: 'shape'"));
      assert.ok(write, 'creation evaluate must carry the shape payload');
      assert.match(write, /shapeType: "square"/);
      assert.match(write, /borderRadius: 16/);
    } finally {
      restore();
    }
  });

  // T19
  it('add_objects throws on an out-of-range ref before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () =>
          addObjects('board-1', [
            { type: 'shape', x: 0, y: 0 },
            { type: 'arrow', extraFields: { start: { ref: 5 }, end: { x: 1, y: 1 } } },
          ]),
        /arrow start\.ref must be an integer index into items/
      );
      assert.equal(calls.length, 0, 'no evaluate may run for an invalid ref');
    } finally {
      restore();
    }
  });

  // T20
  it('add_objects: arrow without x/y is ok (position {0,0}); sticker without x/y still throws', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      const result = await addObjects('board-1', [
        { type: 'arrow', extraFields: { start: { x: 0, y: 0 }, end: { x: 100, y: 0 } } },
      ]);
      assert.deepEqual(result.warnings, []);
      const built = JSON.parse(calls[0].match(/const built = (\[.*?\]);/s)[1]);
      assert.deepEqual(built[0].fields.position, { x: 0, y: 0 });

      await assert.rejects(
        () => addObjects('board-1', [{ type: 'sticker', text: 'no coords' }]),
        /item\.x must be a finite number, got undefined/
      );
    } finally {
      restore();
    }
  });

  it('add_objects: simple-text without explicit size anchors at center with a warning', async () => {
    const { restore } = installFakeSession({});
    try {
      const result = await addObjects('board-1', [
        { type: 'simple-text', x: 0, y: 0, text: 'label' },
        { type: 'arrow', extraFields: { start: { ref: 0 }, end: { x: 500, y: 0 } } },
      ]);
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /no geometry on the board|coincident centers/);
    } finally {
      restore();
    }
  });

  // T21
  it('add_objects: string parentId passes through; {ref} resolves to the batch item id', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      const result = await addObjects('board-1', [
        { type: 'frame', x: 0, y: 0, extraFields: { labelText: 'F' } },
        { type: 'sticker', x: 10, y: 10, text: 's', parentId: 'existing-frame' },
        { type: 'shape', x: 20, y: 20, parentId: { ref: 0 } },
      ]);
      const built = JSON.parse(calls[0].match(/const built = (\[.*?\]);/s)[1]);
      assert.equal(built[0].fields.parentId, null, 'frame without parentId stays top-level');
      assert.equal(built[1].fields.parentId, 'existing-frame');
      assert.equal(built[2].fields.parentId, result.created[0].id, '{ref} resolves to the batch item id');
    } finally {
      restore();
    }
  });

  // T22
  it('add_objects throws on an out-of-range parentId.ref before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () => addObjects('board-1', [{ type: 'sticker', x: 0, y: 0, parentId: { ref: 7 } }]),
        /parentId\.ref must be an integer index into items/
      );
      assert.equal(calls.length, 0, 'no evaluate may run for an invalid parentId.ref');
    } finally {
      restore();
    }
  });

  // coordinate bounds (v0.16.0): fail-fast before any page eval
  it('addArrow rejects an out-of-range endpoint/relativePoint/corridor before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () => addArrow('board-1', { start: { x: 2e7, y: 0 }, end: { x: 100, y: 0 } }),
        /addArrow: start\.x must be a finite number within ±10000000, got 20000000/
      );
      await assert.rejects(
        () => addArrow('board-1', { start: { x: 0, y: 0 }, end: { x: 100, y: 0 }, elbowMidwayControls: [{ x: 2e7 }] }),
        /elbowMidwayControls\[0\]\.x must be a finite number within ±10000000/
      );
      await assert.rejects(
        () =>
          addArrow('board-1', {
            start: { objectId: 'obj-1', relativePoint: { x: 1.1, y: 0.5 } },
            end: { x: 100, y: 0 },
          }),
        /addArrow: start\.relativePoint\.x must be a finite number within \[0\.\.1\], got 1\.1/
      );
      assert.equal(calls.length, 0, 'no evaluate may run for out-of-range coordinates');
    } finally {
      restore();
    }
  });

  it('moveObject rejects an out-of-range position before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () => moveObject('board-1', 'obj-1', { x: 2e7, y: 0 }),
        /moveObject: x must be a finite number within ±10000000, got 20000000/
      );
      await assert.rejects(
        () => moveObject('board-1', 'obj-1', { x: 0, y: NaN }),
        /moveObject: y must be a finite number within ±10000000, got NaN/
      );
      assert.equal(calls.length, 0, 'no evaluate may run for an out-of-range position');
    } finally {
      restore();
    }
  });

  it('addObjects rejects an out-of-range spec/endpoint before any page eval', async () => {
    const { calls, restore } = installFakeSession({});
    try {
      await assert.rejects(
        () =>
          addObjects('board-1', [
            { type: 'sticker', x: 0, y: 0, text: 'ok' },
            { type: 'shape', x: 0, y: 2e7 },
          ]),
        /addObjects: items\[1\]\.y must be a finite number within ±10000000, got 20000000/
      );
      await assert.rejects(
        () =>
          addObjects('board-1', [
            { type: 'arrow', extraFields: { start: { x: -2e7, y: 0 }, end: { x: 1, y: 1 } } },
          ]),
        /addObjects: items\[0\]\.start\.x must be a finite number within ±10000000/
      );
      assert.equal(calls.length, 0, 'no evaluate may run for out-of-range specs');
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// parentId pass-through on add* functions (fake session)
// ---------------------------------------------------------------------------

describe('parentId pass-through on add* (fake session)', () => {
  // Captures every evaluate; the creation eval embeds `parentId: <json>`
  // directly in its fields object, so we regex it back out. (The helper
  // DEFINITION embedded in every expr has no `objs.add(fields, newId)`.)
  function installCaptureSession() {
    const exprs = [];
    const session = {
      evaluate: async (expr) => {
        exprs.push(expr);
        if (expr.includes('yDocs.has(')) return true; // setDocumentText poll
        return { ok: true };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      exprs,
      parentIdPayload: () => {
        const write = exprs.find((e) => e.includes('objs.add(fields, newId)'));
        const m = write && write.match(/parentId: (null|"(?:[^"\\]|\\.)*")/);
        return m ? JSON.parse(m[1]) : undefined;
      },
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  // T23
  it('add_sticker writes parentId into fields when passed', async () => {
    const { parentIdPayload, restore } = installCaptureSession();
    try {
      await addSticker('board-1', { text: 'hi', x: 1, y: 2, parentId: 'frame-abc' });
      assert.equal(parentIdPayload(), 'frame-abc');
    } finally {
      restore();
    }
  });

  it('add_sticker writes parentId: null by default', async () => {
    const { parentIdPayload, restore } = installCaptureSession();
    try {
      await addSticker('board-1', { text: 'hi', x: 1, y: 2 });
      assert.equal(parentIdPayload(), null);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// moveObject: frame drag propagates to direct children (fake session)
// ---------------------------------------------------------------------------

describe('moveObject frame-children propagation (fake session)', () => {
  // Minimal objs-helper mock: the read phase (objs.list()) is answered from a
  // plain { id: state } map, the write phase (const updates = [...]) is
  // parsed back out of the expr and applied to the same map.
  function installMoveSession(objects) {
    const calls = [];
    const session = {
      evaluate: async (expr) => {
        calls.push(expr);
        if (expr.includes('objs.list()')) {
          const targetId = JSON.parse(expr.match(/const targetId = ("(?:[^"\\]|\\.)*");/)[1]);
          const entries = Object.entries(objects).map(([id, state]) => ({ id, state }));
          const self = entries.find((e) => e.id === targetId);
          const children =
            self && self.state.type === 'frame'
              ? entries.filter((e) => e.id !== targetId && e.state.parentId === targetId)
              : [];
          return {
            ok: true,
            type: self ? self.state.type || null : null,
            position: self ? self.state.position || null : null,
            children: children.map((e) => ({ id: e.id, position: e.state.position || null })),
          };
        }
        const m = expr.match(/const updates = (\[.*?\]);/s);
        const updates = m ? JSON.parse(m[1]) : [];
        for (const u of updates) {
          objects[u.id] = { ...(objects[u.id] || {}), position: u.position };
        }
        return { ok: true, movedChildren: updates.length - 1 };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      calls,
      objects,
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  // T24
  it('moving a frame shifts direct children by the same delta', async () => {
    const objects = {
      frame1: { type: 'frame', position: { x: 100, y: 100 } },
      child1: { type: 'sticker', parentId: 'frame1', position: { x: 150, y: 160 } },
      child2: { type: 'shape', parentId: 'frame1', position: { x: 300, y: 220 } },
      outsider: { type: 'sticker', position: { x: 0, y: 0 } },
    };
    const { objects: objs, restore } = installMoveSession(objects);
    try {
      const result = await moveObject('board-1', 'frame1', { x: 250, y: 180 });
      assert.equal(result.ok, true);
      assert.equal(result.movedChildren, 2);
      assert.deepEqual(objs.frame1.position, { x: 250, y: 180 });
      assert.deepEqual(objs.child1.position, { x: 300, y: 240 }, 'child shifts by the same delta');
      assert.deepEqual(objs.child2.position, { x: 450, y: 300 });
      assert.deepEqual(objs.outsider.position, { x: 0, y: 0 }, 'non-child must not move');
    } finally {
      restore();
    }
  });

  // T25
  it('moving a non-frame updates only the object itself (no children touched)', async () => {
    const objects = {
      sticker1: { type: 'sticker', position: { x: 10, y: 10 } },
      child1: { type: 'sticker', parentId: 'sticker1', position: { x: 50, y: 50 } },
    };
    const { objects: objs, restore } = installMoveSession(objects);
    try {
      const result = await moveObject('board-1', 'sticker1', { x: 30, y: 40 });
      assert.equal(result.ok, true);
      assert.equal(result.movedChildren, 0);
      assert.deepEqual(objs.sticker1.position, { x: 30, y: 40 });
      assert.deepEqual(objs.child1.position, { x: 50, y: 50 });
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// moveObject / resizeObject / setColor: direct-Y patch writes (fake session)
// ---------------------------------------------------------------------------
//
// Regression coverage for the backendService.update() bug: its 2nd argument is
// a history flag / throttle key, not content, so move/resize/setColor silently
// persisted nothing on BOTH board schemas. The fix writes fields directly into
// the Yjs structures (schema-aware) inside ONE transact with origin
// 'WITHOUT_HISTORY', then waits for the server ack before the page is
// released.
//
// The write evaluates embed a self-contained in-page helper
// (applyDirectPatches) that only touches window.ds — so beyond regex-capture
// checks, each test evals the captured expression against a mocked window.ds.
// The mock exposes ONLY the schema under test, so if the code picked the wrong
// schema path, the patch would land in `missing` and the write would fail.

describe('direct-Y patch writes: moveObject / resizeObject / setColor (fake session)', () => {
  /**
   * @param {object} opts
   * @param {'new'|'old'} opts.schema    — which backendService shape to expose
   * @param {object} opts.objects        — { id: state } for the read phase
   * @param {boolean[]} opts.unsyncedQueue — answers for hasUnsyncedChanges$ polls
   * @param {boolean} [opts.unsyncedDefault] — answer once the queue is empty
   */
  function installPatchSession({ schema = 'new', objects = {}, unsyncedQueue = [], unsyncedDefault = false } = {}) {
    const exprs = [];
    // Mock Y structures shared across this session's evals.
    const kvRecs = new Map();  // new schema: id -> kv-facade record
    const mapRecs = new Map(); // old schema: id -> entry-Y.Map-like record
    const transacts = [];      // [{ origin }]
    for (const id of Object.keys(objects)) {
      const make = () => ({ sets: [], set(k, v) { this.sets.push([k, v]); } });
      kvRecs.set(id, make());
      mapRecs.set(id, make());
    }
    const mockDs = {
      backendService:
        schema === 'new'
          ? { yKeyValues: { get: (id) => kvRecs.get(id) || null } }
          : { yThrottleBackend: { backend: { objectsMap: { get: (id) => mapRecs.get(id) || null } } } },
      yPersistence: {
        yDoc: {
          transact(fn, origin) {
            transacts.push({ origin });
            fn();
          },
        },
      },
    };
    const session = {
      evaluate: async (expr) => {
        exprs.push(expr);
        if (expr.includes('objs.list()')) {
          // moveObject read phase — same answers as the real objs.list() scan
          const targetId = JSON.parse(expr.match(/const targetId = ("(?:[^"\\]|\\.)*");/)[1]);
          const entries = Object.entries(objects).map(([id, state]) => ({ id, state }));
          const self = entries.find((e) => e.id === targetId);
          const children =
            self && self.state.type === 'frame'
              ? entries.filter((e) => e.id !== targetId && e.state.parentId === targetId)
              : [];
          return {
            ok: true,
            type: self ? self.state.type || null : null,
            position: self ? self.state.position || null : null,
            children: children.map((e) => ({ id: e.id, position: e.state.position || null })),
          };
        }
        if (expr.includes('applyDirectPatches')) {
          // Really run the in-page helper against the mocked window.ds.
          globalThis.window = { ds: mockDs };
          try {
            return (0, eval)(expr);
          } finally {
            delete globalThis.window;
          }
        }
        if (expr.includes('hasUnsyncedChanges$')) {
          return unsyncedQueue.length ? unsyncedQueue.shift() : unsyncedDefault;
        }
        return undefined; // flushNow probes
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      exprs,
      transacts,
      kvRecs,
      mapRecs,
      writeExpr: () => exprs.find((e) => e.includes('applyDirectPatches')),
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  it('new schema (yKeyValues present): move writes position+updated via facade.set in ONE WITHOUT_HISTORY transact', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: { st1: { type: 'sticker', position: { x: 1, y: 2 } } },
    });
    try {
      const result = await moveObject('board-1', 'st1', { x: 10, y: 20 });
      assert.equal(result.ok, true);
      assert.equal(result.schema, 'yKeyValues', 'the yKeyValues branch must be used when it is present');
      assert.equal(result.appliedCount, 1);
      assert.equal(result.movedChildren, 0);

      assert.equal(fake.transacts.length, 1, 'exactly one transact');
      assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');

      const sets = fake.kvRecs.get('st1').sets;
      assert.deepEqual(sets[0], ['position', { x: 10, y: 20 }]);
      assert.equal(sets[1][0], 'updated', 'an `updated` timestamp must be written alongside');
      assert.equal(sets[1][1].a, 0);
      assert.equal(typeof sets[1][1].t, 'number');
    } finally {
      fake.restore();
    }
  });

  it('old schema (only objectsMap): move writes through the entry Y.Map in ONE WITHOUT_HISTORY transact', async () => {
    const fake = installPatchSession({
      schema: 'old',
      objects: { st1: { type: 'sticker', position: { x: 1, y: 2 } } },
    });
    try {
      const result = await moveObject('board-1', 'st1', { x: 30, y: 40 });
      assert.equal(result.ok, true);
      assert.equal(result.schema, 'objectsMap', 'the objectsMap branch must be used when only it exists');

      assert.equal(fake.transacts.length, 1);
      assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');

      const sets = fake.mapRecs.get('st1').sets;
      assert.deepEqual(sets[0], ['position', { x: 30, y: 40 }]);
      assert.equal(sets[1][0], 'updated');
      assert.equal(sets[1][1].a, 0);
    } finally {
      fake.restore();
    }
  });

  it('the write eval embeds the WITHOUT_HISTORY transact origin (regex capture)', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: { st1: { type: 'sticker', position: { x: 0, y: 0 } } },
    });
    try {
      await moveObject('board-1', 'st1', { x: 5, y: 5 });
      const write = fake.writeExpr();
      assert.match(write, /transact\(/, 'writes must go through yDoc.transact');
      assert.ok(write.includes("'WITHOUT_HISTORY'"), 'transact origin must be WITHOUT_HISTORY');
    } finally {
      fake.restore();
    }
  });

  it('moveObject on a frame writes frame + all direct children in ONE transact', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: {
        frame1: { type: 'frame', position: { x: 100, y: 100 } },
        child1: { type: 'sticker', parentId: 'frame1', position: { x: 150, y: 160 } },
        child2: { type: 'shape', parentId: 'frame1', position: { x: 300, y: 220 } },
        outsider: { type: 'sticker', position: { x: 0, y: 0 } },
      },
    });
    try {
      const result = await moveObject('board-1', 'frame1', { x: 250, y: 180 });
      assert.equal(result.ok, true);
      assert.equal(result.movedChildren, 2);

      // regex-capture: the single write eval embeds the FULL write set
      const write = fake.writeExpr();
      const m = write.match(/const updates = (\[.*?\]);/s);
      assert.ok(m, 'write payload must embed the updates array');
      const updates = JSON.parse(m[1]);
      assert.deepEqual(
        updates.map((u) => u.id).sort(),
        ['child1', 'child2', 'frame1'],
        'frame + children must be written by the SAME evaluate'
      );

      // ...and ONE transact carries every write
      assert.equal(fake.transacts.length, 1);
      assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');
      assert.deepEqual(fake.kvRecs.get('frame1').sets[0], ['position', { x: 250, y: 180 }]);
      assert.deepEqual(fake.kvRecs.get('child1').sets[0], ['position', { x: 300, y: 240 }]);
      assert.deepEqual(fake.kvRecs.get('child2').sets[0], ['position', { x: 450, y: 300 }]);
      assert.equal(fake.kvRecs.get('outsider').sets.length, 0, 'non-child must not be touched');
    } finally {
      fake.restore();
    }
  });

  // 0.6.0 e2e regression: during a FRAME move, an unparented arrow whose
  // endpoints are geometrically inside the frame must NOT be adopted —
  // frame moves propagate the delta ONLY to current children
  // (parentId === frameId), arrows are never re-parented by a move, and no
  // object may gain/lose parentId as a side effect of the move.
  it('frame move does NOT adopt an unparented arrow whose endpoints are geometrically inside', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: {
        frame1: { type: 'frame', position: { x: 0, y: 0 }, width: 400, height: 400 },
        arrow1: { type: 'arrow', parentId: null, position: { x: 0, y: 0 } },
      },
    });
    try {
      const result = await moveObject('board-1', 'frame1', { x: 100, y: 50 });
      assert.equal(result.ok, true);
      assert.equal(result.movedChildren, 0, 'an unparented arrow is not a child — must not be moved');
      assert.equal('reparented' in result, false, 'a frame move never reports re-parenting');

      const updates = JSON.parse(fake.writeExpr().match(/const updates = (\[.*?\]);/s)[1]);
      assert.deepEqual(
        updates.map((u) => u.id),
        ['frame1'],
        'only the frame itself is in the write set — no adoption'
      );
      assert.ok(
        updates.every((u) => !Object.prototype.hasOwnProperty.call(u, 'parentId')),
        'no object may gain/lose parentId during a frame move'
      );
      assert.equal(
        fake.kvRecs.get('arrow1').sets.length,
        0,
        'the arrow record must not be patched at all'
      );
    } finally {
      fake.restore();
    }
  });

  // Semantic to preserve: an arrow that ALREADY has parentId === frameId moves
  // with the frame as a regular child (its nominal position (0,0) shifts by
  // the frame delta), via a position-only patch.
  it('an arrow already parented to the frame moves with it as a regular child (position-only patch)', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: {
        frame1: { type: 'frame', position: { x: 0, y: 0 }, width: 400, height: 400 },
        arrow1: { type: 'arrow', parentId: 'frame1', position: { x: 0, y: 0 } },
      },
    });
    try {
      const result = await moveObject('board-1', 'frame1', { x: 100, y: 50 });
      assert.equal(result.ok, true);
      assert.equal(result.movedChildren, 1, 'the parented arrow moves with the frame');

      const updates = JSON.parse(fake.writeExpr().match(/const updates = (\[.*?\]);/s)[1]);
      const arrowUpdate = updates.find((u) => u.id === 'arrow1');
      assert.ok(arrowUpdate, 'parented arrow must be in the write set');
      assert.deepEqual(arrowUpdate.position, { x: 100, y: 50 }, 'nominal (0,0) shifts by the frame delta');
      assert.equal(
        Object.prototype.hasOwnProperty.call(arrowUpdate, 'parentId'),
        false,
        'position-only patch — parentId untouched'
      );
      assert.ok(
        fake.kvRecs.get('arrow1').sets.every(([k]) => k !== 'parentId'),
        'the arrow keeps its parentId'
      );
    } finally {
      fake.restore();
    }
  });

  it('resizeObject writes width/height through the same direct-Y path', async () => {
    const fake = installPatchSession({
      schema: 'old',
      objects: { sh1: { type: 'shape', position: { x: 0, y: 0 } } },
    });
    try {
      const result = await resizeObject('board-1', 'sh1', { width: 300 });
      assert.equal(result.ok, true);
      assert.equal(result.schema, 'objectsMap');
      assert.equal(fake.transacts.length, 1);
      assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');
      const sets = fake.mapRecs.get('sh1').sets;
      assert.deepEqual(sets[0], ['width', 300]);
      assert.equal(sets[1][0], 'updated');
    } finally {
      fake.restore();
    }
  });

  it('setColor writes fillColor/strokeColor through the same direct-Y path', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: { st1: { type: 'sticker', position: { x: 0, y: 0 } } },
    });
    try {
      const result = await setColor('board-1', 'st1', { fillColor: 'blue6' });
      assert.equal(result.ok, true);
      assert.equal(result.schema, 'yKeyValues');
      assert.equal(fake.transacts.length, 1);
      assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');
      const sets = fake.kvRecs.get('st1').sets;
      assert.deepEqual(sets[0], ['fillColor', { color: 'blue6', opacity: 1 }]);
      assert.equal(sets[1][0], 'updated');
    } finally {
      fake.restore();
    }
  });

  it('moving a nonexistent object fails with "object not found" instead of silently persisting nothing', async () => {
    const fake = installPatchSession({ schema: 'new', objects: {} });
    try {
      await assert.rejects(
        () => moveObject('board-1', 'ghost', { x: 1, y: 1 }),
        /object not found/
      );
    } finally {
      fake.restore();
    }
  });

  it('sync-wait: forces the WS push after the write, polls for the ack, and stops as soon as it arrives', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: { st1: { type: 'sticker', position: { x: 0, y: 0 } } },
      unsyncedQueue: [true, false], // first poll still unsynced, then acked
    });
    try {
      const result = await moveObject('board-1', 'st1', { x: 7, y: 7 });
      assert.equal(result.ok, true);
      const writeIdx = fake.exprs.findIndex((e) => e.includes('applyDirectPatches'));
      assert.ok(writeIdx >= 0, 'write eval must have run');
      const after = fake.exprs.slice(writeIdx + 1);
      assert.ok(after.some((e) => e.includes('forceSync')), 'must force the WS push right after the write');
      assert.ok(after.some((e) => e.includes('hasUnsyncedChanges$')), 'must poll for the server ack');
      // acked on the 2nd poll → exactly one flush cycle, no fallback
      assert.equal(after.filter((e) => e.includes('forceSync')).length, 1);
    } finally {
      fake.restore();
    }
  });

  it('sync-wait timeout: falls back to one more flush and proceeds — never hangs (bounded wait)', async () => {
    const fake = installPatchSession({
      schema: 'new',
      objects: { st1: { type: 'sticker', position: { x: 0, y: 0 } } },
      unsyncedDefault: true, // every poll answers "still unsynced"
    });
    try {
      const started = Date.now();
      const result = await moveObject('board-1', 'st1', { x: 7, y: 7 });
      const elapsed = Date.now() - started;
      assert.equal(result.ok, true, 'the tool must proceed even when the ack never arrives');
      assert.ok(elapsed < 10_000, `sync wait must be bounded (awaitSynced 5s cap), took ${elapsed}ms`);
      const writeIdx = fake.exprs.findIndex((e) => e.includes('applyDirectPatches'));
      const after = fake.exprs.slice(writeIdx + 1);
      // initial flush + the fallback flush after the failed wait
      assert.equal(after.filter((e) => e.includes('forceSync')).length, 2, 'fallback flush must run after timeout');
      assert.ok(after.some((e) => e.includes('hasUnsyncedChanges$')), 'ack poll must have run before giving up');
    } finally {
      fake.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Geometric auto-parenting (0.6.0): pure containment + arrow rules
// ---------------------------------------------------------------------------

describe('geometric auto-parenting: containment rule (pure)', () => {
  const FRAMES = [
    { id: 'outer', x: 0, y: 0, width: 1000, height: 1000, zIndex: -1 },
    { id: 'inner', x: 100, y: 100, width: 200, height: 200, zIndex: -2 },
  ];

  // T26
  it('picks the frame that contains the point (inclusive bounds)', () => {
    assert.equal(pickContainingFrameId(FRAMES, 150, 150), 'inner');
    assert.equal(pickContainingFrameId(FRAMES, 50, 50), 'outer');
    assert.equal(pickContainingFrameId(FRAMES, 100, 100), 'inner', 'center exactly on the edge counts as inside');
  });

  it('smallest containing frame wins over a bigger enclosing one', () => {
    assert.equal(pickContainingFrameId(FRAMES, 150, 150), 'inner', 'inner area 200x200 < outer 1000x1000');
    assert.equal(pickContainingFrameId(FRAMES, 900, 900), 'outer', 'point only inside outer');
  });

  it('no containing frame → null (also for empty/missing candidates)', () => {
    assert.equal(pickContainingFrameId(FRAMES, 2000, 2000), null);
    assert.equal(pickContainingFrameId([], 10, 10), null);
    assert.equal(pickContainingFrameId(null, 10, 10), null);
  });

  it('area tie → higher zIndex wins (order-independent)', () => {
    const ties = [
      { id: 'low', x: 0, y: 0, width: 100, height: 100, zIndex: 5 },
      { id: 'high', x: 0, y: 0, width: 100, height: 100, zIndex: 9 },
    ];
    assert.equal(pickContainingFrameId(ties, 50, 50), 'high');
    assert.equal(pickContainingFrameId([...ties].reverse(), 50, 50), 'high');
  });

  it('frames with invalid geometry are skipped', () => {
    const bad = [
      { id: 'no-geom', x: NaN, y: 0, width: 100, height: 100, zIndex: 100 },
      { id: 'no-id', x: 0, y: 0, width: 1, height: 1 },
      { id: 'ok', x: 0, y: 0, width: 100, height: 100, zIndex: 1 },
    ];
    assert.equal(pickContainingFrameId(bad, 50, 50), 'ok');
    assert.equal(frameContains({ x: 0, y: 0, width: NaN, height: 10 }, 5, 5), false);
  });
});

describe('geometric auto-parenting: arrow both-ends rule (pure)', () => {
  it('frameOfObject: parentId wins; a frame maps to itself; plain objects → null', () => {
    assert.equal(frameOfObject({ id: 'a', type: 'sticker', parentId: 'f1' }), 'f1');
    assert.equal(frameOfObject({ id: 'f1', type: 'frame', parentId: null }), 'f1', 'a frame belongs to itself');
    assert.equal(frameOfObject({ id: 'a', type: 'sticker', parentId: null }), null);
    assert.equal(frameOfObject(undefined), null, 'missing owner → no frame');
  });

  it('both endpoints owned by the same frame → that frame', () => {
    assert.equal(
      arrowAutoParentId({ type: 'sticker', parentId: 'f1' }, { type: 'shape', parentId: 'f1' }),
      'f1'
    );
    assert.equal(
      arrowAutoParentId({ id: 'f1', type: 'frame', parentId: null }, { type: 'sticker', parentId: 'f1' }),
      'f1',
      'a frame-anchored endpoint counts as the frame itself'
    );
  });

  it('cross-frame endpoints → null', () => {
    assert.equal(
      arrowAutoParentId({ type: 'sticker', parentId: 'f1' }, { type: 'sticker', parentId: 'f2' }),
      null
    );
  });

  it('free points / missing owners → null', () => {
    assert.equal(arrowAutoParentId(null, { type: 'sticker', parentId: 'f1' }), null);
    assert.equal(arrowAutoParentId({ type: 'sticker', parentId: 'f1' }, null), null);
    assert.equal(arrowAutoParentId(undefined, undefined), null);
  });
});

// ---------------------------------------------------------------------------
// Geometric auto-parenting on add* (creation eval executed against mocked
// window.ds — the same technique as the direct-Y patch suites: the captured
// expression is a self-contained IIFE over window.ds, so it is evaled for
// real and the captured backend.add() fields are asserted)
// ---------------------------------------------------------------------------

describe('geometric auto-parenting on add* (mocked window.ds)', () => {
  // Runs the write tool and evals its captured creation expression in a
  // mocked window.ds: backendService.getCurrentState answers from `board`,
  // backend.add() captures the created fields.
  async function runCreationEval(callTool, { board = {} } = {}) {
    const exprs = [];
    const session = {
      evaluate: async (expr) => {
        exprs.push(expr);
        if (expr.includes('yDocs.has(')) return true; // setDocumentText poll
        return { ok: true };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    try {
      await callTool();
    } finally {
      browserManager.getSession = real;
    }
    const write = exprs.find((e) => e.includes('objs.add(fields,'));
    assert.ok(write, 'creation evaluate must be captured');
    const entries = Object.entries(board).map(([id, state]) => ({ id, state }));
    const added = [];
    let n = 0;
    const mockWindow = {
      crypto: { randomUUID: () => `mock-uuid-${++n}` },
      ds: {
        backendService: {
          getCurrentState: () => entries.map((e) => ({ ...e })),
          add: (fields, _flag, id) => added.push({ id, fields }),
        },
      },
    };
    const result = new Function('window', 'return (' + write + ')')(mockWindow);
    assert.ok(result && result.ok, 'creation eval must succeed against the mock: ' + (result && result.__error));
    return { result, added };
  }

  const FRAME = { type: 'frame', position: { x: 0, y: 0 }, width: 500, height: 400, zIndex: -1 };

  it('add_sticker lands in the frame containing its center', async () => {
    // center = (120 + 96, 130 + 96) = (216, 226) → inside 0..500 × 0..400
    const { result, added } = await runCreationEval(
      () => addSticker('board-1', { text: 'hi', x: 120, y: 130 }),
      { board: { 'frame-auto-1': FRAME } }
    );
    assert.equal(added[0].fields.parentId, 'frame-auto-1');
    assert.equal(result.parentId, 'frame-auto-1', 'the response echoes the effective parentId');
  });

  it('add_sticker stays top-level when its center is outside every frame', async () => {
    const { added } = await runCreationEval(
      () => addSticker('board-1', { text: 'hi', x: 700, y: 700 }),
      { board: { 'frame-auto-1': FRAME } }
    );
    assert.equal(added[0].fields.parentId, null);
  });

  it('explicit parentId beats the geometric pick', async () => {
    const { added } = await runCreationEval(
      () => addSticker('board-1', { text: 'hi', x: 120, y: 130, parentId: 'explicit-frame' }),
      { board: { 'frame-auto-1': FRAME } }
    );
    assert.equal(added[0].fields.parentId, 'explicit-frame');
  });

  it('add_shape center rule uses the shape size (240×48)', async () => {
    // shape at (10,1): center = (10+120, 1+24) = (130, 25) → inside 0..300 × 0..50
    const { added } = await runCreationEval(
      () => addShape('board-1', { text: 's', x: 10, y: 1 }),
      { board: { f: { type: 'frame', position: { x: 0, y: 0 }, width: 300, height: 50, zIndex: -1 } } }
    );
    assert.equal(added[0].fields.parentId, 'f');
  });

  it('add_stamp auto-parents by center (60×60)', async () => {
    const { added } = await runCreationEval(
      () => addStamp('board-1', { text: '🔥', x: 100, y: 100 }),
      { board: { 'frame-auto-1': FRAME } }
    );
    assert.equal(added[0].fields.parentId, 'frame-auto-1');
  });

  it('add_simple_text uses the nominal 192×192 box for the center', async () => {
    // center = (0 + 96, 0 + 96) → inside 0..100 × 0..100
    const { added } = await runCreationEval(
      () => addSimpleText('board-1', { text: 't', x: 0, y: 0 }),
      { board: { f: { type: 'frame', position: { x: 0, y: 0 }, width: 100, height: 100, zIndex: -1 } } }
    );
    assert.equal(added[0].fields.parentId, 'f');
  });

  it('add_simple_text stays top-level outside every frame', async () => {
    const { added } = await runCreationEval(
      () => addSimpleText('board-1', { text: 't', x: 500, y: 500 }),
      { board: { 'frame-auto-1': FRAME } }
    );
    assert.equal(added[0].fields.parentId, null);
  });
});

describe('add_arrow auto-parent: both-ends rule through the write path (fake session)', () => {
  function installGeomSession(geometry) {
    const calls = [];
    const session = {
      evaluate: async (expr) => {
        calls.push(expr);
        if (expr.includes('.getGeometry(')) return { ...geometry };
        return { ok: true };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      calls,
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }
  const writeParent = (calls) => {
    const write = calls.find((e) => e.includes('objs.add(fields, newId)'));
    const m = write && write.match(/parentId: (null|"(?:[^"\\]|\\.)*")/);
    return m ? JSON.parse(m[1]) : undefined;
  };

  it('both endpoints owned by the same frame → arrow gets that parentId', async () => {
    const { calls, restore } = installGeomSession({
      a: { x: 0, y: 0, width: 100, height: 100, parentId: 'frame-1', type: 'sticker' },
      b: { x: 300, y: 0, width: 100, height: 100, parentId: 'frame-1', type: 'shape' },
    });
    try {
      const r = await addArrow('board-1', { start: { objectId: 'a' }, end: { objectId: 'b' } });
      assert.equal(r.ok, true);
      assert.equal(writeParent(calls), 'frame-1');
    } finally {
      restore();
    }
  });

  it('cross-frame endpoints → arrow stays top-level', async () => {
    const { calls, restore } = installGeomSession({
      a: { x: 0, y: 0, width: 100, height: 100, parentId: 'frame-1', type: 'sticker' },
      b: { x: 300, y: 0, width: 100, height: 100, parentId: 'frame-2', type: 'shape' },
    });
    try {
      await addArrow('board-1', { start: { objectId: 'a' }, end: { objectId: 'b' } });
      assert.equal(writeParent(calls), null);
    } finally {
      restore();
    }
  });

  it('free points → arrow stays top-level', async () => {
    const { calls, restore } = installGeomSession({});
    try {
      await addArrow('board-1', { start: { x: 0, y: 0 }, end: { x: 100, y: 100 } });
      assert.equal(writeParent(calls), null);
    } finally {
      restore();
    }
  });

  it('explicit parentId wins over the both-ends rule', async () => {
    const { calls, restore } = installGeomSession({
      a: { x: 0, y: 0, width: 100, height: 100, parentId: 'frame-1', type: 'sticker' },
      b: { x: 300, y: 0, width: 100, height: 100, parentId: 'frame-1', type: 'shape' },
    });
    try {
      await addArrow('board-1', { start: { objectId: 'a' }, end: { objectId: 'b' }, parentId: 'explicit' });
      assert.equal(writeParent(calls), 'explicit');
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// add_objects geometric auto-parenting (creation eval executed against mocked
// window.ds — proves the in-batch ordering and both-ends rules end-to-end)
// ---------------------------------------------------------------------------

describe('add_objects geometric auto-parenting (mocked window.ds)', () => {
  async function runBatch(items, { board = {} } = {}) {
    const exprs = [];
    const entries = Object.entries(board).map(([id, state]) => ({ id, state }));
    const added = [];
    let n = 0;
    const mockWindow = {
      crypto: { randomUUID: () => `mock-uuid-${++n}` },
      ds: {
        backendService: {
          getCurrentState: () => entries.map((e) => ({ ...e })),
          add: (fields, _flag, id) => added.push({ id, fields }),
        },
      },
    };
    const session = {
      evaluate: async (expr) => {
        exprs.push(expr);
        // Execute the creation eval for real against the mocked window.ds —
        // addObjects iterates its `created` result, so the fake must answer
        // like the page would.
        if (expr.includes('objs.add(fields, id)')) {
          return new Function('window', 'return (' + expr + ')')(mockWindow);
        }
        if (expr.includes('yDocs.has(')) return true;
        return { ok: true };
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    let result;
    try {
      result = await addObjects('board-1', items);
    } finally {
      browserManager.getSession = real;
    }
    assert.ok(exprs.some((e) => e.includes('objs.add(fields, id)')), 'creation evaluate must be captured');
    return { result, added };
  }

  const frameItem = (x, y, label) => ({
    type: 'frame',
    x,
    y,
    width: 400,
    height: 400,
    extraFields: { labelText: label },
  });

  it('item created BEFORE the frame in the batch is not parented to it; later items are', async () => {
    const { result, added } = await runBatch([
      { type: 'sticker', x: 50, y: 50, text: 'before' },
      frameItem(0, 0, 'F'),
      { type: 'sticker', x: 50, y: 50, text: 'after' },
    ]);
    assert.equal(added.length, 3);
    assert.equal(added[0].fields.parentId, null, 'the frame did not exist yet for the first sticker');
    assert.equal(added[1].fields.type, 'frame');
    assert.equal(added[1].fields.parentId, null, 'frames themselves are never auto-parented');
    assert.equal(added[2].fields.parentId, added[1].id, 'a later sticker lands inside the batch frame');
    assert.equal(result.created[2].parentId, added[1].id, 'response echoes the effective parentId');
  });

  it('smallest in-batch frame candidate wins (nested batch frames)', async () => {
    const { added } = await runBatch([
      { type: 'frame', x: 0, y: 0, width: 1000, height: 1000, extraFields: { labelText: 'big' } },
      { type: 'frame', x: 100, y: 100, width: 200, height: 200, extraFields: { labelText: 'small' } },
      { type: 'sticker', x: 150, y: 150, text: 'x' }, // center (246,246) inside both
    ]);
    assert.equal(added[2].fields.parentId, added[1].id, 'smaller frame wins');
  });

  it('explicit parentId beats auto; arrows follow the both-ends rule in-batch', async () => {
    const { added } = await runBatch([
      frameItem(0, 0, 'F1'),
      frameItem(500, 0, 'F2'),
      { type: 'shape', x: 50, y: 50 },                                              // inside F1
      { type: 'shape', x: 550, y: 50 },                                             // inside F2
      { type: 'shape', x: 60, y: 60, parentId: 'explicit-frame' },                  // explicit wins
      { type: 'arrow', extraFields: { start: { ref: 2 }, end: { ref: 3 } } },       // cross-frame → null
      { type: 'arrow', extraFields: { start: { ref: 2 }, end: { ref: 2 } } },       // same item → F1
      { type: 'arrow', extraFields: { start: { x: 0, y: 0 }, end: { x: 10, y: 10 } } }, // free → null
      { type: 'arrow', extraFields: { start: { ref: 2 }, end: { ref: 4 } }, parentId: 'explicit' },
    ]);
    const [f1, , s1, s2, , aCross, aSame, aFree, aExplicit] = added;
    assert.equal(s1.fields.parentId, f1.id);
    assert.equal(s2.fields.parentId, added[1].id, 'second shape lands in F2');
    assert.equal(aCross.fields.parentId, null, 'cross-frame arrow stays top-level');
    assert.equal(aSame.fields.parentId, f1.id, 'both ends in F1 → parented');
    assert.equal(aFree.fields.parentId, null, 'free-point arrow stays top-level');
    assert.equal(aExplicit.fields.parentId, 'explicit', 'explicit arrow parentId wins');
  });

  it('external arrow endpoints use the board owner info (both ends same frame)', async () => {
    const { added } = await runBatch(
      [
        { type: 'sticker', x: 700, y: 700, text: 'loose' },
        { type: 'arrow', extraFields: { start: { objectId: 'ext-a' }, end: { objectId: 'ext-b' } } },
      ],
      {
        board: {
          'board-frame': { type: 'frame', position: { x: 0, y: 0 }, width: 200, height: 200, zIndex: -1 },
          'ext-a': { type: 'sticker', position: { x: 10, y: 10 }, width: 50, height: 50, parentId: 'board-frame' },
          'ext-b': { type: 'shape', position: { x: 100, y: 100 }, width: 50, height: 50, parentId: 'board-frame' },
        },
      }
    );
    assert.equal(added[0].fields.parentId, null, 'sticker center is outside the board frame');
    assert.equal(added[1].fields.parentId, 'board-frame', 'external owners in one frame → parented');
  });

  it('cross-frame EXTERNAL endpoints → arrow stays top-level', async () => {
    const { added } = await runBatch(
      [{ type: 'arrow', extraFields: { start: { objectId: 'ext-a' }, end: { objectId: 'ext-b' } } }],
      {
        board: {
          'ext-a': { type: 'sticker', position: { x: 10, y: 10 }, width: 50, height: 50, parentId: 'frame-x' },
          'ext-b': { type: 'shape', position: { x: 100, y: 100 }, width: 50, height: 50, parentId: 'frame-y' },
        },
      }
    );
    assert.equal(added[0].fields.parentId, null);
  });

  // 0.6.0 e2e regression: an in-batch arrow's auto-computed parentId (both
  // ends resolving into the same frame) was once echoed in the tool response
  // but dropped from the creation write (server-fresh parentId null). Pin
  // BOTH halves: the created fields must carry the computed parentId, and the
  // response echo must match exactly what was written.
  it('in-batch arrow: computed parentId lands in the created fields AND the echo matches the write', async () => {
    const { result, added } = await runBatch([
      frameItem(0, 0, 'F'),
      { type: 'shape', x: 50, y: 50 },                                          // inside F
      { type: 'shape', x: 60, y: 60 },                                          // inside F
      { type: 'arrow', extraFields: { start: { ref: 1 }, end: { ref: 2 } } },   // both ends in F → F
    ]);
    const [f, , , arrow] = added;
    assert.equal(added.length, 4);
    assert.equal(arrow.fields.type, 'arrow');
    assert.equal(arrow.fields.parentId, f.id, 'the creation write payload must carry the auto-computed parentId');

    const echoed = result.created.find((c) => c.id === arrow.id);
    assert.ok(echoed, 'the arrow must appear in the response');
    assert.equal(echoed.parentId, arrow.fields.parentId, 'response echo must match what was written');
    for (const a of added) {
      const e = result.created.find((c) => c.id === a.id);
      assert.equal(e.parentId, a.fields.parentId ?? null, `echo must match write for ${a.fields.type}`);
    }
  });
});

// ---------------------------------------------------------------------------
// moveObject geometric re-parenting (fake session)
// ---------------------------------------------------------------------------

describe('moveObject geometric re-parenting (fake session)', () => {
  // Like installMoveSession, but the read phase also answers parentId /
  // width / height / frames, and the write phase applies parentId patches
  // and mirrors the page-side `reparented` response field.
  function installReparentSession(objects) {
    const calls = [];
    const session = {
      evaluate: async (expr) => {
        calls.push(expr);
        if (expr.includes('objs.list()')) {
          const targetId = JSON.parse(expr.match(/const targetId = ("(?:[^"\\]|\\.)*");/)[1]);
          const entries = Object.entries(objects).map(([id, state]) => ({ id, state }));
          const self = entries.find((e) => e.id === targetId);
          const children =
            self && self.state.type === 'frame'
              ? entries.filter((e) => e.id !== targetId && e.state.parentId === targetId)
              : [];
          const frames = entries
            .filter((e) => e.id !== targetId && e.state.type === 'frame')
            .map((e) => ({
              id: e.id,
              x: e.state.position.x,
              y: e.state.position.y,
              width: e.state.width,
              height: e.state.height,
              zIndex: e.state.zIndex ?? 0,
            }));
          return {
            ok: true,
            type: self ? self.state.type || null : null,
            position: self ? self.state.position || null : null,
            parentId: self && self.state.parentId != null ? self.state.parentId : null,
            width: self && Number.isFinite(self.state.width) ? self.state.width : null,
            height: self && Number.isFinite(self.state.height) ? self.state.height : null,
            children: children.map((e) => ({ id: e.id, position: e.state.position || null })),
            frames,
          };
        }
        const m = expr.match(/const updates = (\[.*?\]);/s);
        const updates = m ? JSON.parse(m[1]) : [];
        for (const u of updates) {
          objects[u.id] = { ...(objects[u.id] || {}), position: u.position };
          if (Object.prototype.hasOwnProperty.call(u, 'parentId')) objects[u.id].parentId = u.parentId;
        }
        const rp = expr.match(/const rp = (.*?);/);
        const response = { ok: true, movedChildren: updates.length - 1 };
        if (rp && rp[1] !== 'null') response.reparented = JSON.parse(rp[1]);
        return response;
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      calls,
      objects,
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  const F1 = { type: 'frame', position: { x: 0, y: 0 }, width: 400, height: 400, zIndex: -1 };
  const F2 = { type: 'frame', position: { x: 500, y: 0 }, width: 400, height: 400, zIndex: -2 };

  // T27
  it('moving into a frame attaches it (reparented null → frame)', async () => {
    const objects = {
      f1: { ...F1 },
      s: { type: 'sticker', position: { x: 900, y: 900 }, width: 100, height: 100 },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 's', { x: 50, y: 50 }); // center (100,100) inside f1
      assert.equal(result.ok, true);
      assert.deepEqual(result.reparented, { from: null, to: 'f1' });
      assert.equal(objs.s.parentId, 'f1', 'parentId patched in the same transact');
      assert.deepEqual(objs.s.position, { x: 50, y: 50 });
    } finally {
      restore();
    }
  });

  it('moving out of the parent frame detaches (reparented frame → null)', async () => {
    const objects = {
      f1: { ...F1 },
      s: { type: 'sticker', parentId: 'f1', position: { x: 10, y: 10 }, width: 100, height: 100 },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 's', { x: 1000, y: 1000 }); // center (1050,1050) outside
      assert.deepEqual(result.reparented, { from: 'f1', to: null });
      assert.equal(objs.s.parentId, null, 'parentId nulled in the same transact');
    } finally {
      restore();
    }
  });

  it('moving from one frame into another re-attaches', async () => {
    const objects = {
      f1: { ...F1 },
      f2: { ...F2 },
      s: { type: 'sticker', parentId: 'f1', position: { x: 10, y: 10 }, width: 100, height: 100 },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 's', { x: 600, y: 50 }); // center (650,100) inside f2
      assert.deepEqual(result.reparented, { from: 'f1', to: 'f2' });
      assert.equal(objs.s.parentId, 'f2');
    } finally {
      restore();
    }
  });

  it('moving within the current parent is a no-op (no reparented key)', async () => {
    const objects = {
      f1: { ...F1 },
      s: { type: 'sticker', parentId: 'f1', position: { x: 10, y: 10 }, width: 100, height: 100 },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 's', { x: 100, y: 100 }); // center still inside f1
      assert.equal('reparented' in result, false, 'no reparenting → no reparented field');
      assert.equal(objs.s.parentId, 'f1', 'parentId unchanged');
    } finally {
      restore();
    }
  });

  it('moving a frame shifts children but never re-parents them', async () => {
    const objects = {
      f1: { ...F1 },
      child: { type: 'sticker', parentId: 'f1', position: { x: 10, y: 10 }, width: 100, height: 100 },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 'f1', { x: 100, y: 100 });
      assert.equal(result.ok, true);
      assert.equal('reparented' in result, false, 'frames skip re-parenting entirely');
      assert.equal(objs.child.parentId, 'f1', 'children keep their parent');
      assert.deepEqual(objs.child.position, { x: 110, y: 110 }, 'children shift by the same delta');
    } finally {
      restore();
    }
  });

  it('arrows are never re-parented by a move (even out of their parent)', async () => {
    const objects = {
      f1: { ...F1 },
      a: { type: 'arrow', parentId: 'f1', position: { x: 0, y: 0 } },
    };
    const { objects: objs, restore } = installReparentSession(objects);
    try {
      const result = await moveObject('board-1', 'a', { x: 2000, y: 2000 }); // far outside f1
      assert.equal(result.ok, true);
      assert.equal('reparented' in result, false, 'arrows skip re-parent logic entirely');
      assert.equal(objs.a.parentId, 'f1', 'arrow keeps its parent even when moved far away');
      assert.deepEqual(objs.a.position, { x: 2000, y: 2000 });
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// getBoardContent: raw-Y overlay over the model-state dump (fake session)
// ---------------------------------------------------------------------------
//
// ROOT CAUSE (v0.6.0): getBoardContent used to return yDoc.toJSON() as-is.
// On live pages that dump reflects the APP'S MODEL state, which does not
// ingest parentId-style fields written by MCP's add/patch paths (raw Y and
// the server both carry the correct value — proven by reload reads). The
// read now overlays a single-pass schema-aware raw-Y dump onto the model
// dump: raw wins per field, everything else passes through unchanged.

describe('getBoardContent raw-Y overlay (fake session)', () => {
  const OID = 'aaaaaaa1-0000-4000-8000-000000000001';

  /** Fake board session: answers the auth fetch and the content dump eval. */
  function installContentSession(dump) {
    const calls = [];
    const session = {
      evaluate: async (expr) => {
        calls.push(expr);
        if (expr.includes('social-auth-store')) {
          return { __status: 200, __body: { id: 'me', name: 'Tester' } };
        }
        if (expr.includes('collectRawObjects')) return dump;
        return {};
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      calls,
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  // Model state: parentId-style fields are NOT ingested on live pages, so the
  // toJSON base lacks `parentId` while raw Y (and the server) carry it.
  const modelBase = () => ({
    documents: { 'doc-1': 'hello' },
    objects: { [OID]: { type: 'sticker', position: { x: 1, y: 2 }, documentId: 'doc-1' } },
    'task-card-statusesStore': { 't-1': { done: false } },
    'delete-events-metaStore': { seq: 7 },
  });

  it('old schema (objectsMap): parentId missing in model toJSON is restored from raw Y', async () => {
    const { restore } = installContentSession({
      base: modelBase(),
      schema: 'objectsMap',
      objects: {
        [OID]: { type: 'sticker', position: { x: 1, y: 2 }, documentId: 'doc-1', parentId: 'frame-1' },
      },
    });
    try {
      const { content } = await getBoardContent('raw-old-schema-board');
      assert.equal(content.objects[OID].parentId, 'frame-1', 'raw parentId must win');
      assert.equal(content.objects[OID].type, 'sticker', 'raw fields ride along');
      // Non-object stores pass through EXACTLY as before (the 0.13.0 default
      // strips delete-events-metaStore — see the token-economy suites below).
      assert.deepEqual(content.documents, { 'doc-1': 'hello' });
      assert.deepEqual(content['task-card-statusesStore'], { 't-1': { done: false } });
      assert.equal(content['delete-events-metaStore'], undefined);
    } finally {
      restore();
    }
  });

  it('new schema (yKeyValues): {key,val} kv entries fold and parentId wins over model state', async () => {
    const { restore } = installContentSession({
      base: modelBase(),
      schema: 'yKeyValues',
      objects: {
        // The raw entry renders as an array of {key,val} pairs (dumpRawY shape).
        [OID]: [
          { key: 'type', val: 'sticker' },
          { key: 'documentId', val: 'doc-1' },
          { key: 'parentId', val: 'frame-2' },
        ],
      },
    });
    try {
      const { content } = await getBoardContent('raw-kv-schema-board');
      assert.equal(content.objects[OID].parentId, 'frame-2', 'folded kv parentId must win');
      assert.equal(content.objects[OID].type, 'sticker');
      assert.deepEqual(content.documents, { 'doc-1': 'hello' });
      assert.deepEqual(content['task-card-statusesStore'], { 't-1': { done: false } });
    } finally {
      restore();
    }
  });

  it('merges raw over base field-by-field (raw wins, base-only fields survive)', () => {
    const merged = mergeRawObjects(
      { objects: { o1: { type: 'sticker', stale: true } }, documents: {} },
      { o1: { type: 'sticker', parentId: 'p1' } }
    );
    assert.equal(merged.objects.o1.parentId, 'p1');
    assert.equal(merged.objects.o1.stale, true, 'base-only fields survive the overlay');
  });

  it('degrades to the model dump when raw objects are unavailable (no regression)', async () => {
    const base = modelBase();
    const { restore } = installContentSession({ base, schema: 'unknown', objects: {} });
    try {
      const { content } = await getBoardContent('raw-empty-board', { includeDeleteEvents: true });
      assert.deepEqual(content, base);
    } finally {
      restore();
    }
  });

  it('caches the corrected content (second read hits the cache, no extra evaluates)', async () => {
    const { calls, restore } = installContentSession({
      base: modelBase(),
      schema: 'objectsMap',
      objects: { [OID]: { type: 'sticker', parentId: 'frame-9' } },
    });
    try {
      const first = await getBoardContent('raw-cache-board');
      const readsAfterFirst = calls.length;
      const second = await getBoardContent('raw-cache-board');
      assert.equal(calls.length, readsAfterFirst, 'second read must not evaluate again');
      assert.deepEqual(second, first);
      assert.equal(
        second.content.objects[OID].parentId,
        'frame-9',
        'cached content keeps the raw-corrected parentId'
      );
    } finally {
      restore();
    }
  });

  it('foldKvEntry: last kv pair wins; plain field objects pass through; null → null', () => {
    assert.deepEqual(
      foldKvEntry([{ key: 'a', val: 1 }, { key: 'b', val: 2 }, { key: 'a', val: 3 }]),
      { a: 3, b: 2 }
    );
    assert.deepEqual(foldKvEntry({ a: 1 }), { a: 1 });
    assert.equal(foldKvEntry(null), null);
  });
});

// FAITHFUL MOCKS for collectRawObjects (v0.6.0 read-path fix): on live boards
// each object entry is a CUSTOM Y type whose toJSON() is OVERRIDDEN by the app
// to render the MODEL state — which LACKS fields written outside the model
// (e.g. MCP-written parentId) — while the standard Y accessors (keys()/get()
// on Y.Map, length/get(i) on Y.Array) are NOT overridden and expose the raw
// storage. The mocks below reproduce exactly that split so the tests prove
// per-key raw access rather than toJSON passthrough.

/** Minimal Y.Map mock: raw accessors + default toJSON rendering all storage. */
class MockYMap {
  constructor(storage) {
    this._storage = new Map(Object.entries(storage));
  }
  keys() {
    return this._storage.keys();
  }
  get(k) {
    return this._storage.get(k);
  }
  toJSON() {
    return Object.fromEntries(this._storage);
  }
}

/** rf-like old-schema entry: the app-model toJSON override OMITS parentId. */
class RfLikeEntry extends MockYMap {
  toJSON() {
    const model = super.toJSON();
    delete model.parentId; // simulate the app-model override
    return model;
  }
}

/** Y.Array-of-{key,val} mock (new schema): the model override OMITS parentId. */
class MockKvEntry {
  constructor(pairs) {
    this._pairs = pairs;
  }
  get length() {
    return this._pairs.length;
  }
  get(i) {
    return this._pairs[i];
  }
  toJSON() {
    return this._pairs.filter((p) => p.key !== 'parentId');
  }
}

describe('collectRawObjects reads RAW Y accessors, not the model-overridden toJSON', () => {
  const OID = 'aaaaaaa1-0000-4000-8000-000000000001';

  /** Run collectRawObjects against a fake in-page `window.ds`. */
  function withWindow(ds, fn) {
    const had = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const prev = globalThis.window;
    globalThis.window = { ds };
    try {
      return fn();
    } finally {
      if (had) globalThis.window = prev;
      else delete globalThis.window;
    }
  }

  const oldSchemaDs = (entry) => ({
    backendService: {
      yThrottleBackend: {
        backend: { objectsMap: { keys: () => [OID], get: () => entry } },
      },
    },
  });

  it('old schema: per-key keys()/get() restore parentId even though toJSON omits it', () => {
    const entry = new RfLikeEntry({ type: 'sticker', documentId: 'doc-1', parentId: 'frame-1' });
    assert.equal(entry.toJSON().parentId, undefined, 'mock override hides parentId from toJSON');
    const { schema, objects } = withWindow(oldSchemaDs(entry), () =>
      collectRawObjects({ objects: {} })
    );
    assert.equal(schema, 'objectsMap');
    assert.equal(objects[OID].parentId, 'frame-1', 'parentId must come from raw get(), not toJSON()');
    assert.equal(objects[OID].type, 'sticker');
    assert.equal(objects[OID].documentId, 'doc-1');
  });

  it('old schema: per-key guard skips a throwing get(); sibling keys still read', () => {
    class PartiallyBrokenEntry extends MockYMap {
      get(k) {
        if (k === 'broken') throw new Error('boom');
        return super.get(k);
      }
    }
    const entry = new PartiallyBrokenEntry({ type: 'sticker', broken: 'x', parentId: 'frame-2' });
    const { objects } = withWindow(oldSchemaDs(entry), () => collectRawObjects({ objects: {} }));
    assert.equal(objects[OID].parentId, 'frame-2');
    assert.equal(objects[OID].type, 'sticker');
    assert.equal('broken' in objects[OID], false, 'unreadable key is skipped');
  });

  it('old schema: plain-object entry (no Y accessors) keeps the JSON-path fallback', () => {
    const { objects } = withWindow(
      oldSchemaDs({ type: 'sticker', parentId: 'frame-3' }),
      () => collectRawObjects({ objects: {} })
    );
    assert.deepEqual(objects[OID], { type: 'sticker', parentId: 'frame-3' });
  });

  it('new schema: raw length/get(i) pairs fold last-wins even though toJSON omits parentId', () => {
    const entry = new MockKvEntry([
      { key: 'type', val: 'sticker' },
      { key: 'parentId', val: 'frame-1' },
      { key: 'parentId', val: 'frame-2' }, // the KV facade pushes a fresh pair on rewrite
    ]);
    assert.equal(
      entry.toJSON().some((p) => p.key === 'parentId'),
      false,
      'mock override hides parentId from toJSON'
    );
    const ds = {
      backendService: { yKeyValues: { keys: () => [OID], get: () => entry } },
    };
    const { schema, objects } = withWindow(ds, () => collectRawObjects({ objects: {} }));
    assert.equal(schema, 'yKeyValues');
    assert.equal(objects[OID].parentId, 'frame-2', 'last raw pair wins (fold last-wins)');
    assert.equal(objects[OID].type, 'sticker');
  });
});

// ---------------------------------------------------------------------------
// measure text helpers
// ---------------------------------------------------------------------------

describe('measure text helpers', () => {
  it('normalizeFontFamily lowercases and strips all non-alphanumerics', () => {
    assert.equal(normalizeFontFamily('Inter'), 'inter');
    assert.equal(normalizeFontFamily('Font Awesome 5'), 'fontawesome5');
    assert.equal(normalizeFontFamily('"Inter Var"'), 'intervar');
  });

  it('buildFontSpec defaults to normal 400', () => {
    assert.equal(buildFontSpec({ fontSize: 16, fontFamily: 'Inter' }), 'normal 400 16px "Inter"');
  });

  it('buildFontSpec applies bold/italic and size', () => {
    assert.equal(
      buildFontSpec({ fontSize: 24, fontFamily: 'Inter', bold: true, italic: true }),
      'italic 700 24px "Inter"'
    );
  });
});

// ---------------------------------------------------------------------------
// runs helpers
// ---------------------------------------------------------------------------

describe('runs helpers', () => {
  describe('validateRuns', () => {
    it('accepts a valid runs array', () => {
      const runs = [
        { text: 'a' },
        { text: 'b', color: '#ff0000', bold: true, italic: false, underline: false, strikethrough: false },
      ];
      assert.deepEqual(validateRuns(runs), runs);
    });

    it('rejects empty run text', () => {
      assert.throws(() => validateRuns([{ text: '' }]), /non-empty/);
    });

    it('rejects missing run text', () => {
      assert.throws(() => validateRuns([{ color: '#ff0000' }]), /non-empty/);
    });

    it('rejects bad colors (red / #fff / missing #)', () => {
      assert.throws(() => validateRuns([{ text: 'a', color: 'red' }]), /#RRGGBB/);
      assert.throws(() => validateRuns([{ text: 'a', color: '#fff' }]), /#RRGGBB/);
      assert.throws(() => validateRuns([{ text: 'a', color: 'ff0000' }]), /#RRGGBB/);
    });

    it('rejects more than 50 runs', () => {
      const runs = Array.from({ length: 51 }, () => ({ text: 'a' }));
      assert.throws(() => validateRuns(runs), /1 and 50/);
    });

    it('rejects non-array runs', () => {
      assert.throws(() => validateRuns('nope'), /array/);
      assert.throws(() => validateRuns({ text: 'a' }), /array/);
      assert.throws(() => validateRuns(null), /array/);
    });

    it('rejects total text over 2000 chars', () => {
      assert.throws(() => validateRuns([{ text: 'a'.repeat(2001) }]), /2000/);
    });

    it('rejects non-boolean marks', () => {
      assert.throws(() => validateRuns([{ text: 'a', bold: 'yes' }]), /bold/);
      assert.throws(() => validateRuns([{ text: 'a', italic: 1 }]), /italic/);
    });
  });

  describe('runsToSlateNodes', () => {
    it('maps golden runs to Slate leaves (color → integer 0xRRGGBB)', () => {
      assert.deepEqual(runsToSlateNodes([{ text: 'a', bold: true }, { text: 'b', color: '#ff0000' }]), [
        { text: 'a', bold: true },
        { text: 'b', color: 16711680 },
      ]);
    });

    it('maps all four marks as boolean true', () => {
      assert.deepEqual(
        runsToSlateNodes([{ text: 'x', bold: true, italic: true, underline: true, strikethrough: true }]),
        [{ text: 'x', bold: true, italic: true, underline: true, strikethrough: true }]
      );
    });

    it('omits the color key when no color is set', () => {
      const node = runsToSlateNodes([{ text: 'plain' }])[0];
      assert.ok(!('color' in node));
      assert.deepEqual(node, { text: 'plain' });
    });

    it('keeps 1:1 run→node mapping (no adjacent merging)', () => {
      const nodes = runsToSlateNodes([{ text: 'a', bold: true }, { text: 'b', bold: true }]);
      assert.equal(nodes.length, 2);
      assert.deepEqual(nodes, [{ text: 'a', bold: true }, { text: 'b', bold: true }]);
    });
  });
});

// ---------------------------------------------------------------------------
// screenshot helpers: clampZoom / computeCameraFit / decodeBitmapDims
// ---------------------------------------------------------------------------

describe('screenshot helpers', () => {
  describe('clampZoom', () => {
    it('keeps values inside [0.01, 10] unchanged', () => {
      assert.equal(clampZoom(1), 1);
      assert.equal(clampZoom(0.01), 0.01);
      assert.equal(clampZoom(10), 10);
      assert.equal(clampZoom(7.258), 7.258);
    });

    it('clamps below 0.01 and above 10', () => {
      assert.equal(clampZoom(0.0001), 0.01);
      assert.equal(clampZoom(1129), 10);
    });

    it('falls back to 1 on non-finite input', () => {
      assert.equal(clampZoom(NaN), 1);
      assert.equal(clampZoom(Infinity), 1);
      assert.equal(clampZoom('nope'), 1);
    });
  });

  describe('computeCameraFit', () => {
    it('golden: bbox 0,0,100,100 in 1400x900 → height-limited zoom 900/124, center 50,50', () => {
      const fit = computeCameraFit(
        { x1: 0, y1: 0, x2: 100, y2: 100 },
        { width: 1400, height: 900 }
      );
      // w = h = 100 * (1 + 2*0.12) = 124; zoom = min(1400/124, 900/124) = 900/124
      assert.equal(fit.w, 124);
      assert.equal(fit.h, 124);
      assert.ok(
        Math.abs(fit.zoom - 900 / 124) <= 1e-12,
        `zoom: expected ~${900 / 124}, got ${fit.zoom}`
      );
      assert.equal(fit.zoom, 7.258064516129032);
      assert.deepEqual(fit.center, { x: 50, y: 50 });
    });

    it('wide bbox is width-limited', () => {
      const fit = computeCameraFit(
        { x1: 0, y1: 0, x2: 1000, y2: 100 },
        { width: 1400, height: 900 }
      );
      // w = 1240, h = 124 → min(1400/1240 ≈ 1.129, 900/124 ≈ 7.258)
      assert.ok(Math.abs(fit.zoom - 1400 / 1240) <= 1e-12, `got ${fit.zoom}`);
      assert.deepEqual(fit.center, { x: 500, y: 50 });
    });

    it('tall bbox is height-limited', () => {
      const fit = computeCameraFit(
        { x1: 0, y1: 0, x2: 100, y2: 1000 },
        { width: 1400, height: 900 }
      );
      // h = 1240 → min(1400/124 ≈ 11.29, 900/1240 ≈ 0.726)
      assert.ok(Math.abs(fit.zoom - 900 / 1240) <= 1e-12, `got ${fit.zoom}`);
      assert.deepEqual(fit.center, { x: 50, y: 500 });
    });

    it('clamps zoom at 10 for tiny bboxes and at 0.01 for huge ones', () => {
      const tiny = computeCameraFit(
        { x1: 0, y1: 0, x2: 1, y2: 1 },
        { width: 1400, height: 900 }
      );
      assert.equal(tiny.zoom, 10); // raw 1400/1.24 ≈ 1129

      const huge = computeCameraFit(
        { x1: 0, y1: 0, x2: 200000, y2: 200000 },
        { width: 1400, height: 900 }
      );
      assert.equal(huge.zoom, 0.01); // raw 1400/248000 ≈ 0.0056
    });

    it('respects a custom pad', () => {
      const fit = computeCameraFit(
        { x1: 0, y1: 0, x2: 100, y2: 100 },
        { width: 1400, height: 900 },
        0
      );
      // pad=0 → w = h = 100 → zoom = min(14, 9) = 9
      assert.equal(fit.zoom, 9);
    });
  });

  describe('decodeBitmapDims', () => {
    const makePng = (width, height) => {
      const buf = Buffer.alloc(24);
      buf[0] = 0x89;
      buf.write('PNG', 1, 'ascii'); // signature bytes 1..3
      buf.writeUInt32BE(13, 8); // IHDR data length
      buf.write('IHDR', 12, 'ascii');
      buf.writeUInt32BE(width, 16);
      buf.writeUInt32BE(height, 20);
      return buf;
    };

    it('reads PNG width/height from IHDR (big-endian uint32 at 16/20)', () => {
      const dims = decodeBitmapDims(makePng(2800, 1800));
      assert.deepEqual(dims, { width: 2800, height: 1800 });
    });

    it('reads JPEG dims from a synthetic SOF0 marker (height @ +5, width @ +7)', () => {
      // SOI + SOF0: FF D8 | FF C0 | len(2) | precision(1) | height(2) | width(2)
      const buf = Buffer.from([
        0xff, 0xd8,
        0xff, 0xc0,
        0x00, 0x11,
        0x08,
        0x00, 0x78, // height 120
        0x01, 0xe0, // width 480
        0x00, 0x00,
      ]);
      assert.deepEqual(decodeBitmapDims(buf), { width: 480, height: 120 });
    });

    it('reads JPEG dims from a progressive SOF9 marker', () => {
      const buf = Buffer.from([
        0xff, 0xd8,
        0xff, 0xc9,
        0x00, 0x11,
        0x08,
        0x01, 0x2c, // height 300
        0x02, 0x58, // width 600
        0x00, 0x00,
      ]);
      assert.deepEqual(decodeBitmapDims(buf), { width: 600, height: 300 });
    });

    it('returns null for garbage / empty / truncated buffers', () => {
      assert.equal(decodeBitmapDims(Buffer.from('garbage that is definitely long enough!!')), null);
      assert.equal(decodeBitmapDims(Buffer.alloc(0)), null);
      assert.equal(decodeBitmapDims(Buffer.alloc(10)), null);
      assert.equal(decodeBitmapDims(null), null);
    });
  });
});

// ---------------------------------------------------------------------------
// nativeUpdateOrPatch: native-first svc.update with the direct-Y guarantee
// ---------------------------------------------------------------------------

describe('nativeUpdateOrPatch: native-first with direct-Y guarantee (fake session)', () => {
  // Scripted fake session: its window.ds is fully controlled per case.
  //   alive=true  → ds.getState('st1') returns a live object and
  //                 objectsService.update is available (it writes into the kv
  //                 storage only when svcWrites=true, simulating convergence).
  //   alive=false → plain legacy board (no store, no getState).
  function makeNativeSession({ alive = true, svcWrites = true } = {}) {
    const svcUpdates = [];
    const transacts = [];
    const pairs = [];
    const kvEntry = {
      get length() {
        return pairs.length;
      },
      get(i) {
        return pairs[i];
      },
      set(k, v) {
        pairs.push({ key: k, val: v });
      },
    };
    const ds = {
      backendService: { yKeyValues: { get: (id) => (id === 'st1' ? kvEntry : null) } },
      yPersistence: {
        yDoc: {
          transact(fn, origin) {
            transacts.push({ origin });
            fn();
          },
        },
      },
    };
    if (alive) {
      ds.getState = (id) => (id === 'st1' ? { type: 'sticker' } : null);
      ds.store = {
        objectBuilder: {
          getApp: () => ({
            objectsService: {
              update: (id, patch) => {
                svcUpdates.push({ id, patch });
                if (svcWrites) {
                  for (const k of Object.keys(patch)) pairs.push({ key: k, val: patch[k] });
                }
              },
            },
          }),
        },
      };
    }
    const session = {
      evaluate: async (expr) => {
        if (expr.includes('nativeUpdateOrPatchInPage')) {
          globalThis.window = { ds };
          try {
            return await (0, eval)(expr);
          } finally {
            delete globalThis.window;
          }
        }
        return undefined; // flushNow probes; awaitSynced polls → treated as synced
      },
      release: async () => {},
    };
    return { session, svcUpdates, transacts, pairs };
  }

  it('(a) alive + svc.update converges → native:true, converged, zero transacts', async () => {
    const fake = makeNativeSession({ alive: true, svcWrites: true });
    const r = await nativeUpdateOrPatch(
      fake.session,
      [{ id: 'st1', patch: { width: 300 } }],
      { convergeTimeoutMs: 300 }
    );
    assert.equal(r.native, true);
    assert.equal(r.converged, true);
    assert.equal(r.missingId, null);
    assert.equal(fake.svcUpdates.length, 1);
    assert.deepEqual(fake.svcUpdates[0].patch, { width: 300 });
    assert.equal(fake.transacts.length, 0, 'no direct-Y transact when the native path converges');
  });

  it('(b) alive but never converges → direct-Y fallback transact applies, native:false', async () => {
    const fake = makeNativeSession({ alive: true, svcWrites: false });
    const r = await nativeUpdateOrPatch(
      fake.session,
      [{ id: 'st1', patch: { width: 300 } }],
      { convergeTimeoutMs: 150 }
    );
    assert.equal(r.native, false, 'a non-converged native attempt must not report native');
    assert.equal(r.converged, true, 'the direct-Y fallback guarantees convergence');
    assert.equal(fake.svcUpdates.length, 1, 'svc.update was attempted');
    assert.equal(fake.transacts.length, 1, 'exactly one fallback transact');
    assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');
    const widthPair = [...fake.pairs].reverse().find((p) => p.key === 'width');
    assert.equal(widthPair.val, 300, 'fallback wrote the width into raw storage');
  });

  it('(c) not alive (legacy object) → straight to direct-Y, svc never called', async () => {
    const fake = makeNativeSession({ alive: false });
    const r = await nativeUpdateOrPatch(
      fake.session,
      [{ id: 'st1', patch: { height: 120 } }],
      { convergeTimeoutMs: 150 }
    );
    assert.equal(r.native, false);
    assert.equal(r.converged, true);
    assert.equal(fake.svcUpdates.length, 0, 'objectsService.update must not run for dead objects');
    assert.equal(fake.transacts.length, 1);
    assert.equal(fake.transacts[0].origin, 'WITHOUT_HISTORY');
    const heightPair = [...fake.pairs].reverse().find((p) => p.key === 'height');
    assert.equal(heightPair.val, 120);
  });

  it('(d) parentId in a patch routes callers to the full direct-Y path (guard)', () => {
    assert.equal(patchNeedsDirectY({ parentId: 'frame-1' }), true);
    assert.equal(patchNeedsDirectY({ parentId: null }), true, 'explicit null parentId is still a re-parent');
    assert.equal(patchNeedsDirectY({ width: 10, height: 20 }), false);
    assert.equal(patchNeedsDirectY({ position: { x: 1, y: 2 } }), false);
    assert.equal(patchNeedsDirectY({}), false);
    assert.equal(patchNeedsDirectY(null), false);
  });

  it('throws on empty/non-array updates before any evaluate', async () => {
    const fake = makeNativeSession({});
    await assert.rejects(() => nativeUpdateOrPatch(fake.session, []), /non-empty array/);
    await assert.rejects(() => nativeUpdateOrPatch(fake.session, 'nope'), /non-empty array/);
  });
});

// ---------------------------------------------------------------------------
// Page pool bookkeeping (Phase 5.2) — fake pages, no browser.
// ---------------------------------------------------------------------------

const poolSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeFakePage() {
  const closeListeners = [];
  return {
    closed: false,
    closeCalls: 0,
    on(ev, fn) {
      if (ev === 'close') closeListeners.push(fn);
    },
    async close() {
      this.closeCalls++;
      this.closed = true;
      for (const fn of closeListeners) fn();
    },
  };
}

function makePoolEntryForTest(key, lastUsed, { busy = 0, page } = {}) {
  return {
    page: page || makeFakePage(),
    key,
    url: 'u:' + key,
    busy,
    lastUsed,
    ttlTimer: null,
    pageErrors: [],
  };
}

describe('poolKeyFor', () => {
  it('boards get board:<id> keys; non-board requests share the default slot', () => {
    assert.equal(poolKeyFor({ boardId: 'b1' }), 'board:b1');
    assert.equal(poolKeyFor({}), 'default');
    assert.equal(poolKeyFor(), 'default');
    assert.equal(poolKeyFor({ boardId: undefined }), 'default');
  });
});

describe('evictIfNeeded (LRU, board slots only)', () => {
  it('evicts the least-recently-used idle entry when board slots exceed the cap', () => {
    const pool = new Map();
    const a = makePoolEntryForTest('board:a', 1);
    const b = makePoolEntryForTest('board:b', 2);
    const c = makePoolEntryForTest('board:c', 3); // the insert under test
    pool.set(a.key, a);
    pool.set(b.key, b);
    a.lastUsed = 10; // touch a → b is now the LRU
    pool.set(c.key, c); // insert c → 3 board slots > cap 2 (insert-then-evict)

    const closed = [];
    const victim = evictIfNeeded(pool, 2, (e) => {
      closed.push(e);
      return e.page.close();
    });

    assert.equal(victim, b);
    assert.equal(pool.has('board:b'), false);
    assert.deepEqual(closed, [b]);
    assert.equal(b.page.closeCalls, 1);
    assert.equal(pool.get('board:a'), a);
    assert.equal(pool.get('board:c'), c);
  });

  it('skips busy entries: the oldest idle one is evicted, the busy one survives', () => {
    const pool = new Map();
    const old = makePoolEntryForTest('board:old', 1);
    const busy = makePoolEntryForTest('board:busy', 2, { busy: 1 });
    const recent = makePoolEntryForTest('board:recent', 3);
    pool.set(old.key, old);
    pool.set(busy.key, busy);
    pool.set(recent.key, recent);

    const victim = evictIfNeeded(pool, 2, () => {});

    assert.equal(victim, old);
    assert.equal(pool.has('board:busy'), true, 'busy entry survives');
    assert.equal(pool.has('board:recent'), true);
  });

  it('allows temporary overflow when every board slot is busy', () => {
    const pool = new Map();
    for (const k of ['board:x', 'board:y', 'board:z']) {
      const e = makePoolEntryForTest(k, 1, { busy: 1 });
      pool.set(k, e);
    }
    const victim = evictIfNeeded(pool, 2, () => {});
    assert.equal(victim, null);
    assert.equal(pool.size, 3, 'overflow kept until a slot frees up');
  });

  it('never counts the default slot toward the cap', () => {
    const pool = new Map();
    const def = makePoolEntryForTest('default', 0);
    const a = makePoolEntryForTest('board:a', 1);
    const b = makePoolEntryForTest('board:b', 2);
    pool.set('default', def);
    pool.set('board:a', a);
    pool.set('board:b', b);

    const victim = evictIfNeeded(pool, 1, () => {});

    assert.equal(victim, a, 'oldest board slot evicted; default untouched');
    assert.equal(pool.has('default'), true);
  });
});

describe('armTtl / clearTtl', () => {
  it('closes and removes an idle entry when the TTL fires', async () => {
    const pool = new Map();
    const e = makePoolEntryForTest('board:a', 1);
    pool.set(e.key, e);
    const closed = [];

    armTtl(pool, e, 20, (x) => {
      closed.push(x);
      return x.page.close();
    });
    assert.equal(pool.has('board:a'), true, 'entry stays pooled while the timer is pending');

    await poolSleep(80);
    assert.deepEqual(closed, [e]);
    assert.equal(pool.has('board:a'), false);
    assert.equal(e.page.closeCalls, 1);
    assert.equal(e.ttlTimer, null);
  });

  it('leaves a busy entry alone when the TTL fires', async () => {
    const pool = new Map();
    const e = makePoolEntryForTest('board:a', 1, { busy: 1 });
    pool.set(e.key, e);
    let closed = 0;

    armTtl(pool, e, 20, () => closed++);
    await poolSleep(60);

    assert.equal(closed, 0);
    assert.equal(pool.has('board:a'), true, 'busy entry not evicted by TTL');
    assert.equal(e.ttlTimer, null, 'timer consumed itself; release re-arms');
  });

  it('clearTtl cancels the pending close (re-acquire clears the timer)', async () => {
    const pool = new Map();
    const e = makePoolEntryForTest('board:a', 1);
    pool.set(e.key, e);
    let closed = 0;

    armTtl(pool, e, 20, () => closed++);
    clearTtl(e);
    await poolSleep(60);

    assert.equal(closed, 0);
    assert.equal(pool.has('board:a'), true);
    assert.equal(e.page.closeCalls, 0);
  });

  it('re-arming replaces the previous timer (single close)', async () => {
    const pool = new Map();
    const e = makePoolEntryForTest('board:a', 1);
    pool.set(e.key, e);
    const closed = [];

    armTtl(pool, e, 25, (x) => closed.push(x));
    armTtl(pool, e, 25, (x) => closed.push(x));
    await poolSleep(90);

    assert.deepEqual(closed, [e], 'exactly one close despite two arms');
  });
});

describe('clearPool', () => {
  it('clears timers and entries without closing pages (the context owns them)', () => {
    const pool = new Map();
    const a = makePoolEntryForTest('board:a', 1);
    const b = makePoolEntryForTest('board:b', 2);
    pool.set(a.key, a);
    pool.set(b.key, b);
    armTtl(pool, a, 20, () => {});
    armTtl(pool, b, 20, () => {});

    clearPool(pool);

    assert.equal(pool.size, 0);
    assert.equal(a.ttlTimer, null);
    assert.equal(b.ttlTimer, null);
    assert.equal(a.page.closeCalls, 0);
    assert.equal(b.page.closeCalls, 0);
  });
});

describe('singleFlight', () => {
  it('two concurrent acquires of the same key share one factory call', async () => {
    const inflight = new Map();
    let calls = 0;
    const factory = async () => {
      calls++;
      await poolSleep(15);
      return 'made';
    };

    const p1 = singleFlight(inflight, 'k', factory);
    const p2 = singleFlight(inflight, 'k', factory);

    assert.equal(p1, p2, 'same promise returned');
    assert.equal(await p1, 'made');
    assert.equal(await p2, 'made');
    assert.equal(calls, 1);
    assert.equal(inflight.has('k'), false, 'map self-cleans after settlement');
  });

  it('a failed flight clears the slot so the next acquire retries', async () => {
    const inflight = new Map();
    let calls = 0;

    await assert.rejects(
      () =>
        singleFlight(inflight, 'k', async () => {
          calls++;
          throw new Error('boom');
        }),
      /boom/
    );
    const p2 = singleFlight(inflight, 'k', async () => {
      calls++;
      return 'ok';
    });
    assert.equal(await p2, 'ok');
    assert.equal(calls, 2);
  });

  it('different keys do not share flights', async () => {
    const inflight = new Map();
    let calls = 0;
    const factory = async () => {
      calls++;
      await poolSleep(10);
      return calls;
    };

    const p1 = singleFlight(inflight, 'a', factory);
    const p2 = singleFlight(inflight, 'b', factory);
    assert.notEqual(p1, p2);
    await p1;
    await p2;
    assert.equal(calls, 2);
  });
});

describe('pool env parsing (HOLST_POOL_SIZE / HOLST_POOL_TTL_MS)', () => {
  const ORIGINAL_SIZE = process.env.HOLST_POOL_SIZE;
  const ORIGINAL_TTL = process.env.HOLST_POOL_TTL_MS;

  afterEach(() => {
    if (ORIGINAL_SIZE === undefined) delete process.env.HOLST_POOL_SIZE;
    else process.env.HOLST_POOL_SIZE = ORIGINAL_SIZE;
    if (ORIGINAL_TTL === undefined) delete process.env.HOLST_POOL_TTL_MS;
    else process.env.HOLST_POOL_TTL_MS = ORIGINAL_TTL;
  });

  it('defaults: poolSize 2, poolTtlMs 120000', () => {
    delete process.env.HOLST_POOL_SIZE;
    delete process.env.HOLST_POOL_TTL_MS;
    const cfg = getHolstConfig();
    assert.equal(DEFAULT_POOL_SIZE, 2);
    assert.equal(DEFAULT_POOL_TTL_MS, 120_000);
    assert.equal(cfg.poolSize, 2);
    assert.equal(cfg.poolTtlMs, 120_000);
  });

  it('parses env overrides', () => {
    process.env.HOLST_POOL_SIZE = '3';
    process.env.HOLST_POOL_TTL_MS = '5000';
    const cfg = getHolstConfig();
    assert.equal(cfg.poolSize, 3);
    assert.equal(cfg.poolTtlMs, 5000);
  });

  it('rejects zero / negative / non-integer values', () => {
    process.env.HOLST_POOL_SIZE = '0';
    assert.throws(() => getHolstConfig(), /HOLST_POOL_SIZE/);
    delete process.env.HOLST_POOL_SIZE;
    process.env.HOLST_POOL_TTL_MS = '-1';
    assert.throws(() => getHolstConfig(), /HOLST_POOL_TTL_MS/);
    process.env.HOLST_POOL_TTL_MS = 'abc';
    assert.throws(() => getHolstConfig(), /HOLST_POOL_TTL_MS/);
  });
});

// ---------------------------------------------------------------------------
// policy: parseIdList / getPolicy / checkWriteAllowed / classifyTool /
// sanitizeError / limitDump
// ---------------------------------------------------------------------------

describe('policy', () => {
  const POLICY_VARS = ['HOLST_READ_ONLY', 'HOLST_RW_BOARD_IDS', 'HOLST_RO_BOARD_IDS', 'HOLST_MAX_DUMP_BYTES'];
  const ORIGINALS = Object.fromEntries(POLICY_VARS.map((k) => [k, process.env[k]]));

  afterEach(() => {
    for (const [k, v] of Object.entries(ORIGINALS)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const unsetAll = () => {
    for (const k of POLICY_VARS) delete process.env[k];
  };

  const UUID_A = 'aaaaaaaa-0000-4000-8000-000000000001';
  const UUID_B = '12345678-1234-1234-1234-123456789ABC';
  const UUID_C = 'aaaaaaaa-0000-4000-8000-000000000002';

  describe('parseIdList', () => {
    it('parses a single UUID', () => {
      assert.deepEqual(parseIdList(UUID_A, 'VAR'), [UUID_A]);
    });

    it('parses multiple comma-separated UUIDs', () => {
      assert.deepEqual(parseIdList(`${UUID_A},${UUID_B},${UUID_C}`, 'VAR'), [UUID_A, UUID_B, UUID_C]);
    });

    it('trims whitespace around entries', () => {
      assert.deepEqual(
        parseIdList(`  ${UUID_A} ,  ${UUID_B}  `, 'VAR'),
        [UUID_A, UUID_B]
      );
    });

    it('dedupes duplicates, case-insensitively', () => {
      const lower = UUID_B.toLowerCase();
      assert.equal(parseIdList(`${UUID_B},${lower}`, 'VAR').length, 1);
      assert.deepEqual(parseIdList(`${UUID_A},${UUID_A}`, 'VAR'), [UUID_A]);
    });

    it('returns [] for undefined / null / empty / whitespace-only', () => {
      assert.deepEqual(parseIdList(undefined, 'VAR'), []);
      assert.deepEqual(parseIdList(null, 'VAR'), []);
      assert.deepEqual(parseIdList('', 'VAR'), []);
      assert.deepEqual(parseIdList('   ', 'VAR'), []);
    });

    it('throws with the var name and offending item on garbage', () => {
      assert.throws(
        () => parseIdList(`${UUID_A},not-a-uuid`, 'HOLST_RO_BOARD_IDS'),
        (e) => {
          assert.match(e.message, /HOLST_RO_BOARD_IDS/);
          assert.match(e.message, /not-a-uuid/);
          return true;
        }
      );
      assert.throws(() => parseIdList('abc', 'HOLST_RW_BOARD_IDS'), /HOLST_RW_BOARD_IDS/);
    });
  });

  describe('getPolicy', () => {
    it('defaults: readOnly false, both lists empty, 2MB dump cap', () => {
      unsetAll();
      assert.deepEqual(getPolicy(), {
        readOnly: false,
        rwIds: [],
        roIds: [],
        maxDumpBytes: 2_000_000,
      });
      assert.equal(DEFAULT_MAX_DUMP_BYTES, 2_000_000);
    });

    it('READ_ONLY is on for "1"/"true" (case-insensitive)', () => {
      for (const v of ['1', 'true', 'TRUE', 'True']) {
        unsetAll();
        process.env.HOLST_READ_ONLY = v;
        assert.equal(getPolicy().readOnly, true, `HOLST_READ_ONLY=${v}`);
      }
    });

    it('READ_ONLY is off for "0"/"false"/garbage/unset', () => {
      for (const v of ['0', 'false', 'FALSE', 'no', 'off', 'yes-please']) {
        unsetAll();
        process.env.HOLST_READ_ONLY = v;
        assert.equal(getPolicy().readOnly, false, `HOLST_READ_ONLY=${v}`);
      }
      unsetAll();
      assert.equal(getPolicy().readOnly, false);
    });

    it('parses rwIds and roIds via parseIdList', () => {
      unsetAll();
      process.env.HOLST_RW_BOARD_IDS = UUID_A;
      process.env.HOLST_RO_BOARD_IDS = ` ${UUID_B} , ${UUID_C} `;
      const p = getPolicy();
      assert.deepEqual(p.rwIds, [UUID_A]);
      assert.deepEqual(p.roIds, [UUID_B, UUID_C]);
    });

    it('propagates parseIdList throws with the var name', () => {
      unsetAll();
      process.env.HOLST_RW_BOARD_IDS = 'garbage';
      assert.throws(() => getPolicy(), /HOLST_RW_BOARD_IDS/);
    });

    it('maxDumpBytes: parses positive ints, rejects the rest', () => {
      unsetAll();
      process.env.HOLST_MAX_DUMP_BYTES = '5000';
      assert.equal(getPolicy().maxDumpBytes, 5000);
      process.env.HOLST_MAX_DUMP_BYTES = '0';
      assert.throws(() => getPolicy(), /HOLST_MAX_DUMP_BYTES/);
      process.env.HOLST_MAX_DUMP_BYTES = '-1';
      assert.throws(() => getPolicy(), /HOLST_MAX_DUMP_BYTES/);
      process.env.HOLST_MAX_DUMP_BYTES = 'abc';
      assert.throws(() => getPolicy(), /HOLST_MAX_DUMP_BYTES/);
    });

    it('re-reads env on every call (no caching)', () => {
      unsetAll();
      assert.equal(getPolicy().readOnly, false);
      process.env.HOLST_READ_ONLY = '1';
      assert.equal(getPolicy().readOnly, true);
    });
  });

  describe('checkWriteAllowed matrix', () => {
    const policy = (over = {}) => ({
      readOnly: false,
      rwIds: [],
      roIds: [],
      ...over,
    });

    it('allows everything when no restrictions are set', () => {
      assert.deepEqual(checkWriteAllowed(policy(), UUID_A), { allowed: true });
    });

    it('readOnly master denies regardless of lists', () => {
      const v = checkWriteAllowed(policy({ readOnly: true, rwIds: [UUID_A] }), UUID_A);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /HOLST_READ_ONLY/);
    });

    it('denies a board in RO even when it is also in RW (RO wins)', () => {
      const v = checkWriteAllowed(policy({ rwIds: [UUID_A], roIds: [UUID_A] }), UUID_A);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /HOLST_RO_BOARD_IDS/);
    });

    it('RW set + board in RW (RO empty) → allowed', () => {
      assert.deepEqual(
        checkWriteAllowed(policy({ rwIds: [UUID_A, UUID_B] }), UUID_B),
        { allowed: true }
      );
    });

    it('RW set + board not in RW → denied', () => {
      const v = checkWriteAllowed(policy({ rwIds: [UUID_A] }), UUID_B);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /not in HOLST_RW_BOARD_IDS/);
    });

    it('RO-only list: board in RO → denied (it is read-only)', () => {
      const v = checkWriteAllowed(policy({ roIds: [UUID_A] }), UUID_A);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /HOLST_RO_BOARD_IDS/);
    });

    it('RO-only list: board outside → denied (RO list acts as the scope)', () => {
      const v = checkWriteAllowed(policy({ roIds: [UUID_A] }), UUID_B);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /not in HOLST_RO_BOARD_IDS/);
    });

    it('RW + RO both set: board in RW, outside RO → allowed', () => {
      assert.deepEqual(
        checkWriteAllowed(policy({ rwIds: [UUID_A], roIds: [UUID_B] }), UUID_A),
        { allowed: true }
      );
    });

    it('RW + RO both set: board outside both → denied (by the RW scope)', () => {
      const v = checkWriteAllowed(policy({ rwIds: [UUID_A], roIds: [UUID_B] }), UUID_C);
      assert.equal(v.allowed, false);
      assert.match(v.reason, /not in HOLST_RW_BOARD_IDS/);
    });

    it('denies missing / malformed boardId', () => {
      for (const bad of [undefined, null, '', 'abc', 'aaaaaaaa-0000-4000-8000-0000000000']) {
        const v = checkWriteAllowed(policy(), bad);
        assert.equal(v.allowed, false, `boardId=${String(bad)}`);
        assert.match(v.reason, /boardId/);
      }
    });

    it('matches ids case-insensitively', () => {
      assert.deepEqual(
        checkWriteAllowed(policy({ rwIds: [UUID_B.toLowerCase()] }), UUID_B),
        { allowed: true }
      );
    });
  });

  describe('classifyTool', () => {
    it('classifies write tools', () => {
      assert.equal(classifyTool('holst_add_sticker'), 'write');
      assert.equal(classifyTool('holst_delete_objects'), 'write');
      assert.equal(classifyTool('holst_set_z_order'), 'write');
    });

    it('classifies read tools', () => {
      assert.equal(classifyTool('holst_get_board_summary'), 'read');
      assert.equal(classifyTool('holst_search_text'), 'read');
      assert.equal(classifyTool('holst_flush_board'), 'read');
    });

    it('unknown names → unknown', () => {
      assert.equal(classifyTool('holst_nope'), 'unknown');
      assert.equal(classifyTool('holst_diagnose'), 'unknown');
      assert.equal(classifyTool(undefined), 'unknown');
    });
  });

  describe('sanitizeError', () => {
    it('keeps only the first line of a multiline message', () => {
      assert.equal(sanitizeError(new Error('line one\nline two\n  at foo')), 'line one');
    });

    it('truncates to 1000 chars and appends an ellipsis', () => {
      const msg = 'x'.repeat(1500);
      const out = sanitizeError(new Error(msg));
      assert.equal(out.length, 1001);
      assert.ok(out.endsWith('…'));
      assert.ok(out.startsWith('x'.repeat(100) + 'x'));
    });

    it('leaves messages ≤1000 chars untouched', () => {
      const msg = 'y'.repeat(1000);
      assert.equal(sanitizeError(new Error(msg)), msg);
      assert.equal(sanitizeError(new Error('short')), 'short');
    });

    it('handles string input (no .message)', () => {
      assert.equal(sanitizeError('boom\nstack'), 'boom');
      assert.equal(sanitizeError('plain'), 'plain');
    });
  });

  describe('limitDump', () => {
    it('passes content through unchanged when under the limit (same reference)', () => {
      const content = { meta: { name: 'Board' }, content: { objects: {}, documents: {} } };
      assert.equal(limitDump(content, { maxBytes: 10_000 }), content);
    });

    it('throws with guidance when over the limit', () => {
      const big = { blob: 'x'.repeat(10_000) };
      assert.throws(
        () => limitDump(big, { maxBytes: 1000 }),
        (e) => {
          assert.match(e.message, /HOLST_MAX_DUMP_BYTES=1000/);
          assert.match(e.message, /holst_search_text/);
          assert.match(e.message, /holst_get_board_summary/);
          assert.match(e.message, /\d+ bytes/);
          return true;
        }
      );
    });

    it('defaults maxBytes to 2MB and tolerates non-serializable input', () => {
      const small = { a: 1 };
      assert.equal(limitDump(small), small);
      assert.equal(limitDump(undefined), undefined);
      assert.equal(limitDump(null), null);
    });
  });
});

// ---------------------------------------------------------------------------
// Token economy shaping (0.13.0): stripAuditStores / dropOrphanDocuments /
// toPositionsOnly / filterObjectsByBbox — pure transformers over the merged
// dump content
// ---------------------------------------------------------------------------

describe('stripAuditStores', () => {
  const dump = () => ({
    documents: {},
    objects: {},
    'task-card-statusesStore': { 't-1': { done: false } },
    'delete-events-metaStore': { seq: 7 },
  });

  it('removes delete-events-metaStore by default, keeps task-card-statusesStore', () => {
    const out = stripAuditStores(dump());
    assert.equal(out['delete-events-metaStore'], undefined);
    assert.deepEqual(out['task-card-statusesStore'], { 't-1': { done: false } });
    assert.deepEqual(out.documents, {});
    assert.deepEqual(out.objects, {});
  });

  it('includeDeleteEvents:true keeps both stores (same reference)', () => {
    const d = dump();
    const out = stripAuditStores(d, { includeDeleteEvents: true });
    assert.equal(out, d);
    assert.deepEqual(out['delete-events-metaStore'], { seq: 7 });
  });

  it('is a no-op (same reference) when the store is absent', () => {
    const d = { documents: {}, objects: {}, 'task-card-statusesStore': {} };
    assert.equal(stripAuditStores(d), d);
  });
});

describe('dropOrphanDocuments', () => {
  it('keeps referenced documents, drops orphans, tolerates objects without documentId', () => {
    const d = {
      objects: {
        a: { type: 'sticker', documentId: 'doc-a' },
        b: { type: 'shape', documentId: 'doc-b' },
        c: { type: 'frame' },
      },
      documents: { 'doc-a': 'A', 'doc-b': 'B', 'doc-orphan': 'orphan' },
    };
    const out = dropOrphanDocuments(d);
    assert.deepEqual(out.documents, { 'doc-a': 'A', 'doc-b': 'B' });
    assert.deepEqual(out.objects, d.objects, 'objects untouched');
  });

  it('objects without documentId do not break the reference walk', () => {
    const d = { objects: { x: { type: 'sticker' } }, documents: { 'doc-x': 't' } };
    assert.deepEqual(dropOrphanDocuments(d).documents, {});
  });

  it('returns the same dump when nothing to drop / no documents section', () => {
    const noOrphans = { objects: { a: { documentId: 'd1' } }, documents: { d1: 't' } };
    assert.equal(dropOrphanDocuments(noOrphans), noOrphans);
    const noDocs = { objects: {}, documents: {} };
    assert.equal(dropOrphanDocuments(noDocs), noDocs);
    const noDocsKey = { objects: {} };
    assert.equal(dropOrphanDocuments(noDocsKey), noDocsKey);
  });
});

describe('toPositionsOnly', () => {
  it('maps objects to { id, type, position, width, height, parentId, zIndex }; documents emptied', () => {
    const d = {
      objects: {
        s: {
          type: 'sticker',
          position: { x: 10, y: 20 },
          width: 192,
          height: 192,
          parentId: 'f',
          zIndex: 3,
          documentId: 'doc-s',
          textScale: 0.7,
        },
        t: { type: 'simple-text', position: { x: 0, y: 0 }, documentId: 'doc-t' },
      },
      documents: { 'doc-s': 'S', 'doc-t': 'T' },
      'task-card-statusesStore': { k: 1 },
    };
    const out = toPositionsOnly(d);
    assert.deepEqual(out.objects.s, {
      id: 's',
      type: 'sticker',
      position: { x: 10, y: 20 },
      width: 192,
      height: 192,
      parentId: 'f',
      zIndex: 3,
    });
    assert.deepEqual(out.objects.t, { id: 't', type: 'simple-text', position: { x: 0, y: 0 } });
    assert.deepEqual(out.documents, {});
    assert.deepEqual(out['task-card-statusesStore'], { k: 1 }, 'passthrough stores survive');
  });

  it('arrow: bounding box from start/end endpoints replaces the {0,0} position trap', () => {
    const d = {
      objects: {
        a: {
          type: 'arrow',
          position: { x: 0, y: 0 },
          start: { point: { x: 300, y: 100 } },
          end: { point: { x: 100, y: 400 } },
          zIndex: 5,
        },
      },
      documents: {},
    };
    const out = toPositionsOnly(d);
    assert.deepEqual(out.objects.a, {
      id: 'a',
      type: 'arrow',
      position: { x: 100, y: 100 },
      width: 200,
      height: 300,
      zIndex: 5,
    });
  });

  it('arrow without usable endpoints falls back to its own position/width/height', () => {
    const d = { objects: { a: { type: 'arrow', position: { x: 5, y: 6 } } }, documents: {} };
    const out = toPositionsOnly(d);
    assert.deepEqual(out.objects.a, { id: 'a', type: 'arrow', position: { x: 5, y: 6 } });
  });
});

describe('filterObjectsByBbox', () => {
  const dump = () => ({
    objects: {
      in: { type: 'sticker', position: { x: 100, y: 100 }, width: 192, height: 192, documentId: 'doc-in' },
      out: { type: 'sticker', position: { x: 5000, y: 5000 }, width: 192, height: 192, documentId: 'doc-out' },
      arrowIn: {
        type: 'arrow',
        position: { x: 0, y: 0 },
        start: { point: { x: -500, y: -500 } },
        end: { point: { x: 150, y: 120 } },
      },
      arrowOut: {
        type: 'arrow',
        position: { x: 0, y: 0 },
        start: { point: { x: -500, y: -500 } },
        end: { point: { x: -400, y: -300 } },
      },
      frame: { type: 'frame', position: { x: 50, y: 50 }, width: 400, height: 300, zIndex: -1 },
    },
    documents: { 'doc-in': 'in', 'doc-out': 'out' },
  });
  const BBOX = { x1: 0, y1: 0, x2: 400, y2: 400 };

  it('keeps intersecting rects, drops misses', () => {
    const out = filterObjectsByBbox(dump(), BBOX);
    assert.deepEqual(Object.keys(out.objects).sort(), ['arrowIn', 'frame', 'in']);
  });

  it('arrow matches when either endpoint is inside (rect-only logic would misjudge the {0,0} trap)', () => {
    const out = filterObjectsByBbox(dump(), BBOX);
    assert.ok(out.objects.arrowIn);
    assert.equal(out.objects.arrowOut, undefined);
  });

  it('frame children are NOT auto-included (caller must widen the bbox)', () => {
    const d = {
      objects: {
        frame: { type: 'frame', position: { x: 0, y: 0 }, width: 1000, height: 1000 },
        child: { type: 'sticker', position: { x: 900, y: 900 }, width: 50, height: 50, parentId: 'frame' },
      },
      documents: {},
    };
    const out = filterObjectsByBbox(d, { x1: 0, y1: 0, x2: 100, y2: 100 });
    assert.deepEqual(Object.keys(out.objects), ['frame']);
  });

  it('re-drops orphan documents after filtering', () => {
    const out = filterObjectsByBbox(dump(), BBOX);
    assert.deepEqual(out.documents, { 'doc-in': 'in' });
  });
});

describe('bbox validation', () => {
  it('accepts a valid bbox and returns it', () => {
    assert.deepEqual(validateBbox({ x1: 0, y1: -5, x2: 10, y2: 5 }), { x1: 0, y1: -5, x2: 10, y2: 5 });
  });

  it('throws on non-object / non-finite / inverted edges', () => {
    assert.throws(() => validateBbox(null), /must be an object/);
    assert.throws(() => validateBbox([1, 2, 3, 4]), /must be an object/);
    assert.throws(() => validateBbox({ x1: NaN, y1: 0, x2: 1, y2: 1 }), /bbox\.x1/);
    assert.throws(() => validateBbox({ x1: 0, y1: 0, x2: 'x', y2: 1 }), /bbox\.x2/);
    assert.throws(() => validateBbox({ x1: 5, y1: 0, x2: 5, y2: 1 }), /x2 must be > bbox\.x1/);
    assert.throws(() => validateBbox({ x1: 0, y1: 5, x2: 1, y2: 1 }), /y2 must be > bbox\.y1/);
  });
});

describe('getBoardContent opts (fake session)', () => {
  function installTokenEconSession(dump) {
    const session = {
      evaluate: async (expr) => {
        if (expr.includes('social-auth-store')) {
          return { __status: 200, __body: { id: 'me', name: 'Tester' } };
        }
        if (expr.includes('collectRawObjects')) return dump;
        return {};
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async () => session;
    return {
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  const rawDump = () => ({
    base: {
      documents: { 'doc-1': 'hello', 'doc-orphan': 'orphan' },
      objects: {
        o1: {
          type: 'sticker',
          position: { x: 10, y: 20 },
          width: 192,
          height: 192,
          documentId: 'doc-1',
          zIndex: 2,
        },
      },
      'task-card-statusesStore': { k: 1 },
      'delete-events-metaStore': { seq: 7 },
    },
    schema: 'objectsMap',
    objects: {
      o1: {
        type: 'sticker',
        position: { x: 10, y: 20 },
        width: 192,
        height: 192,
        documentId: 'doc-1',
        zIndex: 2,
      },
    },
  });

  it('validates opts before touching the session', async () => {
    await assert.rejects(() => getBoardContent('b', { positionsOnly: 'yes' }), /positionsOnly must be a boolean/);
    await assert.rejects(
      () => getBoardContent('b', { includeDeleteEvents: 1 }),
      /includeDeleteEvents must be a boolean/
    );
    await assert.rejects(
      () => getBoardContent('b', { bbox: { x1: 1, y1: 0, x2: 0, y2: 1 } }),
      /x2 must be > bbox\.x1/
    );
    await assert.rejects(() => getBoardContent('b', 'nope'), /opts must be an object/);
  });

  it('default call strips the audit store and orphan documents; includeDeleteEvents keeps both', async () => {
    const fake = installTokenEconSession(rawDump());
    try {
      const def = await getBoardContent('token-econ-board');
      assert.equal(def.content['delete-events-metaStore'], undefined);
      assert.deepEqual(def.content.documents, { 'doc-1': 'hello' });
      assert.deepEqual(def.content['task-card-statusesStore'], { k: 1 });

      const full = await getBoardContent('token-econ-board', { includeDeleteEvents: true });
      assert.deepEqual(full.content['delete-events-metaStore'], { seq: 7 });
      assert.deepEqual(full.content.documents, { 'doc-1': 'hello', 'doc-orphan': 'orphan' });
      assert.ok(
        JSON.stringify(def).length < JSON.stringify(full).length,
        'default dump must serialize smaller than the full raw dump'
      );
    } finally {
      fake.restore();
    }
  });

  it('positionsOnly shapes objects and empties documents; bbox filters and re-trims', async () => {
    const fake = installTokenEconSession(rawDump());
    try {
      const shaped = await getBoardContent('token-econ-board', { positionsOnly: true });
      assert.deepEqual(shaped.content.objects.o1, {
        id: 'o1',
        type: 'sticker',
        position: { x: 10, y: 20 },
        width: 192,
        height: 192,
        zIndex: 2,
      });
      assert.deepEqual(shaped.content.documents, {});

      const miss = await getBoardContent('token-econ-board', {
        bbox: { x1: 1000, y1: 1000, x2: 2000, y2: 2000 },
      });
      assert.deepEqual(miss.content.objects, {});
      assert.deepEqual(miss.content.documents, {}, 'docs of filtered-out objects are re-dropped');

      const hit = await getBoardContent('token-econ-board', {
        bbox: { x1: 0, y1: 0, x2: 100, y2: 100 },
      });
      assert.deepEqual(Object.keys(hit.content.objects), ['o1']);
      assert.deepEqual(hit.content.documents, { 'doc-1': 'hello' });
    } finally {
      fake.restore();
    }
  });
});

// ---------------------------------------------------------------------------
// Phase 3: holst_reference / holst://docs/usage / holst_doctor / createServer
// ---------------------------------------------------------------------------

describe('buildReference', () => {
  it('returns markdown with palette, limits, env and font tokens', () => {
    const md = buildReference();
    assert.equal(typeof md, 'string');
    assert.ok(md.length > 1000);
    assert.ok(md.includes('## Цвета'), 'palette section header');
    assert.ok(md.includes('zIndex'));
    assert.ok(md.includes('HOLST_POOL_SIZE'));
    assert.ok(md.includes('Inter'));
    assert.ok(md.includes('white6'));
    assert.ok(md.includes('200'), 'delete_objects per-call limit');
  });
});

describe('buildUsageDoc', () => {
  it('covers screenshots (fresh), the delete cascade caveat and sync guidance', () => {
    const md = buildUsageDoc();
    assert.ok(md.includes('holst_screenshot'));
    assert.ok(md.includes('fresh'));
    assert.ok(md.includes('каскад'), 'delete cascade caveat wording');
    assert.ok(md.includes('holst_flush_board'));
    assert.ok(md.includes('HOLST_POOL_SIZE'));
  });
});

describe('doctor (fake session)', () => {
  const ORIGINAL_DIR = process.env.HOLST_BROWSER_USER_DATA_DIR;
  // A real (existing) profile dir keeps the profile check deterministic — the
  // default tmpdir path may or may not exist on a given machine.
  const profileDir = mkdtempSync(join(tmpdir(), 'holst-doctor-profile-'));
  const GOOD_BOARD = '88888888-8888-4888-8888-888888888888';
  const BOARD2 = '77777777-7777-4777-8777-777777777777';
  const BAD_BOARD = '99999999-9999-4999-8999-999999999999';

  afterEach(() => {
    if (ORIGINAL_DIR === undefined) delete process.env.HOLST_BROWSER_USER_DATA_DIR;
    else process.env.HOLST_BROWSER_USER_DATA_DIR = ORIGINAL_DIR;
  });

  const useProfileDir = () => {
    process.env.HOLST_BROWSER_USER_DATA_DIR = profileDir;
  };

  // Fake BrowserManager session: the doctor probes are disambiguated by their
  // in-page markers (__doctorAuth / __doctorNative) and by expr content
  // (/gapi/current_user, /gapi/session/list, csrf_token for the session
  // check, collectRawObjects for the board content dump).
  function installDoctorSession({ token = true, native = true, ds = true, gapi = 'ok', boardBase = {} } = {}) {
    const session = {
      evaluate: async (expr) => {
        if (expr.includes('__doctorAuth')) {
          return { __doctorAuth: { token }, __doctorUa: 'Test Browser/1.0' };
        }
        if (expr.includes('csrf_token')) return { __body: { isAnonymous: !token } };
        if (expr.includes('__doctorNative')) return { __doctorNative: native, __doctorDs: ds };
        if (expr.includes('/gapi/session/list')) {
          return {
            __status: 200,
            __body: [
              {
                isCurrent: true,
                deviceName: 'Test Mac',
                deviceOS: 'macOS',
                location: { city: 'Test City', country: 'TC' },
                startTime: '2026-01-01T00:00:00Z',
                lastActiveAt: '2026-01-02T00:00:00Z',
              },
            ],
          };
        }
        if (expr.includes('/gapi/current_user')) {
          return gapi === 'ok'
            ? { __status: 200, __body: { name: 'Test User', email: 'test@example.com' } }
            : { __error: 'boom' };
        }
        if (expr.includes('collectRawObjects')) {
          return { base: { objects: { ...boardBase } }, objects: {} };
        }
        return {};
      },
      release: async () => {},
    };
    const real = browserManager.getSession;
    browserManager.getSession = async (opts = {}) => {
      if (opts.waitForBoard && opts.boardId === BAD_BOARD) {
        throw new Error('Holst board did not expose window.ds.yPersistence.yDoc.share before timeout.');
      }
      return session;
    };
    return {
      restore: () => {
        browserManager.getSession = real;
      },
    };
  }

  it('healthy fake session: all global checks pass, verdict healthy (no boardId)', async () => {
    useProfileDir();
    const { restore } = installDoctorSession();
    try {
      const res = await doctor();
      assert.deepEqual(res.checks.map((c) => c.name), [
        'config',
        'profile',
        'browser',
        'auth',
        'session',
        'native',
        'gapi',
      ]);
      for (const c of res.checks) {
        assert.equal(c.pass, true, `${c.name}: ${c.detail}`);
      }
      assert.equal(res.ok, true);
      assert.equal(res.verdict, 'healthy');
      assert.equal(res.recommendation, null);
    } finally {
      restore();
    }
  });

  it('no token: auth fails with the login recommendation', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ token: false });
    try {
      const res = await doctor();
      const auth = res.checks.find((c) => c.name === 'auth');
      assert.equal(auth.pass, false);
      assert.equal(
        auth.detail,
        'no token (login required); server session ANONYMOUS (isAnonymous=true); UA: Test Browser/1.0'
      );
      const sessionCheck = res.checks.find((c) => c.name === 'session');
      assert.ok(sessionCheck, 'session check present');
      assert.match(sessionCheck.detail, /device: Test Mac \/ macOS/);
      assert.equal(res.ok, false);
      assert.equal(res.verdict, 'degraded');
      assert.equal(
        res.recommendation,
        'login required: run with visible window or use bin/open-holst-browser.sh'
      );
    } finally {
      restore();
    }
  });

  it('home page without window.ds: native check is an honest skip (pass, healthy)', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ ds: false });
    try {
      const res = await doctor();
      const native = res.checks.find((c) => c.name === 'native');
      assert.equal(native.pass, true);
      assert.match(native.detail, /skipped/);
      assert.equal(res.verdict, 'healthy');
    } finally {
      restore();
    }
  });

  it('objectsService unavailable on an editor context: native fails with the legacy-path recommendation', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ native: false });
    try {
      const res = await doctor();
      const native = res.checks.find((c) => c.name === 'native');
      assert.equal(native.pass, false);
      assert.equal(res.verdict, 'degraded');
      assert.equal(res.recommendation, 'app bundle changed — legacy write path in effect');
    } finally {
      restore();
    }
  });

  it('boardId: native write path is probed on the board session and can fail', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ native: false, boardBase: { a: {} } });
    try {
      const res = await doctor(BOARD2);
      const native = res.checks.find((c) => c.name === 'native');
      assert.equal(native.pass, false);
      assert.equal(
        res.recommendation,
        'app bundle changed — legacy write path in effect'
      );
    } finally {
      restore();
    }
  });

  it('gapi failure: gapi check fails with the network recommendation', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ gapi: 'error' });
    try {
      const res = await doctor();
      const gapi = res.checks.find((c) => c.name === 'gapi');
      assert.equal(gapi.pass, false);
      assert.equal(res.verdict, 'degraded');
      assert.equal(res.recommendation, 'check network/HOLST_BASE_URL');
    } finally {
      restore();
    }
  });

  it('boardId adds the board check and counts objects', async () => {
    useProfileDir();
    const { restore } = installDoctorSession({ boardBase: { a: {}, b: {} } });
    try {
      const res = await doctor(GOOD_BOARD);
      const board = res.checks.find((c) => c.name === 'board');
      assert.ok(board, 'board check present');
      assert.equal(board.pass, true);
      assert.match(board.detail, /2 objects/);
      assert.equal(res.checks.length, 8);
      assert.equal(res.verdict, 'healthy');
    } finally {
      restore();
    }
  });

  it('board not ready: board check fails with the board recommendation', async () => {
    useProfileDir();
    const { restore } = installDoctorSession();
    try {
      const res = await doctor(BAD_BOARD);
      const board = res.checks.find((c) => c.name === 'board');
      assert.equal(board.pass, false);
      assert.equal(res.verdict, 'degraded');
      assert.equal(
        res.recommendation,
        'board may not exist or is not shared with this account'
      );
    } finally {
      restore();
    }
  });
});

describe('classifyTool: Phase 3 diagnostics are read tools', () => {
  it('holst_doctor and holst_reference classify as read', () => {
    assert.equal(classifyTool('holst_doctor'), 'read');
    assert.equal(classifyTool('holst_reference'), 'read');
  });
});

describe('createServer', () => {
  it('constructs without attaching a transport; resource handlers registered and readable', async () => {
    const server = createServer();
    assert.ok(server, 'createServer returns a server instance');
    const handlers = server._requestHandlers;
    assert.equal(typeof handlers.get('resources/list'), 'function');
    assert.equal(typeof handlers.get('resources/read'), 'function');

    const listed = await handlers.get('resources/list')({ method: 'resources/list', params: {} });
    assert.equal(listed.resources.length, 1);
    assert.equal(listed.resources[0].uri, 'holst://docs/usage');
    assert.equal(listed.resources[0].name, 'Holst usage manual');
    assert.equal(listed.resources[0].mimeType, 'text/markdown');

    const read = await handlers.get('resources/read')({
      method: 'resources/read',
      params: { uri: 'holst://docs/usage' },
    });
    assert.equal(read.contents.length, 1);
    assert.equal(read.contents[0].uri, 'holst://docs/usage');
    assert.equal(read.contents[0].mimeType, 'text/markdown');
    assert.ok(read.contents[0].text.includes('holst_screenshot'));
    await server.close().catch(() => {});
  });

  it('unknown resource read throws', async () => {
    const server = createServer();
    await assert.rejects(
      () =>
        server._requestHandlers.get('resources/read')({
          method: 'resources/read',
          params: { uri: 'holst://nope' },
        }),
      /Unknown resource/
    );
    await server.close().catch(() => {});
  });

  it('lists the Phase 3 tools', async () => {
    const server = createServer();
    const listed = await server._requestHandlers.get('tools/list')({ method: 'tools/list', params: {} });
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes('holst_doctor'));
    assert.ok(names.includes('holst_reference'));
    await server.close().catch(() => {});
  });
});

// ---------------------------------------------------------------------------
// Auth hardening: browser identity, real session validation, typed auth
// errors, single retry, persisted log — fake pages only, no browser.
// ---------------------------------------------------------------------------

describe('browser identity helpers', () => {
  it('formatUserAgent builds the macOS Chrome UA', () => {
    assert.equal(
      formatUserAgent('141.0.7390.0'),
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.7390.0 Safari/537.36'
    );
  });

  it('parseChromiumVersionFromPlist extracts CFBundleShortVersionString', () => {
    const plist = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<plist version="1.0"><dict>',
      '  <key>CFBundleShortVersionString</key>',
      '  <string>141.0.7390.0</string>',
      '  <key>CFBundleVersion</key>',
      '  <string>7390</string>',
      '</dict></plist>',
    ].join('\n');
    assert.equal(parseChromiumVersionFromPlist(plist), '141.0.7390.0');
  });

  it('parseChromiumVersionFromPlist falls back to null on garbage / missing key', () => {
    assert.equal(parseChromiumVersionFromPlist('<key>CFBundleVersion</key><string>7390</string>'), null);
    assert.equal(parseChromiumVersionFromPlist(''), null);
    assert.equal(parseChromiumVersionFromPlist(null), null);
    assert.equal(parseChromiumVersionFromPlist(undefined), null);
  });

  it('resolveBrowserUserAgent honours HOLST_BROWSER_USER_AGENT verbatim', async () => {
    const original = process.env.HOLST_BROWSER_USER_AGENT;
    process.env.HOLST_BROWSER_USER_AGENT = '  TestUA/42 custom-agent  ';
    try {
      assert.equal(await resolveBrowserUserAgent(), '  TestUA/42 custom-agent  ');
    } finally {
      if (original === undefined) delete process.env.HOLST_BROWSER_USER_AGENT;
      else process.env.HOLST_BROWSER_USER_AGENT = original;
    }
  });
});

describe('buildLaunchOptions', () => {
  const config = { browserHeadless: true, browserExecutablePath: '/x/chrome' };

  it('contains userAgent and preserves the headless mapping', () => {
    const explicit = buildLaunchOptions(config, { headless: false, userAgent: 'UA/1' });
    assert.equal(explicit.userAgent, 'UA/1');
    assert.equal(explicit.headless, false, 'explicit headless wins over config');
    assert.equal(explicit.executablePath, '/x/chrome');
    assert.deepEqual(explicit.viewport, { width: 1400, height: 900 });
    assert.deepEqual(explicit.ignoreDefaultArgs, ['--enable-automation']);
    assert.deepEqual(explicit.args, ['--disable-blink-features=AutomationControlled']);

    const fromConfig = buildLaunchOptions(config, { userAgent: 'UA/2' });
    assert.equal(fromConfig.headless, true, 'config.browserHeadless is the default');
    assert.equal(fromConfig.userAgent, 'UA/2');

    const fallback = buildLaunchOptions({}, {});
    assert.equal(fallback.headless, false, 'headless defaults to false');
    assert.ok('userAgent' in fallback, 'the userAgent key is always present');
  });
});

describe('checkSessionAlive', () => {
  const makePage = (evaluateResult) => ({ evaluate: async () => evaluateResult });

  it('alive when csrf_token reports isAnonymous:false', async () => {
    const page = makePage({ __body: { isAnonymous: false, token: 'x' } });
    assert.deepEqual(await checkSessionAlive(page), { ok: true, alive: true });
  });

  it('anonymous session → ok with alive:false', async () => {
    const page = makePage({ __body: { isAnonymous: true } });
    assert.deepEqual(await checkSessionAlive(page), { ok: true, alive: false });
  });

  it('in-page fetch failure → ok:false (never read as "logged out")', async () => {
    const page = makePage({ __fetchError: 'net::ERR_INTERNET_DISCONNECTED' });
    assert.deepEqual(await checkSessionAlive(page), { ok: false });
  });

  it('evaluate throw (navigation etc.) → ok:false', async () => {
    const page = {
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
    };
    assert.deepEqual(await checkSessionAlive(page), { ok: false });
  });

  it('hung page.evaluate → ok:false within the timeout budget (never hangs)', async () => {
    const started = Date.now();
    const page = { evaluate: () => new Promise(() => {}) }; // never resolves
    assert.deepEqual(await checkSessionAlive(page, { timeoutMs: 20 }), { ok: false });
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
  });
});

describe('probeAuthToken (fake page)', () => {
  // The token probe evaluates the localStorage expr ('social-auth-store');
  // checkSessionAlive evaluates the csrf expr ('csrf_token'). reload() makes
  // a fresh token appear (the SPA mints it from the cookie session on load).
  function makePage({ tokens, csrfResults }) {
    let tokenCall = 0;
    let csrfCall = 0;
    const state = { tokenCalls: 0, csrfCalls: 0, reloads: 0 };
    tokens = [...tokens];
    const page = {
      state,
      evaluate: async (expr) => {
        if (String(expr).includes('csrf_token')) {
          state.csrfCalls += 1;
          return csrfResults[Math.min(csrfCall++, csrfResults.length - 1)];
        }
        state.tokenCalls += 1;
        return tokens[Math.min(tokenCall++, tokens.length - 1)];
      },
      reload: async () => {
        state.reloads += 1;
        tokens.push('fresh-token');
      },
    };
    return page;
  }

  const ALIVE = { __body: { isAnonymous: false } };
  const ANON = { __body: { isAnonymous: true } };

  it('token present + alive → returns the token', async () => {
    const page = makePage({ tokens: ['tok-1'], csrfResults: [ALIVE] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 50 }), 'tok-1');
    assert.equal(page.state.reloads, 0);
    assert.equal(page.state.csrfCalls, 1);
  });

  it('token present + anonymous (server rejected) → null, no reload', async () => {
    const page = makePage({ tokens: ['tok-1'], csrfResults: [ANON] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 50 }), null);
    assert.equal(page.state.reloads, 0);
  });

  it('token absent + alive cookie session → reload, then the minted token', async () => {
    const page = makePage({ tokens: [null], csrfResults: [ALIVE] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 50 }), 'fresh-token');
    assert.equal(page.state.reloads, 1);
  });

  it('token absent + anonymous → null, no reload', async () => {
    const page = makePage({ tokens: [null], csrfResults: [ANON] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 50 }), null);
    assert.equal(page.state.reloads, 0);
  });

  it('token present + inconclusive check ({ok:false}) → presence fallback, no reload', async () => {
    const page = makePage({ tokens: ['tok-1'], csrfResults: [{ ok: false }] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 50 }), 'tok-1');
    assert.equal(page.state.reloads, 0);
  });

  it('token present, inconclusive then anonymous → null (the explicit rejection wins)', async () => {
    const page = makePage({ tokens: ['tok-1'], csrfResults: [{ ok: false }, ANON] });
    assert.equal(await probeAuthToken(page, { timeoutMs: 1200 }), null);
    assert.equal(page.state.reloads, 0);
    assert.equal(page.state.csrfCalls, 2);
  });
});

describe('gapiInPage auth errors', () => {
  const makeSession = (result) => ({ evaluate: async () => result });

  it('401 → HolstAuthError with status 401 and the body attached', async () => {
    const session = makeSession({ __status: 401, __body: { error: 'token expired' } });
    await assert.rejects(
      () => gapiInPage(session, '/gapi/current_user'),
      (e) => {
        assert.ok(isAuthError(e), 'must be a HolstAuthError');
        assert.ok(e instanceof HolstAuthError);
        assert.equal(e.status, 401);
        assert.deepEqual(e.body, { error: 'token expired' });
        assert.match(e.message, /Holst API 401/);
        return true;
      }
    );
  });

  it('401 with a long text body is clipped to 300 chars in the message', async () => {
    const session = makeSession({ __status: 401, __body: 'x'.repeat(400) });
    await assert.rejects(
      () => gapiInPage(session, '/gapi/current_user'),
      (e) => {
        assert.ok(isAuthError(e));
        assert.ok(e.message.length < 400, `message should be clipped, got ${e.message.length}`);
        assert.match(e.message, /Holst API 401/);
        return true;
      }
    );
  });

  it('other 4xx/5xx stay plain Error (no retry)', async () => {
    for (const status of [403, 500]) {
      const session = makeSession({ __status: status, __body: 'nope' });
      await assert.rejects(
        () => gapiInPage(session, '/gapi/current_user'),
        (e) => {
          assert.equal(isAuthError(e), false, `${status} must not be an auth error`);
          assert.ok(e instanceof Error);
          assert.match(e.message, new RegExp(`Holst API ${status}`));
          return true;
        }
      );
    }
  });

  it('"no token in localStorage" __error → HolstAuthError (same message text)', async () => {
    const message = "Holst is not authenticated: no token in localStorage['social-auth-store'].token";
    const session = makeSession({ __error: message });
    await assert.rejects(
      () => gapiInPage(session, '/gapi/current_user'),
      (e) => {
        assert.ok(isAuthError(e));
        assert.equal(e.message, message);
        return true;
      }
    );
  });

  it('successful call updates getLastAuthOkAt()', async () => {
    const before = getLastAuthOkAt();
    const session = makeSession({ __status: 200, __body: { id: 'me' } });
    assert.deepEqual(await gapiInPage(session, '/gapi/current_user'), { id: 'me' });
    assert.ok(getLastAuthOkAt() >= before);
    resetGapiCache(); // must not throw
  });
});

describe('withAuthRetry', () => {
  const isAuth = (e) => e instanceof HolstAuthError;

  it('retries once on an auth error: fn called twice, onAuthFailure once', async () => {
    let calls = 0;
    let failures = 0;
    const result = await withAuthRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw new HolstAuthError('Holst API 401: expired', { status: 401 });
        return 'ok';
      },
      { isAuthError: isAuth, onAuthFailure: async () => { failures += 1; } }
    );
    assert.equal(result, 'ok');
    assert.equal(calls, 2);
    assert.equal(failures, 1);
  });

  it('rethrows after the retry budget is exhausted (exactly one recovery)', async () => {
    let failures = 0;
    let calls = 0;
    await assert.rejects(
      () =>
        withAuthRetry(
          async () => {
            calls += 1;
            throw new HolstAuthError('still 401', { status: 401 });
          },
          { isAuthError: isAuth, onAuthFailure: async () => { failures += 1; } }
        ),
      /still 401/
    );
    assert.equal(calls, 2);
    assert.equal(failures, 1);
  });

  it('non-auth errors are not retried', async () => {
    let calls = 0;
    let failures = 0;
    await assert.rejects(
      () =>
        withAuthRetry(
          async () => {
            calls += 1;
            throw new Error('boom');
          },
          { isAuthError: isAuth, onAuthFailure: async () => { failures += 1; } }
        ),
      /boom/
    );
    assert.equal(calls, 1);
    assert.equal(failures, 0);
  });
});

describe('BrowserManager auth lifecycle (fake context/page)', () => {
  it('_settleAfterLogin never throws when waitForURL/waitForLoadState reject', async () => {
    const page = {
      waitForURL: async () => {
        throw new Error('Timeout 10000ms exceeded');
      },
      waitForLoadState: async () => {
        throw new Error('Timeout 10000ms exceeded');
      },
      evaluate: async () => ({ __body: { isAnonymous: false } }),
    };
    const manager = new BrowserManager();
    await assert.doesNotReject(() => manager._settleAfterLogin(page));
  });

  it('_destroyContext resets _authVerified and closes the context', async () => {
    const manager = new BrowserManager();
    let closed = 0;
    manager._context = { close: async () => { closed += 1; }, isClosed: () => false };
    manager._authVerified = true;
    await manager._destroyContext();
    assert.equal(manager._authVerified, false, 'auth must be re-verified on the next launch');
    assert.equal(manager._context, null);
    assert.equal(closed, 1);
  });

  it('invalidateAuth resets the flag and destroys the context', async () => {
    const manager = new BrowserManager();
    let closed = 0;
    manager._context = { close: async () => { closed += 1; } };
    manager._authVerified = true;
    await manager.invalidateAuth();
    assert.equal(manager._authVerified, false);
    assert.equal(manager._context, null);
    assert.equal(closed, 1);
  });

  it('getStatus reports authVerified and the resolved userAgent', async () => {
    const manager = new BrowserManager();
    manager._authVerified = true;
    const status = manager.getStatus();
    assert.equal(status.authVerified, true);
    // No launch has happened in this manager; the UA may be a cached resolved
    // value from an earlier launch or null — but the key must be there.
    assert.ok('userAgent' in status);
    assert.ok('authVerified' in status);
  });
});

describe('log() persistence', () => {
  const ORIGINAL = process.env.HOLST_LOG_FILE; // 'off' — set by the module guard
  let dir;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = null;
    }
    if (ORIGINAL === undefined) delete process.env.HOLST_LOG_FILE;
    else process.env.HOLST_LOG_FILE = ORIGINAL;
    resetLogCacheForTests();
  });

  it('writes to HOLST_LOG_FILE (creating parent dirs) and to stderr', () => {
    dir = mkdtempSync(join(tmpdir(), 'holst-log-test-'));
    const file = join(dir, 'logs', 'server.log');
    process.env.HOLST_LOG_FILE = file;
    resetLogCacheForTests();

    const origError = console.error;
    let stderrLine = null;
    console.error = (line) => {
      stderrLine = line;
    };
    try {
      log('unit test line', { k: 1 });
    } finally {
      console.error = origError;
    }

    assert.match(stderrLine, /^\[holst-mcp\] \d{4}-\d{2}-\d{2}T/);
    assert.match(stderrLine, / unit test line \{"k":1\}$/);
    const fileText = readFileSync(file, 'utf8');
    assert.match(fileText, /\[holst-mcp\] .* unit test line \{"k":1\}\n/);
  });

  it('writes nothing to the file when HOLST_LOG_FILE disables it (off/0/false/no, case-insensitive)', () => {
    dir = mkdtempSync(join(tmpdir(), 'holst-log-test-'));
    const file = join(dir, 'server.log');
    for (const value of ['off', 'OFF', '0', 'false', 'NO']) {
      process.env.HOLST_LOG_FILE = value;
      resetLogCacheForTests();
      log('should not land in a file', { v: value });
      assert.equal(existsSync(file), false, `value=${value}`);
    }
  });

  it('survives unserializable (circular) fields and logs the fallback marker', () => {
    dir = mkdtempSync(join(tmpdir(), 'holst-log-test-'));
    const file = join(dir, 'server.log');
    process.env.HOLST_LOG_FILE = file;
    resetLogCacheForTests();

    const circular = { a: 1 };
    circular.self = circular;

    const origError = console.error;
    let stderrLine = null;
    console.error = (line) => {
      stderrLine = line;
    };
    try {
      assert.doesNotThrow(() => log('circular fields', circular));
    } finally {
      console.error = origError;
    }

    assert.ok(stderrLine.endsWith('circular fields "[unserializable fields]"'));
    assert.match(readFileSync(file, 'utf8'), /\[unserializable fields\]/);
  });
});
