'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const vm = require('node:vm');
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
  const signals = [];
  ipc.send = (channel, payload) => {
    if (channel === 'editor:paste-focus-state') signals.push(payload);
  };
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
  function publishDocument(payload) {
    assert.equal(ipc.emit('editor:set-text', {}, payload), true);
  }
  function publish(selectionRange) {
    publishDocument(selectionRange ? { ...scene, selectionRange } : scene);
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
  return { ...ui, publish, publishDocument, paint, read, currentRange, paintedRanges, loadProjectTree, signals };
}

test('ordinary blank publication enables the first paste-focus report', async () => {
  const reader = createReader();
  await reader.paint();
  assert.deepEqual(reader.signals, []);
  reader.publishDocument({ kind: 'empty', projectId: '', documentId: '', title: '', content: '', metaEnabled: false });
  await reader.paint();
  assert.deepEqual(reader.signals, [{ focused: false }]);
  reader.publish();
  await reader.paint();
  assert.equal(reader.read().documentId, scene.documentId);
  assert.deepEqual(reader.signals, [{ focused: false }]);
});

test('cold Tiptap publication keeps early paste focus and blur off the bridge', () => {
  const source = readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
  const receiver = source.indexOf('window.electronAPI.onEditorSetText((payload) => {');
  function slice(from, to, startAt = 0) {
    const start = source.indexOf(from, startAt);
    const end = source.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, from);
    return source.slice(start, end);
  }
  const focus = slice('function isEditorPasteTargetFocused()', 'const statusElement');
  const rejectShape = slice('    if (isTiptapMode && !initialDocumentAdopted', '    treeDetachedOrigin = null;', receiver);
  const parseAndApply = slice('    const parsed = treeContentParsed || parseDocumentContent(content);',
    '    const replaceSearch', receiver);
  const accept = slice('    if (!initialDocumentAdopted) {', '    void hydrateFullEnvironmentForProject', receiver);
  class Control {
    constructor(tagName, type) {
      Object.assign(this, { tagName, type, isConnected: true, readOnly: false });
    }
    closest() { return null; }
    matches() { return false; }
  }
  const signals = [];
  const frames = [];
  const refusals = [];
  const window = new EventTarget();
  const document = new EventTarget();
  document.activeElement = new Control('BUTTON');
  document.hasFocus = () => true;
  Object.assign(window, {
    requestAnimationFrame: callback => frames.push(callback),
    electronAPI: { notifyEditorPasteFocusState: value => signals.push(value) },
  });
  const context = vm.createContext({
    window, document, HTMLElement: Control, isTiptapMode: true, initialDocumentFailureStatus: null,
    currentDocumentId: null, currentProjectId: null,
    editor: { dataset: {}, removeAttribute() {} },
    primaryTiptapEditor: {
      setEditable(value) { assert.equal(value, true); assert.deepEqual(signals, []); },
    },
    parseDocumentContent: content => content === 'invalid' ? { issue: 'invalid' } : { doc: {}, text: content },
    handleDocumentContentParseIssue() {},
    holdInitialDocumentFailure: detail => refusals.push(detail),
    shouldUseCentralSheetLargePayloadFastPath: () => false,
    setTiptapDocumentSnapshot: value => value.text !== 'unavailable',
  });
  vm.runInContext(`${focus}
    function publish(payload) {
      ${rejectShape}
      const { content, documentId, projectId } = payload;
      const treeContentParsed = null;
      const hasDocumentId = true, hasKind = true, hasProjectId = true;
      const normalizeProjectId = value => value;
      ${parseAndApply}
      ${accept}
    }`, context);
  const healthy = { kind: 'scene', projectId: 'project-ba08b2a0-5df4-4a07-b588-2a554f6190ef',
    documentId: 'tree-node-e0aa5baab728a9c61b4357cfa0d8da70', content: 'Другая сохранённая здоровая книга 🌳' };
  context.publish({ ...healthy, kind: '' });
  context.publish({ ...healthy, content: 'invalid' });
  context.publish({ ...healthy, content: 'unavailable' });
  assert.equal(refusals.length, 2);
  document.dispatchEvent(new Event('focusin'));
  window.dispatchEvent(new Event('blur'));
  document.dispatchEvent(new Event('focusout'));
  assert.deepEqual(signals, []);

  document.activeElement = new Control('INPUT', 'text');
  context.publish(healthy);
  assert.deepEqual(signals, [true], 'adoption reads the current focus after making the editor editable');
  while (frames.length) frames.shift()();
  assert.deepEqual(signals, [true], 'old focusout must not survive adoption');
  window.dispatchEvent(new Event('blur'));
  window.dispatchEvent(new Event('focus'));
  document.activeElement = new Control('BUTTON');
  document.dispatchEvent(new Event('focusout'));
  while (frames.length) frames.shift()();
  assert.deepEqual(signals, [true, false, true, false]);
});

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
