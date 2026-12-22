'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../../src/renderer/editor.js'), 'utf8');
function section(start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, start);
  return source.slice(first, last);
}

async function dossier() {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const projectId = 'example', sceneId = 'tree-node-' + 'a'.repeat(32), entityId = 'ada';
  const book = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId, title: 'First' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId, text: 'Ada enters.' } },
    { type: 'atlas.entity.create', payload: { projectId, entityId, entityKind: 'character', name: 'Ada' } },
    ...Array.from({ length: 13 }, (_, i) => ({
      type: 'atlas.alias.add', payload: { projectId, entityId, aliasId: 'alias-' + String(13 - i).padStart(2, '0'),
        value: 'Name ' + (13 - i), ...(i % 2 ? { scope: 'project' } : { scope: 'scene', sceneId }) },
    })),
  ]);
  assert.equal(book.ok, true, JSON.stringify(book.error));
  const result = deriveAtlasEntityDossier({ coreState: book.state, params: { projectId, entityId, limit: 8 } });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  return result.value;
}

function view(state) {
  class Element extends EventTarget {
    children = [];
    dataset = {};
    attrs = {};
    constructor(tag) { super(); this.tag = tag; }
    appendChild(n) { this.children.push(n); n.parentElement = this; return n; }
    append(...items) { items.forEach(item => this.appendChild(item)); }
    replaceWith(item) {
      const parent = this.parentElement;
      parent.children[parent.children.indexOf(this)] = item;
      item.parentElement = parent;
      this.parentElement = null;
    }
    set innerHTML(html) { assert.equal(html, ''); this.children = []; }
    setAttribute(key, value) { this.attrs[key] = value; }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    contains(node) { return this.all().includes(node); }
    focus() {
      if (document.activeElement === this) return;
      document.activeElement = this;
      this.dispatchEvent(new Event('focus'));
    }
    key(key, options) {
      const event = Object.assign(new Event('keydown', { cancelable: true }), { key }, options);
      this.dispatchEvent(event);
      return event.defaultPrevented;
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    get text() { return [this.textContent, ...this.children.map(n => n.text)].join(' '); }
  }
  const document = { createElement: tag => new Element(tag) };
  const host = new Element('div'), requests = [];
  const ctx = vm.createContext({
    document, HTMLElement: Element, atlasEntityDossierHost: host, atlasEntityDossierState: state,
    currentRightTab: 'atlas', currentAtlasSurface: 'entity', currentProjectId: state.projectId,
    atlasSelectedEntityId: state.selectedEntityId, currentDocumentId: 'scene', currentTreeContentPublicationId: 1,
    localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false, atlasPublicationEpoch: 0,
    manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    ATLAS_ENTITY_DOSSIER_QUERY_ID: 'query.atlasEntityDossier', renderAtlasWorkspaceState() {},
    invokeWorkspaceQueryBridge(id, params) {
      assert.equal(id, 'query.atlasEntityDossier');
      const request = Promise.withResolvers();
      requests.push({ ...request, params: structuredClone(params) });
      return request.promise;
    },
    applyAtlasResolvedSurfaceBinding() {}, renderAtlasReattachmentSources() {}, getAtlasReattachmentSourcePage() {},
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function captureAtlasPublication(', 'function manualMapNumber('),
    section('function normalizeAtlasEntityDossier(', 'function normalizeAtlasAuthoredAssociations('),
  ].join('\n'), ctx);
  ctx.renderAtlasEntityDossierState();
  const aliases = () => host.children.find(n => n.tag === 'details' && n.children[0].text.startsWith('Aliases'));
  const rows = () => aliases().all().filter(n => n.className === 'right-rail-atlas-overview-row');
  const page = direction => aliases().all().find(n => n.dataset.atlasAliasPage === direction);
  const retry = () => host.all().find(n => n.dataset.atlasAliasRetry);
  return { ctx, host, document, rows, page, aliases, retry, requests };
}

test('the entity dossier exposes all thirteen aliases without changing the eight-item query limit', async () => {
  const state = await dossier();
  assert.equal(state.summary.aliasCount, 13);
  assert.equal(state.aliases.length, 13);
  const { rows, page } = view(state);
  const seen = [];
  for (let i = 0; i < 3; i++) {
    assert.ok(rows().length <= 6);
    seen.push(...rows());
    if (!page('next') || page('next').disabled) break;
    page('next').click();
  }
  assert.deepEqual(seen.map(n => n.children[0].textContent), state.aliases.map(alias => alias.value));
  for (const [index, row] of seen.entries()) {
    assert.equal(row.tabIndex, 0);
    assert.ok(row.text.includes(state.aliases[index].scope));
    assert.ok(row.text.includes(state.aliases[index].sceneId));
  }
  page('previous').click();
  assert.equal(rows()[0].children[0].textContent, state.aliases[6].value);
});

test('counts reflect supplied rows and never make an unknown or contradictory total authoritative', async () => {
  const base = await dossier();
  for (const n of [0, 1, 6, 7, 13, 4103]) {
    const aliases = Array.from({ length: n }, (_, i) => ({
      aliasId: 'item-' + i, value: 'Shared <name>'.repeat(30), scope: i % 2 ? 'project' : 'scene',
      sceneId: i % 2 ? '' : 'scene-' + i,
    }));
    const state = { ...base, aliases, entity: { ...base.entity, aliasCount: n }, summary: { ...base.summary, aliasCount: n } };
    const { rows, aliases: panel, page } = view(state);
    assert.ok(panel().text.includes('Получено ' + n + ' из ' + n));
    assert.equal(rows().length, Math.min(n, 6));
    assert.equal(Boolean(page('next')), n > 6);
    if (n) {
      assert.equal(rows()[0].children[0].textContent, aliases[0].value);
      assert.match(rows()[0].attrs['aria-label'], /scene · scene-0/);
    }
    for (const count of [undefined, null, -1, String(n), n + 4, n - 1]) {
      const bad = view({ ...state, summary: { ...state.summary, aliasCount: count } });
      assert.match(bad.aliases().text, /всего неизвестно/);
      assert.equal(bad.rows().length, Math.min(n, 6));
    }
  }
});

test('keyboard movement crosses page boundaries, leaves Tab alone and ignores stale controls', async () => {
  const { rows, document, page, requests } = view(await dossier());
  const first = rows()[0];
  const move = (key, index) => {
    assert.equal(document.activeElement.key(key), true);
    assert.equal(document.activeElement.dataset.atlasAliasRow, String(index));
    assert.ok(rows().length <= 6);
  };
  first.focus();
  assert.equal(first.key('Tab'), false);
  assert.equal(first.key('End', { isComposing: true }), false);
  assert.equal(first.key('ArrowDown', { shiftKey: true }), false);
  move('ArrowUp', 1);
  first.dataset.atlasAliasRow = '12';
  move('ArrowDown', 2);
  move('PageDown', 8);
  move('ArrowUp', 7);
  move('ArrowUp', 6);
  move('ArrowDown', 7);
  move('End', 13);
  assert.equal(page('next').disabled, true);
  move('ArrowDown', 13);
  move('PageUp', 7);
  move('Home', 1);
  assert.equal(page('previous').disabled, true);
  assert.equal(first.key('End'), false);
  assert.equal(requests.length, 0);
});

test('stale requests and detached rows cannot publish or focus across entity or book switches', async () => {
  const a = await dossier();
  const { ctx, host, requests, page, rows, document, retry } = view(a);
  const old = page('next');
  const read = () => ctx.refreshAtlasEntityDossier();
  const first = read();
  assert.doesNotMatch(host.text, /Name 1|Ada/);
  ctx.atlasSelectedEntityId = 'ben';
  const second = read();
  ctx.currentProjectId = 'elsewhere';
  ctx.atlasPublicationEpoch++;
  const third = read();
  ctx.atlasSelectedEntityId = 'ada';
  ctx.currentProjectId = a.projectId;
  ctx.atlasPublicationEpoch++;
  const fourth = read();
  const input = document.createElement('input');
  input.focus();
  const data = structuredClone(a);
  data.aliases[0].value = 'Latest';
  requests[3].resolve({ ok: true, atlasEntityDossier: data });
  await fourth;
  requests[2].reject(new Error('late'));
  requests[1].resolve({ ok: true, atlasEntityDossier: a });
  requests[0].resolve({ ok: true, atlasEntityDossier: a });
  await Promise.all([first, second, third]);
  old.click();
  assert.equal(rows()[0].children[0].textContent, 'Latest');
  assert.equal(document.activeElement, input);
  assert.equal(retry(), undefined);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[1].params, { projectId: a.projectId, entityId: 'ben', limit: 8 });
});

test('an error or changed source exposes no previous names and needs an explicit fresh retry', async () => {
  const a = await dossier();
  const ui = view(a);
  const { ctx, host, requests, retry, rows, document, aliases } = ui;
  const { saved } = bindEditor(ui);
  const input = document.createElement('input');
  input.value = 'draft';
  input.focus();
  for (const failure of ['reject', 'project', 'selection', 'identity', 'hash', 'evidence', 'refused', 'generation', 'publication']) {
    const pending = ctx.refreshAtlasEntityDossier();
    const response = structuredClone(a);
    if (failure === 'project') response.projectId = 'other';
    if (failure === 'selection') response.selectedEntityId = 'other';
    if (failure === 'identity') response.entity.entityId = 'other';
    if (failure === 'hash') response.summary.dossierHash = '';
    if (failure === 'evidence') response.evidence.dossierHash = 'b'.repeat(64);
    if (failure === 'refused') response.state = 'unavailable';
    if (failure === 'generation') { ctx.localEditGeneration++; ctx.localDirty = true; }
    if (failure === 'publication') ctx.currentTreeContentPublicationId++;
    if (failure === 'reject') requests.at(-1).reject(new Error('unavailable'));
    else requests.at(-1).resolve({ ok: true, atlasEntityDossier: response });
    await pending;
    assert.equal(aliases(), undefined, failure);
    assert.doesNotMatch(host.text, /Name 1|обновляется|Ada/);
    assert.ok(!host.text.includes(a.summary.dossierHash.slice(0, 8)));
    assert.ok(retry(), failure);
    const count = requests.length;
    if (ctx.localDirty) {
      retry().click();
      assert.equal(requests.length, count);
      saved(ctx.localEditGeneration);
    }
    const button = retry();
    button.click();
    button.click();
    assert.equal(requests.length, count + 1);
    requests.at(-1).resolve({ ok: true, atlasEntityDossier: a });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rows()[0].children[0].textContent, 'Name 1');
    assert.equal(document.activeElement, input);
    assert.equal(input.value, 'draft');
  }
});

function bindEditor(ui) {
  const { ctx, document } = ui;
  const frames = [], calls = [], noop = () => {};
  const editor = document.createElement('editor');
  Object.assign(ctx, {
    treeContainer: { querySelector: () => null }, requestAnimationFrame: fn => frames.push(fn),
    focusEditorSurface(position, options) {
      calls.push([position, options?.immediate]);
      if (options?.immediate) editor.focus();
      else frames.push(() => editor.focus());
    },
    clearProjectSearchSaveFailureStatus: noop, resetOrdinarySavePresentation: noop, flowModeState: {}, updateStatusText: noop,
    clearPeriodicBackupStatus: noop, invokeSaveLifecycleSignalBridge: noop, updateSaveStateText: noop, updatePerfHintText: noop,
    updateInspectorSnapshot: noop, syncVisibleAuthoringSurfacesSurface: noop, scheduleAutoSave: noop, isTiptapMode: false,
    clearAcknowledgedSaveStatuses: noop, loadTree: noop, refreshManuscriptNoteReferences: noop, refreshVisibleCommentProjection: noop,
    window: { electronAPI: { onSetDirty: fn => { ctx.setDirty = fn; } } },
  });
  vm.runInContext([
    section('function scheduleActiveTreeRowReveal(', 'function getEffectiveDocumentId('),
    section('let atlasDossierEvidenceRequest = null;', 'async function openAtlasDossierEvidenceInScene('),
    section('function invalidateAtlasPublications(', 'function captureAtlasPublication('),
    section('function markAsModified(', 'function normalizeFontWeightPreset('),
    section('window.electronAPI.onSetDirty((message)', '\n  });') + '\n  });',
  ].join('\n'), ctx);
  const saved = generation => ctx.setDirty({ state: false, ack: { kind: 'SAVED', savedGeneration: generation } });
  return { frames, editor, calls, saved };
}

test('tree restoration respects only live alias focus on either side of the final frame', async () => {
  const packet = await dossier();
  for (const timing of ['before', 'between', 'after', 'reserved', 'editor', 'other section', 'outside']) {
    const ui = view(packet);
    const { ctx, document, host, page } = ui;
    const { frames, editor, calls } = bindEditor(ui);
    if (timing === 'before') page('next').click();
    if (timing === 'reserved') {
      vm.runInContext('atlasDossierEvidenceRequest = { focusTarget: { projectId: currentProjectId, epoch: atlasPublicationEpoch, origin: currentDocumentId } };', ctx);
    }
    if (timing === 'other section') host.children.at(-1).focus();
    if (timing === 'outside') ctx.currentAtlasSurface = 'overview';
    ctx.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
    frames.shift()();
    if (timing === 'between') page('next').click();
    frames.shift()();
    if (timing === 'after') page('next').click();
    while (frames.length) frames.shift()();
    if (timing === 'reserved') assert.equal(calls.length, 0);
    else if (['editor', 'other section', 'outside'].includes(timing)) {
      assert.equal(document.activeElement, editor);
      if (timing === 'outside') assert.deepEqual(calls, [['current', undefined]]);
    } else {
      assert.equal(document.activeElement.dataset.atlasAliasRow, '7', timing);
      if (timing !== 'after') assert.equal(calls.length, 0);
    }
  }
});

test('typing drops just the alias block and recovery waits for the matching save without stealing input', async () => {
  const packet = await dossier();
  const ui = view(packet);
  const { ctx, document, host, requests, aliases, page, retry, rows } = ui;
  const { saved, editor } = bindEditor(ui);
  const savedNeighbors = host.children.filter(n => n !== aliases());
  const old = page('next');
  old.click();
  const chosen = rows()[0];
  editor.value = 'draft';
  editor.focus();
  ctx.markAsModified();
  assert.equal(aliases(), undefined);
  assert.doesNotMatch(host.text, /Name 7|Получено 13|7–12/);
  assert.match(host.text, /Сохраните изменения/);
  assert.ok(savedNeighbors.every(element => host.contains(element)));
  assert.equal(retry().disabled, true);
  ctx.markAsModified();
  saved(1);
  retry().click();
  old.click();
  assert.equal(chosen.key('End'), false);
  assert.equal(requests.length, 0);
  saved(2);
  assert.equal(retry().disabled, false);
  assert.doesNotMatch(host.text, /Сохраните изменения/);
  assert.equal(requests.length, 0);
  retry().click();
  assert.equal(requests.length, 1);
  requests[0].resolve({ ok: true, atlasEntityDossier: packet });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(rows()[0].dataset.atlasAliasRow, '1');
  assert.equal(document.activeElement, editor);
  assert.equal(editor.value, 'draft');
});

test('publication changes retire visible rows and edits disown pending reads immediately', async () => {
  const packet = await dossier();
  const ui = view(packet);
  const { ctx, host, aliases, requests, retry } = ui;
  bindEditor(ui);
  ctx.invalidateAtlasPublications(true);
  assert.equal(aliases(), undefined);
  assert.equal(requests.length, 0);
  const pending = ctx.refreshAtlasEntityDossier();
  ctx.markAsModified();
  assert.doesNotMatch(host.text, /Name 1|обновляется/);
  assert.equal(retry().disabled, true);
  const blocked = retry();
  requests[0].resolve({ ok: true, atlasEntityDossier: packet });
  await pending;
  assert.equal(retry(), blocked);
  assert.equal(aliases(), undefined);
  assert.equal(requests.length, 1);
});

test('focused aliases request immediate clearance below the sticky navigation and above the dock', async () => {
  const { rows, page, document } = view(await dossier());
  const shown = [];
  const prototype = Object.getPrototypeOf(rows()[0]);
  prototype.scrollIntoView = function (options) {
    assert.equal(this, document.activeElement);
    shown.push([this.dataset.atlasAliasRow, options.block, options.behavior]);
  };
  page('next').click();
  document.activeElement.key('ArrowDown');
  document.activeElement.key('ArrowUp');
  document.activeElement.key('End');
  document.activeElement.key('End');
  assert.deepEqual(shown, ['7', '8', '7', '13', '13'].map(n => [n, 'nearest', 'instant']));
});

for (const choice of ['merge', 'source']) {
  test('a saved ' + choice + ' selection leaves the published alias list usable', async () => {
    const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
    const packet = await dossier();
    const hash = 'a'.repeat(64), entityId = packet.selectedEntityId, projectId = packet.projectId;
    packet.savedMergeOperations = { complete: true, totalCount: 1, rows: [{
      operationId: 'harbor-merge-01', projectId, sourceEntityId: 'otto', targetEntityId: entityId, sourceName: 'Otto',
      targetName: 'Ada', operationHash: hash, sourceEntityHash: hash, targetEntityHash: hash, createdByCommandSeq: 2,
      restoredByCommandSeq: 0, restoreState: 'RESTORABLE',
    }] };
    Object.assign(packet.evidenceLedger, { sourceRecordCount: 1, sourceRecordsOffset: 0, sourceRecordsComplete: true,
      sourceRecords: [{
        ledgerRowId: 'atlas-ledger-source:decision:isle-source', rowKind: 'sourceRecord', sourceRecordKind: 'decision',
        sourceRecordId: 'isle-source', projectId, entityId, sourceRecordHash: hash, evidenceState: 'CURRENT',
        evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'anchor', sceneId: 'scene', startOffset: 0,
          endOffset: 3, quote: 'Ada', quoteHash: hashCanonicalValue('Ada'), sceneTextHash: hash },
      }] });
    const { ctx, host, document, page, rows, requests } = view(packet);
    Object.assign(ctx, {
      hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' }, atlasJourneyDraft: {},
      updateStatusText() {}, renderAtlasJourneyState() {}, clearAtlasReattachmentPresentation() {},
    });
    vm.runInContext([
      section('function getAtlasSavedMergeContext(', 'function normalizeAtlasEntityDossier('),
      section('function getAtlasReattachmentSources(', 'async function continueAtlasReattachmentSources('),
    ].join('\n'), ctx);
    const read = ctx.refreshAtlasEntityDossier();
    requests[0].resolve({ ok: true, atlasEntityDossier: packet });
    await read;
    const select = host.all().find(n => n.dataset.atlasSavedMergeSelect);
    const source = host.all().find(n => n.dataset.atlasSourceRecordSelect === 'isle-source');
    if (choice === 'merge') {
      select.isConnected = true;
      select.value = 'harbor-merge-01';
      select.dispatchEvent(new Event('change'));
    } else {
      source.isConnected = true;
      assert.equal(source.disabled, false);
      source.click();
    }
    assert.equal(ctx.atlasJourneyDraftRevision, 1);
    const draft = ctx.atlasJourneyDraft;
    if (choice === 'merge') assert.equal(draft.savedMergeOperation.operationId, 'harbor-merge-01');
    else assert.equal(draft.decisionId, 'isle-source');
    rows()[0].focus();
    if (choice === 'merge') rows()[0].key('End');
    else page('next').click();
    assert.equal(document.activeElement.dataset.atlasAliasRow, choice === 'merge' ? '13' : '7');
    assert.equal(ctx.atlasJourneyDraft, draft);
    assert.ok(host.contains(select) && host.contains(source));
    assert.equal(requests.length, 1);
    ctx.atlasCommandPublicationSequence++;
    assert.equal(document.activeElement.key('Home'), false);
  });
}

test('a change to a draft during an outstanding dossier request still invalidates its reply', async () => {
  const state = await dossier();
  const { ctx, requests, aliases, retry } = view(state);
  const pending = ctx.refreshAtlasEntityDossier();
  ctx.atlasJourneyDraftRevision++;
  requests[0].resolve({ ok: true, atlasEntityDossier: state });
  await pending;
  assert.equal(aliases(), undefined);
  assert.ok(retry());
});
