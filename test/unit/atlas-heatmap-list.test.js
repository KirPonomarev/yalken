'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
function section(start, end) {
  const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

async function heatmapFixture({ sceneCount = 3, names = ['Ada', 'Boris', 'Cora', 'Dima', 'Elin', 'Faina', 'Gus'], sceneTexts = [] } = {}) {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasHeatmap } = await import('../../src/derived/atlas/deriveAtlasHeatmap.mjs');
  const projectId = 'heatmap-proof', first = 'tree-node-' + 'a'.repeat(32);
  const line = sceneTexts[0] ?? names.join(' ') + '.';
  const base = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId: first, title: 'First' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId: first, text: line } },
    ...names.map(name => ({ type: 'atlas.entity.create', payload: { projectId, entityId: name.toLowerCase(), name, entityKind: 'character' } })),
  ]);
  assert.equal(base.ok, true, JSON.stringify(base.error));
  const book = base.state.data.projects[projectId];
  book.sceneOrder = [first];
  for (let index = 1; index < sceneCount; index += 1) {
    const sceneId = 'tree-node-' + index.toString(16).padStart(32, '0');
    book.sceneOrder.push(sceneId);
    book.scenes[sceneId] = { id: sceneId, title: 'Scene ' + index, text: sceneTexts[index] ?? line };
  }
  const heatmap = deriveAtlasHeatmap({ coreState: base.state, params: { projectId, rowLimit: 10, columnLimit: 10, tileLimit: 64, listLimit: 16 } });
  assert.equal(heatmap.ok, true, JSON.stringify(heatmap.error));
  return heatmap.value;
}

function view(state) {
  const document = { createElement: tag => new Element(tag), activeElement: null };
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = {};
    constructor(tag) { super(); this.tag = tag; }
    appendChild(node) { this.children.push(node); }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    set innerHTML(value) {
      assert.equal(value, '');
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      this.replaceChildren();
    }
    setAttribute(key, value) { this.attrs[key] = value; }
    contains(node) { return this.all().includes(node); }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    querySelector(selector) {
      const match = /^\[data-([a-z-]+)\]$/.exec(selector);
      assert.ok(match, selector);
      const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      return this.all().find(node => Object.hasOwn(node.dataset, key)) || null;
    }
    focus() { if (document.activeElement === this) return; document.activeElement = this; this.dispatchEvent(new Event('focus')); }
    scrollIntoView(options) { this.scrollCalls = (this.scrollCalls || 0) + 1; this.scrollOptions = options; }
    key(key, ctrlKey = false) {
      const event = new Event('keydown', { cancelable: true }); event.key = key; event.ctrlKey = ctrlKey;
      this.dispatchEvent(event);
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  }
  document.body = new Element('body');
  document.activeElement = document.body;
  const host = new Element('div'), matrices = new Element('div'), matrixTab = new Element('button'), opener = new Element('button');
  matrixTab.dataset.atlasSurfaceButton = 'matrices';
  matrices.appendChild(opener);
  const requests = [];
  const ctx = vm.createContext({
    document, HTMLElement: Element, atlasHeatmapHost: host, atlasHeatmapShell: new Element('section'),
    atlasHeatmapState: state, atlasHeatmapExplicitOpen: true, atlasHeatmapPublication: { current: () => true },
    currentRightTab: 'atlas', currentAtlasSurface: 'heatmap', currentProjectId: state.projectId, currentDocumentId: 's',
    atlasPublicationEpoch: 0, currentTreeContentPublicationId: 'publication-a', localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    atlasSurfaceButtons: [matrixTab], atlasMatricesHost: matrices, ATLAS_HEATMAP_QUERY_ID: 'query.atlasHeatmap',
    setCurrentAtlasSurface(surface) { ctx.currentAtlasSurface = surface; },
    invokeWorkspaceQueryBridge(id, params) {
      assert.equal(id, 'query.atlasHeatmap');
      requests.push(structuredClone(params));
      return ctx.reply;
    },
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    applyAtlasResolvedSurfaceBinding() {},
    appendAtlasOverviewMetric(parent, name, value) {
      const metric = new Element('div'); metric.textContent = name + ': ' + value; parent.appendChild(metric);
    },
  });
  for (const [start, end] of [
    ['function normalizeAtlasMatrixAxis(', 'function normalizeAtlasMatrixTable('],
    ['function normalizeAtlasHeatmap(', 'function atlasMatrixCellValue('],
    ['function appendAtlasMatrixListRows(', 'function focusAtlasMatrixCell('],
    ['function appendAtlasOverviewSection(', 'function createAtlasWorkspacePostureControls('],
    ['function captureAtlasPublication(', 'function manualMapNumber('],
    ['function isAtlasHeatmapActive(', 'function normalizeAtlasTemporalLayout('],
  ]) vm.runInContext(section(start, end), ctx);
  return { ctx, host, document, matrixTab, opener, requests, Element };
}

function tabFocusView() {
  const { ctx, document, matrixTab, Element, requests } = view({ projectId: 'heatmap-proof' });
  const markup = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/index.html'), 'utf8');
  const surfaces = [...markup.matchAll(/data-atlas-surface-button="([^"]+)"/g)].map(([, id]) => id);
  const tabs = new Map(surfaces.map(id => [id, id === 'matrices' ? matrixTab : new Element('button')]));
  const writer = new Element('div');
  const frames = [];
  const focusCalls = [];
  for (const [id, button] of tabs) {
    button.dataset.atlasSurfaceButton = id;
    button.closest = selector => selector === '[data-atlas-surface-button]' ? button : null;
    button.classList = { toggle() {} };
    button.isConnected = true;
    const focus = button.focus.bind(button);
    button.focus = options => { focusCalls.push([id, options?.preventScroll]); focus(); };
  }
  Object.assign(ctx, {
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8' }, Element,
    ATLAS_SURFACE_IDS: surfaces, ATLAS_DEFERRED_SURFACE_IDS: ['heatmap', 'temporal', 'continuity'],
    ATLAS_SURFACE_PROVIDER_BY_ID: {}, ATLAS_CURRENT_SCENE_QUERY_ID: 'query.atlasCurrentScene',
    currentAtlasSurface: 'matrices', rightAtlasPanel: null, atlasSurfaceShells: [],
    atlasSurfaceButtons: [...tabs.values()], syncAtlasReachabilityOpenerState() {},
    atlasSurfaceNav: {
      addEventListener(type, handler) {
        // The EventTarget fixture has no DOM bubbling. Forward only the explicit nav inputs.
        for (const button of tabs.values()) button.addEventListener(type, handler);
      },
    },
    refreshActiveAtlasSurface() {}, requestAnimationFrame(callback) { frames.push(callback); },
  });
  vm.runInContext([
    section('function normalizeAtlasSurface(', 'function refreshActiveAtlasSurface('),
    section('function setCurrentAtlasSurface(', 'function syncInspectorStateSurface('),
    section('if (atlasSurfaceNav) {\n  atlasSurfaceNav.addEventListener', 'atlasCurrentSceneHost?.addEventListener('),
  ].join('\n'), ctx);
  ctx.syncAtlasSurfaceCompositionState();
  matrixTab.focus();
  matrixTab.key('ArrowLeft');
  assert.equal(document.activeElement, matrixTab);
  assert.equal(frames.length, 1);
  assert.equal(ctx.currentAtlasSurface, 'relation');
  assert.equal(tabs.get('relation').attrs['aria-selected'], 'true');
  focusCalls.length = 0;
  const runFrame = () => { frames.shift()(); assert.equal(frames.length, 0); assert.deepEqual(requests, []); };
  return { ctx, document, matrixTab, relation: tabs.get('relation'), heatmap: tabs.get('heatmap'), writer, focusCalls, runFrame };
}

test('a newer Heatmap click keeps focus when the older Atlas tab frame runs', () => {
  const { ctx, document, relation, heatmap, focusCalls, runFrame } = tabFocusView();
  heatmap.focus();
  heatmap.click();
  assert.equal(document.activeElement, heatmap);
  runFrame();
  assert.equal(ctx.currentAtlasSurface, 'heatmap');
  assert.equal(heatmap.attrs['aria-selected'], 'true');
  assert.equal(relation.attrs['aria-selected'], 'false');
  assert.deepEqual(focusCalls, [['heatmap', undefined]]);
  assert.equal(document.activeElement, heatmap);
});

test('an Atlas frame loses its focus claim when focus leaves and returns to Matrix', () => {
  const { ctx, document, matrixTab, relation, writer, focusCalls, runFrame } = tabFocusView();
  const events = [];
  for (const [name, element] of [['matrix', matrixTab], ['writer', writer]]) {
    for (const type of ['focusout', 'focusin']) element.addEventListener(type, () => events.push(`${name}:${type}`));
  }
  // Supply focus transitions as test input. Node's EventTarget delivers the events and manages listener lifetime.
  matrixTab.dispatchEvent(new Event('focusout'));
  writer.focus();
  writer.dispatchEvent(new Event('focusin'));
  assert.equal(document.activeElement, writer);
  writer.dispatchEvent(new Event('focusout'));
  matrixTab.focus();
  matrixTab.dispatchEvent(new Event('focusin'));
  assert.equal(document.activeElement, matrixTab);
  assert.deepEqual(events, ['matrix:focusout', 'writer:focusin', 'writer:focusout', 'matrix:focusin']);
  focusCalls.length = 0;
  runFrame();
  assert.equal(ctx.currentAtlasSurface, 'relation');
  assert.equal(relation.attrs['aria-selected'], 'true');
  assert.deepEqual(focusCalls, []);
  assert.equal(document.activeElement, matrixTab);
});

test('an uninterrupted Matrix owner lets the deferred Atlas frame focus Relation once', () => {
  const { ctx, document, relation, focusCalls, runFrame } = tabFocusView();
  runFrame();
  assert.equal(ctx.currentAtlasSurface, 'relation');
  assert.equal(relation.attrs['aria-selected'], 'true');
  assert.deepEqual(focusCalls, [['relation', true]]);
  assert.equal(document.activeElement, relation);
});

test('the heatmap displays all 16 supplied text rows and keeps them distinct from 21 tiles', async () => {
  const state = await heatmapFixture(), { ctx, host } = view(state);
  assert.equal(state.tilePacket.tiles.length, 21);
  assert.equal(state.summary.omittedTileCount, 0);
  assert.equal(state.degradedVisualFallback.length, 16);
  ctx.renderAtlasHeatmapState();
  const elements = host.all();
  const rows = elements.filter(node => node.className === 'right-rail-atlas-matrix-list-row');
  assert.equal(rows.length, 16);
  assert.equal(elements.filter(node => node.dataset.atlasHeatmapTile).length, 21);
  assert.ok(!elements.some(node => /clipped by matrix budget/.test(node.textContent || '')));
  for (let index = 0; index < rows.length; index += 1) {
    const supplied = state.degradedVisualFallback[index];
    assert.match(rows[index].children[0].textContent, new RegExp(supplied.entityName));
    assert.match(rows[index].children[0].textContent, new RegExp(supplied.sceneTitle));
    assert.match(rows[index].children[1].textContent, new RegExp(String(supplied.observationCount)));
    assert.match(rows[index].children[1].textContent, new RegExp(String(supplied.evidenceAnchorCount)));
  }
});

test('static text rows and the numeric grid have independent keyboard navigation with no data request', async () => {
  const state = await heatmapFixture(), { ctx, host, document, requests } = view(state);
  ctx.renderAtlasHeatmapState();
  const tiles = host.all().filter(node => node.dataset.atlasHeatmapTile), rows = host.all().filter(node => node.dataset.atlasHeatmapTextRow);
  assert.equal(tiles.length, 21);
  assert.equal(tiles.filter(node => node.tabIndex === 0).length, 1);
  tiles[0].focus();
  tiles[0].key('End', true);
  assert.equal(document.activeElement, tiles[20]);
  assert.equal(tiles[20].scrollCalls, 1);
  assert.equal(tiles[20].scrollOptions.inline, 'nearest');
  tiles[20].key('End', true);
  assert.equal(tiles[20].scrollCalls, 2);
  assert.equal(tiles.filter(node => node.tabIndex === 0).length, 1);
  tiles[20].key('Home');
  assert.equal(document.activeElement, tiles[18]);
  tiles[18].key('Home', true);
  assert.equal(document.activeElement, tiles[0]);
  tiles[0].key('ArrowDown');
  assert.equal(document.activeElement, tiles[3]);
  rows[0].focus();
  rows[0].key('End');
  assert.equal(document.activeElement, rows[15]);
  rows[15].key('ArrowUp');
  assert.equal(document.activeElement, rows[14]);
  assert.equal(requests.length, 0);
});

test('each heatmap request clears old metrics, ignores late sources, and recovers after save or failure', async () => {
  const state = await heatmapFixture(), { ctx, host, document, requests, Element } = view(state);
  ctx.renderAtlasHeatmapState();
  const oldHash = state.summary.heatmapHash.slice(0, 8);
  const stateB = { ...state, projectId: 'book-b', summary: { ...state.summary, heatmapHash: 'b'.repeat(64) } };
  ctx.currentProjectId = stateB.projectId;
  ctx.currentDocumentId = 'other-scene';
  ctx.currentTreeContentPublicationId = 'publication-b';
  let resolve;
  ctx.reply = new Promise(done => { resolve = done; });
  const held = ctx.refreshAtlasHeatmap();
  assert.equal(ctx.atlasHeatmapState.state, 'loading');
  assert.equal(ctx.atlasHeatmapState.summary.heatmapHash, '');
  assert.equal(ctx.atlasHeatmapState.summary.renderedTileCount, 0);
  assert.ok(!host.all().some(node => node.textContent === oldHash || node.dataset.atlasHeatmapTile));
  const editor = new Element('div');
  editor.focus();
  ctx.localDirty = true;
  ctx.localEditGeneration += 1;
  ctx.syncAtlasHeatmapAvailability();
  assert.equal(ctx.atlasHeatmapState.state, 'unavailable');
  assert.equal(host.querySelector('[data-atlas-heatmap-retry]').disabled, true);
  resolve({ atlasHeatmap: stateB });
  await held;
  assert.equal(ctx.atlasHeatmapState.state, 'unavailable');
  assert.equal(document.activeElement, editor);
  ctx.localDirty = false;
  ctx.lastAckedGeneration = ctx.localEditGeneration;
  ctx.syncAtlasHeatmapAvailability();
  assert.equal(host.querySelector('[data-atlas-heatmap-retry]').disabled, false);
  ctx.reply = Promise.resolve({ atlasHeatmap: stateB });
  await ctx.refreshAtlasHeatmap();
  assert.equal(ctx.atlasHeatmapState.summary.heatmapHash, stateB.summary.heatmapHash);
  assert.equal(ctx.atlasHeatmapState.state, 'ready');
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1], { projectId: 'book-b', explicitOpen: true, rowLimit: 10, columnLimit: 10, tileLimit: 64, listLimit: 16 });
  ctx.reply = Promise.reject(new Error('read failed'));
  await ctx.refreshAtlasHeatmap();
  assert.equal(ctx.atlasHeatmapState.state, 'unavailable');
  assert.equal(ctx.atlasHeatmapState.summary.heatmapHash, '');
  assert.equal(host.querySelector('[data-atlas-heatmap-retry]').disabled, false);
});

test('closing a pending map returns focus to matrices and a reopened map owns only its latest response', async () => {
  const state = await heatmapFixture(), { ctx, host, document, matrixTab, opener, requests, Element } = view(state);
  ctx.currentAtlasSurface = 'matrices';
  ctx.atlasHeatmapExplicitOpen = false;
  let resolveOld, resolveNew;
  ctx.reply = new Promise(done => { resolveOld = done; });
  opener.focus();
  ctx.openAtlasHeatmapSurface(opener);
  const close = host.querySelector('[data-atlas-heatmap-close]');
  assert.equal(document.activeElement, close);
  assert.equal(ctx.atlasHeatmapState.state, 'loading');
  close.click();
  assert.equal(ctx.atlasHeatmapExplicitOpen, false);
  assert.equal(ctx.currentAtlasSurface, 'matrices');
  assert.equal(document.activeElement, matrixTab);
  assert.equal(host.children.length, 0);

  ctx.reply = new Promise(done => { resolveNew = done; });
  ctx.openAtlasHeatmapSurface(opener);
  const editor = new Element('div');
  editor.focus();
  resolveOld({ atlasHeatmap: state });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.atlasHeatmapState.state, 'loading');
  assert.equal(document.activeElement, editor);
  resolveNew({ atlasHeatmap: state });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.atlasHeatmapState.state, 'ready');
  assert.equal(document.activeElement, editor);
  close.click();
  assert.equal(ctx.currentAtlasSurface, 'heatmap');
  assert.equal(requests.length, 2);
});

test('fallback limits count received observation rows independently of zero cells and viewport clipping', async () => {
  const full = ['Ada', 'Boris', 'Cora', 'Dima', 'Elin', 'Faina', 'Gus', 'Hugo', 'Iris', 'Jules', 'Kira', 'Lara', 'Mira'];
  for (const [options, expected] of [
    [{ names: [], sceneCount: 1 }, 0],
    [{ names: full.slice(0, 1), sceneCount: 1 }, 1],
    [{ names: full.slice(0, 4), sceneCount: 3 }, 12],
    [{ names: full, sceneCount: 1 }, 10],
    [{ names: full.slice(0, 7), sceneCount: 2, sceneTexts: [full.slice(0, 7).join(' '), full.slice(0, 6).join(' ')] }, 13],
    [{ names: full.slice(0, 4), sceneCount: 4 }, 16],
    [{ names: full, sceneCount: 8 }, 16],
    [{ names: full.slice(0, 4), sceneCount: 3, sceneTexts: ['Ada Boris.', 'Cora.', 'Dima.'] }, 4],
  ]) {
    const state = await heatmapFixture(options), { ctx, host } = view(state);
    ctx.renderAtlasHeatmapState();
    const rows = host.all().filter(node => node.dataset.atlasHeatmapTextRow);
    const cells = host.all().filter(node => node.dataset.atlasHeatmapTile);
    assert.equal(state.degradedVisualFallback.length, expected);
    assert.equal(rows.length, expected);
    assert.equal(cells.length, state.tilePacket.tiles.length);
    assert.ok(host.all().some(node => node.textContent?.includes(`Доступно ${expected} полученных строк`)));
    for (let index = 0; index < rows.length; index += 1) {
      const row = state.degradedVisualFallback[index];
      assert.ok(rows[index].children[1].textContent.includes(`Наблюдений ${row.observationCount} · якорей ${row.evidenceAnchorCount}`));
      assert.equal(rows[index].children[1].textContent.includes('вне показанной таблицы'), !row.visibleInHeatmap);
    }
    if (options.sceneTexts) assert.equal(cells.filter(cell => cell.textContent === '0').length, cells.length - expected);
  }
});

test('Escape from the active heatmap reaches its own exit before the narrow overlay', async () => {
  const state = await heatmapFixture(), { ctx, host, document, matrixTab, Element } = view(state);
  let capture, local;
  document.addEventListener = (name, handler, useCapture) => {
    assert.equal(name, 'keydown');
    assert.equal(useCapture, true);
    capture = handler;
  };
  host.addEventListener = (name, handler) => {
    assert.equal(name, 'keydown');
    local = handler;
  };
  Object.assign(ctx, {
    isLinkDialogOpen: () => false, activeNumberingDialog: null, configuratorPanel: null,
    leftRailOverlayOpen: false, rightRailOverlayOpen: true, atlasOverviewPublication: null,
    fullEnvironmentComposing: false, legacyCompositionActive: false,
    setRightRailOverlayOpen(open) { ctx.rightRailOverlayOpen = open; },
  });
  vm.runInContext(section("document.addEventListener('keydown', (event) => {\n  if (isLinkDialogOpen())",
    "document.addEventListener('selectionchange', syncAlignmentButtonsToSelection);"), ctx);
  vm.runInContext(section("atlasHeatmapHost?.addEventListener('keydown'", 'atlasContinuityLedgerHost?.addEventListener('), ctx);
  function openView() {
    ctx.currentAtlasSurface = 'heatmap';
    ctx.atlasHeatmapExplicitOpen = true;
    ctx.atlasHeatmapPublication = { current: () => true };
    ctx.atlasHeatmapState = state;
    ctx.rightRailOverlayOpen = true;
    ctx.renderAtlasHeatmapState();
  }
  function escape(extra = {}) {
    let stopped = false;
    const event = {
      key: 'Escape', target: document.activeElement, ...extra, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; }, stopPropagation() { stopped = true; },
    };
    capture(event);
    if (!stopped && host.contains(event.target)) local(event);
    return event.defaultPrevented;
  }
  for (const selector of ['[data-atlas-heatmap-text-row]', '[data-atlas-heatmap-tile]']) {
    openView();
    host.querySelector(selector).focus();
    assert.equal(escape(), true);
    assert.equal(ctx.rightRailOverlayOpen, true);
    assert.equal(ctx.currentAtlasSurface, 'matrices');
    assert.equal(document.activeElement, matrixTab);
  }
  openView();
  host.querySelector('[data-atlas-heatmap-text-row]').focus();
  for (const flags of [{ isComposing: true }, { keyCode: 229 }, { importSurfaceOwnsKeydown: true }, { exportSurfaceOwnsKeydown: true }]) {
    assert.equal(escape(flags), false);
    assert.equal(ctx.currentAtlasSurface, 'heatmap');
    assert.equal(ctx.rightRailOverlayOpen, true);
  }
  ctx.fullEnvironmentComposing = true;
  assert.equal(escape(), false);
  assert.equal(ctx.currentAtlasSurface, 'heatmap');
  ctx.fullEnvironmentComposing = false;
  ctx.isLinkDialogOpen = () => true;
  assert.equal(escape(), false);
  assert.equal(ctx.currentAtlasSurface, 'heatmap');
  ctx.isLinkDialogOpen = () => false;
  const outside = new Element('button');
  outside.focus();
  assert.equal(escape(), true);
  assert.equal(ctx.rightRailOverlayOpen, false);
  assert.equal(ctx.currentAtlasSurface, 'heatmap');
});
