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

async function fixture(count) {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasReportsSavedQueries } = await import('../../src/derived/atlas/deriveAtlasReportsSavedQueries.mjs');
  const projectId = 'reports-example', sceneId = 'tree-node-' + 'a'.repeat(32);
  const base = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId, title: 'First' } },
    ...Array.from({ length: count }, (_, index) => ({
      type: 'atlas.savedQuery.save',
      payload: {
        projectId, savedQueryId: 'item-' + (index + 1), name: 'Same title',
        reportType: index % 2 ? 'matrix' : 'overview', sourceHash: 'past',
      },
    })),
  ]);
  assert.equal(base.ok, true, JSON.stringify(base.error));
  const result = deriveAtlasReportsSavedQueries({ coreState: base.state, params: { projectId, limit: 12 } });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
}

function view(state) {
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = {};
    constructor(tag) { super(); this.tag = tag; }
    appendChild(node) { node.parentElement = this; this.children.push(node); }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    prepend(node) { node.parentElement = this; this.children.unshift(node); }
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
    input(value) { this.value = value; this.dispatchEvent(new Event(this.tag === 'select' ? 'change' : 'input')); }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    setAttribute(key, value) { this.attrs[key] = value; }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    get text() { return [this.textContent, ...this.children.map(n => n.text)].join(' '); }
  }
  const document = { createElement: tag => new Element(tag), body: new Element('body') };
  document.activeElement = document.body;
  const host = new Element('div'), requests = [], commands = [];
  const ctx = vm.createContext({
    document, HTMLElement: Element, atlasReportsHost: host, atlasReportsState: state,
    currentProjectId: state.projectId, currentRightTab: 'atlas', currentAtlasSurface: 'reports',
    applyAtlasResolvedSurfaceBinding() {}, currentDocumentId: 's', currentTreeContentPublicationId: 'pub-a',
    atlasPublicationEpoch: 0, atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false,
    atlasReportsPublication: () => true, atlasReportsForm: null, atlasReportsDrafts: new Map(),
    initialAtlasReportsDraft: { savedQueryId: 'original', name: 'Initial', reportType: 'overview' },
    atlasReportsAuthorDraft: null, atlasContinuityAuthorDraft: {}, atlasCurrentSceneState: { sceneId: 's' },
    ATLAS_REPORTS_SAVED_QUERIES_QUERY_ID: 'query.atlasReportsSavedQueries',
    invokeWorkspaceQueryBridge(id, params) {
      const reply = Promise.withResolvers();
      requests.push({ ...reply, id, params: structuredClone(params) });
      return reply.promise;
    },
    runAtlasSurfaceProductCommand(id, payload) { commands.push({ id, payload: structuredClone(payload) }); },
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function invalidateAtlasPublications(', 'function manualMapNumber('),
    section('function appendAtlasSurfaceField(', 'function ensureAtlasSurfaceDraftId('),
    section('function getAtlasSavedQueryPayload(', 'function formatAtlasJourneyEntityOption('),
    section('function makeAtlasSurfaceCommandButton(', 'function getAtlasJourneyEntities('),
    section('function setAtlasReportsDraftField(', 'function appendAtlasTemporalAuthorControls('),
    section('function appendAtlasSavedQueryControls(', 'async function refreshAtlasProductSurfaces('),
    section('function normalizeAtlasReportsSavedQueries(', 'function normalizeAtlasDiagnosticsStageAcceptance('),
  ].join('\n'), ctx);
  ctx.renderAtlasReportsSavedQueriesState();
  const summary = () => host.children.filter(n => n.tag === 'details').at(-1);
  const rows = () => host.all().filter(n => n.dataset.atlasReportsSummaryRow);
  const field = name => host.all().find(n => n.dataset.atlasReportsField === name);
  const save = () => host.querySelector('[data-atlas-reports-action]');
  const retry = () => host.querySelector('[data-atlas-reports-retry]');
  const reply = value => requests.at(-1).resolve({ ok: true, atlasReportsSavedQueries: value });
  return { ctx, host, summary, rows, document, field, requests, commands, reply, save, retry };
}

test('reports show every supplied summary row in provider order, including repeated titles', async () => {
  const state = await fixture(13);
  assert.equal(state.savedQueries.length, 12);
  assert.equal(state.summary.omittedSavedQueryCount, 1);
  assert.equal(state.exportSafeSummary.rows.length, 15);
  const { rows, host } = view(state);
  assert.equal(rows().length, 15);
  assert.match(host.text, /Showing 12 of 13 saved queries/);
  assert.match(host.text, /1 not shown/);
  for (const [index, item] of state.exportSafeSummary.rows.entries()) {
    const row = rows()[index];
    assert.ok(row.text.includes(item.label));
    assert.ok(row.text.includes(item.summary));
    assert.equal(row.tabIndex, 0);
    if (item.kind === 'savedQuery') assert.ok(row.text.includes(item.id));
  }
  assert.match(rows()[8].text, /item-8\b/);
  assert.match(rows()[14].text, /item-2\b/);
});

test('saved query coverage never substitutes for the supplied summary or overstates unknown counts', async () => {
  for (const count of [0, 1, 5, 6, 12, 13]) {
    const state = await fixture(count);
    const { host, rows, summary } = view(state);
    const received = Math.min(count, 12);
    assert.equal(rows().length, 3 + received);
    assert.match(summary().text, new RegExp('Получено строк: ' + (3 + received) + '\\b'));
    assert.ok(host.text.includes(`Showing ${received} of ${count} saved queries`));
  }
  const state = await fixture(13);
  state.exportSafeSummary.rows = state.exportSafeSummary.rows.slice(-2);
  for (const bad of [{ totalSavedQueryCount: null }, { omittedSavedQueryCount: 0 }, { savedQueryCount: 33 }]) {
    const { host, rows, summary } = view({ ...state, summary: { ...state.summary, ...bad } });
    assert.match(host.text, /Showing 12 saved queries; total unavailable/);
    assert.doesNotMatch(host.text, /not shown/);
    assert.equal(rows().length, 2);
    assert.match(summary().text, /Получено строк: 2\b/);
    assert.doesNotMatch(summary().text, /Overview/);
  }
  state.exportSafeSummary.rows = [];
  assert.match(view(state).summary().text, /Строки сводки не получены/);
});

test('native disclosures and ordered keyboard reading preserve form nodes and issue no commands', async () => {
  const state = await fixture(6);
  state.exportSafeSummary.rows[8].summary = 'entity:current';
  state.exportSafeSummary.rows[8].label = '<literal>'.repeat(30);
  const { host, rows, field, document, requests, commands, summary } = view(state);
  const name = field('name');
  name.input('Draft');
  field('reportType').input('heatmap');
  assert.equal(summary().open, false);
  assert.ok(host.querySelectorAll('summary').every(n => n.tabIndex === 0));
  summary().open = true;
  const items = rows();
  items[0].focus();
  for (const [key, index] of [['End', 8], ['ArrowUp', 7], ['ArrowDown', 8], ['Home', 0]]) {
    assert.equal(document.activeElement.key(key), true);
    assert.equal(document.activeElement, items[index]);
  }
  assert.equal(items[0].key('Tab'), false);
  assert.equal(items[0].key('Enter'), false);
  assert.match(items[8].attrs['aria-label'], /Строка 9 из 9.*item-1.*entity:current/);
  assert.equal(items[8].children[0].textContent, state.exportSafeSummary.rows[8].label);
  assert.equal(field('name'), name);
  assert.equal(field('name').value, 'Draft');
  assert.equal(field('reportType').value, 'heatmap');
  assert.deepEqual([requests.length, commands.length], [0, 0]);
});

test('the same book keeps live inputs during a refresh and only explicit save dispatches the existing payload', async () => {
  const state = await fixture(5);
  const { ctx, host, rows, document, field, requests, commands, reply, save } = view(state);
  const name = field('name'), staleRow = rows()[0];
  name.focus();
  const task = ctx.refreshAtlasReportsSavedQueries();
  assert.equal(host.dataset.atlasReportsStatus, 'loading');
  assert.ok(!host.text.includes(state.summary.reportHash.slice(0, 8)));
  assert.equal(rows().length, 0);
  assert.equal(save().disabled, true);
  assert.equal(requests[0].id, 'query.atlasReportsSavedQueries');
  assert.deepEqual(requests[0].params, { projectId: state.projectId, limit: 12 });
  name.input('In progress');
  field('savedQueryId').input('sample-1');
  field('reportType').input('relation');
  reply(state);
  await task;
  staleRow.key('End');
  assert.equal(document.activeElement, name);
  assert.equal(field('name'), name);
  assert.equal(rows().length, 8);
  assert.deepEqual([requests.length, commands.length], [1, 0]);
  save().click();
  assert.deepEqual(commands, [{ id: 'atlas.savedQuery.save', payload: {
    savedQueryId: 'sample-1', name: 'In progress', reportType: 'relation',
    sourceHash: state.summary.sourceHash, filter: { entityIds: [], sceneIds: ['s'], relationPairIds: [] },
  } }]);
});

test('changing books or leaving the surface invalidates requests, detached actions and focus, keeping drafts separate', async () => {
  const a = await fixture(13), b = { ...await fixture(1), projectId: 'other' };
  const { ctx, host, rows, field, document, requests, commands, reply, save } = view(a);
  const oldName = field('name'), oldSave = save();
  oldName.input('Only A');
  const held = ctx.refreshAtlasReportsSavedQueries();
  ctx.invalidateAtlasPublications(true);
  ctx.currentProjectId = b.projectId;
  ctx.currentTreeContentPublicationId = 'pub-b';
  const task = ctx.refreshAtlasReportsSavedQueries();
  assert.equal(field('name'), undefined);
  assert.equal(rows().length, 0);
  assert.ok(!host.text.includes(a.summary.reportHash.slice(0, 8)));
  reply(b);
  await task;
  assert.equal(field('name').value, 'Initial');
  field('name').input('Only B');
  const late = ctx.refreshAtlasReportsSavedQueries();
  ctx.currentProjectId = a.projectId;
  ctx.currentTreeContentPublicationId = 'pub-a';
  ctx.invalidateAtlasPublications(true);
  const again = ctx.refreshAtlasReportsSavedQueries();
  reply(a);
  await again;
  assert.equal(field('name').value, 'Only A');
  field('name').focus();
  requests[0].resolve({ ok: true, atlasReportsSavedQueries: a });
  requests[2].reject(new Error('late'));
  await Promise.all([held, late]);
  oldName.input('Detached');
  oldSave.disabled = false;
  oldSave.click();
  assert.equal(commands.length, 0);
  assert.equal(ctx.atlasReportsAuthorDraft.name, 'Only A');
  assert.equal(document.activeElement, field('name'));
  assert.equal(rows().length, 15);
  const pending = ctx.refreshAtlasReportsSavedQueries();
  ctx.currentAtlasSurface = 'overview';
  ctx.resetAtlasReportsPresentation();
  reply(a);
  await pending;
  assert.equal(host.children.length, 0);
  assert.equal(document.activeElement, document.body);
  await ctx.refreshAtlasReportsSavedQueries();
  assert.equal(requests.length, 5);
});

test('dirty edits and rejected, mismatched or superseded reads cannot publish numbers or leave loading stuck', async () => {
  const state = await fixture(6);
  const { ctx, host, rows, retry, requests, commands, reply } = view(state);
  const task = ctx.refreshAtlasReportsSavedQueries();
  ctx.localDirty = true;
  ctx.localEditGeneration++;
  ctx.syncAtlasReportsAvailability();
  assert.equal(retry().disabled, true);
  assert.match(host.text, /Сохраните изменения/);
  reply(state);
  await task;
  assert.equal(host.dataset.atlasReportsStatus, 'unavailable');
  assert.equal(rows().length, 0);
  ctx.localDirty = false;
  ctx.lastAckedGeneration = ctx.localEditGeneration;
  ctx.syncAtlasReportsAvailability();
  assert.equal(retry().disabled, false);
  assert.equal(requests.length, 1);
  const detached = retry();
  const failed = ctx.refreshAtlasReportsSavedQueries();
  requests.at(-1).reject(new Error('unavailable'));
  await failed;
  detached.click();
  assert.equal(requests.length, 2);
  for (const bad of [{ projectId: 'other' }, { state: 'unavailable' },
    { summary: { ...state.summary, sourceHash: '0'.repeat(64) } },
    { evidence: { ...state.evidence, reportHash: '0'.repeat(64) } }]) {
    const failed = ctx.refreshAtlasReportsSavedQueries();
    reply({ ...state, ...bad });
    await failed;
    assert.equal(host.dataset.atlasReportsStatus, 'unavailable');
    assert.ok(!host.text.includes(state.summary.reportHash.slice(0, 8)));
    assert.equal(rows().length, 0);
  }
  const first = ctx.refreshAtlasReportsSavedQueries();
  const second = ctx.refreshAtlasReportsSavedQueries();
  reply(state);
  await second;
  requests.at(-2).resolve({ ok: false });
  await first;
  assert.equal(rows().length, 9);
  ctx.localEditGeneration++;
  ctx.syncAtlasReportsAvailability();
  assert.equal(rows().length, 0);
  assert.equal(retry().disabled, true);
  assert.equal(commands.length, 0);
});

test('switching reports tabs cannot take focus back from a later user action', async () => {
  const { ctx, host, document } = view(await fixture(1));
  const buttons = ['reports', 'overview'].map(id => {
    const button = document.createElement('button');
    button.dataset.atlasSurfaceButton = id;
    return button;
  });
  const frames = [];
  Object.assign(ctx, {
    atlasSurfaceButtons: buttons, ATLAS_DEFERRED_SURFACE_IDS: [], normalizeAtlasSurface: id => id,
    syncAtlasSurfaceCompositionState() {}, refreshActiveAtlasSurface() {},
    requestAnimationFrame: fn => frames.push(fn),
  });
  vm.runInContext(section('function setCurrentAtlasSurface(', 'function syncInspectorStateSurface('), ctx);
  for (const id of ['overview', 'reports']) {
    ctx.setCurrentAtlasSurface(id, { focus: true });
    assert.equal(document.activeElement.dataset.atlasSurfaceButton, id);
    const newTarget = document.createElement('input');
    newTarget.focus();
    frames.splice(0).forEach(fn => fn());
    assert.equal(document.activeElement === newTarget, true, id);
    assert.equal(host.children.length, 0);
  }
});

test('tree reveal respects report focus before restoration and during the deferred editor frame', async () => {
  const state = await fixture(6);
  for (const timing of ['already focused', 'before restore', 'after restore', 'row', 'editor', 'other surface', 'reserved']) {
    const { ctx, document, field, rows } = view(state);
    const frames = [], calls = [];
    const manuscript = document.createElement('div'), target = timing === 'row' ? rows()[8] : field('name');
    Object.assign(ctx, {
      treeContainer: { querySelector: () => null },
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
