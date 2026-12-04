'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { mountRenderer } = require('../support/search-publication-renderer.cjs');

const scene = {
  projectId: 'published-range-synthetic-book',
  documentId: 'tree-node-' + 'a'.repeat(32),
  kind: 'scene',
  title: '01 Начало',
  content: 'Свет. Свет. é 🧭',
};
const first = { start: 0, end: 4 };
const later = { start: 6, end: 10 };

function createReader() {
  const ipc = new EventEmitter();
  let projectTree = null;
  ipc.invoke = async (channel, envelope) => {
    if (channel !== 'ui:workspace-query-bridge' || envelope.queryId !== 'query.projectTree') return null;
    const result = projectTree;
    projectTree = null;
    return result;
  };
  ipc.send = () => {};
  const frames = new Map();
  const paintedRanges = [];
  let nextFrame = 0;
  let painting = false;
  const ui = mountRenderer({
    ipc,
    crypto: webcrypto,
    mountMainContent: true,
    onFocus() {},
    onStatus() {},
    onRange(start, end, quote) {
      if (painting) paintedRanges.push({ start, end, quote });
    },
    requestFrame(callback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelFrame(id) { frames.delete(id); },
  });
  assert.equal(ipc.listenerCount('editor:set-text'), 1);
  function publish(selectionRange) {
    const payload = selectionRange ? { ...scene, selectionRange } : scene;
    assert.equal(ipc.emit('editor:set-text', {}, payload), true);
  }
  async function paint() {
    for (let turn = 0; turn < 10; turn += 1) {
      await nextTurn();
      if (frames.size === 0) return;
      for (const [id, callback] of [...frames]) {
        if (frames.delete(id)) {
          painting = true;
          try {
            callback(performance.now());
          } finally {
            painting = false;
          }
        }
      }
    }
    assert.fail('Renderer animation frames did not settle');
  }
  const read = () => ui.renderer.composeEditorSnapshot();
  const currentRange = () => ({ ...read().selectionRange });
  async function loadProjectTree(projectId) {
    projectTree = { ok: true, projectId, treeRevision: 0, lastMutation: null,
      root: { kind: 'roman-root', nodeId: 'roman', label: 'Рукопись', children: [] } };
    await ui.renderer.loadTree();
    assert.equal(projectTree, null);
  }
  return { ...ui, publish, paint, read, currentRange, paintedRanges, loadProjectTree };
}

test('published scene selection survives the Legacy editor panel frames', async () => {
  const explicit = createReader();
  explicit.publish();
  await explicit.paint();
  explicit.paintedRanges.length = 0;
  explicit.renderer.setSelectionRange(later.start, later.end);
  assert.deepEqual(explicit.currentRange(), later);
  explicit.publish(first);
  await explicit.paint();
  assert.deepEqual(explicit.currentRange(), first, 'the accepted source range must survive all frames');
  assert.deepEqual(explicit.paintedRanges, [{ ...first, quote: 'Свет' }]);
  assert.equal(explicit.readPresentation().editorFocused, true);
  assert.equal(explicit.read().documentId, scene.documentId);
  assert.equal(explicit.read().plainText, scene.content);

  const ordinary = createReader();
  ordinary.setScrollOffsets(173, 79);
  assert.deepEqual(ordinary.readPresentation(), { mainScrollTop: 173, editorScrollTop: 79, editorFocused: false });
  ordinary.publish();
  await ordinary.paint();
  const end = { start: scene.content.length, end: scene.content.length };
  assert.deepEqual(ordinary.readPresentation(), { mainScrollTop: 0, editorScrollTop: 0, editorFocused: true },
    'ordinary Open must still focus the editor and reset both scroll offsets');
  assert.deepEqual(ordinary.currentRange(), end, 'ordinary Open must still place the caret at the end');
  assert.deepEqual(ordinary.paintedRanges, [{ ...end, quote: '' }]);

  const superseded = createReader();
  superseded.publish(first);
  superseded.publish(later);
  await superseded.paint();
  assert.deepEqual(superseded.currentRange(), later);
  assert.deepEqual(superseded.paintedRanges, [{ ...later, quote: 'Свет' }],
    'a superseded publication must never install its range on the same scene');

  const edited = createReader();
  edited.publish(first);
  const oldGeneration = edited.read().generation;
  const draft = scene.content + '!';
  edited.renderer.setPlainText(draft);
  edited.renderer.markAsModified();
  const draftCaret = { start: 6, end: 6 };
  edited.renderer.setSelectionRange(draftCaret.start, draftCaret.end);
  await edited.paint();
  assert.equal(edited.read().generation, oldGeneration + 1);
  assert.equal(edited.read().plainText, draft);
  assert.deepEqual(edited.currentRange(), draftCaret, 'a deferred publication must not move the newer draft selection');
  assert.deepEqual(edited.paintedRanges, []);

  const changedBook = createReader();
  changedBook.publish();
  await changedBook.paint();
  changedBook.paintedRanges.length = 0;
  changedBook.publish(first);
  await changedBook.loadProjectTree('another-synthetic-book');
  assert.equal(changedBook.read().projectId, 'another-synthetic-book');
  assert.equal(changedBook.read().documentId, scene.documentId);
  await changedBook.paint();
  assert.deepEqual(changedBook.paintedRanges, [], 'the old book must not install a range after the active book changes');
});
