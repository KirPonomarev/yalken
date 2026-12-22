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

async function matrixFixture() {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasMatrices } = await import('../../src/derived/atlas/deriveAtlasMatrices.mjs');
  const projectId = 'matrix-proof', A = 'tree-node-' + 'a'.repeat(32), B = 'tree-node-' + 'b'.repeat(32);
  const names = ['Ada', 'Boris', 'Cora', 'Dima', 'Elin', 'Faina', 'Gus'], line = names.join(' ') + '.';
  const base = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId: A, title: 'First' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId: A, text: line } },
    ...names.map(name => ({ type: 'atlas.entity.create', payload: { projectId, entityId: name.toLowerCase(), name, entityKind: 'character' } })),
  ]);
  assert.equal(base.ok, true, JSON.stringify(base.error));
  const book = base.state.data.projects[projectId];
  book.sceneOrder = [A, B];
  book.scenes[B] = { id: B, title: 'Second', text: line };
  const matrix = deriveAtlasMatrices({ coreState: base.state, params: { projectId, rowLimit: 8, columnLimit: 8, listLimit: 24 } });
  assert.equal(matrix.ok, true, JSON.stringify(matrix.error));
  return matrix.value;
}

function view() {
  const document = Object.assign(new EventTarget(), {
    createElement: tag => new Element(tag), activeElement: null,
  });
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = {};
    constructor(tag) { super(); this.tag = tag; }
    appendChild(node) { this.children.push(node); }
    append(...nodes) { nodes.forEach(node => this.appendChild(node)); }
    replaceChildren(...nodes) { this.children = [...nodes]; }
    setAttribute(key, value) { this.attrs[key] = value; }
    contains(node) { return this.all().includes(node); }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    focus() { document.activeElement = this; document.dispatchEvent(new Event('focusin')); }
    key(key) { const event = new Event('keydown', { cancelable: true }); event.key = key; this.dispatchEvent(event); }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
  }
  const host = new Element('div');
  const relationTab = new Element('button');
  relationTab.dataset.atlasSurfaceButton = 'relation';
  const actions = [];
  const ctx = vm.createContext({ document, atlasMatricesHost: host, atlasSurfaceButtons: [relationTab], HTMLElement: Element,
    AbortController, atlasMatrixListView: null, atlasMatrixListReturn: null, atlasSelectedRelation: null });
  vm.runInContext(section('function sameAtlasMatrixScope(', 'function focusAtlasMatrixCell('), ctx);
  const presentation = {
    offsets: {},
    canUse: control => host.contains(control),
    openPair: value => { actions.push(structuredClone(value)); relationTab.focus(); },
  };
  return { ctx, host, actions, document, relationTab, presentation, Element };
}

test('loaded matrix list rows page in the provider order and the thirteenth and last pairs open by their IDs', async () => {
  const state = await matrixFixture(), { host, ctx, actions, document, relationTab, presentation } = view();
  const shortlist = state.listParity.relationRows;
  assert.equal(shortlist.length, 21);
  assert.equal(state.listParity.entitySceneRows.length, 14);
  let live = true;
  presentation.canUse = control => live && host.contains(control);
  ctx.appendAtlasMatrixListRows(host, shortlist, 'relation', state.listParity.omittedRelationRowCount, presentation);
  ctx.appendAtlasMatrixListRows(host, state.listParity.entitySceneRows, 'entityScene', state.listParity.omittedEntitySceneRowCount, presentation);
  const [pairs, entityScene] = host.children;
  const rows = panel => panel.all().filter(n => n.attrs.role === 'listitem');
  const button = (panel, text) => panel.all().find(n => n.textContent === text);
  const pairIds = panel => rows(panel).map(node => node.children[0].dataset.atlasRelationPairId);
  assert.deepEqual(pairIds(pairs), shortlist.slice(0, 12).map(row => row.pairId));
  assert.equal(rows(entityScene).length, 12);
  const detached = rows(pairs)[0].children[0];
  button(pairs, 'Следующие').click();
  assert.ok(pairs.all().some(n => n.textContent === 'Показано 13–21 · загружено 21 из 21'));
  assert.deepEqual(pairIds(pairs), shortlist.slice(12).map(row => row.pairId));
  assert.equal(document.activeElement, button(pairs, 'Предыдущие'));
  for (const index of [0, 8]) {
    const row = rows(pairs)[index].children[0];
    assert.equal(row.tag, 'button');
    assert.equal(row.type, 'button');
    row.click();
    assert.equal(document.activeElement, relationTab);
  }
  assert.deepEqual(actions, [
    { pairId: 'atlas-cooccurrence:8a1ed736d5c537c57a4f0b8473ef151d6b399d4ab1ca864614aa95e21ced505d', leftEntityId: 'cora', rightEntityId: 'elin' },
    { pairId: 'atlas-cooccurrence:cd2de89f3d5915cdc57fd6b427058aedaf423d49b7b8e2c400faeb216105cd1c', leftEntityId: 'faina', rightEntityId: 'gus' },
  ]);
  detached.click();
  const invalid = rows(pairs)[0].children[0];
  live = false;
  invalid.click();
  assert.equal(actions.length, 2);
  live = true;
  button(entityScene, 'Следующие').click();
  assert.ok(entityScene.all().some(n => n.textContent === 'Показано 13–14 · загружено 14 из 14'));
  assert.equal(rows(entityScene).length, 2);
  assert.ok(rows(entityScene).every(row => row.children[0].tag === 'div'));
});

test('pages retain their positions, duplicate titles have distinct labels, and bound pairs resist DOM changes', async () => {
  const { host, ctx, actions, document, presentation } = view();
  const state = await matrixFixture();
  const rows = state.listParity.relationRows.map(row => ({ ...row, leftName: 'Ada', rightName: 'Boris' }));
  const items = panel => panel.all().filter(n => n.dataset.atlasRelationPairId);
  const status = panel => panel.all().find(n => n.attrs.role === 'status');
  const focusPair = ctx.appendAtlasPagedMatrixList(host, rows, 'relation', 14, presentation);
  const panel = host.children[0];
  const initial = items(panel);
  assert.match(initial[0].attrs['aria-label'], /строка 1/);
  assert.match(initial[1].attrs['aria-label'], /строка 2/);
  initial[11].key('ArrowDown');
  assert.equal(document.activeElement.dataset.atlasRelationPairId, rows[12].pairId);
  assert.equal(status(panel).textContent, 'Показано 13–21 · загружено 21 из 35 · за пределами выдачи 14');
  document.activeElement.key('End');
  assert.equal(document.activeElement.dataset.atlasRelationPairId, rows[20].pairId);
  const last = document.activeElement;
  last.dataset.atlasRelationLeftEntityId = 'different';
  last.click();
  assert.equal(actions.length, 0);
  last.dataset.atlasRelationLeftEntityId = rows[20].leftEntityId;
  last.click();
  assert.equal(actions[0].pairId, rows[20].pairId);
  last.key('Home');
  assert.equal(document.activeElement.dataset.atlasRelationPairId, rows[0].pairId);
  last.click();
  assert.equal(actions.length, 1);
  focusPair(rows[20]);
  assert.equal(document.activeElement.dataset.atlasRelationPairId, rows[20].pairId);
  assert.equal(presentation.offsets.relation, 12);
  host.replaceChildren();
  ctx.appendAtlasPagedMatrixList(host, rows, 'relation', 14, presentation);
  assert.equal(items(host)[0].dataset.atlasRelationPairId, rows[12].pairId);
  presentation.offsets = {};
  host.replaceChildren();
  ctx.appendAtlasPagedMatrixList(host, [...rows, rows[0]], 'relation', 0, presentation);
  assert.equal(items(host).some(node => node.dataset.atlasRelationPairId === rows[0].pairId), false);
});

test('return ownership is one-shot and later user focus or input revokes it', () => {
  const { ctx, Element, document } = view();
  const pair = { pairId: 'p', leftEntityId: 'a', rightEntityId: 'b' };
  const tab = new Element('button'), editor = new Element('div');
  let fresh = true;
  const snapshot = { current: () => fresh };
  const arm = () => {
    ctx.atlasSelectedRelation = pair;
    ctx.atlasMatrixListReturn = { pair, view: snapshot };
  };
  arm();
  assert.equal(ctx.beginAtlasMatrixListReturn(tab), true);
  assert.equal(document.activeElement, tab);
  editor.focus();
  assert.equal(ctx.atlasMatrixListReturn, null);
  arm();
  assert.equal(ctx.beginAtlasMatrixListReturn(tab), true);
  document.dispatchEvent(new Event('keydown'));
  assert.equal(ctx.atlasMatrixListReturn, null);
  arm();
  fresh = false;
  assert.equal(ctx.beginAtlasMatrixListReturn(tab), false);
  assert.equal(ctx.atlasMatrixListReturn, null);
});

async function savedScopeFixture() {
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const oldText = 'Iris met Rex.', text = oldText + 'x';
  const projection = (value, state = 'ready') => ({
    state, projectId: 'p', sceneId: 's', summary: { sceneTextHash: hashCanonicalValue(value) },
  });
  const matrixRequests = [], sceneRequests = [];
  const ctx = vm.createContext({
    currentRightTab: 'atlas', currentAtlasSurface: 'matrices',
    currentProjectId: 'p', currentDocumentId: 's', currentDocumentTitle: 'Scene',
    atlasPublicationEpoch: 0, currentTreeContentPublicationId: 'saved-publication',
    localDirty: false, localEditGeneration: 4, lastAckedGeneration: 4,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    atlasMatricesState: { state: 'ready' }, atlasMatricesSourceScope: { kind: 'BOOK' },
    atlasCurrentSceneState: projection(oldText), atlasMatricesScopeProjectId: 'p',
    window: { __PRODUCT_PROFILE: '' }, ATLAS_CURRENT_SCENE_QUERY_ID: 'query.atlasCurrentScene',
    selection: { start: 0, end: 4 }, hashCanonicalValue,
    getSelectionOffsets: () => ctx.selection,
    composeDocumentContent: () => text, parseDocumentContent: value => ({ text: value }), getPlainText: () => text,
    clearAtlasMatrixListView() {}, renderAtlasMatricesState() {}, renderAtlasCurrentSceneState() {},
    normalizeAtlasMatrices: value => value, normalizeAtlasCurrentSceneDossier: value => value,
    invokeWorkspaceQueryBridge(id, params) {
      assert.equal(id, 'query.atlasCurrentScene');
      sceneRequests.push(structuredClone(params));
      return ctx.reply;
    },
    refreshAtlasMatrices({ isCurrent }) {
      assert.ok(isCurrent());
      matrixRequests.push(structuredClone(ctx.atlasMatricesSourceScope));
    },
  });
  ctx.reply = Promise.resolve({ atlasCurrentScene: projection(text) });
  for (const [start, end] of [
    ['function captureAtlasPublication(', 'function manualMapNumber('],
    ['function isIdeaMeaningSceneSourceCurrent(', 'function syncIdeaMeaningAuthorForm('],
    ['function setAtlasMatricesScopeUnavailable(', 'function renderAtlasMatricesAndWorkspace('],
    ['async function selectAtlasMatricesSourceScope(', 'function appendAtlasMatricesSourceScopeControls('],
    ['async function refreshAtlasCurrentScene(', 'function focusAtlasMention('],
  ]) vm.runInContext(section(start, end), ctx);
  return { ctx, projection, text, oldText, sceneRequests, matrixRequests, hashCanonicalValue };
}

test('explicit saved scene and fragment choices refresh a stale ready cache after save', async () => {
  for (const kind of ['SCENE', 'FRAGMENT']) {
    const { ctx, projection, text, oldText, sceneRequests, matrixRequests } = await savedScopeFixture();
    await ctx.selectAtlasMatricesSourceScope(kind);
    assert.equal(sceneRequests.length, 1, kind);
    const expected = { kind, sceneId: 's', sceneTextHash: projection(text).summary.sceneTextHash };
    if (kind === 'FRAGMENT') Object.assign(expected, { startOffset: 0, endOffset: 4 });
    assert.deepEqual(matrixRequests, [expected]);

    ctx.atlasCurrentSceneState = projection(oldText);
    ctx.reply = Promise.resolve({ atlasCurrentScene: projection(oldText) });
    await ctx.selectAtlasMatricesSourceScope(kind);
    assert.equal(sceneRequests.length, 2, kind);
    assert.equal(matrixRequests.length, 1, kind);
    assert.equal(ctx.atlasMatricesState.unavailableReason, 'ATLAS_MATRICES_SCOPE_SOURCE_CHANGED');
  }
});

test('saved scope ignores a scene reply after a newer selection or unsaved generation', async () => {
  const { ctx, projection, text, sceneRequests, matrixRequests } = await savedScopeFixture();
  let resolve;
  ctx.reply = new Promise(done => { resolve = done; });
  const first = ctx.selectAtlasMatricesSourceScope('FRAGMENT');
  assert.equal(sceneRequests.length, 1);
  ctx.selection = { start: 9, end: 12 };
  resolve({ atlasCurrentScene: projection(text) });
  await first;
  assert.equal(matrixRequests.length, 0);
  assert.equal(ctx.atlasMatricesState.unavailableReason, 'ATLAS_MATRICES_SCOPE_RANGE_INVALID');

  ctx.reply = new Promise(done => { resolve = done; });
  const pending = ctx.selectAtlasMatricesSourceScope('SCENE');
  assert.equal(sceneRequests.length, 2);
  ctx.localDirty = true;
  ctx.localEditGeneration += 1;
  resolve({ atlasCurrentScene: projection(text) });
  await pending;
  assert.equal(matrixRequests.length, 0);
});

test('a scene refresh that does not publish cannot reuse the previous ready state', async () => {
  const { ctx, projection, text, matrixRequests } = await savedScopeFixture();
  ctx.atlasCurrentSceneState = projection(text);
  ctx.refreshAtlasCurrentScene = async () => {};
  await ctx.selectAtlasMatricesSourceScope('SCENE');
  assert.equal(matrixRequests.length, 0);
  assert.equal(ctx.atlasMatricesState.unavailableReason, 'ATLAS_MATRICES_SCOPE_SOURCE_CHANGED');
});
