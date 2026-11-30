'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const sourceMap = 'harbor', targetMap = 'ridge', sourceNode = 'dock', targetNode = 'orchard';
const portalId = 'harbor-ridge', wholePortalId = 'ridge-map';
const queryId = 'query.manualMapWorkbench';
const manuscript = 'Лена сверила маршрут 🧭.';
const plain = value => JSON.parse(JSON.stringify(value));

function section(start, end) {
  const i = source.indexOf(start), j = source.indexOf(end, i + start.length);
  assert.ok(i >= 0 && j > i, start);
  return source.slice(i, j);
}

const renderer = [
  section('function normalizeManualMapWorkbench(', '\nfunction getManualMapSelectedEdgeId('),
  section('function manualMapHasRetainedDraft(', '\nasync function refreshManualMapPortalTargets('),
  section('function renderManualMapToolbar(', "  const actionBar = document.createElement('div');") + '}\n',
  section('function renderManualMapList(', '\nfunction renderManualMapPortabilityCommandReadback('),
  section('function appendAtlasReportsRow(', '\nfunction renderAtlasReportsSavedQueriesState('),
  section('function captureManualMapControlContext(', '\nfunction renderManualMapCommandDraft('),
  section('function getManualMapEventGraph(', '\nfunction handleManualMapWorkbenchWheel('),
  section('async function refreshManualMapWorkbench(', '\nfunction getPlotSourceNavigationTarget('),
].join('\n');

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative), stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.ino, stat.mtimeNs, stat.ctimeNs,
      stat.isDirectory() ? null : createHash('sha256').update(fs.readFileSync(file)).digest('hex')];
  });
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  async function command(id, payload) {
    const wire = await host.invoke('ui:command-bridge', id, payload);
    assert.equal(wire.ok, true, JSON.stringify(wire.error || wire.value?.error));
    return wire.value;
  }
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName: 'Synthetic Portal Book' });
  const binding = { projectId, editorMode: 'tiptap' };
  await command('manualMap.create', { ...binding, mapId: sourceMap, title: 'Гавань' });
  await command('manualMap.create', { ...binding, mapId: targetMap, title: 'Хребет' });
  for (const [mapId, nodeId, label, x] of [
    [sourceMap, sourceNode, 'Причал · Сад', 0], [targetMap, 'bench', 'Скамейка', 0], [targetMap, targetNode, 'Сад 🌿', 80],
  ]) {
    await command('manualMap.node.add', { ...binding, mapId, nodeId, label, nodeKind: 'note', position: { x, y: 0 } });
  }
  for (const [id, label, targetNodeId] of [[portalId, 'К саду 🧭', targetNode], [wholePortalId, 'Весь хребет', '']]) {
    const { receipt } = await command('manualMap.portal.add', {
      ...binding, mapId: sourceMap, portalId: id, fromNodeId: sourceNode, targetMapId: targetMap, targetNodeId, label,
    });
    assert.equal(receipt.status, 'APPLIED');
  }
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, content: manuscript, plainText: manuscript, generation };
  assert.equal((await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
  await command('cmd.project.save', {});
  const book = path.join(host.documents, 'craftsman', 'Synthetic Portal Book');
  const scene = fs.readdirSync(book, { recursive: true }).find(file => file.startsWith('roman/') && file.endsWith('.txt'));
  assert.equal(fs.readFileSync(path.join(book, scene), 'utf8'), manuscript);
  return {
    book, host, projectId, documentId,
    query: mapId => host.invoke('ui:workspace-query-bridge', queryId, { projectId, mapId }),
    removeTarget: () => command('manualMap.node.delete', { ...binding, mapId: targetMap, nodeId: targetNode }),
  };
}

const deferred = () => {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
};

async function workbench(f, { compact = false, search = '', missingMap = false } = {}) {
  const [interaction, list, layout, viewport] = await Promise.all([
    import('../../src/derived/mindmap/manualMapInteraction.mjs'),
    import('../../src/derived/mindmap/manualMapListKeyboardParity.mjs'),
    import('../../src/derived/mindmap/manualMapLayoutScheduler.mjs'),
    import('../../src/derived/mindmap/manualMapViewportPlanner.mjs'),
  ]);
  const document = { activeElement: null, createElement: tag => new Element(tag) };
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase(); this.children = []; this.parentElement = null; this.attached = false;
      this.dataset = {}; this.attrs = {}; this.listeners = {}; this.classList = { add() {} }; this.disabled = false;
    }
    get isConnected() { return this.attached || this.parentElement?.isConnected === true; }
    getClientRects() { return this.isConnected && !this.closest('[hidden]') ? [{}] : []; }
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; }
    append(...children) { children.forEach(child => this.appendChild(child)); }
    clear() { this.children.forEach(child => { child.parentElement = null; }); this.children = []; }
    setAttribute(name, value) { this.attrs[name] = String(value); }
    removeAttribute(name) { delete this.attrs[name]; }
    getAttribute(name) {
      if (!name.startsWith('data-')) return this.attrs[name] ?? null;
      const key = name.slice(5).replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
      return this.dataset[key] ?? null;
    }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    matches(selector) {
      if (!selector.startsWith('[')) return this.tagName.toLowerCase() === selector;
      return [...selector.matchAll(/\[([a-z-]+)(?:="([^"]+)")?\]/g)].every(([, name, expected]) => {
        const value = this.getAttribute(name);
        return expected === undefined ? value !== null : value === expected;
      });
    }
    closest(selector) {
      for (let node = this; node; node = node.parentElement) {
        if (selector.split(',').some(part => node.matches(part.trim()))) return node;
      }
      return null;
    }
    walk() { return [this, ...this.children.flatMap(child => child.walk())]; }
    querySelectorAll(selector) { return this.walk().slice(1).filter(element => element.matches(selector)); }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    focus() { assert.ok(this.getClientRects().length && !this.disabled); document.activeElement = this; }
  }
  const host = new Element(compact ? 'aside' : 'div');
  host.attached = true;
  host.dataset[compact ? 'manualMapWorkbenchHost' : 'manualMapPlanHost'] = 'true';
  host.dataset.manualMapWorkbenchPlacement = compact ? 'right-rail-inspector' : 'plan-workspace';
  const initial = await f.query(sourceMap);
  if (missingMap) initial.manualMapWorkbench.graph.portals.find(portal => portal.id === portalId).target.mapId = 'missing-map';
  const queries = [], statuses = [];
  let nextGate;
  const ctx = vm.createContext({
    ...interaction, ...list, ...layout, ...viewport, initial, document, Element, HTMLElement: Element, host, compact,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    currentProjectId: f.projectId, currentDocumentId: f.documentId, currentTreeContentPublicationId: 'current', localEditGeneration: 1,
    currentRightTab: 'atlas', currentAtlasSurface: 'manualMap', atlasPublicationEpoch: 0, atlasJourneyDraftRevision: 0,
    atlasCommandPublicationSequence: 0, atlasQueryPublicationSequences: new Map(),
    manualMapDraftOwnership: 0, manualMapDraftRevision: 0, manualMapCommandDraft: null,
    manualMapLayoutMode: 'manual-fixed-position', MANUAL_MAP_LAYOUT_MODES: { HIERARCHY: 'hierarchy-derived-presentation' },
    MANUAL_MAP_DEFAULT_VIEWPORT: { x: -420, y: -260, width: 840, height: 520, zoom: 1 },
    MANUAL_MAP_VIEWPORT_LIMITS: { overscanPx: 220, maxNodes: 600, maxEdges: 900, labelZoomThreshold: 0.55 },
    MANUAL_MAP_WORKBENCH_QUERY_ID: queryId, manualMapPlanWorkspace: host, manualMapLayoutGeneration: 0,
    manualMapListState: { activeRowId: '' }, manualMapPinnedNodeIds: new Set(), manualMapSearchQuery: search, manualMapDragState: null,
    foldIncludes: (value, query) => value.includes(query), holdAuthorActionStatus: reason => statuses.push(reason),
    renderManualMapWorkbenchState() {
      host.clear();
      if (document.activeElement && !document.activeElement.isConnected) document.activeElement = null;
      if (ctx.manualMapWorkbenchState.state !== 'ready') return;
      vm.runInContext(`
        {
          const state = manualMapWorkbenchState, runtime = buildManualMapWorkbenchRuntimeModel(state);
          renderManualMapToolbar(host, state, runtime, { compact });
          renderManualMapList(host, runtime, { compact });
          renderManualMapPortabilityReadback(host, runtime, { compact, host });
        }
      `, ctx);
    },
    async invokeWorkspaceQueryBridge(id, payload) {
      assert.equal(id, queryId);
      const request = plain(payload), gate = nextGate;
      nextGate = null;
      assert.equal(request.projectId, f.projectId);
      queries.push(request.mapId);
      const reply = await f.query(request.mapId);
      if (gate) { gate.ready.release(); await gate.resume.promise; }
      return reply;
    },
  });
  vm.runInContext(renderer + `
    var manualMapWorkbenchState = normalizeManualMapWorkbench(initial.manualMapWorkbench);
    var manualMapTransientViewState = normalizeManualMapViewState({viewport: MANUAL_MAP_DEFAULT_VIEWPORT}, manualMapWorkbenchState.graph);
    renderManualMapWorkbenchState();
  `, ctx);
  const item = id => host.walk().find(element => element.dataset.itemId === id);
  const select = () => host.querySelector('[data-manual-map-selector]');
  const selectNode = id => ctx.handleManualMapWorkbenchClick({ target: item(id) });
  selectNode(sourceNode);
  return {
    button: (id = portalId) => host.walk().find(element => element.dataset.manualMapPortalOpen === id),
    selected: () => ctx.getManualMapSelectedNodeId(), map: () => ctx.manualMapWorkbenchState.mapId,
    search: () => ctx.manualMapSearchQuery, focus: () => document.activeElement, queries, statuses,
    pressFocused(key) {
      let handled = false;
      ctx.handleManualMapWorkbenchKeydown({ target: document.activeElement, key, preventDefault() { handled = true; } });
      return handled;
    },
    draft() { ctx.manualMapDraftOwnership++; ctx.manualMapCommandDraft = { state: 'draft', payload: { label: 'Черновик 🧭' } }; },
    draftValue: () => plain(ctx.manualMapCommandDraft), hide: () => host.setAttribute('hidden', ''),
    selectNode,
    async changeMap(mapId) {
      const control = select();
      control.value = mapId;
      control.listeners.change({ target: control });
      for (let i = 0; i < 200 && ctx.manualMapWorkbenchState.state !== 'ready'; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(ctx.manualMapWorkbenchState.state, 'ready');
      assert.equal(ctx.manualMapWorkbenchState.mapId, mapId);
    },
    holdReply() {
      nextGate = { ready: deferred(), resume: deferred() };
      return nextGate;
    },
    async activate(id = portalId) {
      const button = this.button(id);
      assert.equal(button?.tagName, 'BUTTON', 'saved portal needs a native activation button');
      assert.equal(button.type, 'button');
      assert.ok(button.textContent && button.getAttribute('aria-label'));
      button.focus();
      return button.listeners.click({ target: button });
    },
  };
}

test('PLAN and compact portal buttons select the exact target with one query and zero writes', async t => {
  const f = await fixture(t), before = snapshot(f.book);
  for (const compact of [false, true]) {
    const ui = await workbench(f, { compact, search: compact ? 'Сад' : 'Причал' });
    await ui.activate();
    assert.equal(ui.map(), targetMap);
    assert.equal(ui.selected(), targetNode);
    assert.equal(ui.search(), compact ? 'Сад' : '');
    assert.equal(ui.focus()?.dataset.itemId, targetNode);
    assert.equal(ui.pressFocused('Enter'), true);
    assert.equal(ui.selected(), targetNode);
    assert.deepEqual(ui.queries, [targetMap]);
  }
  assert.deepEqual(snapshot(f.book), before);
});

test('a portal for the whole map clears selection and focuses its current map selector', async t => {
  const f = await fixture(t);
  const ui = await workbench(f, { compact: true });
  await ui.activate(wholePortalId);
  assert.equal(ui.map(), targetMap);
  assert.equal(ui.selected(), '');
  assert.equal(ui.focus()?.dataset.manualMapSelector, 'true');
  assert.deepEqual(ui.queries, [targetMap]);
});

test('a removed node and the stock fallback for a missing map leave source state and bytes intact', async t => {
  const f = await fixture(t);
  await f.removeTarget();
  const before = snapshot(f.book);
  for (const missingMap of [false, true]) {
    const ui = await workbench(f, { search: 'Причал', missingMap });
    await ui.activate();
    assert.equal(ui.map(), sourceMap);
    assert.equal(ui.selected(), sourceNode);
    assert.equal(ui.search(), 'Причал');
    assert.strictEqual(ui.focus(), ui.button());
    assert.deepEqual(ui.queries, [missingMap ? 'missing-map' : targetMap]);
    assert.equal(ui.statuses.length, 1);
  }
  assert.deepEqual(snapshot(f.book), before);
});

test('a late answer cannot bind the old portal after A→B→A', async t => {
  const f = await fixture(t), ui = await workbench(f);
  assert.ok(ui.button(), 'saved portal needs an activation button');
  const gate = ui.holdReply(), pending = ui.activate();
  await gate.ready.promise;
  try {
    await ui.changeMap(targetMap);
    await ui.changeMap(sourceMap);
    ui.selectNode(sourceNode);
  } finally {
    gate.resume.release();
  }
  await pending;
  assert.equal(ui.map(), sourceMap);
  assert.equal(ui.selected(), sourceNode);
  assert.deepEqual(ui.queries, [targetMap, targetMap, sourceMap]);
  assert.deepEqual(ui.statuses, []);
});

test('a newly held draft or hidden PLAN invalidates a pending portal response', async t => {
  const f = await fixture(t), before = snapshot(f.book);
  for (const invalidate of [ui => ui.draft(), ui => ui.hide()]) {
    const ui = await workbench(f);
    assert.ok(ui.button(), 'saved portal needs an activation button');
    const gate = ui.holdReply(), pending = ui.activate();
    await gate.ready.promise;
    try {
      invalidate(ui);
    } finally {
      gate.resume.release();
    }
    await pending;
    assert.equal(ui.map(), sourceMap);
    assert.equal(ui.selected(), sourceNode);
    if (ui.draftValue()) assert.equal(ui.draftValue().payload.label, 'Черновик 🧭');
    assert.deepEqual(ui.queries, [targetMap]);
    assert.deepEqual(ui.statuses, []);
  }
  assert.deepEqual(snapshot(f.book), before);
});
