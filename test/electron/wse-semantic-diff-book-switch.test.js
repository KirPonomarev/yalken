'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { composeDocumentContentFromBase } = require('../../src/core/document-content-envelope-v1.cjs');
const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');

const editor = fs.readFileSync(require.resolve('../../src/renderer/editor.js'), 'utf8');
const ledgerQuery = 'query.atlasContinuityLedgerSurface';
const addedRow = 'ADDED · ∅ → the key is under the mat';

function rendererFunction(name, source = editor) {
  const match = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(source);
  const end = match && source.indexOf('\n}\n', match.index);
  assert.ok(match && end > match.index, name);
  return source.slice(match.index, end + 2);
}

function adoptionBlock(marker) {
  const start = editor.indexOf(marker);
  const assignment = editor.indexOf('      if (nextProjectId !== currentProjectId) {', start);
  const end = editor.indexOf('\n      }', assignment);
  assert.ok(start >= 0 && assignment > start && end > assignment, marker);
  return editor.slice(assignment, end + '\n      }'.length);
}

class Element {
  constructor(tagName = '') {
    this.tagName = tagName;
    this.attributes = {};
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  append(...nodes) {
    for (const node of nodes) node.parentElement = this;
    this.children.push(...nodes);
  }
  appendChild(node) { this.append(node); }
  set innerHTML(value) {
    assert.equal(value, '');
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }
  get isConnected() { return this.tagName === 'root' || Boolean(this.parentElement?.isConnected); }
  contains(node) { return this === node || this.children.some(child => child.contains(node)); }
  matches(selector) {
    const match = /^\[data-([\w-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (!match) return false;
    const key = match[1].replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    return Object.hasOwn(this.dataset, key) && (match[2] === undefined || this.dataset[key] === match[2]);
  }
  closest(selector) { return this.matches(selector) ? this : this.parentElement?.closest(selector); }
  querySelector(selector) { return this.children.flatMap(walk).find(node => node.matches(selector)) || null; }
}

const walk = node => [node, ...node.children.flatMap(walk)];

function ledgerRenderer(initial, source, model) {
  const shell = new Element('root');
  const host = new Element('div');
  shell.append(host);
  const navigation = [];
  const selection = [2, 2];
  const editorSurface = { isConnected: true };
  let text = source.text || '';
  const env = vm.createContext({
    ...model,
    Element,
    HTMLElement: Element,
    document: { createElement: tag => new Element(tag) },
    editor: editorSurface,
    getPlainText: () => text,
    focusEditorSurface(route, options) {
      assert.equal(options?.immediate, true);
      navigation.push(route);
      return { performed: true };
    },
    setSelectionRange(start, end) { selection.splice(0, 2, start, end); },
    atlasContinuityLedgerHost: host,
    atlasContinuityLedgerShell: shell,
    atlasContinuityLedgerState: initial.atlasContinuityLedgerSurface,
    atlasContinuitySelectedPromisesPublication: null,
    atlasSelectedKnowledgeRows: null, atlasSelectedKnowledgeStatus: null,
    atlasAuthoredStoryClockRows: null, atlasAuthoredStoryClockStatus: null,
    atlasContinuityRevisionView: 'semanticDiff',
    atlasContinuityLedgerExplicitOpen: true,
    atlasContinuityAuthorDraft: { entityId: 'anna' },
    statusElement: { textContent: 'Готово', style: { visibility: '' } },
    initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    currentProjectId: source.projectId,
    currentDocumentId: source.sceneId,
    currentDocumentKind: 'scene',
    currentTreeContentPublicationId: 1,
    currentRightTab: 'atlas',
    currentAtlasSurface: 'continuity',
    atlasPublicationEpoch: 0,
    atlasContinuityRequestEpoch: 0,
    atlasQueryPublicationSequences: new Map(),
    atlasCommandPublicationSequence: 0,
    localEditGeneration: 1,
    lastAckedGeneration: 1,
    localDirty: false,
    flowModeState: { active: false },
    isTiptapMode: false,
    manualMapDraftOwnership: null,
    manualMapDraftRevision: 0,
    atlasJourneyDraftRevision: 0,
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: ledgerQuery,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    isAtlasSurfaceActive: surface => surface === env.currentAtlasSurface,
    createNavigatorSelectionState: () => ({}),
  });
  for (const name of [
    'applyAtlasResolvedSurfaceBinding', 'appendAtlasOverviewMetric', 'appendAtlasWseView',
    'appendAtlasWseThreadsExplanation', 'appendAtlasWseSeriesMultiLayer', 'appendAtlasWseClaims',
    'appendPulseHistory', 'appendAtlasContinuityAuthorControls',
    'invalidateDocxImportAttempt', 'restoreSpatialLayoutState',
    'clearProjectSearchSaveFailureStatus', 'invokeSaveLifecycleSignalBridge', 'updateSaveStateText',
    'updatePerfHintText', 'updateInspectorSnapshot', 'syncVisibleAuthoringSurfacesSurface', 'scheduleAutoSave',
    'clearAcknowledgedSaveStatuses', 'loadTree', 'refreshManuscriptNoteReferences', 'refreshVisibleCommentProjection',
  ]) env[name] = () => {};

  const functions = [
    'updateStatusText', 'clearPeriodicBackupStatus',
    'isOrdinarySaveViewCurrent', 'clearOrdinarySaveFailureStatus', 'resetOrdinarySavePresentation',
    'invalidateAtlasPublications', 'captureAtlasPublication', 'beginAtlasQueryPublication',
    'isAtlasSelectedKnowledgeCurrent', 'normalizeAtlasContinuityLedgerSurface', 'invalidateAtlasSelectedKnowledge',
    'appendAtlasOverviewSection', 'appendAtlasContinuityLedgerRows', 'markAsModified',
    'focusAtlasContinuityLedgerEvidence', 'handleAtlasContinuityLedgerClick',
    'appendAtlasWseEvidenceButton', 'appendAtlasWseRevisionTimeObject',
    'renderAtlasContinuityLedgerState', 'refreshAtlasContinuityLedgerSurface',
  ];
  for (const name of ['invalidateAtlasSemanticDiffForProjectChange', 'invalidateAtlasSelectedPromises',
    'getAtlasSelectedPromises', 'appendAtlasSelectedPromises']) {
    if (editor.includes('function ' + name + '(')) functions.push(name);
  }
  const run = code => vm.runInContext(code, env);
  run(functions.map(name => rendererFunction(name)).join('\n'));
  const ackStart = editor.indexOf('window.electronAPI.onSetDirty(');
  const ackEnd = editor.indexOf('\n  });', ackStart);
  assert.ok(ackStart >= 0 && ackEnd > ackStart);
  const acknowledge = run(editor.slice(ackStart + 'window.electronAPI.onSetDirty('.length, ackEnd + '\n  }'.length));
  run('renderAtlasContinuityLedgerState()');

  return {
    adopt(marker, book) {
      env.nextProjectId = book.projectId;
      env.currentDocumentId = book.sceneId;
      env.currentTreeContentPublicationId += 1;
      if (marker.startsWith('window.')) run('invalidateAtlasPublications()');
      run(adoptionBlock(marker));
      assert.equal(env.currentProjectId, book.projectId);
    },
    start(expectedBook, trigger) {
      let finish;
      let payload;
      env.invokeWorkspaceQueryBridge = (id, args) => {
        assert.equal(id, ledgerQuery);
        assert.equal(args.projectId, expectedBook.projectId);
        assert.equal(args.selectedSceneId, expectedBook.sceneId);
        assert.equal(args.subjectEntityId, 'anna');
        payload = structuredClone(args);
        return new Promise(resolve => { finish = resolve; });
      };
      const pending = trigger ? trigger(acknowledge) : run('refreshAtlasContinuityLedgerSurface()');
      assert.equal(typeof finish, 'function');
      return async reply => {
        finish(typeof reply === 'function' ? await reply(payload) : reply);
        await pending;
      };
    },
    select(book, kind = 'scene') {
      text = book.text || '';
      env.currentDocumentId = book.sceneId;
      env.currentDocumentKind = kind;
      env.currentTreeContentPublicationId += 1;
      run('invalidateAtlasPublications(); renderAtlasContinuityLedgerState()');
    },
    edit(nextText) { text = nextText; run('markAsModified()'); },
    acknowledge(generation) { acknowledge({ ack: { kind: 'SAVED', savedGeneration: generation } }); },
    previewText(nextText) { text = nextText; },
    setEditorMounted(mounted) { editorSurface.isConnected = mounted; },
    click(target) { env.target = target; run('handleAtlasContinuityLedgerClick({ target })'); },
    authoring() { return { text, selection: [...selection], navigation: [...navigation], dirty: env.localDirty }; },
    section(heading) {
      return host.children.find(node => node.tagName === 'details' && node.children[0].textContent === heading);
    },
    renderForeign(book) {
      env.currentProjectId = book.projectId;
      env.atlasContinuityLedgerState = { ...env.atlasContinuityLedgerState, projectId: book.projectId };
      run('renderAtlasContinuityLedgerState()');
    },
    visible() {
      assert.equal(shell.hidden, false);
      const nodes = walk(host);
      return {
        rows: nodes.filter(node => node.dataset.wseRevisionStatus).map(node => node.children[1].textContent),
        quotes: nodes.filter(node => node.dataset.atlasContinuityEvidenceJump && node.parentElement?.dataset.wseRevisionStatus)
          .map(node => node.dataset.atlasContinuityEvidenceQuote),
        status: nodes.find(node => node.className === 'right-rail-atlas-wse-status').textContent,
      };
    },
  };
}

test('Semantic Diff keeps only the active book’s confirmed comparison', async t => {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const { hashCoreState } = await import('../../src/core/runtime.mjs');
  const model = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const ok = reply => { assert.equal(reply?.ok, true, JSON.stringify(reply)); return reply; };
  const command = (id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
  const query = book => host.invoke('ui:workspace-query-bridge', ledgerQuery, {
    projectId: book.projectId, selectedSceneId: book.sceneId, subjectEntityId: 'anna', explicitOpen: true, rowLimit: 16,
  });
  async function create(projectName) {
    const { projectId, documentId: sceneId } = ok(await command('cmd.project.lifecycle.create', { projectName })).value;
    const book = path.join(host.documents, 'craftsman', projectName);
    const locator = await host.main.resolveProjectTreeNodeIdentity(sceneId, projectId);
    return { projectId, sceneId, scene: locator.nodePath, manifest: path.join(book, 'project.craftsman.json'),
      session: path.join(book, '.stage10-local', 'product-session.v2.json') };
  }
  const snapshots = book => [book.scene, book.manifest, book.session].map(file => fs.readFileSync(file));
  const view = reply => reply.atlasContinuityLedgerSurface.wseRevisionTimeObject.views.semanticDiff;
  const journal = book => JSON.parse(fs.readFileSync(book.session, 'utf8')).eventLog.events;
  const a = await create('Semantic Diff source');
  assert.equal(view(ok(await query(a))).reason, 'UNKNOWN_NO_BASELINE');

  const text = 'Anna first sees a map. Anna later sees a key.';
  const edit = ok(composeDocumentContentFromBase({ baseContent: host.editor.content, nextVisibleText: text }));
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, projectId: a.projectId, documentId: a.sceneId, plainText: text, content: edit.content, generation };
  ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  ok(await command('cmd.project.save'));
  const author = async (id, args) => ok(await command(id, { projectId: a.projectId, editorMode: 'tiptap', ...args }));
  await author('atlas.entity.create', { entityId: 'anna', name: 'Anna', entityKind: 'character' });
  const record = (factLabel, factValue, startOffset) => author('atlas.continuityFact.record', {
    ledgerKind: 'knowledge', sceneId: a.sceneId, subjectEntityId: 'anna', factLabel, factValue,
    evidenceAnchor: {
      schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'anna-at-' + startOffset, projectId: a.projectId,
      sceneId: a.sceneId, entityId: 'anna', startOffset, endOffset: startOffset + 4, quote: 'Anna',
      quoteHash: hashCoreState('Anna'), sceneTextHash: hashCoreState(text),
    },
  });
  await record('Map', 'the map is upstairs', 0);
  const previousEvents = journal(a);
  await record('Key', 'the key is under the mat', text.lastIndexOf('Anna'));
  const events = journal(a);
  assert.deepEqual(events.slice(0, -1), previousEvents);
  const last = events.at(-1);
  const before = last.operationEnvelope?.recoveryProvenance?.stateHash || last.preStateHash;
  const bytesA = snapshots(a);
  const fromA = ok(await query(a));
  const previous = view(fromA);
  assert.equal(previous.previousRevision, 'stage10-before:' + last.opId + ':' + before);
  assert.equal(previous.rows.length, 1);
  assert.deepEqual(previous.rows.map(row => [row.change, row.beforeValue, row.afterValue, row.evidence.quote]),
    [['ADDED', '', 'the key is under the mat', 'Anna']]);

  const b = await create('Semantic Diff destination');
  assert.equal(host.editor.projectId, b.projectId);
  assert.equal(host.editor.documentId, b.sceneId);
  const bytesB = snapshots(b);
  const fromB = ok(await query(b));
  assert.deepEqual([view(fromB).reason, view(fromB).previousRevision, view(fromB).rows.length], ['UNKNOWN_NO_BASELINE', '', 0]);
  assert.equal((await query(a)).error?.code, 'E_ATLAS_ANALYTICS_PROJECT_MISMATCH');
  assert.deepEqual(snapshots(a), bytesA);
  assert.deepEqual(snapshots(b), bytesB);

  await t.test('a foreign projection cannot render even if retained in the outer state', () => {
    const ui = ledgerRenderer(fromA, a, model);
    ui.renderForeign(b);
    assert.deepEqual(ui.visible().rows, []);
    assert.deepEqual(ui.visible().quotes, []);
  });

  const writers = ['async function loadTree()', 'window.electronAPI.onEditorSetText('];
  for (const [index, writer] of writers.entries()) {
    await t.test(writer, async () => {
      const ui = ledgerRenderer(fromA, a, model);
      assert.deepEqual(ui.visible().rows, [addedRow]);
      const oldA = ui.start(a);
      assert.deepEqual(ui.visible().rows, [addedRow], 'same-book refresh retains the confirmed comparison');

      ui.adopt(writer, b);
      assert.deepEqual(ui.visible().rows, [], 'adoption immediately clears old comparison');
      assert.deepEqual(ui.visible().quotes, []);
      const heldB = ui.start(b);
      assert.deepEqual(ui.visible().rows, [], 'pending destination does not show the old comparison');
      assert.deepEqual(ui.visible().quotes, []);

      ui.adopt(writers[1 - index], a);
      assert.deepEqual(ui.visible().rows, [], 'A → B → A cannot resurrect the discarded comparison');
      assert.deepEqual(ui.visible().quotes, []);
      await oldA(fromA);
      await heldB(fromB);
      assert.deepEqual(ui.visible().rows, [], 'both superseded replies are ignored');

      await ui.start(a)(fromA);
      assert.deepEqual(ui.visible().rows, [addedRow], 'a fresh verified confirmation can show again');
      assert.deepEqual(ui.visible().quotes, ['Anna']);
      ui.adopt(writer, b);
      await ui.start(b)(fromB);
      assert.match(ui.visible().status, /UNKNOWN_NO_BASELINE/);
      assert.deepEqual(ui.visible().rows, []);
      assert.deepEqual(ui.visible().quotes, []);
    });
  }
});

async function selectedPromiseFixture() {
  const { createInitialCoreState, reduceCoreState, hashCoreState } = await import('../../src/core/runtime.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasProductRevisionBridge } = await import('../../src/product/atlasProductRevisionBridge.mjs');
  const projection = await import('../../src/derived/atlas/deriveAtlasContinuityLedgerSurface.mjs');
  const projectId = 'renderer-scene-promises';
  const [a, b] = [
    { projectId, sceneId: 'tree-node-' + 'a'.repeat(32), text: '🧭 Anna brings the key.' },
    { projectId, sceneId: 'tree-node-' + 'b'.repeat(32), text: 'Anna finds the gate locked.' },
  ];
  let state = createInitialCoreState();
  const apply = (type, payload) => {
    const result = reduceCoreState(state, { type, payload: { projectId, ...payload } });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    state = result.state;
  };
  apply('project.create', { sceneId: a.sceneId, title: 'The key' });
  state.data.projects[projectId].scenes[b.sceneId] = { id: b.sceneId, text: '' };
  for (const { sceneId, text } of [a, b]) apply('project.applyTextEdit', { sceneId, text });
  apply('atlas.entity.create', { entityId: 'anna', name: 'Anna', entityKind: 'character' });
  function record({ sceneId, text }, promiseState, factLabel = 'Return') {
    const quote = 'Anna';
    const startOffset = text.indexOf(quote);
    apply('atlas.continuityFact.record', {
      ledgerKind: 'promise', sceneId, subjectEntityId: 'anna', factLabel, factValue: 'Bring the key', promiseState,
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'anchor-' + factLabel + '-' + sceneId,
        sceneId, entityId: 'anna', projectId, quote, startOffset, endOffset: startOffset + quote.length,
        quoteHash: hashCoreState(quote), sceneTextHash: hashCoreState(text) },
    });
  }
  function snapshot() {
    const coreState = structuredClone(state);
    const book = coreState.data.projects[projectId];
    const sceneOrder = [a.sceneId, b.sceneId];
    const scenesById = Object.fromEntries(sceneOrder.map((sceneId, index) => {
      const { text } = book.scenes[sceneId];
      const title = index === 0 ? 'The gate' : 'The return';
      const sceneRevision = 'sha256:' + createHash('sha256').update(text).digest('hex');
      Object.assign(book.scenes[sceneId], { title, sceneRevision });
      return [sceneId, { sceneId, title, sceneRevision, text }];
    }));
    const bridge = buildAtlasProductRevisionBridge({ projectId, revisionScope: 'WHOLE_PROJECT', sceneOrder, scenesById,
      manifestRevision: 'sha256:' + hashCoreState([book.atlas, sceneOrder, coreState.data.lastCommandId]) });
    assert.equal(bridge.ok, true, JSON.stringify(bridge.error));
    const { schemaVersion, revisionScope, projectRevisionId, manifestRevision } = bridge.value;
    Object.assign(book, { sceneOrder, revisionBridgeSchemaVersion: schemaVersion, revisionScope, projectRevisionId, manifestRevision });
    return coreState;
  }
  record(a, 'fulfilled');
  record(b, 'broken');
  const original = snapshot();
  const laterA = { ...a, text: a.text + ' She waits.' };
  apply('project.applyTextEdit', { sceneId: a.sceneId, text: laterA.text });
  const unknown = snapshot();
  record(laterA, 'open');
  record(laterA, 'unknown', 'Uncertain');
  const updated = snapshot();
  const savedA = { ...laterA, text: laterA.text + '!' };
  apply('project.applyTextEdit', { sceneId: savedA.sceneId, text: savedA.text });
  record(savedA, 'open');
  const saved = snapshot();

  const main = fs.readFileSync(require.resolve('../../src/main.js'), 'utf8');
  const route = main.match(/^\s*(\[ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID, handleWorkspaceAtlasContinuityLedgerSurfaceQuery\]),$/m);
  assert.ok(route);
  let coreState = original;
  const query = vm.runInNewContext([
    ...['isPlainObjectValue', 'normalizeAtlasContinuityLedgerSurfacePayload', 'makePulseClaimFallback',
      'makeAtlasContinuityLedgerSurfaceFallback', 'handleWorkspaceAtlasContinuityLedgerSurfaceQuery']
      .map(name => rendererFunction(name, main)),
    'const ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID = WORKSPACE_QUERY_IDS.ATLAS_CONTINUITY_LEDGER_SURFACE;',
    'const routes = new Map([' + route[1] + ']);',
    'payload => routes.get(queryId)(JSON.parse(payload), { state: "empty" })',
  ].join('\n'), {
    WORKSPACE_QUERY_IDS, queryId: ledgerQuery, activeStage10ApplicationBootstrap: null,
    buildProductCoreStateForCurrentProject: () => ({ projectId, coreState }),
    loadAtlasContinuityLedgerSurfaceModule: () => projection,
    logDevError: (_, error) => assert.fail(error),
  });
  const read = selected => async payload => {
    coreState = selected;
    const before = hashCoreState(selected);
    const response = structuredClone(await query(JSON.stringify(payload)));
    assert.equal(response.ok, true);
    assert.equal(hashCoreState(selected), before, 'registered query leaves Core unchanged');
    return response;
  };
  return { a, b, laterA, savedA, hashCanonicalValue, fromOriginal: read(original), fromUnknown: read(unknown),
    fromUpdated: read(updated), fromSaved: read(saved) };
}

test('Atlas Continuity Ledger renders only current selected-scene promises', async () => {
  const { a, b, laterA, savedA, hashCanonicalValue, fromOriginal, fromUnknown, fromUpdated, fromSaved } = await selectedPromiseFixture();
  const model = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, a, { ...model, hashCanonicalValue });
  const section = () => ui.section('Selected scene promises');
  const textIn = node => node && !node.hidden ? walk(node).map(child => child.textContent || '').join(' ') : '';
  const evidence = () => section() && walk(section()).find(node => node.dataset.atlasSelectedPromiseEvidence);
  const book = () => textIn(ui.section('Finding rows'));
  const promise = (state, scene) => async payload => {
    const response = await fromOriginal(payload);
    const { selectedPromises, summary } = response.atlasContinuityLedgerSurface;
    assert.equal(selectedPromises.sourceRevision, summary.invalidationKey);
    assert.deepEqual(selectedPromises.rows.map(row => [row.sceneId, row.factLabel, row.factValue, row.promiseState]),
      [[scene.sceneId, 'Return', 'Bring the key', state]]);
    return response;
  };

  const initial = ui.start(a);
  assert.equal(evidence(), undefined, 'pending query shows no selected evidence');
  await initial(promise('fulfilled', a));
  assert.match(book(), /PROMISE_CONTRADICTION/, 'real Book row still joins A and B');
  assert.match(textIn(section()), /Return.*fulfilled.*Bring the key/i,
    'valid registered scene A promise must reach the mounted Ledger DOM');
  assert.doesNotMatch(textIn(section()), /broken/i);
  assert.deepEqual(ui.authoring(), { text: a.text, selection: [2, 2], navigation: [], dirty: false });
  const jumpA = evidence();
  assert.equal(jumpA.type, 'button');
  assert.equal(jumpA.dataset.atlasContinuityEvidenceQuoteHash, hashCanonicalValue('Anna'));
  assert.equal(jumpA.dataset.atlasContinuityEvidenceSceneHash, hashCanonicalValue(a.text));
  ui.setEditorMounted(false);
  ui.click(jumpA);
  assert.equal(ui.authoring().navigation.length, 0, 'a detached editor cannot be focused');
  ui.setEditorMounted(true);
  ui.click(jumpA.children[0]);
  assert.deepEqual(ui.authoring(), { text: a.text, selection: [3, 7], navigation: ['atlas-continuity-ledger'], dirty: false });
  jumpA.dataset.atlasContinuityEvidenceQuoteHash = hashCanonicalValue('other quote');
  ui.click(jumpA);
  jumpA.dataset.atlasContinuityEvidenceQuoteHash = hashCanonicalValue('Anna');
  ui.previewText(a.text + '!'); // Quote and offsets are still identical, only the full scene hash changes.
  ui.click(jumpA);
  assert.equal(ui.authoring().navigation.length, 1, 'either hash mismatch refuses navigation');
  ui.previewText(a.text);

  const heldA = ui.start(a);
  assert.equal(evidence(), undefined, 'a pending refresh removes the previous selected prompt');
  assert.equal(jumpA.isConnected, false);
  ui.click(jumpA);
  ui.select(b);
  await ui.start(b)(promise('broken', b));
  assert.match(textIn(section()), /Return.*broken.*Bring the key/i);
  await heldA(promise('fulfilled', a));
  assert.match(textIn(section()), /broken/i, 'late A cannot overwrite visible B');

  ui.select(a);
  const a1 = ui.start(a);
  ui.select(b);
  const heldB = ui.start(b);
  ui.select(laterA);
  await ui.start(laterA)(fromUpdated);
  assert.match(textIn(section()), /Return.*open.*Bring the key/i);
  assert.match(textIn(section()), /1.*unavailable/i, 'partial output discloses unavailable evidence');
  assert.doesNotMatch(textIn(section()), /Uncertain|fulfilled|broken/i);
  assert.match(book(), /PROMISE_BROKEN/, 'the separate Book finding still reflects the book’s current evidence');
  await a1(promise('fulfilled', a));
  await heldB(promise('broken', b));
  assert.match(textIn(section()), /Return.*open.*Bring the key/i, 'A1 → B → A2 rejects both older generations');
  assert.equal(ui.authoring().navigation.length, 1, 'no late reply or detached click changes focus');

  await ui.start(laterA)(fromUnknown);
  assert.match(textIn(section()), /unavailable/i);
  assert.equal(evidence(), undefined);
  for (const patch of [{ sceneId: b.sceneId }, { projectId: 'foreign-project' }, { subjectEntityId: '' },
    { sourceRevision: 'foreign-revision' }, { generation: 1 }]) {
    await ui.start(laterA)(async payload => {
      const response = await fromUpdated(payload);
      Object.assign(response.atlasContinuityLedgerSurface.selectedPromises, patch);
      return response;
    });
    assert.doesNotMatch(textIn(section()), /Bring the key/);
    assert.equal(evidence(), undefined);
    assert.match(book(), /PROMISE_BROKEN/);
  }

  await ui.start(laterA)(fromUpdated);
  const beforeEdit = evidence();
  ui.edit(savedA.text);
  assert.doesNotMatch(textIn(section()), /Bring the key/, 'an edit invalidates the mounted readout synchronously');
  ui.click(beforeEdit);
  await ui.start(laterA)(fromUpdated);
  assert.equal(evidence(), undefined, 'a dirty refresh cannot be published as saved scene evidence');
  ui.acknowledge(1);
  assert.equal(ui.authoring().dirty, true);
  assert.equal(evidence(), undefined, 'an old SAVED acknowledgement cannot restore the scope');
  await ui.start(savedA, acknowledge => acknowledge({ ack: { kind: 'SAVED', savedGeneration: 2 } }))(fromSaved);
  assert.match(textIn(section()), /Return.*open.*Bring the key/i);
  assert.equal(evidence().dataset.atlasContinuityEvidenceSceneHash, hashCanonicalValue(savedA.text));
  assert.deepEqual(ui.authoring(), { text: savedA.text, selection: [3, 7], navigation: ['atlas-continuity-ledger'], dirty: false });

  ui.select({ ...a, sceneId: 'manuscript-view' }, 'manuscript');
  await ui.start({ ...a, sceneId: '' })(fromOriginal);
  assert.equal(section(), undefined);
  assert.match(book(), /PROMISE_CONTRADICTION/);
  assert.equal(ui.authoring().navigation.length, 1);
});
