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

function mount(state, options = {}) {
  const document = Object.assign(new EventTarget(), { createElement: tag => new Element(tag), activeElement: null });
  class Element extends EventTarget {
    children = [];
    parentElement = null;
    dataset = {};
    tag;
    constructor(tag) { super(); this.tag = tag; }
    get isConnected() { return this === host || this.parentElement?.isConnected === true; }
    get childElementCount() { return this.children.length; }
    set innerHTML(html) { assert.equal(html, ''); this.replaceChildren(); }
    append(...nodes) { for (const node of nodes) this.appendChild(node); }
    appendChild(node) { this.children.push(node); node.parentElement = this; }
    replaceChildren(...nodes) { this.children.splice(0).forEach(n => { n.parentElement = null; }); this.append(...nodes); }
    setAttribute(key, value) { this[key] = value; }
    removeAttribute(key) { delete this[key]; }
    focus() { document.activeElement = this; }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    change(value) { this.value = value; this.dispatchEvent(new Event('change')); }
    all() { return [this, ...this.children.flatMap(n => n.all())]; }
    contains(node) { return this.all().includes(node); }
  }
  const host = new Element('div');
  const context = vm.createContext({
    HTMLElement: Element, document, window: {}, AbortController,
    atlasAssociationAuthorDrafts: new Map(), flowModeState: { active: false },
    localDirty: false, localEditGeneration: 0, lastAckedGeneration: 0,
    metadataUpdatePending: false, metadataUpdateInFlight: false, ...options,
    currentRightTab: 'atlas', currentAtlasSurface: 'relation', currentProjectId: state.projectId,
    atlasRelationDossierHost: host, atlasRelationDossierState: state,
    atlasSelectedRelation: { pairId: state.selectedPairId },
    atlasQueryPublicationSequences: new Map(), atlasCommandPublicationSequence: 0,
    ATLAS_RELATION_DOSSIER_QUERY_ID: 'query.atlasRelationDossier', renderAtlasWorkspaceState() {},
    applyAtlasResolvedSurfaceBinding() { }, isAtlasRelationReviewActionCommandId: () => false,
    captureAtlasPublication: parent => {
      const marker = [context.marker, context.atlasPublicationEpoch, context.currentProjectId, context.localEditGeneration];
      return () => marker.every((value, i) => value === [context.marker, context.atlasPublicationEpoch, context.currentProjectId, context.localEditGeneration][i])
        && (!parent || parent());
    },
  });
  vm.runInContext([
    section('function reviewSurfaceIsPlainObject(', 'function reviewSurfaceText('),
    section('function appendAtlasOverviewMetric(', 'function createAtlasWorkspacePostureControls('),
    section('function scheduleActiveTreeRowReveal(', 'function getEffectiveDocumentId('),
    section('let atlasDossierEvidenceRequest = null;', 'async function runAtlasSurfaceProductCommand('),
    section('function beginAtlasQueryPublication(', 'function manualMapNumber('),
    section('function normalizeAtlasRelationDossier(', 'function normalizeAtlasMatrixAxis('),
    'renderAtlasRelationDossierState()',
  ].join('\n'), context);
  return { host, context, document };
}

test('the pair rail can show the ninth and final evidence rows without adding unbounded DOM rows', async () => {
  const { applyCoreSequence, createInitialCoreState } = await import('../../src/core/runtime.mjs');
  const { deriveAtlasOverview } = await import('../../src/derived/atlas/deriveAtlasOverview.mjs');
  const { deriveAtlasRelationDossier } = await import('../../src/derived/atlas/deriveAtlasRelationDossier.mjs');
  const projectId = 'synthetic-pair', sceneId = 'tree-node-' + 'a'.repeat(32);
  const text = '🧭 ' + Array.from({ length: 7 }, () => 'Anna Mira.').join(' ');
  const core = applyCoreSequence(createInitialCoreState(), [
    { type: 'project.create', payload: { projectId, sceneId, title: 'Bridge' } },
    { type: 'project.applyTextEdit', payload: { projectId, sceneId, text } },
    { type: 'atlas.entity.create', payload: { projectId, entityId: 'anna', name: 'Anna', entityKind: 'character' } },
    { type: 'atlas.entity.create', payload: { projectId, entityId: 'mira', name: 'Mira', entityKind: 'character' } },
  ]);
  assert.equal(core.ok, true, JSON.stringify(core.error));
  const coreState = core.state;
  const overview = deriveAtlasOverview({ coreState, params: { projectId, limit: 20 } });
  assert.equal(overview.ok, true, JSON.stringify(overview.error));
  const { pairId, leftEntityId, rightEntityId } = overview.value.topRelations[0];
  const result = deriveAtlasRelationDossier({ coreState, params: { projectId, pairId, leftEntityId, rightEntityId, limit: 8 } });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const rows = result.value.evidencePacket.rows;
  assert.equal(rows.length, 14);
  assert.deepEqual([rows[8].startOffset, rows[8].endOffset, rows[8].quote, rows[13].startOffset], [47, 51, 'Anna', 74]);
  const { host, document, context } = mount(result.value);
  const details = host.children.find(node => node.children[0]?.textContent === 'Pair evidence');
  const body = details.children[1], range = text => details.all().some(node => node.textContent === text);
  const previous = details.all().find(node => node.textContent === 'Предыдущие');
  const next = details.all().find(node => node.textContent === 'Следующие');
  assert.equal(body.children.length, 8);
  assert.ok(range('1–8 из 14'));
  assert.ok(previous.disabled);
  next.click();
  assert.equal(body.children.length, 6);
  assert.ok(range('9–14 из 14'));
  assert.ok(next.disabled);
  assert.equal(document.activeElement, previous);
  previous.click();
  assert.equal(body.children.length, 8);
  context.marker = 'stale';
  next.click();
  assert.ok(range('1–8 из 14'));
});

async function fixture() {
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const a = 'tree-node-' + 'a'.repeat(32), b = 'tree-node-' + 'b'.repeat(32);
  const documents = new Map([
    [a, '🧭 Ada Boris. Ada Boris. Ada Boris. Ada Boris.'],
    [b, '🧭 Ada Boris. Ada Boris. Ada Boris.'],
  ]);
  const rows = [...documents].flatMap(([sceneId, text]) => [...text.matchAll(/Ada|Boris/gu)].map(match => {
    const quote = match[0], entityId = quote.toLowerCase(), startOffset = match.index, endOffset = match.index + quote.length;
    return {
      evidenceRowId: sceneId + ':' + startOffset, entityId, sceneId, startOffset, endOffset, quote,
      side: quote === 'Ada' ? 'left' : 'right', rowKind: 'observation', evidenceState: 'CURRENT',
      evidenceAnchor: { anchorId: sceneId + ':anchor:' + startOffset, sceneId, startOffset, endOffset, quote,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(text) },
    };
  }));
  const state = {
    projectId: 'book', state: 'ready', selectedPairId: 'pair', relation: {
      pairId: 'pair', leftEntityId: 'ada', rightEntityId: 'boris', leftName: 'Ada', rightName: 'Boris',
    },
    summary: { evidenceRowCount: rows.length, dossierHash: hashCanonicalValue(rows) },
    evidencePacket: { state: 'ready', readOnly: true, rows },
  };
  return { a, b, documents, state, hashCanonicalValue };
}

function withNavigation(fx) {
  const { a, b, state, documents, hashCanonicalValue } = fx;
  const calls = [], controls = {};
  let ui;
  const options = {
    hashCanonicalValue, currentDocumentId: a, currentPeriodicBackupPublicationId: 'opening-a',
    atlasPublicationEpoch: 0, atlasSurfacePosture: 'MANUSCRIPT', localEditGeneration: 2, lastAckedGeneration: 2,
    localDirty: false, metadataUpdatePending: false, metadataUpdateInFlight: false, flowModeState: { active: false },
    atlasAssociationAuthorDrafts: new Map(), rightRailOverlayOpen: false, mainContent: { inert: false }, isTiptapMode: false,
    ATLAS_DEEP_LINK_KIND: { EVIDENCE: 'EVIDENCE' },
    ATLAS_RELATION_DOSSIER_QUERY_ID: 'query.atlasRelationDossier', EXTRA_COMMAND_IDS: { PROJECT_DOCUMENT_OPEN: 'cmd.project.document.open' },
    isProjectTreeDocumentId: id => id === a || id === b, isNavigatorContextCommandAvailable: () => !controls.deny,
    updateStatusText(message) { calls.push(['status', message]); },
    async invokeWorkspaceQueryBridge(id, payload) {
      calls.push(['query', id, structuredClone(payload)]);
      return { ok: true, atlasRelationDossier: await (controls.query?.() ?? state) };
    },
    async dispatchUiCommand(id, payload) {
      calls.push(['open', id, structuredClone(payload)]);
      const result = { ok: true, value: { opened: true, projectId: state.projectId, documentId: b, editorPublicationId: 'opening-b' } };
      if (controls.cancel) return { ok: false, value: { cancelled: true } };
      if (controls.noPublication) return result;
      ui.context.currentDocumentId = b;
      ui.context.currentPeriodicBackupPublicationId = 'opening-b';
      ui.context.atlasPublicationEpoch++;
      ui.context.atlasRelationDossierState = structuredClone(state);
      ui.context.renderAtlasRelationDossierState();
      controls.onAdoption?.();
      return result;
    },
    setRightRailOverlayOpen(open, settings) {
      calls.push(['overlay', open, structuredClone(settings)]);
      ui.context.rightRailOverlayOpen = open;
      ui.context.mainContent.inert = open;
      controls.onOverlayClose?.();
    },
    editor: { isConnected: true },
    focusEditorSurface() {
      calls.push(['focus']);
      return { performed: !ui.context.rightRailOverlayOpen };
    },
    composeDocumentContent: () => controls.text ?? documents.get(ui.context.currentDocumentId),
    getPlainText: () => options.composeDocumentContent(),
    parseDocumentContent: text => ({ text }), setSelectionRange(start, end) { calls.push(['select', start, end]); },
  };
  ui = mount(state, options);
  const locate = ui.context.openAtlasDossierEvidenceInScene;
  let attempt;
  ui.context.openAtlasDossierEvidenceInScene = (...args) => { attempt = locate(...args); return attempt; };
  return { ...ui, calls, controls,
    click(button) { attempt = null; button.click(); return attempt; },
    all: name => ui.host.all().filter(node => node.textContent === name),
    sources: () => ui.host.all().filter(n => n.dataset.atlasRelationEvidenceId),
    filters: () => ui.host.all().filter(n => n.tag === 'select'),
  };
}

test('combined filters open the second Ada in the other scene and restore its control', async () => {
  const f = await fixture(), ui = withNavigation(f);
  ui.filters()[0].change('ada');
  ui.filters()[1].change(f.b);
  const target = ui.sources()[1];
  assert.ok(target);
  assert.match(target['aria-label'], /№11.*Сцена №2.*Ada/);
  assert.deepEqual(ui.calls, []);
  await ui.click(target);
  assert.deepEqual(ui.calls.filter(call => call[0] !== 'status'), [
    ['query', 'query.atlasRelationDossier', { projectId: 'book', pairId: 'pair', limit: 8 }],
    ['open', 'cmd.project.document.open', { projectId: 'book', nodeId: f.b, atlasDossierLocate: true }],
    ['query', 'query.atlasRelationDossier', { projectId: 'book', pairId: 'pair', limit: 8 }],
    ['focus'], ['select', 14, 17],
  ]);
  assert.deepEqual(ui.filters().map(control => control.value), ['ada', f.b]);
  const resume = ui.all('К выбранной цитате')[0];
  assert.equal(resume.hidden, false);
  resume.click();
  const focus = ui.document.activeElement;
  assert.equal(focus.dataset.atlasRelationEvidenceId, target.dataset.atlasRelationEvidenceId);
  assert.equal(focus['aria-current'], 'true');
  await ui.click(target); // Its former DOM was removed by the destination refresh.
  assert.equal(ui.calls.filter(call => call[0] === 'open').length, 1);
  ui.all('Сбросить фильтры')[0].click();
  assert.deepEqual(ui.filters().map(control => control.value), ['', '']);
  assert.equal(ui.document.activeElement, ui.filters()[0]);
});

test('bad sources and unsaved or stale state cannot select or open a scene', async () => {
  for (const reason of ['ambiguous', 'stale', 'dirty', 'association', 'cancel', 'noPublication', 'text', 'interrupt']) {
    const f = await fixture();
    const row = f.state.evidencePacket.rows[10];
    if (reason === 'ambiguous') f.state.evidencePacket.rows[13].evidenceRowId = row.evidenceRowId;
    const ui = withNavigation(f);
    ui.filters()[1].change(f.b);
    const button = ui.sources().find(n => n.dataset.atlasRelationEvidenceId === row.evidenceRowId);
    if (reason === 'ambiguous') {
      assert.equal(button, undefined);
      assert.equal(ui.all('Неоднозначная цитата').length, 2);
      continue;
    }
    if (reason === 'stale') ui.controls.query = () => ({ ...f.state, summary: { dossierHash: 'changed' } });
    if (reason === 'dirty') ui.context.localDirty = true;
    if (reason === 'association') ui.context.atlasAssociationAuthorDrafts.set(f.state.projectId, { dirty: true });
    if (reason === 'text') ui.controls.text = 'Another manuscript with Ada at the same offset';
    if (reason === 'interrupt') ui.controls.query = () => { ui.document.dispatchEvent(new Event('keydown')); return f.state; };
    if (reason === 'cancel' || reason === 'noPublication') ui.controls[reason] = true;
    await ui.click(button);
    const effects = ui.calls.map(([kind]) => kind);
    assert.ok(!effects.includes('focus') && !effects.includes('select'), reason);
    assert.equal(effects.includes('open'), ['cancel', 'noPublication', 'text'].includes(reason), reason);
  }
});

test('a narrow rail releases editor focus only after a validated source and before selecting', async () => {
  const f = await fixture();
  for (const outcome of ['verified', 'cancel', 'new-owner']) {
    const ui = withNavigation(f);
    ui.context.rightRailOverlayOpen = true;
    ui.context.mainContent.inert = true;
    if (outcome === 'cancel') ui.controls.cancel = true;
    if (outcome === 'new-owner') ui.controls.onOverlayClose = () => { ui.context.localEditGeneration++; };
    ui.filters()[1].change(f.b);
    await ui.click(ui.sources()[2]);
    const effects = ui.calls.filter(call => ['overlay', 'focus', 'select'].includes(call[0]));
    assert.deepEqual(effects, outcome === 'verified'
      ? [['overlay', false, { restoreFocus: false }], ['focus'], ['select', 14, 17]]
      : outcome === 'cancel' ? [] : [['overlay', false, { restoreFocus: false }]]);
    assert.equal(ui.context.rightRailOverlayOpen, outcome === 'cancel');
  }
});

test('stale rail controls restore the applied filter values and explain why the snapshot needs a refresh', async () => {
  const f = await fixture(), ui = withNavigation(f);
  ui.filters()[0].change('ada');
  ui.context.localEditGeneration++;
  ui.context.localDirty = true;
  await ui.click(ui.sources()[0]);
  ui.filters()[0].change('boris');
  ui.filters()[1].change(f.b);
  assert.deepEqual(ui.filters().map(control => control.value), ['ada', '']);
  assert.ok(ui.filters().every(control => control.disabled));
  assert.ok(ui.sources().every(control => control.disabled));
  assert.ok(ui.host.all().some(node => node.textContent?.includes('Досье устарело')));
  const retry = ui.all('Обновить досье')[0];
  assert.equal(retry.hidden, false);
  assert.equal(retry.disabled, true);
  assert.deepEqual(ui.calls, []);
  ui.context.localDirty = false;
  ui.context.lastAckedGeneration = ui.context.localEditGeneration;
  vm.runInContext('atlasRelationEvidenceView.syncAvailability()', ui.context);
  assert.equal(retry.disabled, false);
  let refreshes = 0;
  ui.context.refreshAtlasRelationDossier = () => {
    refreshes++;
    ui.context.atlasRelationDossierState = structuredClone(f.state);
    ui.context.renderAtlasRelationDossierState();
  };
  retry.click();
  assert.equal(refreshes, 1);
  assert.ok(ui.filters().every(control => !control.disabled));
  assert.equal(ui.all('Обновить досье')[0].hidden, true);
  assert.deepEqual(ui.calls, []);
});

test('a failed relation read leaves loading and only the active request can offer a retry', async () => {
  const { state } = await fixture();
  const ui = mount(state);
  let queries = 0;
  let older;
  ui.context.invokeWorkspaceQueryBridge = () => {
    queries++;
    if (queries === 1) return new Promise((_resolve, reject) => { older = reject; });
    if (queries === 2) return Promise.reject(new Error('Synthetic query timeout'));
    return Promise.resolve({ ok: true, atlasRelationDossier: { ...state, requestedPairId: 'pair',
      requestedLeftEntityId: '', requestedRightEntityId: '' } });
  };
  const old = ui.context.refreshAtlasRelationDossier().then(() => null, error => error);
  const recent = ui.context.refreshAtlasRelationDossier().then(() => null, error => error);
  assert.equal(ui.host.dataset.atlasRelationDossierStatus, 'loading');
  assert.equal(await recent, null);
  assert.equal(ui.host.dataset.atlasRelationDossierStatus, 'unavailable');
  const retry = ui.host.all().find(n => n.textContent === 'Повторить запрос');
  assert.ok(retry);
  retry.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(queries, 3);
  assert.equal(ui.host.dataset.atlasRelationDossierStatus, 'ready');
  older(new Error('obsolete timeout'));
  assert.equal(await old, null);
  retry.click();
  assert.equal(queries, 3);
  assert.equal(ui.host.dataset.atlasRelationDossierStatus, 'ready');
});

test('an edit during the active relation query ends loading without applying the obsolete response', async () => {
  const { state } = await fixture();
  const ui = mount(state);
  const deferred = Promise.withResolvers();
  let requests = 0;
  ui.context.invokeWorkspaceQueryBridge = () => { requests++; return deferred.promise; };
  const pending = ui.context.refreshAtlasRelationDossier();
  ui.context.localEditGeneration++;
  ui.context.localDirty = true;
  deferred.resolve({ ok: true, atlasRelationDossier: { ...state, requestedPairId: 'pair',
    requestedLeftEntityId: '', requestedRightEntityId: '' } });
  await pending;
  assert.equal(ui.host.dataset.atlasRelationDossierStatus, 'stale');
  assert.ok(ui.host.all().some(n => n.textContent === 'Повторить запрос'));
  assert.ok(!ui.host.all().some(n => n.dataset.atlasRelationEvidenceId));
  assert.equal(requests, 1);
  assert.equal(ui.context.localDirty, true);
});

test('tree focus cannot race its evidence navigation, and a later user interaction still wins', async () => {
  for (const order of ['older-first', 'destination-last', 'later-pointer', 'unrelated-focus']) {
    const f = await fixture(), ui = withNavigation(f), frames = [];
    const manuscript = ui.document.createElement('editor');
    const unrelated = ui.document.createElement('button');
    let bounds;
    const port = { dom: { isConnected: true }, state: { doc: {} }, hasFocus: () => ui.document.activeElement === manuscript };
    Object.assign(ui.context, {
      treeContainer: { querySelector: () => null },
      requestAnimationFrame: callback => frames.push(callback),
      isTiptapMode: true,
      primaryTiptapEditor: {
        view: port,
        chain: () => ({ setTextSelection(value) { bounds = value; return this; }, scrollIntoView() { return this; },
          run() { ui.calls.push(['select', bounds.from, bounds.to]); return true; } }),
      },
      positionForTextOffset: (_doc, offset) => offset,
      focusEditorSurface(position) {
        ui.calls.push(['focus', position]);
        manuscript.focus();
        return { performed: true };
      },
    });
    ui.filters()[1].change(f.b);
    const button = ui.sources()[2];
    button.focus();
    if (order === 'destination-last') {
      ui.controls.onAdoption = () => ui.context.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
    } else {
      ui.context.scheduleActiveTreeRowReveal({ restoreEditorFocus: true });
      frames.shift()(); // First navigator frame has already queued its focus callback.
    }
    const attempt = ui.click(button);
    await new Promise(resolve => setImmediate(resolve));
    const tree = frames.shift(), select = frames.shift();
    assert.ok(tree && select, order);
    if (order === 'later-pointer') {
      ui.document.dispatchEvent(new Event('pointerdown'));
      unrelated.focus();
    } else if (order === 'unrelated-focus') {
      unrelated.focus(); // Even without a pointer event the focus constraint holds.
    }
    if (order === 'destination-last') {
      select();
      await attempt;
      tree();
      frames.shift()();
    } else {
      tree();
      select();
      await attempt;
    }
    const effects = ui.calls.filter(call => ['focus', 'select'].includes(call[0]));
    assert.deepEqual(effects, ['older-first', 'destination-last'].includes(order)
      ? [['focus', 'atlas-dossier'], ['select', 14, 17]] : [], order);
    if (order === 'later-pointer' || order === 'unrelated-focus') assert.equal(ui.document.activeElement, unrelated);
  }
});
