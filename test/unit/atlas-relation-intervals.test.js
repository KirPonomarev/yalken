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

async function dossier(gaps) {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasRelationDossier } = await import('../../src/derived/atlas/deriveAtlasRelationDossier.mjs');
  const projectId = 'lights', sceneId = 'scene-00';
  const result = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId, title: 'Shore' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId, text: 'Ada Boris.' } },
    ...['Ada', 'Boris'].map(name => ({
      type: 'atlas.entity.create', payload: { projectId, entityId: name.toLowerCase(), name, entityKind: 'character' },
    })),
  ]);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const project = result.state.data.projects[projectId];
  project.sceneOrder = [sceneId];
  for (let n = 1; n <= 16; n++) {
    const id = 'scene-' + String(n).padStart(2, '0');
    const text = n % 2 === 0 || n > gaps ? 'Ada Boris.' : n === gaps ? 'Boris.' : 'Sea.';
    project.scenes[id] = { id, title: id, text };
    project.sceneOrder.push(id);
  }
  const reply = deriveAtlasRelationDossier({
    coreState: result.state, params: { projectId, leftEntityId: 'ada', rightEntityId: 'boris', limit: 8 },
  });
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  return reply.value;
}

function view(state) {
  const document = { createElement: tag => new Element(tag), activeElement: null };
  class Element extends EventTarget {
    children = [];
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    dataset = {};
    isConnected = true;
    constructor(tag) { super(); this.tag = tag; }
    appendChild(child) { this.children.push(child); child.parentElement = this; }
    replaceChildren() { this.children.splice(0).forEach(n => { n.isConnected = false; }); }
    append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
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
    document, host, state, atlasRelationDossierHost: host, atlasRelationDossierState: state, currentProjectId: state.projectId,
    atlasSelectedRelation: { pairId: state.selectedPairId }, currentRightTab: 'atlas', currentAtlasSurface: 'relation',
    captureAtlasPublication: () => () => !context.retired,
  });
  vm.runInContext([
    section('function appendAtlasOverviewRow(', 'function createAtlasWorkspacePostureControls('),
    section('let atlasRelationHistoryView = null;', 'function renderAtlasRelationDossierState('),
    "appendAtlasRelationHistory(host, state, 'timeline'); appendAtlasRelationHistory(host, state, 'absence');",
  ].join('\n'), context);
  const [timeline, absence] = host.children;
  return { context, document, timeline, absence };
}

test('the pair rail reads the ordered projection including gaps seven and eight without implying a book total', async () => {
  for (const n of [0, 1, 6, 7, 8, 12]) {
    const state = await dossier(n);
    assert.equal(state.absenceContext.length, Math.min(n, 8));
    assert.equal(state.summary.absenceIntervalCount, state.absenceContext.length);
    assert.equal(state.timelineRows.length, 8);
    const before = structuredClone(state);
    const { timeline, absence } = view(state);
    assert.match(timeline.children[0].textContent, new RegExp('8 из ' + state.summary.sceneCount));
    assert.match(absence.children[0].textContent, /Общее число неизвестно/);
    const rows = absence.children[1].children;
    if (!n) assert.equal(rows[0].children[0].textContent, 'В ответе нет строк');
    else assert.equal(rows.length, Math.min(n, 8));
    state.absenceContext.forEach((row, i) => {
      const [name, range, size] = rows[i].children.map(node => node.textContent);
      assert.ok(name.includes(row.entityId));
      assert.ok(range.endsWith(row.startSceneOrdinal + '–' + row.endSceneOrdinal));
      assert.ok(size.endsWith('· ' + row.length));
    });
    state.timelineRows.forEach((row, i) => {
      const [scene, observations, anchors] = timeline.children[1].children[i].children.map(node => node.textContent);
      assert.ok(scene.endsWith(row.sceneOrdinal + ' · ' + row.sceneId));
      assert.ok(observations.endsWith(row.leftObservationCount + ' / ' + row.rightObservationCount));
      assert.ok(anchors.endsWith('· ' + row.evidenceAnchorIds.length));
    });
    assert.deepEqual(state, before);
  }
});

test('local reading keeps both lists separate, respects native tabbing and leaves a new dossier alone', async () => {
  const ui = view(await dossier(8));
  for (const section of [ui.timeline, ui.absence]) {
    const rows = section.children[1].children;
    assert.equal(section.children[1].role, 'list');
    assert.ok(rows.every(row => row.role === 'listitem' && row.tabIndex === 0));
    rows[0].focus();
    for (const [key, index] of [['End', 7], ['ArrowUp', 6], ['ArrowDown', 7], ['Home', 0]]) {
      assert.equal(ui.document.activeElement.key(key), true);
      assert.equal(ui.document.activeElement, rows[index]);
    }
    assert.equal(rows[0].key('Tab'), false);
    assert.equal(rows[0].key('Tab', { shiftKey: true }), false);
    assert.equal(rows[0].key('End', { isComposing: true }), false);
    assert.equal(rows[0].key('ArrowDown', { ctrlKey: true }), false);
  }
  const first = ui.document.activeElement;
  ui.context.atlasRelationDossierState = structuredClone(ui.context.state);
  assert.equal(first.key('End'), false);
  assert.equal(ui.document.activeElement, first);
});

test('stale interactions retire both lists without moving focus or inventing totals and zeroes', async () => {
  const state = await dossier(7);
  delete state.relation.sceneCount;
  Object.assign(state.timelineRows[0], { leftObservationCount: 0, rightObservationCount: null, evidenceAnchorIds: [] });
  const ui = view(state);
  const first = ui.timeline.children[1].children[0];
  assert.match(ui.timeline.children[0].textContent, /Общее число неизвестно/);
  assert.match(first.children[0].textContent, /Индекс сцены 0 · scene-00/);
  assert.ok(first.children[1].textContent.endsWith('0 / неизвестно'));
  assert.ok(first.children[2].textContent.endsWith('· 0'));
  first.focus();
  ui.context.retired = true;
  assert.equal(first.key('End'), false);
  assert.equal(ui.document.activeElement, first);
  for (const section of [ui.timeline, ui.absence]) {
    assert.match(section.children[0].textContent, /Досье устарело/);
    assert.equal(section.children[1].children.length, 0);
  }
});

function bindEditor(ui) {
  const { context: ctx, document } = ui;
  const frames = [], calls = [], noop = () => {};
  const editor = document.createElement('editor');
  Object.assign(ctx, {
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

test('tree restoration leaves either visible history list in focus before, between and after its frames', async () => {
  const state = await dossier(8);
  for (const kind of ['timeline', 'absence']) {
    for (const timing of ['before', 'between', 'after', 'outside', 'reserved']) {
      const ui = view(state), { context: ctx, document } = ui;
      const { editor, frames, calls } = bindEditor(ui);
      const row = ui[kind].children[1].children[6];
      if (timing === 'before') row.focus();
      if (timing === 'reserved') {
        vm.runInContext("atlasDossierEvidenceRequest = { focusTarget: { projectId: currentProjectId, epoch: 0, origin: currentDocumentId } }", ctx);
      }
      ctx.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
      frames.shift()();
      if (timing === 'between') row.focus();
      frames.shift()();
      if (timing === 'after') row.focus();
      while (frames.length) frames.shift()();
      if (timing === 'reserved') assert.deepEqual(calls, []);
      else if (timing === 'outside') assert.equal(document.activeElement, editor);
      else assert.ok(document.activeElement === row, kind + ' ' + timing);
    }
  }
});

test('both history sections drop stale content immediately on input or publication invalidation', async () => {
  for (const reason of ['edit', 'invalidate']) {
    const ui = view(await dossier(8)), { context: ctx, document } = ui;
    const { editor } = bindEditor(ui);
    const neighbor = document.createElement('button');
    ctx.host.appendChild(neighbor);
    editor.focus();
    if (reason === 'edit') ctx.markAsModified();
    else ctx.invalidateAtlasPublications(true);
    for (const list of [ui.timeline, ui.absence]) {
      assert.equal(list.children[1].children.length, 0, reason);
      assert.match(list.children[0].textContent, /Досье устарело/);
    }
    assert.ok(ctx.host.children.includes(neighbor));
    assert.equal(document.activeElement, editor);
  }
});
