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

async function timeline(days) {
  const { applyCoreSequence, createInitialCoreState, CORE_COMMAND_IDS } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasTemporalLayout } = await import('../../src/derived/atlas/deriveAtlasTemporalLayout.mjs');
  const projectId = 'lights';
  const ids = days.map((_, i) => 'tree-node-' + (i + 1).toString(16).padStart(32, '0'));
  const book = applyCoreSequence(createInitialCoreState(), [
    { type: CORE_COMMAND_IDS.PROJECT_CREATE, payload: { projectId, sceneId: ids[0], title: 'Pier' } },
  ]);
  assert.equal(book.ok, true, JSON.stringify(book.error));
  const project = book.state.data.projects[projectId];
  project.sceneOrder = ids;
  for (const id of ids.slice(1)) project.scenes[id] = { id, title: 'Pier', text: '' };
  const exact = dayIndex => {
    const point = { pointKind: 'ordinalDay', dayIndex };
    return { rangeKind: 'exact', start: point, end: point };
  };
  const written = applyCoreSequence(book.state, ids.map((sceneId, i) => ({
    type: CORE_COMMAND_IDS.ATLAS_SCENE_TEMPORAL_ANCHOR_SET,
    payload: { projectId, sceneId, storyRange: exact(days[i]), narrativeRange: exact(i) },
  })));
  assert.equal(written.ok, true, JSON.stringify(written.error));
  const result = deriveAtlasTemporalLayout({
    coreState: written.state, params: { projectId, explicitOpen: true, sceneLimit: 48, segmentLimit: 32 },
  });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
}

function render(state) {
  const calls = [], document = { createElement: tag => new Element(tag), activeElement: null };
  class Element extends EventTarget {
    children = [];
    dataset = {};
    style = { setProperty(key, value) { this[key] = value; } };
    constructor(tag) { super(); this.tag = tag; }
    appendChild(child) { this.children.push(child); }
    append(...items) { this.children.push(...items); }
    setAttribute(key, value) { this[key] = value; }
    contains(node) { return this === node || this.children.some(n => n.contains(node)); }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    matches(selector) { return selector === '[data-atlas-temporal-event]' && Boolean(this.dataset.atlasTemporalEvent); }
    closest(selector) { return this.matches(selector) ? this : null; }
    querySelectorAll(selector) { return this.all().filter(n => n.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0]; }
    focus() { document.activeElement = this; this.dispatchEvent(new Event('focus')); }
  }
  const host = new Element('div');
  const context = vm.createContext({
    document, Element, HTMLElement: Element, HTMLButtonElement: Element,
    atlasTemporalLayoutHost: host, atlasTemporalLayoutShell: null, atlasTemporalLayoutKeyboardBound: false,
    atlasTemporalLayoutExplicitOpen: true, atlasTemporalLayoutOpening: false, atlasTemporalLayoutState: state,
    currentProjectId: state.projectId, currentRightTab: 'atlas', atlasTemporalLayoutPublication: () => true,
    localDirty: false, lastAckedGeneration: 1, localEditGeneration: 1, isAtlasSurfaceActive: () => true,
    treeRoot: {}, treeMutationProjection: { projectId: state.projectId, treeRevision: 1 },
    EXTRA_COMMAND_IDS: { PROJECT_DOCUMENT_OPEN: 'open' }, isNavigatorContextCommandAvailable: () => true,
    findTreeNodeById: (_, id) => ({ id }), getEffectiveDocumentId: node => node.id, getEffectiveDocumentKind: () => 'scene',
    openDocumentNode: async node => { calls.push(node.id); return true; },
    applyAtlasResolvedSurfaceBinding() {}, appendAtlasTemporalAuthorControls: () => ({}),
    appendAtlasTemporalSceneTime() {}, updateStatusText() {},
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function normalizeAtlasTemporalLayout(', 'function invalidateAtlasTemporalSceneTime('),
    section('function focusAtlasTemporalEvent(', 'function closeAtlasTemporalLayoutSurface('),
    'renderAtlasTemporalLayoutState()',
  ].join('\n'), context);
  const markers = host.querySelectorAll('[data-atlas-temporal-event]');
  const rows = host.all().filter(node => node.className === 'right-rail-atlas-temporal-list-row');
  function key(key, flags = {}) {
    context.handleAtlasTemporalLayoutKeydown({ key, target: document.activeElement, preventDefault() {}, ...flags });
  }
  return { context, host, document, markers, rows, calls, key };
}

test('equal and nearby times share their actual axis and use separate tracks without changing the budget', async () => {
  for (const days of [[4], [4, 4], [0, 0, 1, 50, 50, 51, 100, 100], Array(48).fill(7), Array(50).fill(7)]) {
    const state = await timeline(days);
    const before = structuredClone(state);
    const { markers, rows } = render(state);
    assert.equal(markers.length, Math.min(48, days.length));
    assert.equal(state.listParity.omittedRowCount, days.length - markers.length);
    assert.equal(rows.length, markers.length);
    const labels = new Set();
    markers.forEach((marker, index) => {
      const event = state.layoutPacket.events[index];
      const id = event.sceneId;
      assert.equal(marker.dataset.atlasTemporalSceneId, id);
      assert.equal(rows[index].dataset.atlasTemporalSceneId, id);
      assert.equal(marker.style['--atlas-temporal-x'], event.xPercent + '%');
      assert.ok(marker['aria-label'].includes(event.ariaLabel));
      assert.ok(rows[index].children[0].textContent.startsWith('№' + marker.textContent + ' · '));
      labels.add(marker['aria-label']);
      for (let i = 0; i < index; i++) {
        const previous = state.layoutPacket.events[i];
        if (Math.abs(event.xPercent - previous.xPercent) < 3) {
          assert.notEqual(markers[i].style['--atlas-temporal-marker-row'], marker.style['--atlas-temporal-marker-row']);
        }
      }
    });
    assert.equal(labels.size, markers.length);
    assert.deepEqual(state, before);
  }
});

test('roving keys start at the actual marker, retain tab order and open only the requested saved scene', async () => {
  const ui = render(await timeline([7, 7, 7, 7, 7]));
  const { markers, rows, calls, document, key, context } = ui;
  markers[3].focus();
  for (const [press, index] of [['ArrowLeft', 2], ['End', 4], ['Home', 0], ['ArrowRight', 1]]) {
    key(press);
    assert.equal(document.activeElement, markers[index]);
    assert.deepEqual(markers.filter(m => !m.tabIndex), [markers[index]]);
  }
  key('ArrowRight', { isComposing: true });
  key('Home', { ctrlKey: true });
  key('Enter', { repeat: true });
  assert.equal(document.activeElement, markers[1]);
  assert.deepEqual(calls, []);
  for (const press of ['Enter', ' ']) {
    key(press);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls.splice(0), [rows[1].dataset.atlasTemporalSceneId]);
  }
  for (const row of rows) assert.equal(await context.openAtlasTemporalLayoutScene(row), true);
  assert.deepEqual(calls.splice(0), markers.map(m => m.dataset.atlasTemporalSceneId));
  context.localDirty = true;
  assert.equal(await context.openAtlasTemporalLayoutScene(markers[2]), false);
  context.localDirty = false;
  context.atlasTemporalLayoutPublication = () => false;
  assert.equal(await context.openAtlasTemporalLayoutScene(rows[2]), false);
  assert.deepEqual(calls, []);
});

test('a tree read cannot open an earlier marker after the layout changes', async () => {
  const ui = render(await timeline([3, 3]));
  const { context, markers, calls } = ui;
  context.PROJECT_TREE_QUERY_ID = 'query.projectTree';
  context.findTreeNodeById = (root, id) => root.loaded && { id };
  let release;
  context.invokeWorkspaceQueryBridge = () => new Promise(resolve => { release = resolve; });
  const result = context.openAtlasTemporalLayoutScene(markers[0]);
  context.atlasTemporalLayoutState = structuredClone(context.atlasTemporalLayoutState);
  release({ ok: true, projectId: 'lights', treeRevision: 1, root: { loaded: true } });
  assert.equal(await result, false);
  assert.deepEqual(calls, []);
});
