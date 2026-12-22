'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
const { composeObservablePayload, buildParagraphDocumentFromText } = require('../../src/core/document-content-envelope-v1.cjs');
const { WORKSPACE_QUERY_IDS: ids } = require('../../src/shared/workspaceQueryRegistry.cjs');

const editor = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
function section(start, end) {
  const from = editor.indexOf(start), to = editor.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, start);
  return editor.slice(from, to);
}

async function savedBook(t) {
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.promises.rm(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  async function command(id, payload = {}) {
    const reply = await host.invoke('ui:command-bridge', id, payload);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.value;
  }
  const names = ['Ada', 'Ben', 'Cam', 'Dan', 'Eve', 'Fox', 'Gus'];
  const projectName = 'Atlas list';
  const { projectId, documentId } = await command('cmd.project.lifecycle.create', { projectName });
  const plainText = names.join(' ') + '.';
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(plainText) });
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, generation, plainText, content };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true);
  assert.equal((await command('cmd.project.save')).ok, true);
  for (const name of names) {
    await command('atlas.entity.create', { entityId: name.toLowerCase(), entityKind: 'character', name });
  }
  const root = path.join(host.documents, 'craftsman', projectName);
  function bytes() {
    const manifest = fs.readFileSync(path.join(root, 'project.craftsman.json'));
    const scene = JSON.parse(manifest).treeIdentity.nodes[documentId];
    return { manifest, scene: fs.readFileSync(path.join(root, scene.bindingKey.slice('file:'.length))) };
  }
  const sender = host.window.webContents;
  sender.mainFrame = host.event().senderFrame;
  const channel = 'ui:workspace-query-bridge';
  function query(id, payload) {
    return host.handlers.get(channel)({ sender, senderFrame: sender.mainFrame }, createEnvelope(channel, id, payload));
  }
  return { projectId, query, bytes };
}

let presentation;
test.before(async () => { presentation = await import('../../src/renderer/atlasOverviewPresentationModel.mjs'); });

function renderer(projectId, query) {
  const calls = [], document = { createElement: tag => new Element(tag) };
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.dataset = {};
      this.attributes = {};
    }
    set innerHTML(html) { assert.equal(html, ''); this.replaceChildren(); }
    append(...items) { for (const item of items) this.appendChild(item); }
    appendChild(item) { this.children.push(item); item.parentElement = this; return item; }
    replaceChildren(...items) { this.children = []; this.append(...items); }
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key]; }
    all() { return [this, ...this.children.flatMap(item => item.all())]; }
    contains(item) { return this.all().includes(item); }
    focus() { document.activeElement = this; }
    click() { this.dispatchEvent(new Event('click')); }
    fire(type, fields) { return this.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), fields)); }
  }
  const host = new Element('div');
  const context = vm.createContext({
    ...presentation, currentRightTab: 'atlas', currentAtlasSurface: 'overview', currentProjectId: projectId, currentDocumentId: 'scene',
    atlasPublicationEpoch: 0, currentTreeContentPublicationId: 1, localEditGeneration: 0,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    ATLAS_OVERVIEW_QUERY_ID: ids.ATLAS_OVERVIEW, ATLAS_ENTITY_DOSSIER_QUERY_ID: ids.ATLAS_ENTITY_DOSSIER,
    ATLAS_RELATION_DOSSIER_QUERY_ID: ids.ATLAS_RELATION_DOSSIER, atlasOverviewHost: host, atlasOverviewState: {},
    atlasEntityDossierState: {}, atlasRelationDossierState: {}, atlasSelectedRelation: {}, atlasSelectedEntityId: '',
    document, HTMLElement: Element, window: {},
    atlasSurfaceButtons: ['overview', 'entity', 'relation'].map(value => {
      const button = new Element('button');
      button.dataset.atlasSurfaceButton = value;
      return button;
    }),
    createAtlasWorkspacePostureControls: () => new Element('div'), applyAtlasResolvedSurfaceBinding() {},
    renderAtlasWorkspaceState() {}, updateStatusText() {}, ownsAtlasReattachmentSourceWarning: () => false,
    setCurrentAtlasSurface(value) { context.currentAtlasSurface = value; },
    renderAtlasEntityDossierState() {}, renderAtlasRelationDossierState() {},
    invokeWorkspaceQueryBridge(id, payload) {
      const result = query(id, structuredClone(payload));
      calls.push({ id, payload: structuredClone(payload), result });
      return result;
    },
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function normalizeAtlasOverview(', 'function createAtlasWorkspacePostureControls('),
    section('function captureAtlasPublication(', 'function manualMapNumber('),
    section('let atlasOverviewPublication =', 'function getAtlasReattachmentSources('),
    section('function normalizeAtlasEntityDossier(', 'function ownsAtlasReattachmentSourceWarning('),
    section('async function refreshAtlasEntityDossier(', 'function normalizeAtlasAuthoredAssociations('),
    section('function normalizeAtlasRelationDossier(', 'function isAtlasRelationActionCapabilityAvailable('),
    section('async function refreshAtlasRelationDossier(', 'function normalizeAtlasMatrixAxis('),
  ].join('\n'), context);
  return { context, host, calls, document,
    rows: key => host.all().filter(item => item.dataset[key]),
    more: () => host.all().filter(item => item.className === 'atlas-overview-more'),
  };
}

test('the overview rail opens the sixth entity and sixth pair through the saved-book query bridge', async t => {
  const { projectId, query, bytes } = await savedBook(t);
  const before = bytes();
  const compact = await query(ids.ATLAS_OVERVIEW, { projectId, limit: 5 });
  assert.equal(compact.atlasOverview.topEntities.length, 5);
  assert.equal(compact.atlasOverview.topRelations.length, 5);
  const { context, host, rows, more, calls, document } = renderer(projectId, query);
  await context.refreshAtlasOverview();
  assert.deepEqual(calls[0].payload, { projectId, limit: 20 });
  const result = await calls[0].result;
  assert.equal(result.analyticsScheduler.mode, 'completed');
  assert.equal(result.atlasOverview.topEntities.length, 7);
  assert.equal(result.atlasOverview.topRelations.length, 20);
  assert.equal(result.atlasOverview.summary.cooccurrencePairCount, 21);
  const preview = context.normalizeAtlasOverview(context.atlasOverviewState);
  for (const key of ['topEntities', 'topRelations', 'sceneCoverage']) {
    assert.deepEqual(structuredClone(preview[key]), compact.atlasOverview[key]);
  }
  assert.equal(rows('atlasEntityId').length, 5);
  assert.equal(rows('atlasRelationPairId').length, 5);
  assert.ok(host.all().some(item => item.textContent?.includes('20 из 21')));
  more()[0].parentElement.parentElement.open = true;
  more()[0].click();
  const fox = rows('atlasEntityId')[5];
  assert.equal(document.activeElement, fox);
  assert.equal(fox.dataset.atlasEntityId, 'fox');
  const entityPublished = new Promise(resolve => { context.renderAtlasWorkspaceState = resolve; });
  assert.equal(fox.fire('keydown', { key: 'Enter' }), false);
  assert.equal(calls[1].id, ids.ATLAS_ENTITY_DOSSIER);
  assert.equal(calls[1].payload.entityId, 'fox');
  assert.equal((await calls[1].result).atlasEntityDossier.selectedEntityId, 'fox');
  await entityPublished;
  assert.equal(context.atlasEntityDossierState.selectedEntityId, 'fox');
  assert.equal(document.activeElement.dataset.atlasSurfaceButton, 'entity');

  context.currentAtlasSurface = 'overview';
  await context.refreshAtlasOverview();
  assert.equal((await calls[2].result).analyticsScheduler.mode, 'retained');
  fox.click();
  assert.equal(rows('atlasEntityId')[5].getAttribute('aria-current'), 'true');
  more()[1].parentElement.parentElement.open = true;
  more()[1].click();
  const sixth = rows('atlasRelationPairId')[5];
  const pairId = 'atlas-cooccurrence:5ec54cad1bdbffa6eb03ea8f092dc547c36c5a428b57c1d72fad6d9b7e75ece0';
  assert.equal(sixth.dataset.atlasRelationPairId, pairId);
  const pairPublished = new Promise(resolve => { context.renderAtlasWorkspaceState = resolve; });
  sixth.click();
  assert.equal(calls[3].id, ids.ATLAS_RELATION_DOSSIER);
  assert.deepEqual(calls[3].payload, { projectId, pairId, leftEntityId: 'eve', rightEntityId: 'fox', limit: 8 });
  assert.equal((await calls[3].result).atlasRelationDossier.selectedPairId, pairId);
  await pairPublished;
  assert.equal(context.atlasRelationDossierState.selectedPairId, pairId);
  assert.equal(document.activeElement.dataset.atlasSurfaceButton, 'relation');
  assert.equal(calls.length, 4);
  assert.deepEqual(bytes(), before);
});

test('older replies and rows cannot navigate after a change of publication', async () => {
  const pending = [];
  const { context, calls, rows } = renderer('a', () => new Promise(resolve => pending.push(resolve)));
  const reply = entityId => ({ ok: true, atlasOverview: { state: 'ready', projectId: 'a',
    summary: { entityCount: 1, observationCount: 1 }, topEntities: [{ entityId }] } });
  const old = context.refreshAtlasOverview();
  context.currentProjectId = 'b';
  context.atlasPublicationEpoch++;
  context.currentProjectId = 'a';
  context.atlasPublicationEpoch++;
  const fresh = context.refreshAtlasOverview();
  pending[1](reply('new'));
  await fresh;
  pending[0](reply('old'));
  await old;
  const [row] = rows('atlasEntityId');
  assert.equal(row.dataset.atlasEntityId, 'new');
  context.localEditGeneration++;
  row.click();
  row.fire('keydown', { key: ' ' });
  assert.equal(calls.length, 2);
});

function sample(hash = 'one') {
  const names = ['Alpha', 'Ёлка 🧭', 'A .[bc]', 'Delta', 'Eve', 'Ёлка 🧭', 'Faïna'];
  const topEntities = names.map((name, i) => ({ entityId: 'item-' + i, name, entityKind: i === 6 ? 'place' : 'character' }));
  const topRelations = names.map((rightName, i) => ({ pairId: 'pair-' + i, leftName: 'Олег', rightName,
    leftEntityId: 'oleg', rightEntityId: 'item-' + i }));
  return { ok: true, atlasOverview: { state: 'ready', projectId: 'a', topEntities, topRelations,
    summary: { entityCount: 7, cooccurrencePairCount: 23, observationCount: 8, overviewHash: hash } } };
}

test('retains the original rank for identical names, filters the entire sample and does not query during input', async () => {
  const reply = sample(), before = structuredClone(reply);
  const { context, host, rows, calls, document, more } = renderer('a', async () => reply);
  await context.refreshAtlasOverview();
  const field = host.all().find(node => node.type === 'search');
  const filter = host.all().find(node => node.tag === 'select');
  const clear = host.all().find(node => node.textContent === 'Сбросить');
  const found = host.all().find(node => node.getAttribute('role') === 'status');
  const entities = () => rows('atlasEntityId'), pairs = () => rows('atlasRelationPairId');
  for (const button of more()) button.click();
  const labels = row => [row.children[0].textContent, row.getAttribute('aria-label')];
  const sixth = [entities(), pairs()].map(list => {
    const second = labels(list[1]), next = labels(list[5]);
    assert.notEqual(second[0], next[0]);
    assert.notEqual(second[1], next[1]);
    return next;
  });
  field.focus();
  field.fire('compositionstart');
  field.value = 'ел';
  field.fire('input', { isComposing: true });
  field.fire('keydown', { key: 'Enter', isComposing: true });
  assert.equal(entities().length, 7);
  assert.equal(document.activeElement, field);
  field.value = '  Е\u0308лКА 🧭  ';
  field.fire('compositionend');
  field.fire('input');
  assert.deepEqual(entities().map(node => node.dataset.atlasEntityId), ['item-1', 'item-5']);
  assert.deepEqual(pairs().map(node => node.dataset.atlasRelationPairId), ['pair-1', 'pair-5']);
  assert.deepEqual([labels(entities()[1]), labels(pairs()[1])], sixth);
  assert.equal(document.activeElement, field);
  assert.match(found.textContent, /сущности 2.*пары 2/);
  filter.value = 'pairs';
  filter.fire('change');
  assert.equal(entities().length, 0);
  assert.equal(pairs().length, 2);
  field.value = 'fai\u0308na';
  field.fire('input');
  assert.equal(pairs()[0].dataset.atlasRelationRightEntityId, 'item-6');
  filter.value = 'kind:place';
  filter.fire('change');
  assert.equal(pairs().length, 0);
  assert.equal(entities()[0].dataset.atlasEntityId, 'item-6');
  field.value = 'not loaded';
  field.fire('input');
  assert.equal(entities().length, 0);
  assert.match(found.textContent, /совпадений нет/);
  assert.ok(host.all().some(node => node.textContent?.includes('частично') && node.textContent.includes('7 из 23')));
  clear.click();
  assert.equal(document.activeElement, field);
  assert.equal(filter.value, 'all');
  assert.equal(field.value, '');
  assert.deepEqual(entities().map(item => item.dataset.atlasEntityId), before.atlasOverview.topEntities.slice(0, 5).map(e => e.entityId));
  field.value = '.[';
  field.fire('input');
  assert.equal(entities().length, 1);
  field.fire('keydown', { key: 'Escape' });
  assert.equal(entities().length, 5);
  assert.equal(calls.length, 1);
  assert.deepEqual(reply, before);
});

test('returning to the same snapshot keeps the query and keyboard target, another snapshot drops both', async () => {
  let response = sample();
  const { context, host, document, rows, calls } = renderer('a', async id => id === ids.ATLAS_OVERVIEW ? response : null);
  const search = () => host.all().find(node => node.type === 'search');
  const choose = () => host.all().find(node => node.tag === 'select');
  await context.refreshAtlasOverview();
  search().value = 'ёлка';
  search().fire('input');
  choose().value = 'pairs';
  choose().fire('change');
  search().fire('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement.dataset.atlasRelationPairId, 'pair-1');
  document.activeElement.fire('keydown', { key: 'End' });
  assert.equal(document.activeElement.dataset.atlasRelationPairId, 'pair-5');
  document.activeElement.fire('keydown', { key: ' ' });
  assert.equal(calls[1].payload.pairId, 'pair-5');
  assert.equal(calls[1].payload.rightEntityId, 'item-5');
  context.currentAtlasSurface = 'overview';
  await context.refreshAtlasOverview();
  assert.equal(search().value, 'ёлка');
  assert.equal(choose().value, 'pairs');
  search().fire('keydown', { key: 'Enter' });
  assert.equal(document.activeElement.dataset.atlasRelationPairId, 'pair-5');
  response = sample('two');
  await context.refreshAtlasOverview();
  assert.equal(search().value, '');
  assert.equal(choose().value, 'all');
  assert.ok(rows('atlasRelationPairId').every(row => !row.getAttribute('aria-current')));
  search().value = 'Alpha';
  search().fire('input');
  context.atlasPublicationEpoch++;
  await context.refreshAtlasOverview();
  assert.equal(search().value, '');
});

test('stale, unavailable, loading and empty have no actionable results or search input', async () => {
  let response;
  const { context, host, rows } = renderer('a', async () => response);
  for (const [status, value] of [
    ['stale', { ok: false, error: { code: 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED' } }],
    ['unavailable', null],
    ['unavailable', { atlasOverview: { ...sample().atlasOverview, projectId: 'b' } }],
    ['empty', { atlasOverview: { state: 'empty', projectId: 'a' } }],
  ]) {
    response = value;
    const pending = context.refreshAtlasOverview();
    assert.equal(host.dataset.atlasOverviewStatus, 'loading');
    await pending;
    assert.equal(host.dataset.atlasOverviewStatus, status);
    assert.equal(rows('atlasEntityId').length, 0);
    assert.equal(rows('atlasRelationPairId').length, 0);
    assert.ok(!host.all().some(node => node.type === 'search'));
  }
});

test('the overlay gives Escape to the active overview search and to composition before closing', async () => {
  const { context, host, document, calls } = renderer('a', async () => sample());
  let capture;
  document.addEventListener = (name, handler, useCapture) => {
    assert.equal(name, 'keydown');
    assert.equal(useCapture, true);
    capture = handler;
  };
  Object.assign(context, {
    isLinkDialogOpen: () => false, configuratorPanel: null, leftRailOverlayOpen: false, rightRailOverlayOpen: true,
    fullEnvironmentComposing: false, setRightRailOverlayOpen(open) { context.rightRailOverlayOpen = open; },
  });
  vm.runInContext(section("document.addEventListener('keydown', (event) => {\n  if (isLinkDialogOpen())",
    "document.addEventListener('selectionchange', syncAlignmentButtonsToSelection);"), context);
  await context.refreshAtlasOverview();
  const field = host.all().find(node => node.type === 'search');
  const filter = host.all().find(node => node.tag === 'select');
  function escape(extra = {}) {
    let stopped = false, prevented = false;
    const event = { key: 'Escape', target: document.activeElement, ...extra };
    capture({ ...event, preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    return stopped ? prevented : !event.target.fire('keydown', { key: event.key, ...extra });
  }
  field.focus();
  field.value = 'Harbour';
  field.fire('input');
  assert.equal(escape(), true);
  assert.equal(context.rightRailOverlayOpen, true);
  assert.equal(field.value, '');
  assert.equal(document.activeElement, field);
  filter.value = 'pairs';
  filter.fire('change');
  assert.equal(escape(), true);
  assert.equal(filter.value, 'all');
  assert.equal(context.rightRailOverlayOpen, true);
  field.fire('compositionstart');
  field.value = 'は';
  assert.equal(escape({ isComposing: true, keyCode: 229 }), false);
  assert.equal(escape(), false);
  field.fire('compositionend');
  assert.equal(escape({ keyCode: 229 }), false);
  assert.equal(field.value, 'は');
  assert.equal(context.rightRailOverlayOpen, true);
  assert.equal(escape(), true);
  assert.equal(field.value, '');
  assert.equal(escape(), true);
  assert.equal(context.rightRailOverlayOpen, false);
  context.rightRailOverlayOpen = true;
  field.value = 'new';
  field.fire('input');
  filter.focus();
  assert.equal(escape(), true);
  assert.equal(context.rightRailOverlayOpen, false);
  assert.equal(field.value, 'new');
  assert.equal(calls.length, 1);
});
