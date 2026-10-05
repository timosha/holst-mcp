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
} from '../src/logic.js';
import { buildObjectFields } from '../src/holst.js';
import { clearStaleSingletonLocks } from '../src/cdp.js';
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
    assert.equal(fields.parentId, null, 'parentId must be null');
    assert.equal(fields.updated, null, 'updated must be null');
    assert.ok(fields.created && fields.created.a === 0, 'created must be core value');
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
