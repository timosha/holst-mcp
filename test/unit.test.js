// Unit tests for pure logic — no browser, no Holst, no network.
// Run: node --test test/unit.test.js

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import {
  createBoardCache,
  stripTags,
  flattenBoardItems,
  findNearestSection,
  buildBoardSummary,
  searchInBoardContent,
  computeBorderAnchor,
  deriveAnchorFromRelative,
  resolveArrow,
} from '../src/logic.js';
import {
  buildObjectFields,
  addArrow,
  addObjects,
  addShape,
  addSimpleText,
  addStamp,
  addSticker,
  moveObject,
  resizeObject,
  setColor,
  frameContains,
  pickContainingFrameId,
  frameOfObject,
  arrowAutoParentId,
  getBoardContent,
  mergeRawObjects,
  foldKvEntry,
  collectRawObjects,
} from '../src/holst.js';
import { browserManager, clearStaleSingletonLocks } from '../src/cdp.js';
import { getHolstConfig } from '../src/config.js';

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
          shapeType: 'round-rect',
          fillColor: { color: 'blue6' },
          strokeColor: { color: 'gray12' },
          strokeWidth: 2,
          fixedSize: true,
        },
      },
      1
    );
    assert.equal(fields.type, 'shape');
    assert.equal(fields.shapeType, 'round-rect');
    assert.deepEqual(fields.fillColor, { color: 'blue6' });
    assert.deepEqual(fields.strokeColor, { color: 'gray12' });
    assert.equal(fields.strokeWidth, 2);
    assert.equal(fields.fixedSize, true);
    assert.equal(fields.width, 240);
    assert.equal(fields.height, 48);
    assert.equal(fields.zIndex, 1);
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
    assert.deepEqual(fields.strokeColor, { color: 'gray10' });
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
    assert.deepEqual(fields.fillColor, { color: 'red6' });
    assert.deepEqual(fields.strokeColor, { color: 'gray12' });
    assert.equal(fields.strokeWidth, 4);
    assert.equal(fields.shapeType, 'circle');
    assert.equal(fields.fixedSize, false);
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
      assert.deepEqual(fields.fillColor, { color: 'white6' });
    });

    it('preserves caller-supplied shapeType', () => {
      const { fields } = buildObjectFields(
        { type: 'shape', x: 0, y: 0, extraFields: { shapeType: 'round-rect' } },
        0
      );
      assert.equal(fields.shapeType, 'round-rect');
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
      assert.deepEqual(fields.strokeColor, { color: 'gray10' });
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
      // Non-object stores pass through EXACTLY as before.
      assert.deepEqual(content.documents, { 'doc-1': 'hello' });
      assert.deepEqual(content['task-card-statusesStore'], { 't-1': { done: false } });
      assert.deepEqual(content['delete-events-metaStore'], { seq: 7 });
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
      const { content } = await getBoardContent('raw-empty-board');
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
