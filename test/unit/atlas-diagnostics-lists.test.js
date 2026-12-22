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

async function diagnosticsFixture(capabilitySnapshot) {
  const sceneCount = 3, names = ['Alex', 'Chris', 'David', 'Ekaterina', 'Flor', 'Grace', 'Harry'];
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasDiagnosticsStageAcceptance } = await import('../../src/derived/atlas/deriveAtlasDiagnosticsStageAcceptance.mjs');
  const projectId = 'diagnostics-example', first = 'tree-node-' + 'a'.repeat(32);
  const line = names.join(' ') + '.';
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
    book.scenes[sceneId] = { id: sceneId, title: 'Scene ' + index, text: line };
  }
  const diagnostics = deriveAtlasDiagnosticsStageAcceptance({ coreState: base.state, params: { projectId }, capabilitySnapshot });
  assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics.error));
  return diagnostics.value;
}

function view(state) {
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = {};
    constructor(tag) { super(); this.tag = tag; }
    appendChild(node) { node.parentElement = this; this.children.push(node); }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    contains(node) { return this.all().includes(node); }
    remove() {
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      this.parentElement.children = this.parentElement.children.filter(n => n !== this);
      this.parentElement = null;
    }
    set innerHTML(value) { assert.equal(value, ''); this.children.slice().forEach(n => n.remove()); }
    querySelectorAll(tag) { return this.all().filter(n => n.tag === tag); }
    querySelector(selector) {
      const match = /^\[data-([a-z-]+)\]$/.exec(selector);
      assert.ok(match, selector);
      const key = match[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return this.all().find(n => Object.hasOwn(n.dataset, key)) || null;
    }
    focus() { document.activeElement = this; }
    key(key) {
      const event = new Event('keydown', { cancelable: true });
      event.key = key;
      this.dispatchEvent(event);
      return event.defaultPrevented;
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    setAttribute(key, value) { this.attrs[key] = value; }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    get text() { return [this.textContent, ...this.children.map(n => n.text)].join(' '); }
  }
  const document = { createElement: tag => new Element(tag), body: new Element('body') };
  document.activeElement = document.body;
  const host = new Element('div'), requests = [];
  const ctx = vm.createContext({
    document, HTMLElement: Element, atlasDiagnosticsHost: host, atlasDiagnosticsState: state,
    currentProjectId: state.projectId, currentRightTab: 'atlas', currentAtlasSurface: 'diagnostics',
    applyAtlasResolvedSurfaceBinding() {}, currentDocumentId: 's', currentTreeContentPublicationId: 'pub-a',
    atlasPublicationEpoch: 0, atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false, atlasDiagnosticsPublication: () => true,
    ATLAS_DIAGNOSTICS_STAGE_ACCEPTANCE_QUERY_ID: 'query.atlasDiagnosticsStageAcceptance',
    invokeWorkspaceQueryBridge(id, params) {
      const reply = Promise.withResolvers();
      requests.push({ ...reply, id, params: structuredClone(params) });
      return reply.promise;
    },
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function appendAtlasReportsRow(', 'function renderAtlasReportsSavedQueriesState('),
    section('function invalidateAtlasPublications(', 'function manualMapNumber('),
    section('function normalizeAtlasDiagnosticsStageAcceptance(', 'function normalizeAtlasCurrentSceneDossier('),
  ].join('\n'), ctx);
  ctx.renderAtlasDiagnosticsStageAcceptanceState();
  const lists = () => host.all().filter(n => n.className === 'right-rail-atlas-matrix-list').map(n => n.children);
  const reply = value => requests.at(-1).resolve({ ok: true, atlasDiagnosticsStageAcceptance: value });
  const retry = () => host.querySelector('[data-atlas-diagnostics-retry]');
  const metrics = () => host.all().filter(n => n.className === 'right-rail-atlas-overview-metric')
    .map(n => n.children[0].textContent);
  return { ctx, host, document, lists, requests, reply, retry, metrics };
}

test('diagnostics retains all supplied gates, capability notices and fallbacks in the original order', async () => {
  const state = await diagnosticsFixture();
  const expected = [state.stageAcceptanceProof.gates, state.degradedCapabilityReport.rows, state.surfaceFallbackInventory.rows];
  assert.deepEqual(expected.map(list => list.length), [7, 15, 13]);
  assert.equal(state.state, 'degraded');
  assert.equal(state.summary.stageAcceptance, 'not_ready');
  const { lists } = view(state);
  const actual = lists();
  assert.deepEqual(actual.map(list => list.length), expected.map(list => list.length));
  for (const [group, list] of expected.entries()) {
    for (const [index, row] of list.entries()) {
      const shown = actual[group][index];
      assert.ok(shown.text.includes(row.label || row.surfaceId));
      assert.ok(shown.text.includes(row.status || row.severity || row.state));
      assert.ok(shown.text.includes(row.evidence || row.detail || row.fallback));
      assert.equal(shown.tabIndex, 0);
    }
  }
  assert.match(actual[1].at(-1).text, /surface\.atlas\.relationDossier/);
  assert.match(actual[2].at(-1).text, /surface\.atlas\.temporalLayout/);
});

test('tree reveal respects diagnostic focus before restoration and during the deferred editor frame', async () => {
  const state = await diagnosticsFixture();
  for (const timing of ['already focused', 'before restore', 'after restore', 'row', 'editor', 'other surface', 'reserved']) {
    const { ctx, document, lists } = view(state);
    const frames = [], calls = [];
    const manuscript = document.createElement('div'), target = timing === 'row' ? lists()[2][12] : lists()[1][10];
    Object.assign(ctx, {
      treeContainer: { querySelector: () => null }, currentDocumentId: 's', atlasPublicationEpoch: 1,
      requestAnimationFrame: fn => frames.push(fn),
      focusEditorSurface(position, options) {
        calls.push([position, options?.immediate]);
        if (options?.immediate) manuscript.focus();
        else frames.push(() => manuscript.focus());
      },
    });
    vm.runInContext([
      section('function scheduleActiveTreeRowReveal(', 'function getEffectiveDocumentId('),
      section('let atlasDossierEvidenceRequest = null;', 'async function openAtlasDossierEvidenceInScene('),
    ].join('\n'), ctx);
    if (timing === 'other surface') ctx.currentAtlasSurface = 'overview';
    if (timing === 'reserved') {
      vm.runInContext('atlasDossierEvidenceRequest = { focusTarget: { projectId: currentProjectId, epoch: atlasPublicationEpoch, origin: currentDocumentId } };', ctx);
    }
    if (timing === 'already focused') target.focus();
    ctx.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
    frames.shift()();
    if (timing === 'before restore' || timing === 'row') target.focus();
    frames.shift()();
    if (timing === 'other surface') {
      assert.equal(document.activeElement, document.body);
      assert.deepEqual(calls, [['current', undefined]]);
      assert.equal(frames.length, 1);
    }
    if (timing === 'after restore') target.focus();
    while (frames.length) frames.shift()();
    if (timing === 'editor' || timing === 'other surface') {
      assert.equal(document.activeElement, manuscript);
      assert.deepEqual(calls, [['current', timing === 'editor' ? true : undefined]]);
    } else if (timing === 'reserved') {
      assert.equal(calls.length, 0);
    } else {
      assert.ok(document.activeElement === target, timing);
      if (timing !== 'after restore') assert.equal(calls.length, 0);
    }
  }
});

test('counts and negative statuses stay separate, including an unknown or inconsistent denominator', async () => {
  const state = await diagnosticsFixture();
  const { host, metrics } = view(state);
  assert.deepEqual(metrics(), ['13', 'degraded', '2', '0', '4/7', 'not_ready']);
  assert.match(host.text, /NOT_READY/);
  assert.match(host.text, /DEGRADED/);
  assert.match(host.text, /selectionRequired/);
  assert.match(host.text, /info/);
  const mismatch = { ...state, summary: { ...state.summary, surfaceCount: 12, degradedSurfaceCount: -1,
    degradedCapabilityCount: 15, passedAcceptanceGateCount: 7, stageAcceptance: 'pass' } };
  const unknown = ['нет данных', 'degraded', 'нет данных', 'нет данных', 'нет данных', 'нет данных'];
  assert.deepEqual(view(mismatch).metrics(), unknown);
  assert.deepEqual(view({ ...state, summary: {} }).metrics(), unknown);
  const restricted = await diagnosticsFixture({ capabilities: {
    'cap.atlas.alias.add': false, 'cap.atlas.entity.create': false, 'cap.atlas.mention.confirm': false,
  } });
  assert.deepEqual(view(restricted).metrics().slice(2, 4), ['2', '3']);
  const overlap = await diagnosticsFixture({ capabilities: { atlasHeatmap: false, 'cap.atlas.mention.confirm': false } });
  assert.deepEqual(view(overlap).metrics().slice(2, 4), ['4', '3']);
  const mixed = { ...state, summary: { ...state.summary, surfaceCount: -1, degradedSurfaceCount: '2',
    degradedCapabilityCount: null, acceptanceGateCount: 100, passedAcceptanceGateCount: 100, stageAcceptance: 'pass' },
    stageAcceptanceProof: { pass: true, gates: [{ status: 'PASS' }, { status: 'NOT_READY' }] } };
  assert.deepEqual(view(mixed).metrics(), unknown);
  assert.match(view(mixed).host.text, /NOT_READY/);
  const gates = state.stageAcceptanceProof.gates.map(gate => ({ ...gate, status: 'PASS' }));
  const confirmed = { ...state, summary: { ...state.summary, passedAcceptanceGateCount: gates.length, stageAcceptance: 'pass' },
    stageAcceptanceProof: { pass: true, gates } };
  assert.deepEqual(view(confirmed).metrics(), ['13', 'degraded', '2', '0', '7/7', 'pass']);
});

test('each list uses its own received length and labels, without clipping or creating actions', () => {
  for (const n of [0, 1, 10, 11]) {
    const rows = Array.from({ length: n }, (_, i) => ({
      label: '<literal>'.repeat(40), surfaceId: 's-' + i, severity: 'info', detail: 'Details',
      state: 'selectionRequired', fallback: 'Select a subject',
    }));
    const { host, lists } = view({ projectId: 'p', state: n ? 'degraded' : 'empty',
      degradedCapabilityReport: { rows }, surfaceFallbackInventory: { rows: rows.slice().reverse() } });
    assert.deepEqual(lists().map(items => items.length), [0, n, n]);
    assert.equal(host.querySelectorAll('button').length, 0);
    if (!n) assert.match(host.text, /Строки не получены/);
    for (const [i, row] of rows.entries()) {
      const item = lists()[1][i];
      assert.equal(item.children[0].textContent, row.label);
      assert.ok(item.attrs['aria-label'].includes(row.surfaceId));
      assert.ok(lists()[2][n - 1 - i].text.includes(row.surfaceId));
    }
  }
});

test('list navigation stays in the chosen group without querying or relying on DOM positions', async () => {
  const { lists, document, host, requests } = view(await diagnosticsFixture());
  for (const disclosure of host.querySelectorAll('summary')) {
    assert.equal(disclosure.tabIndex, 0);
    disclosure.parentElement.open = true;
  }
  for (const items of lists()) {
    items[0].focus();
    items[0].dataset.atlasDiagnosticsRow = '2000';
    for (const [key, index] of [['End', -1], ['ArrowUp', -2], ['Home', 0], ['ArrowDown', 1]]) {
      assert.equal(document.activeElement.key(key), true);
      assert.equal(document.activeElement, items.at(index));
    }
    assert.equal(document.activeElement.key('Tab'), false);
    assert.equal(document.activeElement.key('Enter'), false);
    assert.equal(document.activeElement.key(' '), false);
  }
  assert.equal(requests.length, 0);
});

test('late results cannot replace a different book, a newer read or the surface that took focus', async () => {
  const state = await diagnosticsFixture(), { ctx, host, document, lists, requests, reply } = view(state);
  const old = lists()[1][10];
  old.focus();
  const a = ctx.refreshAtlasDiagnosticsStageAcceptance();
  assert.equal(document.activeElement, document.body);
  assert.equal(host.dataset.atlasDiagnosticsStatus, 'loading');
  assert.equal(lists().length, 0);
  assert.equal(requests[0].id, 'query.atlasDiagnosticsStageAcceptance');
  assert.deepEqual(requests[0].params, { projectId: state.projectId });
  ctx.currentProjectId = 'book-b';
  ctx.invalidateAtlasPublications(true);
  const b = ctx.refreshAtlasDiagnosticsStageAcceptance();
  assert.ok(!host.text.includes(state.summary.diagnosticsHash.slice(0, 8)));
  ctx.currentProjectId = state.projectId;
  ctx.invalidateAtlasPublications(true);
  const again = ctx.refreshAtlasDiagnosticsStageAcceptance();
  const input = document.createElement('input');
  input.focus();
  reply(state);
  await again;
  requests[0].resolve({ ok: false });
  requests[1].reject(new Error('late'));
  await Promise.all([a, b]);
  assert.equal(host.dataset.atlasDiagnosticsStatus, 'degraded');
  assert.equal(lists()[1].length, 15);
  assert.equal(old.key('End'), false);
  assert.equal(document.activeElement, input);
  const pending = ctx.refreshAtlasDiagnosticsStageAcceptance();
  ctx.currentAtlasSurface = 'reports';
  ctx.resetAtlasDiagnosticsPresentation();
  reply(state);
  await pending;
  await ctx.refreshAtlasDiagnosticsStageAcceptance();
  assert.equal(requests.length, 4);
  assert.equal(host.children.length, 0);
  assert.equal(document.activeElement, input);
});

test('faults, invalid identity and edits require an explicit retry after a clean acknowledgement', async () => {
  const state = await diagnosticsFixture(), { ctx, host, lists, requests, reply, retry } = view(state);
  const pending = ctx.refreshAtlasDiagnosticsStageAcceptance();
  ctx.localDirty = true;
  ctx.localEditGeneration++;
  ctx.syncAtlasDiagnosticsAvailability();
  assert.match(host.text, /Сохраните изменения/);
  assert.equal(retry().disabled, true);
  reply(state);
  await pending;
  assert.equal(host.dataset.atlasDiagnosticsStatus, 'unavailable');
  assert.equal(lists().length, 0);
  ctx.lastAckedGeneration = ctx.localEditGeneration;
  ctx.localDirty = false;
  ctx.syncAtlasDiagnosticsAvailability();
  assert.equal(requests.length, 1);
  const detached = retry();
  assert.equal(detached.disabled, false);
  const failed = ctx.refreshAtlasDiagnosticsStageAcceptance();
  requests.at(-1).reject(new Error('read failed'));
  await failed;
  detached.click();
  assert.equal(requests.length, 2);
  for (const bad of [{ projectId: 'other' }, { state: 'unavailable' },
    { summary: { ...state.summary, diagnosticsHash: '' } }, { summary: { ...state.summary, invalidationKey: '' } }]) {
    const task = ctx.refreshAtlasDiagnosticsStageAcceptance();
    reply({ ...state, ...bad });
    await task;
    assert.equal(host.dataset.atlasDiagnosticsStatus, 'unavailable');
    assert.ok(!host.text.includes(state.summary.diagnosticsHash.slice(0, 8)));
    assert.equal(lists().length, 0);
  }
  retry().click();
  assert.equal(requests.length, 7);
  reply(state);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(lists()[2].length, 13);
  ctx.currentTreeContentPublicationId = 'new-revision';
  ctx.syncAtlasDiagnosticsAvailability();
  assert.equal(lists().length, 0);
  assert.equal(host.dataset.atlasDiagnosticsStatus, 'unavailable');
});
