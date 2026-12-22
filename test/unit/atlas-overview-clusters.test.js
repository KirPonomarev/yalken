'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
function section(from, to) {
  const start = source.indexOf(from), end = source.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, from);
  return source.slice(start, end);
}

async function overview(count, connected = false, limit = 20) {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasOverview } = await import('../../src/derived/atlas/deriveAtlasOverview.mjs');
  const projectId = 'lights', sceneId = 'pier-0';
  const names = Array.from({ length: count }, (_, i) => 'Star' + String.fromCharCode(i + 65));
  const result = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId, title: 'Shore' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId, text: connected ? 'StarA StarB.' : 'StarA.' } },
    ...names.map(name => ({
      type: 'atlas.entity.create', payload: { projectId, entityId: name.toLowerCase(), name, entityKind: 'character' },
    })),
  ]);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const project = result.state.data.projects[projectId];
  project.sceneOrder = [sceneId];
  names.slice(1).forEach((name, i) => {
    const id = 'pier-' + (i + 1);
    project.scenes[id] = { id, title: id, text: name + '.' };
    project.sceneOrder.push(id);
  });
  const reply = deriveAtlasOverview({ coreState: result.state, params: { projectId, limit } });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return reply.value;
}

function view(state) {
  const document = { createElement: tag => new Element(tag), activeElement: null };
  class Element extends EventTarget {
    children = [];
    dataset = {};
    isConnected = true;
    constructor(tag) { super(); this.tag = tag; }
    appendChild(child) { this.children.push(child); child.parentElement = this; }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    replaceChildren() { this.children.forEach(child => { child.parentElement = null; }); this.children = []; }
    setAttribute(key, value) { this[key] = value; }
    focus() { document.activeElement = this; this.dispatchEvent(new Event('focus')); }
    key(key, flags = {}) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key, ...flags });
      this.dispatchEvent(event);
      return event.defaultPrevented;
    }
  }
  const host = new Element('div');
  const context = vm.createContext({
    document, host, state, atlasOverviewState: state, atlasOverviewPublication: {},
    checkAtlasOverviewAction: publication => publication === context.atlasOverviewPublication,
  });
  vm.runInContext([
    section('function appendAtlasOverviewRow(', 'function createAtlasWorkspacePostureControls('),
    section('function appendAtlasOverviewGraph(', 'function renderAtlasOverviewState('),
    'appendAtlasOverviewGraph(host, state);',
  ].join('\n'), context);
  const [info, list] = host.children[0].children[1].children;
  return { context, document, info: info.children.map(n => n.textContent), rows: list.children };
}

test('overview reads every returned graph group in provider order, separate from the graph and workspace limits', async () => {
  for (const [count, limit] of [[1,20], [4,20], [5,20], [10,20], [21,20], [10,5]]) {
    const state = await overview(count, false, limit);
    const before = structuredClone(state);
    const { info, rows } = view(state);
    assert.equal(info[0], 'Получено групп ' + Math.min(count, limit) + ' из ' + count);
    assert.equal(rows.length, Math.min(count, limit));
    state.graphPreview.clusters.forEach((cluster, i) => {
      const row = rows[i];
      assert.equal(row.dataset.atlasGraphCluster, cluster.clusterId);
      assert.equal(row.children[0].textContent, '№' + (i + 1) + ' · Отдельный узел');
      assert.equal(row.children[1].textContent, 'Индекс ' + cluster.ordinal + ' · Узлов 1 · рёбер 0');
      assert.equal(row.children[2].textContent, cluster.clusterId);
    });
    assert.deepEqual(state, before);
  }
});

test('connected groups and individual nodes remain distinct when graph limits or totals disagree', async () => {
  const state = await overview(7, true);
  assert.equal(state.graphPreview.clusterCount, 6);
  const { rows } = view(state);
  const linked = rows.find(row => row.children[0].textContent.includes('Связная группа'));
  assert.ok(linked.children[1].textContent.endsWith('Узлов 2 · рёбер 1'));
  for (const clusterCount of [undefined, 0, 3, 10]) {
    const graphPreview = { ...state.graphPreview, clusterCount, omittedNodeCount: 9, omittedEdgeCount: 13 };
    const ui = view({ ...state, graphPreview });
    assert.deepEqual(ui.info, ['Получено групп 6 · Всего неизвестно', 'Узлов 7 · рёбер 1',
      'За пределами графа · узлов 9 · рёбер 13']);
    assert.equal(ui.rows.length, 6);
  }
  const empty = view({ ...state, graphPreview: { state: 'empty', clusters: [] } });
  assert.match(empty.info[0], /Получено групп 0 · Всего неизвестно/);
  assert.equal(empty.rows[0].textContent, 'В ответе нет групп');
});

test('graph keys stay local to the visible publication and preserve native tabbing and composition', async () => {
  const { rows, document, context } = view(await overview(7));
  assert.ok(rows.every(row => row.tabIndex === 0 && row.role === 'listitem'));
  rows[0].focus();
  for (const [key, index] of [['End', 6], ['ArrowUp', 5], ['ArrowUp', 4], ['ArrowDown', 5], ['Home', 0]]) {
    assert.equal(document.activeElement.key(key), true);
    assert.equal(document.activeElement, rows[index]);
  }
  assert.equal(rows[0].key('Tab'), false);
  assert.equal(rows[0].key('Tab', { shiftKey: true }), false);
  assert.equal(rows[0].key('End', { isComposing: true }), false);
  assert.equal(rows[0].key('End', { metaKey: true }), false);
  context.atlasOverviewPublication = {};
  assert.equal(rows[0].key('End'), false);
  assert.equal(document.activeElement, rows[0]);
});

function bindEditor(ui) {
  const { context: ctx, document } = ui;
  const frames = [], calls = [], noop = () => {};
  const editor = document.createElement('editor');
  Object.assign(ctx, {
    currentRightTab: 'atlas', currentAtlasSurface: 'overview',
    currentProjectId: 'lights', atlasOverviewHost: ctx.host,
    HTMLElement: editor.constructor, treeContainer: { querySelector: () => null },
    requestAnimationFrame: fn => frames.push(fn), currentDocumentId: 'scene-00',
    flowModeState: {}, localEditGeneration: 0, atlasPublicationEpoch: 0, localDirty: false,
    focusEditorSurface(position, options) {
      calls.push(position);
      if (options?.immediate) editor.focus();
      else frames.push(() => editor.focus());
    },
    clearProjectSearchSaveFailureStatus: noop, resetOrdinarySavePresentation: noop,
    updateStatusText: noop, clearPeriodicBackupStatus: noop, invokeSaveLifecycleSignalBridge: noop,
    updateSaveStateText: noop, updatePerfHintText: noop, updateInspectorSnapshot: noop,
    syncVisibleAuthoringSurfacesSurface: noop, scheduleAutoSave: noop,
  });
  vm.runInContext([
    section('function scheduleActiveTreeRowReveal(', 'function getEffectiveDocumentId('),
    section('let atlasDossierEvidenceRequest = null;', 'async function openAtlasDossierEvidenceInScene('),
    section('function invalidateAtlasPublications(', 'function captureAtlasPublication('),
    section('function markAsModified(', 'function normalizeFontWeightPreset('),
  ].join('\n'), ctx);
  return { editor, frames, calls };
}

test('restoring the tree respects focus in the current graph and the Locate reservation', async () => {
  const state = await overview(7);
  for (const timing of ['before', 'between', 'after', 'outside', 'reserved']) {
    const ui = view(state), { context: ctx, document } = ui;
    const { editor, frames, calls } = bindEditor(ui);
    const group = ui.rows[4];
    if (timing === 'before') group.focus();
    if (timing === 'reserved') {
      vm.runInContext("atlasDossierEvidenceRequest = { focusTarget: { projectId: currentProjectId, epoch: 0, origin: currentDocumentId } }", ctx);
    }
    ctx.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
    frames.shift()();
    if (timing === 'between') group.focus();
    frames.shift()();
    if (timing === 'after') group.focus();
    while (frames.length) frames.shift()();
    if (timing === 'reserved') assert.deepEqual(calls, []);
    else assert.ok(document.activeElement === (timing === 'outside' ? editor : group), timing);
  }
});

test('editing or invalidating a publication retires graph totals and rows without displacing other controls', async () => {
  const state = await overview(7);
  for (const reason of ['edit', 'context']) {
    const ui = view(state), { context: ctx, document } = ui;
    const { editor } = bindEditor(ui);
    const details = ctx.host.children[0];
    const search = document.createElement('input');
    ctx.host.appendChild(search);
    editor.focus();
    if (reason === 'edit') ctx.markAsModified();
    else ctx.invalidateAtlasPublications(true);
    assert.equal(details.children[1].children.length, 0, reason);
    assert.match(details.children[0].textContent, /устарел/);
    assert.ok(ctx.host.children.includes(search));
    assert.equal(document.activeElement, editor);
  }
});
