// Unit tests for pure logic — no browser, no Holst, no network.
// Run: node --test test/unit.test.js

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createBoardCache,
  stripTags,
  flattenBoardItems,
  findNearestSection,
  buildBoardSummary,
  searchInBoardContent,
} from '../src/logic.js';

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
