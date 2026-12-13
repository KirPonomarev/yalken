'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { composeDocumentContentFromBase } = require('../../src/core/document-content-envelope-v1.cjs');
const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');

const editor = fs.readFileSync(require.resolve('../../src/renderer/editor.js'), 'utf8');
const ledgerQuery = 'query.atlasContinuityLedgerSurface';
const addedRow = 'ADDED · ∅ → the key is under the mat';

function openHeadlessMain(t, options, inspectCausalAuthority = false) {
  // The host transport is outside this test. Stage10 still takes and fences
  // its physical project lease and writes through its production adapter.
  t.mock.method(net, 'createServer', () => Object.assign(new EventEmitter(), {
    listen(endpoint) {
      assert.match(endpoint, /^\/tmp\/ypl-[0-9a-f]{32}\.sock$/);
      this.emit('listening');
    },
    unref() {},
    close(callback) { callback(); },
  }));
  if (!inspectCausalAuthority) return openMain(t, options);
  // Expose the private stock bindings only in this test's already isolated
  // Main module, so the real route can receive a deliberately wrong authority.
  const read = fs.readFileSync, mainPath = require.resolve('../../src/main.js');
  const expose = t.mock.method(fs, 'readFileSync', (file, ...args) => {
    const bytes = read(file, ...args);
    return file === mainPath && typeof bytes === 'string' ? bytes + '\nmodule.exports.causalTestBindings = () => ({' +
      'getBootstrap: () => activeStage10ApplicationBootstrap, prepare: prepareCanonicalProjectTruthCommand,' +
      'readWhole: () => buildProductCoreStateForCurrentProject({ requireRegisteredSceneCoverage: true }) });\n' : bytes;
  });
  try { return openMain(t, options); }
  finally { expose.mock.restore(); }
}

function rendererFunction(name, source = editor) {
  const match = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(source);
  const end = match && source.indexOf('\n}\n', match.index);
  assert.ok(match && end > match.index, name);
  return source.slice(match.index, end + 2);
}

function adoptionBlock(marker) {
  let owner;
  if (marker === 'loadTreeForPresentation') {
    owner = rendererFunction(marker);
  } else {
    assert.equal(marker, 'window.electronAPI.onEditorSetText(');
    const start = editor.indexOf(marker);
    const end = editor.indexOf('\n  });\n', start);
    assert.ok(start >= 0 && end > start, marker);
    owner = editor.slice(start, end);
  }
  const assignment = owner.indexOf('      if (nextProjectId !== currentProjectId) {');
  const end = owner.indexOf('\n      }', assignment);
  assert.ok(assignment >= 0 && end > assignment, marker);
  return owner.slice(assignment, end + '\n      }'.length);
}

class Element {
  constructor(tagName = '') {
    this.tagName = tagName;
    this.attributes = {};
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
  }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  send(name) { return this.listeners.get(name)?.({ target: this }); }
  focus() {}
  replaceChildren(...nodes) { this.innerHTML = ''; this.append(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  append(...nodes) {
    for (const node of nodes) node.parentElement = this;
    this.children.push(...nodes);
  }
  appendChild(node) { this.append(node); }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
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
  querySelectorAll(selector) { return this.children.flatMap(walk).filter(node => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

const walk = node => [node, ...node.children.flatMap(walk)];

function ledgerRenderer(initial, source, model) {
  const shell = new Element('root');
  const host = new Element('div');
  shell.append(host);
  const navigation = [];
  const selection = [2, 2];
  const editorSurface = { isConnected: true };
  const tracksFocus = model.sceneKnowledgeAsk || model.trackFocus;
  let activeElement = shell;
  const document = { createElement(tag) {
    const element = new Element(tag);
    if (tracksFocus) element.focus = () => {
      if (element.isConnected && !element.disabled) activeElement = element;
    };
    return element;
  } };
  if (tracksFocus) Object.defineProperty(document, 'activeElement', {
    get: () => activeElement.isConnected ? activeElement : shell,
  });
  let text = source.text || '';
  const env = vm.createContext({
    ...model,
    Element,
    HTMLElement: Element,
    document,
    editor: editorSurface,
    getPlainText: () => text,
    getSelectionOffsets: () => ({ start: selection[0], end: selection[1] }),
    focusEditorSurface(route, options) {
      assert.equal(options?.immediate, true);
      navigation.push(route);
      if (tracksFocus) activeElement = editorSurface;
      return { performed: true };
    },
    setSelectionRange(start, end) { selection.splice(0, 2, start, end); },
    atlasContinuityLedgerHost: host,
    atlasContinuityLedgerShell: shell,
    atlasContinuityLedgerState: initial.atlasContinuityLedgerSurface,
    atlasContinuitySelectedPromisesPublication: null,
    atlasPromiseFragmentPanel: null,
    atlasPromiseFragmentScope: null,
    atlasKnowledgeFragmentScope: null,
    atlasStoryClockFragmentScope: null,
    atlasCausalFragmentScope: null,
    atlasBookLocateIntent: null,
    atlasContinuityCausalPublication: null,
    atlasSelectedKnowledgeRows: null, atlasSelectedKnowledgeStatus: null,
    atlasAuthoredStoryClockRows: null, atlasAuthoredStoryClockStatus: null,
    atlasContinuityRevisionView: 'semanticDiff',
    atlasContinuityThreadView: 'setupPayoffBoard',
    atlasContinuityLedgerExplicitOpen: true,
    atlasContinuityAuthorDraft: { entityId: 'anna' },
    statusElement: { textContent: 'Готово', style: { visibility: '' } },
    initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    currentProjectId: source.projectId,
    currentDocumentId: source.sceneId,
    currentDocumentKind: 'scene',
    metaEnabled: false,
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
    'appendAtlasStoryEvents', 'appendReaderDisclosure', 'appendAuthoredAlternatives',
    'appendWriterRevisionPass', 'appendAtlasAuthorDecisionMemory',
    'appendAtlasWseThreadsExplanation', 'appendAtlasWseSeriesMultiLayer', 'appendAtlasWseClaims',
    'appendPulseHistory', 'appendAtlasContinuityAuthorControls',
    'invalidateDocxImportAttempt', 'restoreSpatialLayoutState',
    'clearProjectSearchSaveFailureStatus', 'invokeSaveLifecycleSignalBridge', 'updateSaveStateText',
    'updatePerfHintText', 'updateInspectorSnapshot', 'syncVisibleAuthoringSurfacesSurface', 'scheduleAutoSave',
    'clearAcknowledgedSaveStatuses', 'loadTree', 'refreshManuscriptNoteReferences', 'refreshVisibleCommentProjection',
    'refreshActiveAtlasSurface', 'refreshMetadataInspector',
  ]) env[name] = () => {};

  const functions = [
    'updateStatusText', 'clearPeriodicBackupStatus',
    'isOrdinarySaveViewCurrent', 'clearOrdinarySaveFailureStatus', 'resetOrdinarySavePresentation',
    'invalidateAtlasPublications', 'captureAtlasPublication', 'beginAtlasQueryPublication', 'applyTreeContextPublication',
    'isAtlasSelectedKnowledgeCurrent', 'normalizeAtlasContinuityLedgerSurface', 'invalidateAtlasSelectedKnowledge',
    'setAtlasContinuityDraftField', 'currentAtlasKnowledgeFragmentScope', 'updateAtlasKnowledgeFragmentSelection',
    'readAtlasKnowledgeFragment', 'locateAtlasFragmentKnowledge',
    'currentAtlasStoryClockFragmentScope', 'updateAtlasStoryClockFragmentSelection',
    'readAtlasStoryClockFragment', 'locateAtlasFragmentStoryClock', 'revokePendingAtlasBookLocateForSelection',
    'currentAtlasCausalFragmentScope', 'invalidateAtlasCausalFragmentView', 'updateAtlasCausalFragmentSelection',
    'readAtlasCausalFragment', 'locateAtlasFragmentCausality',
    'appendAtlasOverviewSection', 'appendAtlasContinuityLedgerRows', 'markAsModified',
    'focusAtlasContinuityLedgerEvidence', 'setAtlasContinuityWseView', 'setAtlasContinuityRevisionView', 'handleAtlasContinuityLedgerClick',
    'appendAtlasWseEvidenceButton', 'appendAtlasWseRevisionTimeObject',
    'appendAtlasSelectedPromiseRows', 'appendAtlasPromiseFragmentControls', 'readAtlasStoryEventSelection',
    'readAtlasTemporalSceneTimeBasis', 'readAtlasQueryProjection', 'normalizeAtlasAuthoredAssociations',
    'renderAtlasContinuityLedgerState', 'refreshAtlasContinuityLedgerSurface',
  ];
  if (model.normalizeWseStateEvidencePresentation && !model.bookPort) {
    Object.assign(env, { atlasBookKnowledgeProject: '', atlasBookLocateIntent: null, atlasContinuityWseView: 'knowledgeMatrix',
      currentDocumentTitle: 'Opening', getAtlasJourneyEntities: () => [{ entityId: 'anna', name: 'Anna' }] });
    functions.push('appendAtlasWseView');
  }
  if (model.sceneKnowledgeAsk) {
    Object.assign(env, { localEditGeneration: model.sceneKnowledgeAsk.generation, lastAckedGeneration: model.sceneKnowledgeAsk.generation,
      getAtlasJourneyEntities: () => [{ entityId: 'anna', name: 'Anna', entityKind: 'character' }] });
    functions.push('normalizeAtlasSceneKnowledgeAsk', 'readAtlasSceneKnowledgeAsk', 'askAtlasSceneKnowledge', 'locateAtlasSceneKnowledgeAsk');
  }
  if (model.normalizeWseThreadsExplanationPresentation) functions.push('appendAtlasWseThreadsExplanation');
  const bookPort = model.bookPort;
  const pendingBookCommands = [];
  const bookSelectionUpdates = new EventEmitter();
  if (bookPort) {
    Object.assign(env, {
      atlasBookKnowledgeProject: '', atlasBookLocateIntent: null, atlasBookLocateEpoch: bookPort.initialEpoch || 0,
      atlasContinuityWseView: 'knowledgeMatrix', atlasContinuityAuthorityPending: false,
      currentDocumentTitle: 'Opening', isTiptapMode: true,
      currentTreeContentPublicationId: '', lastAckedGeneration: bookPort.generation, localEditGeneration: bookPort.generation,
      getAtlasJourneyEntities: () => [{ entityId: 'anna', name: 'Anna' }, { entityId: 'ben', name: 'Ben' }],
      primaryTiptapEditor: {
        state: {}, isEditable: true, isDestroyed: false,
        on: (event, listener) => bookSelectionUpdates.on(event, listener),
        setEditable(value) { this.isEditable = value; },
      },
      crypto: { randomUUID }, performance: { now: () => performance.now() },
      composeEditorSnapshot: () => ({ ...bookPort.snapshot(), projectId: env.currentProjectId, documentId: env.currentDocumentId,
        treeContentPublicationId: env.currentTreeContentPublicationId, generation: env.localEditGeneration,
        selectionRange: { start: selection[0], end: selection[1] } }),
      invokePreloadUiCommandBridge(id, payload) {
        const reply = bookPort.command(id, structuredClone(payload));
        pendingBookCommands.push(reply);
        return reply;
      },
    });
    functions.push('appendAtlasWseView', 'atlasBookLocateQuoteCurrent', 'publishAtlasBookLocateOutcome',
      'reconcileAtlasBookLocate', 'sendAtlasBookLocatePhase', 'locateAtlasBookKnowledge',
      'acceptAtlasBookLocateOffer', 'finishAtlasBookLocateAdoption', 'allowAtlasBookOrdinaryPublication');
  }
  for (const name of ['invalidateAtlasSemanticDiffForProjectChange', 'invalidateAtlasSelectedPromises',
    'getAtlasSelectedPromises', 'appendAtlasSelectedPromises', 'invalidateAtlasCausalWhy',
    'isAtlasCausalWhyCurrent', 'focusAtlasCausalWhyEvidence']) {
    if (editor.includes('function ' + name + '(')) functions.push(name);
  }
  const run = code => vm.runInContext(code, env);
  run(functions.map(name => rendererFunction(name)).join('\n'));
  const selectionBinding = editor.match(/^\s*primaryTiptapEditor\?\.on\('selectionUpdate', revokePendingAtlasBookLocateForSelection\);/m);
  if (bookPort && selectionBinding) {
    run(selectionBinding[0]);
  }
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
      let pending;
      if (trigger) {
        const refresh = env.refreshAtlasContinuityLedgerSurface;
        env.refreshAtlasContinuityLedgerSurface = (...args) => { pending = refresh(...args); return pending; };
        try { trigger(acknowledge); }
        finally { env.refreshAtlasContinuityLedgerSurface = refresh; }
      } else pending = run('refreshAtlasContinuityLedgerSurface()');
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
      if (bookPort) env.currentTreeContentPublicationId = '';
      else env.currentTreeContentPublicationId += 1;
      run('invalidateAtlasPublications(); renderAtlasContinuityLedgerState()');
    },
    edit(nextText) { text = nextText; run('markAsModified()'); return env.localEditGeneration; },
    subject(entityId) { env.setAtlasContinuityDraftField('entityId', entityId); },
    acknowledge(generation) { acknowledge({ ack: { kind: 'SAVED', savedGeneration: generation } }); },
    previewText(nextText) { text = nextText; },
    setEditorMounted(mounted) { editorSurface.isConnected = mounted; },
    useLiveLedger(read) { env.invokeWorkspaceQueryBridge = (id, args) => { assert.equal(id, ledgerQuery); return read(args); }; },
    useQuery(read) { env.invokeWorkspaceQueryBridge = read; },
    refreshLive() { return run('refreshAtlasContinuityLedgerSurface()'); },
    receiveTreeContextPublication(payload) {
      env.treePublication = payload;
      return run('applyTreeContextPublication(treePublication)');
    },
    async selectBook() {
      let pending;
      const refresh = env.refreshAtlasContinuityLedgerSurface;
      env.refreshAtlasContinuityLedgerSurface = (...args) => { pending = refresh(...args); return pending; };
      try { await host.querySelector('[data-atlas-knowledge-book-scope]').send('click'); }
      finally { env.refreshAtlasContinuityLedgerSurface = refresh; }
      await pending;
    },
    receiveBookOffer(payload) {
      env.offer = payload;
      const intent = run('acceptAtlasBookLocateOffer(offer)');
      if (!intent) return Promise.allSettled(pendingBookCommands);
      // The mounted test adapter applies the accepted target at the same seam
      // as onEditorSetText. The receipt and Locate revalidation are production code.
      env.currentDocumentId = payload.documentId;
      env.primaryTiptapEditor.state = {};
      text = bookPort.adopt(payload);
      bookSelectionUpdates.emit('selectionUpdate');
      env.bookAdoption = intent;
      return run('finishAtlasBookLocateAdoption(bookAdoption)');
    },
    receiveOrdinaryPublication(payload) {
      env.ordinaryPublication = payload;
      if (!run('allowAtlasBookOrdinaryPublication(ordinaryPublication)')) return false;
      env.currentProjectId = payload.projectId;
      env.currentDocumentId = payload.documentId;
      text = bookPort.readText(payload);
      return true;
    },
    bookOutcome() { return run('atlasBookLocateIntent?.status'); },
    statusText() { return env.statusElement.textContent; },
    reconcileBook() { return run('reconcileAtlasBookLocate(atlasBookLocateIntent)'); },
    async checkBookOutcome() {
      const check = walk(host).find(node => node.tagName === 'button' && node.textContent === 'Check Locate outcome');
      assert.ok(check);
      const reconcile = env.reconcileAtlasBookLocate;
      let pending;
      env.reconcileAtlasBookLocate = (...args) => { pending = reconcile(...args); return pending; };
      try { await check.send('click'); }
      finally { env.reconcileAtlasBookLocate = reconcile; }
      assert.ok(pending);
      await pending;
    },
    range(start, end) {
      const changed = start !== selection[0] || end !== selection[1];
      selection.splice(0, 2, start, end);
      if (bookPort && changed) bookSelectionUpdates.emit('selectionUpdate');
      run('atlasPromiseFragmentPanel?.updateSelection(); updateAtlasKnowledgeFragmentSelection(); updateAtlasStoryClockFragmentSelection()');
      run('updateAtlasCausalFragmentSelection()');
    },
    click(target) { env.target = target; return run('handleAtlasContinuityLedgerClick({ target })'); },
    find(selector) { return host.querySelector(selector); },
    focused() { return document.activeElement; },
    leaveLedger() {
      const outside = document.createElement('button');
      shell.appendChild(outside);
      outside.focus();
      return outside;
    },
    activateFocusedButton() {
      // The DOM stand-in models the browser's keyboard activation as a button click.
      const target = document.activeElement;
      assert.equal(target?.tagName, 'button');
      assert.ok(target.isConnected && !target.disabled);
      return target.dataset.atlasContinuityEvidenceJump ? this.click(target) : target.send('click');
    },
    why() { return walk(host).find(node => node.id === 'atlas-wse-thread-panel-whyWhyNot'); },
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
  const host = await openHeadlessMain(t);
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

  const presentations = [];
  const loadTree = vm.runInNewContext('(' + rendererFunction('loadTree') + ')', {
    async loadTreeForPresentation(...args) { presentations.push(args); return 'published'; },
  });
  const saveAck = { kind: 'SAVED', savedGeneration: 1 };
  assert.equal(await loadTree(), 'published');
  assert.equal(await loadTree(saveAck), 'published');
  assert.deepEqual(presentations, [[undefined, undefined, undefined], [undefined, undefined, saveAck]]);

  const writers = ['loadTreeForPresentation', 'window.electronAPI.onEditorSetText('];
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

async function causalBook(t, inspectCausalAuthority = false, beforeRemove = () => {}) {
  const host = await openHeadlessMain(t, { completeStartup: true }, inspectCausalAuthority);
  const oldInvoke = host.invoke;
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  host.invoke = (channel, id, payload) => (payload && Object.hasOwn(payload, 'storyEventFragment') || id === 'atlas.storyEvent.record')
    ? host.handlers.get(channel)({ sender: host.window.webContents, senderFrame: frame }, createEnvelope(channel, id, payload))
    : oldInvoke(channel, id, payload);
  t.after(() => {
    beforeRemove(host.root);
    fs.rmSync(host.root, { recursive: true, force: true });
  });
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const command = (id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
  const ok = reply => { assert.equal(reply?.ok, true, JSON.stringify(reply)); return reply; };
  const hashBytes = bytes => createHash('sha256').update(bytes).digest('hex');

  async function create(projectName, { pagedChoices = false } = {}) {
    const { projectId, documentId } = ok(await command('cmd.project.lifecycle.create', { projectName })).value;
    t.diagnostic('CAUSAL_FIXTURE_CREATED');
    const book = path.join(host.documents, 'craftsman', projectName);
    const manifest = path.join(book, 'project.craftsman.json');
    const tree = ok(await host.invoke('ui:workspace-query-bridge', WORKSPACE_QUERY_IDS.PROJECT_TREE, {
      projectId, tab: 'roman',
    }));
    const chapter = tree.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
    const sibling = ok(ok(await command('cmd.project.tree.createNode', {
      projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Causal consequence',
    })).value);
    const locate = async (sceneId, text) => ({
      projectId, sceneId, text, file: (await host.main.resolveProjectTreeNodeIdentity(sceneId, projectId)).nodePath,
    });
    const source = await locate(documentId, '🧭 Anna reads the warning.');
    const target = await locate(sibling.nodeId, 'Ben closes the gate.');
    t.diagnostic('CAUSAL_FIXTURE_SEPARATE_SCENES');
    const authorityRoot = path.join(host.root, 'userData', 'stage10-integrity-anchors');
    const { canonicalKey, legacyKey } = stage10ProjectPathIdentity(projectId);
    const anchorHome = path.join(authorityRoot, canonicalKey), legacyAnchorHome = path.join(authorityRoot, legacyKey);
    const openScene = async scene => ok(await command('cmd.project.document.open', { projectId, nodeId: scene.sceneId }));
    async function save(scene, text = scene.text) {
      await openScene(scene);
      const next = ok(composeDocumentContentFromBase({ baseContent: host.editor.content, nextVisibleText: text }));
      const generation = host.editor.generation + 1;
      host.editor = { ...host.editor, projectId, documentId: scene.sceneId, plainText: text, content: next.content, generation };
      ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
      ok(await command('cmd.project.save'));
    }
    const author = (id, payload) => command(id, { projectId, editorMode: 'tiptap', ...payload });
    const record = (scene, factId, entityId, quote, factValue, ordinal) => {
      const startOffset = scene.text.indexOf(quote);
      return author('atlas.continuityFact.record', {
        factId, ledgerKind: 'knowledge', subjectEntityId: entityId, sceneId: scene.sceneId,
        factLabel: factValue, factValue,
        evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: factId + '-anchor', projectId,
          sceneId: scene.sceneId, entityId, startOffset, endOffset: startOffset + quote.length, quote,
          quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(scene.text) },
        timeKnowledge: { schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState: 'KNOWN', modality: 'ASSERTED',
          storyTime: { certainty: 'EXACT', ordinal }, knowledgeTime: { certainty: 'EXACT', ordinal } },
      });
    };
    for (const [entityId, name] of [['anna', 'Anna'], ['ben', 'Ben']]) ok(await author('atlas.entity.create', { entityId, name, entityKind: 'character' }));
    async function addEarlierChoices(scene, entityId, quote) {
      if (!pagedChoices) return;
      for (let index = 0; index < 16; index++) {
        const name = `early-${entityId}-${String(index).padStart(2, '0')}`;
        ok(await record(scene, name, entityId, quote, `Earlier assertion ${index + 1}`, 0));
      }
    }
    await save(source);
    await addEarlierChoices(source, 'anna', 'Anna reads');
    ok(await record(source, 'warning', 'anna', 'Anna reads', 'The warning is read', 1));
    await save(target);
    await addEarlierChoices(target, 'ben', 'Ben closes');
    ok(await record(target, 'closing', 'ben', 'Ben closes', 'The gate closes', 2));
    await openScene(source);
    const promiseQuote = 'Anna reads';
    ok(await author('atlas.continuityFact.record', {
      factId: 'return-promise', ledgerKind: 'promise', subjectEntityId: 'anna', sceneId: source.sceneId,
      factLabel: 'The return', factValue: 'Bring the key', promiseState: 'open',
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'return-promise-anchor', projectId,
        sceneId: source.sceneId, entityId: 'anna', startOffset: 3, endOffset: 13, quote: promiseQuote,
        quoteHash: hashCanonicalValue(promiseQuote), sceneTextHash: hashCanonicalValue(source.text) },
    }));
    t.diagnostic('CAUSAL_FIXTURE_SAVED_BASES');

    const query = async () => ok(await host.invoke('ui:workspace-query-bridge', ledgerQuery, {
      projectId, selectedSceneId: source.sceneId, subjectEntityId: 'anna', explicitOpen: true, rowLimit: 16,
    }));
    const recordAssociation = async (associationId, causal = true) => {
      const projection = (await query()).atlasContinuityLedgerSurface;
      const clock = projection.wseRevisionTimeObject.views.storyClock;
      assert.equal(clock.state, 'ready');
      if (causal) assert.ok(clock.rows.some(row => row.propositionId === 'warning') && clock.rows.some(row => row.propositionId === 'closing'));
      assert.match(clock.projectionDigest, /^sha256:[0-9a-f]{64}$/);
      return {
        operation: 'record', associationId, associationKind: causal ? 'CAUSES' : 'ordinary', direction: 'DIRECTED',
        sourceEntityId: 'anna', targetEntityId: 'ben', scopeKind: 'FRAGMENT', expectedAssociationHash: '',
        expectedManifestRevision: 'sha256:' + hashBytes(fs.readFileSync(manifest)),
        expectedSceneRevision: 'sha256:' + hashBytes(fs.readFileSync(source.file)),
        source: { sceneId: source.sceneId, startOffset: 3, endOffset: 13, sceneTextHash: hashCanonicalValue(source.text) },
        ...(causal ? { causalIntentV1: { schemaVersion: 'atlas.authoredCausalIntent.v1', relation: 'CAUSES',
          sourcePropositionId: 'warning', targetPropositionId: 'closing', expectedTimeKnowledgeDigest: clock.projectionDigest } } : {}),
      };
    };
    const snapshot = () => {
      const stable = rel => !/^(?:fencing-generation\.v1\.json|project-transaction\.lease|lease-heartbeat\.)/.test(rel.split('/').at(-1));
      const records = folders => Object.fromEntries(folders.flatMap(folder => fs.readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter(d => d.isFile()).map(d => path.join(d.parentPath, d.name))
        .filter(file => file !== target.file && stable(file))
        .sort().map(file => [file.slice(host.root.length), hashBytes(fs.readFileSync(file))])));
      return records([book, anchorHome]);
    };
    return { projectId, source, target, manifest, book, anchorHome, legacyAnchorHome, save, openScene, query, author, recordAssociation, snapshot };
  }
  return { host, create, command, ok, hashCanonicalValue };
}

function storyEventRenderer(host, book, text, hashCanonicalValue) {
  const panel = new Element('root'), focus = [], sent = [], ids = ['event-a', 'event-b'];
  const offsets = [3, 14];
  const clockHost = new Element('section');
  const revisionTabs = ['semanticDiff', 'storyClock'].map(id => {
    const tab = new Element('button');
    tab.dataset.atlasWseRevisionView = id;
    tab.hasAttribute = attribute => attribute === 'data-atlas-wse-revision-view';
    tab.closest = selector => selector.split(',').some(value => tab.matches(value.trim())) ? tab : null;
    return tab;
  });
  panel.append(...revisionTabs, clockHost);
  let hold = null;
  const env = vm.createContext({
    Element, HTMLElement: Element,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21', crypto: { randomUUID: () => ids.shift() } },
    document: { createElement: tag => Object.assign(new Element(tag), { value: '', focus() {} }) },
    editor: { isConnected: true }, atlasStoryEventPanel: null, atlasContinuityLedgerExplicitOpen: true,
    atlasBookLocateIntent: null, atlasContinuityLedgerHost: panel, atlasContinuityRevisionView: 'storyClock',
    atlasStoryClockFragmentScope: null,
    renderAtlasContinuityLedgerState() {
      clockHost.replaceChildren();
      if (env.atlasContinuityRevisionView === 'storyClock') env.atlasStoryEventPanel.mountClock(clockHost);
    },
    atlasPublicationEpoch: 0, atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0, manualMapDraftOwnership: null,
    currentProjectId: book.projectId, currentDocumentId: book.source.sceneId, currentDocumentKind: 'scene',
    currentRightTab: 'atlas', currentAtlasSurface: 'continuity', currentTreeContentPublicationId: 1,
    localDirty: false, localEditGeneration: 1, lastAckedGeneration: 1, flowModeState: { active: false },
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: ledgerQuery,
    getSelectionOffsets: () => ({ start: offsets[0], end: offsets[1] }),
    getPlainText: () => text, composeDocumentContent: () => host.editor.content,
    parseDocumentContent: require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload,
    hashCanonicalValue,
    reviewSurfaceIsPlainObject: value => Boolean(value && typeof value === 'object' && !Array.isArray(value)),
    updateStatusText() {},
    focusEditorSurface(route, options) { focus.push([route, options.immediate]); return { performed: true }; },
    setSelectionRange(start, end) { offsets.splice(0, 2, start, end); },
    async invokeWorkspaceQueryBridge(id, payload) {
      const result = await host.invoke('ui:workspace-query-bridge', id, structuredClone(payload));
      if (payload.storyEventFragment && hold) {
        const { wait, reached } = hold;
        hold = null;
        reached();
        await wait;
      }
      return result;
    },
    dispatchUiCommand(id, payload) {
      sent.push(structuredClone(payload));
      return book.author(id, structuredClone(payload));
    },
  });
  const names = ['captureAtlasPublication', 'readAtlasQueryProjection', 'normalizeAtlasAuthoredAssociations',
    'readAtlasTemporalSceneTimeBasis', 'readAtlasStoryEventSelection', 'appendAtlasStoryEvents', 'focusAtlasContinuityLedgerEvidence',
    'revokePendingAtlasBookLocateForSelection', 'handleAtlasContinuityLedgerClick', 'handleAtlasContinuityLedgerKeydown',
    'setAtlasContinuityRevisionView'];
  vm.runInContext(names.map(name => rendererFunction(name)).join('\n'), env);
  env.appendAtlasStoryEvents(panel);
  const control = label => walk(panel).find(node => node.tagName === 'button' && node.textContent === label);
  const input = walk(panel).find(node => node.tagName === 'input');
  const field = key => walk(panel).find(node => node.dataset.atlasEventField === key);
  env.renderAtlasContinuityLedgerState();
  const clockConnected = () => clockHost.contains(control('Время событий выделения'));
  const select = (...range) => {
    offsets.splice(0, 2, ...range);
    env.atlasStoryEventPanel.updateSelection();
  };
  return {
    control, input, field, select, focus, offsets, sent, panel, env, clockConnected,
    clickRevision(index) { env.handleAtlasContinuityLedgerClick({ target: revisionTabs[index] }); },
    keyRevision(index, key) { env.handleAtlasContinuityLedgerKeydown({ target: revisionTabs[index], key, preventDefault() {} }); },
    redraw: env.renderAtlasContinuityLedgerState,
    titles: () => walk(panel).filter(node => node.tagName === 'strong').map(node => node.textContent),
    holdNextQuery() {
      let release, reached;
      const wait = new Promise(resolve => { release = resolve; });
      const ready = new Promise(resolve => { reached = resolve; });
      hold = { wait, reached };
      return { release, ready };
    },
  };
}

async function coldStoryOpen({ root, projectId, sceneId, fragment, reportOpen = false, entityManifest }) {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  const net = require('node:net');
  const { EventEmitter } = require('node:events');
  const Module = require('node:module');
  const stockRequire = Module.prototype.require, stockServer = net.createServer;
  let temporaryRoot;
  net.createServer = () => Object.assign(new EventEmitter(), {
    listen() { this.emit('listening'); }, unref() {}, close(done) { done(); },
  });
  try {
    Module.prototype.require = function (id, ...args) {
      const result = stockRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) {
        result.app.getPath = key => key === 'userData' ? path.join(root, 'userData')
          : key === 'documents' ? path.join(root, 'Documents') : root;
      }
      return result;
    };
    const host = await require('./test/support/atlas-reader-main.cjs')({ after() {}, diagnostic() {} }, { completeStartup: true });
    temporaryRoot = host.root;
    require('./src/utils/fileManager.js').getDocumentsPath = () => path.join(root, 'Documents', 'craftsman');
    Module.prototype.require = stockRequire;
    const timeout = setTimeout(() => { throw new Error('Cold editor startup did not complete'); }, 10000);
    try { await host.startup.ready; } finally { clearTimeout(timeout); }
    const opened = await host.invoke('ui:command-bridge', 'cmd.project.lifecycle.open', { projectId });
    if (reportOpen && !opened.ok) {
      process.stdout.write(JSON.stringify({ opened }));
      return;
    }
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const document = await host.invoke('ui:command-bridge', 'cmd.project.document.open', { projectId, nodeId: sceneId });
    assert.equal(document.ok, true, JSON.stringify(document));
    if (entityManifest) {
      const manifest = JSON.parse(fs.readFileSync(entityManifest, 'utf8'));
      assert.equal(manifest.projectId, projectId);
      assert.deepEqual([host.editor.projectId, host.editor.documentId], [projectId, sceneId]);
      process.stdout.write(JSON.stringify({
        entities: manifest.atlas.entities, content: host.editor.content,
      }));
      return;
    }
    const frame = { url: host.url, detached: false };
    host.window.webContents.mainFrame = frame;
    const { createEnvelope } = require('./src/core/ipc-envelope-v1.cjs');
    const result = await host.handlers.get('ui:workspace-query-bridge')({ sender: host.window.webContents, senderFrame: frame },
      createEnvelope('ui:workspace-query-bridge', 'query.atlasContinuityLedgerSurface',
        { projectId, selectedSceneId: sceneId, storyEventFragment: fragment, explicitOpen: true }));
    assert.equal(result.ok, true, JSON.stringify(result));
    const events = result.atlasContinuityLedgerSurface.storyEvents;
    process.stdout.write(JSON.stringify(reportOpen ? { opened, events } : events));
  } finally {
    net.createServer = stockServer;
    Module.prototype.require = stockRequire;
    if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

test('Atlas Flow creates the chosen entity kind in the current saved book', { timeout: 25000 }, async t => {
  const { host, create, command, ok } = await causalBook(t);
  const adjacent = await create('Atlas Flow adjacent book');
  const adjacentBefore = adjacent.snapshot();
  const book = await create('Atlas Flow entity kinds');
  const rawScenes = () => [book.source, book.target].map(scene => fs.readFileSync(scene.file));
  const unchangedScenes = rawScenes();
  const entities = () => JSON.parse(fs.readFileSync(book.manifest, 'utf8')).atlas.entities;
  const priorEntities = entities();
  const shell = new Element('root'), flow = new Element('section');
  shell.append(flow);
  const calls = [];
  let holdReply, recent;
  let refreshes = 0;
  const env = vm.createContext({
    Element, HTMLElement: Element, document: { createElement: tag => new Element(tag) },
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' }, crypto: { randomUUID },
    atlasJourneyHost: flow, currentAtlasSurface: 'journey', currentRightTab: 'atlas',
    atlasJourneyEntityDraftOwner: null, atlasJourneyDraft: {}, atlasStableUiIdSeq: 0,
    atlasJourneyState: { commandSeq: 0 }, atlasCommandPublicationSequence: 0, atlasJourneyDraftRevision: 0,
    atlasPublicationEpoch: 0, manualMapDraftRevision: 0, manualMapDraftOwnership: null,
    currentTreeContentPublicationId: '', atlasCurrentSceneState: {}, ATLAS_DEFERRED_SURFACE_IDS: [],
    atlasSurfaceButtons: [], atlasStoryEventPanel: null, isAtlasWorkspaceAuthoredVisible: () => false,
    normalizeAtlasSurface: surface => surface, syncAtlasSurfaceCompositionState() {},
    getIdeaMeaningAuthorForm: () => null, getProjectLanguageAuthorForm: () => null,
    getSceneLanguageAuthorForm: () => null, getRangeLanguageAuthorForm: () => null,
    getAtlasJourneyEntities: () => [], getAtlasJourneyMentions: () => [],
    getAtlasSuppressionContext: () => null, isAtlasSuppressionCurrent: () => false,
    applyAtlasResolvedSurfaceBinding() {},
    async refreshAtlasCurrentScene() { refreshes++; },
    async refreshAtlasProductSurfaces() {},
    dispatchUiCommand(id, payload) {
      assert.equal(id, 'atlas.entity.create');
      calls.push(structuredClone(payload));
      const result = command(id, { ...payload, editorMode: 'tiptap' });
      recent = { payload: calls.at(-1), result, visible: holdReply ? result.then(async value => {
        await holdReply;
        return value;
      }) : result };
      return recent.visible;
    },
  });
  const names = ['captureAtlasPublication', 'invalidateAtlasPublications', 'setCurrentAtlasSurface',
    'makeStableUiId', 'reconcileAtlasJourneyDraft', 'getAtlasJourneyEntityName', 'findAtlasJourneyEntity',
    'findAtlasJourneyMention', 'appendAtlasJourneyField', 'appendAtlasJourneySelect',
    'makeAtlasCommandButton', 'runProductJourneyCommand', 'renderAtlasJourneyState'];
  vm.runInContext(names.map(name => rendererFunction(name)).join('\n'), env);
  const adopt = () => {
    env.invalidateAtlasPublications(true);
    Object.assign(env, { currentProjectId: host.editor.projectId, currentDocumentId: host.editor.documentId,
      currentDocumentTitle: host.editor.title, localEditGeneration: host.editor.generation });
    env.renderAtlasJourneyState();
  };
  const field = name => flow.querySelector(`[data-atlas-journey-field="${name}"]`);
  const createButton = () => flow.querySelector('[data-atlas-journey-action="create-entity"]');
  const typeName = value => {
    const input = field('entityName');
    input.value = value;
    input.send('input');
  };
  const choose = value => {
    const select = field('entityKind');
    assert.ok(select.children.some(option => option.value === value));
    select.value = value;
    select.send('change');
  };
  const submit = () => {
    recent = null;
    createButton().send('click');
    assert.ok(recent, 'the visible Create entity button dispatched through registered Main');
    return recent;
  };
  const accepted = async ({ payload, visible }, name, kind) => {
    assert.deepEqual([payload.projectId, payload.name, payload.entityKind], [book.projectId, name, kind]);
    assert.equal(ok(await visible).value.receipt.status, 'APPLIED');
    await new Promise(resolve => setImmediate(resolve));
    const saved = entities()[payload.entityId];
    assert.deepEqual([saved.id, saved.name, saved.entityKind], [payload.entityId, name, kind]);
    return saved;
  };

  adopt();
  typeName('Mira 000');
  const character = await accepted(submit(), 'Mira 000', 'character');
  t.diagnostic('Existing visible default stored character under the current book ID');
  const kindSelect = field('entityKind');
  assert.ok(kindSelect, 'Atlas Flow must offer a kind choice for Object and Place');
  assert.equal(kindSelect.tagName, 'select');
  assert.equal(kindSelect.parentElement.tagName, 'label');
  assert.equal(kindSelect.parentElement.children[0].textContent, 'Entity kind');
  assert.equal(kindSelect.value, 'character');
  assert.deepEqual(kindSelect.children.map(option => [option.value, option.textContent]),
    [['character', 'Character'], ['object', 'Object'], ['place', 'Place']]);

  const beforeChoice = book.snapshot();
  choose('object');
  env.renderAtlasJourneyState();
  assert.equal(field('entityKind').value, 'object', 'the choice survives a same-visit renderer refresh');
  typeName('Amber instrument 29');
  field('entityKind').value = 'unknown';
  field('entityKind').send('change');
  createButton().send('click');
  assert.equal(calls.length, 1);
  assert.deepEqual(book.snapshot(), beforeChoice, 'choosing a type and invalid input write no author data');
  choose('object');
  const object = await accepted(submit(), 'Amber instrument 29', 'object');

  choose('place');
  typeName('River House 00');
  let release;
  holdReply = new Promise(resolve => { release = resolve; });
  const pendingPlace = submit();
  let place;
  try {
    assert.equal(ok(await pendingPlace.result).value.receipt.status, 'APPLIED');
    env.setCurrentAtlasSurface('currentScene', { refresh: false });
    env.setCurrentAtlasSurface('journey', { refresh: false });
    env.renderAtlasJourneyState();
    assert.equal(field('entityKind').value, 'character', 'a new Flow visit starts with its own default');
    assert.equal(flow.dataset.atlasJourneyStatus, 'idle');
    const previousRefreshes = refreshes;
    release();
    place = await accepted(pendingPlace, 'River House 00', 'place');
    assert.equal(refreshes, previousRefreshes, 'an earlier visit cannot publish a late result into this visit');
    assert.equal(flow.dataset.atlasJourneyStatus, 'idle');
  } finally { release(); }

  typeName('Unsubmitted project draft');
  choose('place');
  const staleButton = createButton(), staleField = field('entityKind'), staleName = field('entityName');
  const manifestBeforeSwitch = fs.readFileSync(book.manifest);
  ok(await command('cmd.project.lifecycle.open', { projectId: adjacent.projectId }));
  adopt();
  assert.equal(field('entityKind').value, 'character');
  assert.equal(field('entityName').value, '');
  staleField.value = 'object';
  staleField.send('change');
  staleName.value = 'Foreign draft';
  staleName.send('input');
  staleButton.send('click');
  assert.equal(calls.length, 3, 'a previous book cannot submit a stale form');
  assert.equal(field('entityKind').value, 'character');
  assert.equal(field('entityName').value, '');
  assert.deepEqual(adjacent.snapshot(), adjacentBefore);
  assert.deepEqual(fs.readFileSync(book.manifest), manifestBeforeSwitch);
  assert.deepEqual(rawScenes(), unchangedScenes);
  const expected = { ...priorEntities, [character.id]: character, [object.id]: object, [place.id]: place };
  assert.deepEqual(entities(), expected, 'the registered path preserved the original entities and added exactly three');

  ok(await command('cmd.project.lifecycle.open', { projectId: book.projectId }));
  await book.save(book.source, book.source.text + ' Mira 000 reaches River House 00.');
  const { readVerifiedProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');
  const saved = await readVerifiedProjectTransaction({ scenePath: book.source.file, manifestPath: book.manifest });
  assert.equal(saved.revision, host.editor.generation);
  assert.equal(saved.sceneDigest, createHash('sha256').update(fs.readFileSync(book.source.file)).digest('hex'));
  assert.equal(saved.manifestDigest, createHash('sha256').update(fs.readFileSync(book.manifest)).digest('hex'));
  assert.notDeepEqual(fs.readFileSync(book.source.file), unchangedScenes[0]);
  assert.deepEqual(fs.readFileSync(book.target.file), unchangedScenes[1]);
  const cold = JSON.parse(execFileSync(process.execPath, ['-e',
    '(' + coldStoryOpen + ')(JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })',
    JSON.stringify({ root: host.root, projectId: book.projectId, sceneId: book.source.sceneId, entityManifest: book.manifest }),
  ], { encoding: 'utf8', timeout: 20000 }));
  assert.deepEqual(cold, { entities: expected, content: fs.readFileSync(book.source.file, 'utf8') });
  assert.deepEqual(adjacent.snapshot(), adjacentBefore);
});

test('Atlas shows only the confirmed events in the selected fragment', async t => {
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t, true);
  const book = await create('Two occurrences of the same story event text');
  const text = '🧭 Мира входит. Мира входит.';
  await book.save(book.target, text);
  await book.save(book.source, text);
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const parsedManifest = () => JSON.parse(fs.readFileSync(book.manifest, 'utf8'));
  const selection = (startOffset, endOffset, scene = book.source) => ({
    sceneId: scene.sceneId, sceneRevision: revision(scene.file),
    sceneTextHash: hashCanonicalValue(text), startOffset, endOffset,
    quoteHash: hashCanonicalValue(text.slice(startOffset, endOffset)),
  });
  const fragment = (range, scene) => ({ manifestRevision: revision(book.manifest), ...selection(...range, scene) });
  const query = async (range, overrides = {}) => ok(await host.invoke('ui:workspace-query-bridge', ledgerQuery, {
    projectId: book.projectId, selectedSceneId: book.source.sceneId, explicitOpen: true, rowLimit: 1,
    storyEventFragment: fragment(range), ...overrides,
  })).atlasContinuityLedgerSurface.storyEvents;
  const intent = (eventId, source = selection(16, 27)) => ({
    projectId: book.projectId, operation: 'CONFIRM', eventId, label: 'An explicit event', expectedRecordHash: 'NONE',
    expectedManifestRevision: revision(book.manifest), source,
  });
  const mainRead = async (id, payload) => host.invoke('ui:workspace-query-bridge', id, payload);
  const manuscript = fs.readFileSync(book.source.file), other = fs.readFileSync(book.target.file);
  const beforeEvents = book.snapshot();
  assert.equal(text.slice(3, 14), text.slice(16, 27));
  assert.deepEqual((await query([16, 27])).rows, []);
  assert.deepEqual(book.snapshot(), beforeEvents, 'reading an unconfirmed quote writes neither a product nor a receipt');

  const ui = storyEventRenderer(host, book, text, hashCanonicalValue);
  const notice = message => assert.ok(walk(ui.panel).some(node => node.textContent === message));
  const confirm = async (range, title) => {
    ui.select(...range);
    await ui.control('События выделения').send('click');
    assert.equal(ui.input.parentElement.hidden, false);
    ui.input.value = title;
    ui.input.send('input');
    await ui.control('Подтвердить событие').send('click');
    notice('Событие сохранено.');
  };
  await confirm([3, 14], 'First arrival');
  await book.openScene(book.target);
  ok(await book.author('atlas.storyEvent.record', intent('event-c', selection(16, 27, book.target))));
  await book.openScene(book.source);
  await confirm([16, 27], 'Second arrival');
  assert.deepEqual(ui.titles(), ['Second arrival']);
  assert.deepEqual((await query([3, 14])).rows.map(row => row.eventId), ['event-a']);
  assert.deepEqual((await query([4, 27])).rows.map(row => row.eventId), ['event-b'], 'filter containment before applying rowLimit=1');
  assert.deepEqual((await query([16, 26])).rows, [], 'an event crossing the exclusive end is outside');
  assert.equal((await query([1, 14])).state, 'unavailable', 'a half-surrogate is not a fragment');
  assert.equal((await query([16, 27], { projectId: 'foreign-project' })), undefined);
  const [before] = (await query([16, 27])).rows;
  assert.equal(before.eventId, 'event-b');
  assert.deepEqual([before.evidence.startOffset, before.evidence.endOffset, before.evidence.quote], [16, 27, 'Мира входит']);

  const noLocateWrite = book.snapshot();
  const lateLocate = ui.holdNextQuery();
  const delayed = ui.control('Locate').send('click');
  await lateLocate.ready;
  ui.select(3, 14);
  ui.select(16, 27);
  lateLocate.release();
  await delayed;
  assert.deepEqual(ui.focus, [], 'late A→B→A never focuses the editor');
  assert.deepEqual(ui.offsets, [16, 27]);
  assert.deepEqual(ui.titles(), []);
  const lateRead = ui.holdNextQuery();
  const staleProjection = ui.control('События выделения').send('click');
  await lateRead.ready;
  ui.select(3, 14);
  ui.select(16, 27);
  lateRead.release();
  await staleProjection;
  assert.deepEqual(ui.titles(), [], 'late results do not publish on the same apparent selection');
  assert.deepEqual(book.snapshot(), noLocateWrite);

  await ui.control('События выделения').send('click');
  const locate = ui.control('Locate');
  await locate.send('click');
  assert.deepEqual(ui.offsets, [16, 27]);
  assert.deepEqual(ui.focus, [['atlas-continuity-ledger', true]]);
  assert.deepEqual(book.snapshot(), noLocateWrite, 'Locate is read-only');
  ui.env.localDirty = true;
  await locate.send('click');
  assert.equal(ui.focus.length, 1, 'dirty or detached controls leave focus and caret alone');
  assert.deepEqual(ui.offsets, [16, 27]);
  ui.env.localDirty = false;
  await ui.control('События выделения').send('click');
  ui.control('Исправить название').send('click');
  ui.input.value = 'Mira arrives again';
  ui.input.send('input');
  await ui.control('Сохранить название').send('click');
  assert.deepEqual(ui.titles(), ['Mira arrives again']);
  assert.deepEqual(ui.sent.map(item => [item.operation, item.eventId]), [['CONFIRM', 'event-a'], ['CONFIRM', 'event-b'], ['CORRECT', 'event-b']]);
  ok(await command('cmd.project.save'));

  const { getBootstrap } = host.main.causalTestBindings();
  const beforeReopen = getBootstrap().getRuntime();
  ok(await command('cmd.project.lifecycle.open', { projectId: book.projectId }));
  const reopenedRuntime = getBootstrap().getRuntime();
  assert.notEqual(reopenedRuntime, beforeReopen, 'the project opens through a fresh Stage10 runtime');
  const reopened = await query([16, 27]);
  assert.deepEqual(reopened.rows.map(row => [row.eventId, row.label]), [['event-b', 'Mira arrives again']]);
  assert.deepEqual(reopened.rows[0].evidence, before.evidence);
  assert.deepEqual(reopened.rows[0].origin, before.origin);
  assert.notEqual(reopened.fragment.manifestRevision, before.origin.manifestRevision);
  const finalUi = storyEventRenderer(host, book, text, hashCanonicalValue);
  finalUi.select(16, 27);
  await finalUi.control('События выделения').send('click');
  assert.deepEqual(finalUi.titles(), ['Mira arrives again']);
  await finalUi.control('Locate').send('click');
  assert.deepEqual(finalUi.offsets, [16, 27]);
  assert.deepEqual(finalUi.focus, [['atlas-continuity-ledger', true]]);
  const cold = JSON.parse(execFileSync(process.execPath, ['-e',
    '(' + coldStoryOpen + ')(JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })',
    JSON.stringify({ root: host.root, projectId: book.projectId, sceneId: book.source.sceneId, fragment: fragment([16, 27]) }),
  ], { encoding: 'utf8', timeout: 20000 }));
  assert.deepEqual(cold, reopened, 'a new process verifies and serves the same saved Event and provenance');


  const event = parsedManifest().atlas.storyEvents.records['event-b'];
  assert.deepEqual(event.versions.map(row => row.label), ['Second arrival', 'Mira arrives again']);
  const session = reopenedRuntime.getSession();
  for (const version of event.versions) {
    const authored = session.eventLog.events.find(row => row.opId === version.opId);
    assert.equal(authored.commandId, 'atlas.storyEvent.record');
    assert.equal(version.actorId, session.actorId);
    assert.equal(version.actorId, authored.actorId);
    assert.equal(version.projectId, authored.operationEnvelope.projectId);
    assert.equal(Object.hasOwn(authored.operationEnvelope.payload, 'actorId'), false);
  }
  assert.deepEqual(fs.readFileSync(book.source.file), manuscript);
  assert.deepEqual(fs.readFileSync(book.target.file), other);
  const wse = await mainRead(ledgerQuery, { projectId: book.projectId, explicitOpen: true, selectedSceneId: book.source.sceneId });
  assert.equal(wse.atlasContinuityLedgerSurface.storyEvents, undefined);
  assert.ok(wse.atlasContinuityLedgerSurface.wseThreadsExplanation);
});


test('Event Clock keeps its own time and calendar through the registered author and cold routes', async t => {
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t, true);
  const book = await create('Event clock, repeated source');
  const text = '🧭 Мира входит. Мира входит.';
  const date = '2024-02-29';
  const ordinal = value => ({ certainty: 'EXACT', ordinal: value });
  const sceneId = book.source.sceneId;
  await book.save(book.target, 'Sibling manuscript');
  await book.save(book.source, text);
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const manifest = () => JSON.parse(fs.readFileSync(book.manifest, 'utf8'));
  const fragment = (startOffset = 16, endOffset = 27) => ({
    manifestRevision: revision(book.manifest), sceneId, sceneRevision: revision(book.source.file),
    sceneTextHash: hashCanonicalValue(text), startOffset, endOffset, quoteHash: hashCanonicalValue(text.slice(startOffset, endOffset)),
  });
  const queryPayload = overrides => ({ projectId: book.projectId, selectedSceneId: sceneId, explicitOpen: true,
    rowLimit: 1, storyEventFragment: fragment(), ...overrides });
  const read = async overrides => ok(await host.invoke('ui:workspace-query-bridge', ledgerQuery,
    queryPayload(overrides))).atlasContinuityLedgerSurface.storyEvents;
  const patchIntent = (eventId, patch, selected = fragment()) => {
    const { manifestRevision, ...source } = selected;
    const record = manifest().atlas.storyEvents?.records[eventId];
    return { schemaVersion: 'atlas.storyEventIntent.v2', eventId, operation: record ? 'CORRECT' : 'CONFIRM',
      expectedManifestRevision: manifestRevision, expectedRecordHash: record ? hashCanonicalValue(record) : 'NONE', source, patch };
  };
  const author = (...args) => book.author('atlas.storyEvent.record', patchIntent(...args));
  const define = (name = 'Author Gregorian', conversionRules = [
    { id: 'authored-iso', ruleKind: 'identity', sourceScale: 'iso-date', targetScale: 'iso-date', precision: 'exact' },
  ]) => book.author('atlas.calendar.define', {
    calendarId: 'local-gregorian', name, calendarKind: 'real', calendarSystem: 'gregorian-proleptic-local', conversionRules,
  });
  const calendar = { calendarId: 'local-gregorian', ruleId: 'authored-iso', date };
  const manuscript = fs.readFileSync(book.source.file), sibling = fs.readFileSync(book.target.file);
  ok(await define());
  await book.openScene(book.source);
  ok(await author('event-a', { label: 'Arrival A', storyTime: ordinal(3), calendar }, fragment(3, 14)));
  ok(await author('event-b', { label: 'Arrival B', storyTime: ordinal(11) }));
  const savedA = manifest().atlas.storyEvents.records['event-a'];
  assert.equal((await read({ storyEventFragment: fragment(3, 14) })).rows[0].calendar.state, 'EXACT');
  const firstB = (await read()).rows[0];
  assert.deepEqual([firstB.eventId, firstB.storyTime, firstB.calendar.state], ['event-b', ordinal(11), 'UNKNOWN']);
  const scoped = await read({ storyEventFragment: fragment(4, 27) });
  assert.deepEqual([scoped.totalCount, scoped.rows.map(row => row.eventId)], [1, ['event-b']]);
  assert.deepEqual((await read({ storyEventFragment: fragment(17, 27) })).rows, []);
  const before = book.snapshot();
  const bad = await read({ storyEventFragment: { ...fragment(), quoteHash: '0'.repeat(64) } });
  assert.deepEqual([bad.state, bad.rows], ['unavailable', []]);
  assert.match(JSON.stringify(await author('event-b', { storyTime: ordinal(10_000_001) })), /STORY_EVENT_INTENT_INVALID/);
  assert.match(JSON.stringify(await author('event-b', { calendar: { ...calendar, date: '2023-02-29' } })), /STORY_EVENT_INTENT_INVALID/);
  assert.match(JSON.stringify(await author('event-b', { label: 'Wrong range' }, fragment(3, 14))), /STORY_EVENT_RECORD_STALE/);
  const detached = { url: host.url, detached: true };
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const queryEnvelope = createEnvelope('ui:workspace-query-bridge', ledgerQuery, queryPayload());
  assert.equal((await host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame: detached }, queryEnvelope)).ok, false);
  assert.deepEqual(book.snapshot(), before);

  const ui = storyEventRenderer(host, book, text, hashCanonicalValue);
  const clock = () => ui.control('Время событий выделения').send('click');
  const hasText = text => walk(ui.panel).some(node => node.textContent === text);
  ui.select(16, 27);
  await clock();
  assert.ok(hasText('День истории 11') && hasText('Календарная дата неизвестна'));
  assert.deepEqual(ui.titles(), ['Arrival B']);
  const delayed = ui.holdNextQuery();
  const staleLocate = ui.control('Locate').send('click');
  await delayed.ready;
  ui.select(3, 14);
  ui.select(16, 27);
  delayed.release();
  await staleLocate;
  assert.deepEqual(ui.focus, []);
  assert.deepEqual(ui.titles(), []);
  ui.env.atlasBookLocateIntent = { adoption: null, revoked: false };
  await clock();
  assert.equal(ui.env.atlasBookLocateIntent.revoked, true);
  await ui.control('Locate').send('click');
  assert.deepEqual(ui.focus, [], 'pending BOOK owner still fences Event Locate');
  ui.env.atlasBookLocateIntent = null;
  await ui.control('Locate').send('click');
  assert.deepEqual(ui.offsets, [16, 27]);
  assert.deepEqual(ui.focus, [['atlas-continuity-ledger', true]]);
  assert.deepEqual(book.snapshot(), before, 'Clock and Locate have no author or storage effect');

  await t.test('a departed Clock visit cannot publish its read or finish Locate after a re-entry', async () => {
    const clockButton = ui.control('Время событий выделения');
    const beforeFocus = ui.focus.slice();
    const heldRead = ui.holdNextQuery();
    const oldRead = clock();
    await heldRead.ready;
    ui.clickRevision(0);
    assert.equal(clockButton.isConnected, false);
    ui.clickRevision(1);
    assert.equal(clockButton.isConnected, true);
    heldRead.release();
    await oldRead;
    assert.deepEqual(ui.titles(), [], 'the read from the previous Clock visit cannot publish in the new visit');
    assert.equal(hasText('Проверяем сохранённое выделение…'), false);
    const sameVisit = ui.holdNextQuery();
    const currentRead = clock();
    await sameVisit.ready;
    ui.redraw();
    sameVisit.release();
    await currentRead;
    assert.deepEqual(ui.titles(), ['Arrival B'], 'an ordinary rerender retains the current visit');
    const earlierLocate = ui.control('Locate'), heldLocate = ui.holdNextQuery();
    const oldLocate = earlierLocate.send('click');
    await heldLocate.ready;
    ui.keyRevision(1, 'Home');
    assert.equal(clockButton.isConnected, false);
    ui.keyRevision(0, 'End');
    assert.equal(clockButton.isConnected, true);
    assert.deepEqual(ui.titles(), [], 'leaving via keyboard clears the confirmed row synchronously');
    heldLocate.release();
    await oldLocate;
    assert.deepEqual(ui.focus, beforeFocus);
    assert.deepEqual(ui.offsets, [16, 27]);
    assert.deepEqual(book.snapshot(), before);
    await clock();
    assert.deepEqual(ui.titles(), ['Arrival B']);
  });


  await ui.control('События выделения').send('click');
  ui.control('Исправить название').send('click');
  for (const [field, value] of [['time', 'exact'], ['ordinal', '12'], ['calendar', 'set'], ['date', date], ['rule', '0']]) {
    const control = ui.field(field);
    control.value = value;
    control.send('input');
  }
  await ui.control('Сохранить событие').send('click');
  const [corrected] = (await read()).rows;
  assert.deepEqual([corrected.eventId, corrected.label, corrected.storyTime, corrected.calendar.state, corrected.calendar.date],
    ['event-b', 'Arrival B', ordinal(12), 'EXACT', date]);
  assert.notEqual(corrected.timeVersion, firstB.timeVersion);
  assert.deepEqual(ui.sent.at(-1).patch, { storyTime: ordinal(12), calendar });
  assert.deepEqual(corrected.evidence, firstB.evidence);
  ok(await author('event-b', { label: 'Arrival B corrected' }));
  const [relabeled] = (await read()).rows;
  assert.deepEqual([relabeled.timeVersion, relabeled.calendar], [corrected.timeVersion, corrected.calendar]);

  const previousDefinition = manifest().atlas.calendarDefinitions[calendar.calendarId];
  ok(await define('Updated calendar', [
    { id: 'authored-iso', ruleKind: 'identity', sourceScale: 'iso-date', targetScale: 'iso-date', precision: 'exact' },
    { id: 'competing', ruleKind: 'identity', sourceScale: 'iso-date', targetScale: 'iso-date', precision: 'exact' },
  ]));
  const [staleRule] = (await read()).rows;
  assert.deepEqual([staleRule.storyTime, staleRule.calendar.state, staleRule.evidence.anchorId], [ordinal(12), 'UNKNOWN', firstB.evidence.anchorId]);
  await t.test('the historical saved definition cannot supersede the current authorized rule', async () => {
    const genuine = fs.readFileSync(book.manifest);
    const stale = JSON.parse(genuine);
    stale.atlas.calendarDefinitions[calendar.calendarId] = previousDefinition;
    fs.writeFileSync(book.manifest, JSON.stringify(stale));
    try {
      const beforeRead = book.snapshot();
      const offered = await read();
      const [row] = offered.rows;
      assert.deepEqual([row.eventId, row.storyTime, row.calendar.state], ['event-b', ordinal(12), 'UNKNOWN']);
      assert.deepEqual(row.evidence, firstB.evidence);
      assert.deepEqual(offered.calendarOptions.choices, []);
      await clock();
      assert.ok(hasText('День истории 12') && hasText('Календарная дата неизвестна'));
      const priorFocus = ui.focus.length;
      await ui.control('Locate').send('click');
      assert.deepEqual(ui.offsets, [16, 27]);
      assert.equal(ui.focus.length, priorFocus + 1);
      assert.deepEqual(book.snapshot(), beforeRead);
    } finally { fs.writeFileSync(book.manifest, genuine); }
  });
  ok(await define('Current calendar'));
  ok(await author('event-b', { calendar }));
  assert.equal((await read()).rows[0].calendar.state, 'EXACT');
  ok(await author('event-b', { storyTime: { certainty: 'UNKNOWN' } }));
  const [unknown] = (await read()).rows;
  assert.equal(unknown.storyTime.reason, 'UNKNOWN_EVENT_TIME_AUTHORED');
  assert.equal(unknown.calendar.state, 'UNKNOWN');
  ok(await author('event-b', { storyTime: ordinal(13) }));
  assert.equal((await read()).rows[0].calendar.state, 'UNKNOWN', 'new time does not inherit the previous calendar');
  ok(await author('event-b', { calendar }));
  ok(await command('cmd.project.save'));
  const after = await read();
  assert.deepEqual([after.rows[0].storyTime, after.rows[0].calendar.state], [ordinal(13), 'EXACT']);
  assert.deepEqual(manifest().atlas.storyEvents.records['event-a'], savedA);
  assert.deepEqual(fs.readFileSync(book.source.file), manuscript);
  assert.deepEqual(fs.readFileSync(book.target.file), sibling);
  const cold = JSON.parse(execFileSync(process.execPath, ['-e',
    '(' + coldStoryOpen + ')(JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })',
    JSON.stringify({ root: host.root, projectId: book.projectId, sceneId, fragment: fragment() }),
  ], { encoding: 'utf8', timeout: 20000 }));
  assert.deepEqual(cold, after);
});

test('Atlas refuses an untrusted, changed or tampered selection before product writes', async t => {
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t, true);
  const a = await create('Story event source guards');
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const eventCommand = 'atlas.storyEvent.record';
  const file = a.source.file;
  const rawScene = fs.readFileSync(file);
  const rawManifest = fs.readFileSync(a.manifest);
  const payload = {
    projectId: a.projectId, operation: 'CONFIRM', eventId: 'original', label: 'The warning',
    expectedManifestRevision: 'sha256:' + hash(rawManifest), expectedRecordHash: 'NONE',
    source: { sceneId: a.source.sceneId, sceneRevision: 'sha256:' + hash(rawScene),
      startOffset: 3, endOffset: 13, sceneTextHash: hashCanonicalValue(a.source.text), quoteHash: hashCanonicalValue('Anna reads') },
  };
  const clean = a.snapshot();
  const refused = (reply, code) => {
    const error = reply.error || reply.value?.result?.error || reply.value?.error;
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.equal(error?.code ?? reply.code, code, JSON.stringify(reply));
    assert.notEqual(reply.receipt?.status ?? reply.value?.result?.receipt?.status, 'APPLIED');
    assert.deepEqual(a.snapshot(), clean);
  };
  for (const forged of [{ actorId: 'forged' }, { opId: 'not-from-kernel' }]) {
    refused(await a.author(eventCommand, { ...payload, ...forged }), 'E_ATLAS_STORY_EVENT_INVALID');
  }
  refused(await a.author(eventCommand, { ...payload, projectId: 'foreign-project' }), 'E_STAGE10_APPLICATION_PROJECT_MISMATCH');
  refused(await a.author(eventCommand, { ...payload, expectedManifestRevision: 'sha256:' + '0'.repeat(64) }),
    'E_ATLAS_STORY_EVENT_SOURCE_STALE');
  for (const field of [{ sceneId: a.target.sceneId }, { sceneRevision: 'sha256:' + '0'.repeat(64) },
    { quoteHash: '0'.repeat(64) }, { startOffset: 1 }]) {
    refused(await a.author(eventCommand, { ...payload, source: { ...payload.source, ...field } }),
      'E_ATLAS_STORY_EVENT_SOURCE_STALE');
  }
  const exactLease = path.join(a.anchorHome, 'project-transaction.lease');
  const { createStage10ApplicationCommandRoute } = await import('../../src/product/stage10ApplicationCommandRoute.mjs');
  const { getBootstrap, prepare } = host.main.causalTestBindings();
  let calledUnderLease = false;
  for (const check of [undefined, async () => {
    calledUnderLease = fs.existsSync(path.join(exactLease, 'owner.v3.json'));
    return null;
  }]) {
    const route = createStage10ApplicationCommandRoute({ getBootstrap, canonicalProjectTruthPort: {
      async prepare(id, intent) { return { ...await prepare(id, intent), assertSourceCurrent: check }; },
    } });
    const result = await route.dispatch(eventCommand, payload);
    assert.equal(result.error?.details?.storageWritten ?? result.storageWritten, false);
    refused(result, 'E_ATLAS_STORY_EVENT_SOURCE_STALE');
  }
  assert.equal(calledUnderLease, true);

  const pending = path.join(a.anchorHome, 'pending-transaction.v1.json');
  fs.writeFileSync(pending, 'intact pending fixture', { flag: 'wx' });
  const held = await a.author(eventCommand, payload);
  assert.equal(fs.readFileSync(pending, 'utf8'), 'intact pending fixture');
  fs.unlinkSync(pending);
  refused(held, 'E_ATLAS_STORY_EVENT_RECOVERY_REQUIRED');

  const mkdir = fs.promises.mkdir, read = fs.promises.readFile;
  const drift = ok(composeDocumentContentFromBase({ baseContent: rawScene.toString(), nextVisibleText: a.source.text + ' Changed.' }));
  for (const [fileToChange, changed, original] of [[file, drift.content, rawScene], [a.manifest, Buffer.concat([rawManifest, Buffer.from(' ')]), rawManifest]]) {
    let drifted = false, leaseRead = false;
    const barrier = t.mock.method(fs.promises, 'mkdir', async (fileName, ...args) => {
      const result = await mkdir(fileName, ...args);
      if (fileName === exactLease && !drifted) {
        drifted = true;
        fs.writeFileSync(fileToChange, changed);
      }
      return result;
    });
    const observe = t.mock.method(fs.promises, 'readFile', async (fileName, ...args) => {
      if (fileName === fileToChange && drifted && fs.existsSync(path.join(exactLease, 'owner.v3.json'))) leaseRead = true;
      return read(fileName, ...args);
    });
    let result;
    try {
      result = await a.author(eventCommand, payload);
      assert.deepEqual(fs.readFileSync(fileToChange), Buffer.from(changed));
      assert.ok(drifted && leaseRead, 'the changed physical operand was reread under the real Save lease');
    } finally {
      barrier.mock.restore();
      observe.mock.restore();
      fs.writeFileSync(fileToChange, original);
    }
    refused(result, 'E_ATLAS_STORY_EVENT_SOURCE_STALE');
  }
  const dirty = Math.max(host.editor.generation, 1) + 2;
  host.editor.generation = dirty;
  ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: dirty }));
  refused(await a.author(eventCommand, payload), 'E_ATLAS_STORY_EVENT_SOURCE_STALE');
  await a.save(a.source);

  ok(await a.author(eventCommand, payload));
  const saved = fs.readFileSync(a.manifest);
  const savedManifest = JSON.parse(saved);
  const savedRecord = savedManifest.atlas.storyEvents.records.original;
  const revision = 'sha256:' + hash(saved);
  const after = a.snapshot();
  const duplicate = await a.author(eventCommand, { ...payload, expectedManifestRevision: revision });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.value?.error?.reason, 'STORY_EVENT_RECORD_STALE');
  const wrongRevision = await a.author(eventCommand, { ...payload, operation: 'CORRECT', expectedManifestRevision: revision,
    expectedRecordHash: 'f'.repeat(64) });
  assert.equal(wrongRevision.ok, false);
  assert.deepEqual(a.snapshot(), after);

  savedRecord.versions[0].actorId = 'forged-author';
  fs.writeFileSync(a.manifest, JSON.stringify(savedManifest));
  const tampered = a.snapshot();
  try {
    const projection = await host.invoke('ui:workspace-query-bridge', ledgerQuery, {
      projectId: a.projectId, selectedSceneId: a.source.sceneId, explicitOpen: true,
      storyEventFragment: { ...payload.source, manifestRevision: 'sha256:' + hash(fs.readFileSync(a.manifest)) },
    });
    assert.equal(projection.atlasContinuityLedgerSurface.storyEvents.state, 'unavailable');
    const reopen = await command('cmd.project.lifecycle.open', { projectId: a.projectId });
    assert.equal(reopen.ok, false, JSON.stringify(reopen));
    assert.deepEqual(a.snapshot(), tampered, 'reopen neither adopts nor repairs forged authority');
  } finally { fs.writeFileSync(a.manifest, saved); }
  ok(await command('cmd.project.lifecycle.open', { projectId: a.projectId }));
  assert.deepEqual(fs.readFileSync(file), rawScene);
});

test('Atlas archive COPY retains only verified active source coordinates', async t => {
  const copyName = 'Story event archive fork';
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t, false, root => {
    const carrier = path.join(root, 'Documents', 'craftsman', copyName, '.stage10-local', 'recovery', 'import-copy-source');
    if (!fs.existsSync(carrier)) return;
    for (const entry of fs.readdirSync(carrier, { withFileTypes: true })) {
      assert.ok(entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name));
      fs.chmodSync(path.join(carrier, entry.name), 0o700);
    }
  });
  const a = await create('Story event archive donor');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const A = fs.readFileSync(a.source.file);
  const source = { sceneId: a.source.sceneId, sceneRevision: 'sha256:' + hash(A), sceneTextHash: hashCanonicalValue(a.source.text),
    quoteHash: hashCanonicalValue('Anna reads'), startOffset: 3, endOffset: 13 };
  ok(await a.author('atlas.storyEvent.record', { operation: 'CONFIRM', eventId: 'original', label: 'The warning',
    expectedManifestRevision: 'sha256:' + hash(fs.readFileSync(a.manifest)), expectedRecordHash: 'NONE', source }));
  const legacy = JSON.parse(fs.readFileSync(a.manifest, 'utf8')).atlas.storyEvents.records.original;
  ok(await a.author('atlas.storyEvent.record', { schemaVersion: 'atlas.storyEventIntent.v2',
    operation: 'CORRECT', eventId: 'original', expectedManifestRevision: 'sha256:' + hash(fs.readFileSync(a.manifest)),
    expectedRecordHash: hashCanonicalValue(legacy), source, patch: { storyTime: { certainty: 'EXACT', ordinal: 7 } } }));
  ok(await command('cmd.project.save'));
  const originalAtlas = JSON.parse(fs.readFileSync(a.manifest, 'utf8')).atlas;
  const original = originalAtlas.storyEvents.records.original;
  assert.deepEqual(original.versions[0], legacy.versions[0], 'adding time preserves the raw V1 version');
  assert.equal(original.versions[1].previousHash, hashCanonicalValue(legacy.versions[0]));
  assert.equal(original.versions[1].storyTime.ordinal, 7);
  const exactBytes = a.snapshot();
  const archive = path.join(host.root, 'story-events.zip');
  host.dialog.showSaveDialog = async () => ({ canceled: false, filePath: archive });
  ok(await command('cmd.project.exportFullArchiveV1', { requestId: 'p17-copy', confirmed: true }));
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archive] });
  const request = { requestId: 'p17-copy', mode: 'copy' };
  const preview = ok(await command('cmd.project.importFullArchiveV1', request)).value;
  assert.equal(preview.copyAvailable, true);
  const copied = ok(await command('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport: false, projectName: copyName })).value;
  assert.notEqual(copied.projectId, a.projectId);
  const copiedRoot = path.join(host.documents, 'craftsman', copyName);
  const copyManifest = path.join(copiedRoot, 'project.craftsman.json');
  const bytes = fs.readFileSync(copyManifest);
  assert.deepEqual(JSON.parse(bytes).atlas.storyEvents.records.original, { ...original, projectId: copied.projectId });
  assert.deepEqual(a.snapshot(), exactBytes, 'COPY leaves donor manuscript, manifest and receipt bytes intact');
  ok(await command('cmd.project.lifecycle.open', { projectId: copied.projectId }));
  ok(await command('cmd.project.document.open', { projectId: copied.projectId, nodeId: a.source.sceneId }));
  const query = async () => ok(await host.invoke('ui:workspace-query-bridge', ledgerQuery, {
    projectId: copied.projectId, selectedSceneId: a.source.sceneId, explicitOpen: true,
    storyEventFragment: { ...source, manifestRevision: 'sha256:' + hash(fs.readFileSync(copyManifest)) },
  })).atlasContinuityLedgerSurface.storyEvents;
  const result = await query();
  assert.deepEqual(result.rows.map(row => [row.eventId, row.origin.projectId, row.origin.actorId, row.evidence.quote]),
    [['original', a.projectId, original.versions[0].actorId, 'Anna reads']]);
  assert.deepEqual([result.rows[0].storyTime.certainty, result.rows[0].calendar.state, result.rows[0].timeEditable],
    ['UNKNOWN', 'UNKNOWN', false], 'COPY retains historical time without adopting it or granting a new time owner');
  const copyBeforeCorrection = fs.readFileSync(copyManifest);
  const refusedTime = await command('atlas.storyEvent.record', { schemaVersion: 'atlas.storyEventIntent.v2',
    editorMode: 'tiptap', projectId: copied.projectId, operation: 'CORRECT', eventId: 'original', source,
    expectedManifestRevision: result.fragment.manifestRevision, expectedRecordHash: result.rows[0].recordHash,
    patch: { storyTime: { certainty: 'EXACT', ordinal: 8 } } });
  assert.match(JSON.stringify(refusedTime), /STORY_EVENT_TIME_OWNER_INVALID/);
  assert.deepEqual(fs.readFileSync(copyManifest), copyBeforeCorrection);
  ok(await command('atlas.storyEvent.record', { editorMode: 'tiptap', projectId: copied.projectId,
    operation: 'CORRECT', eventId: 'original', label: 'The revised warning', source,
    expectedManifestRevision: result.fragment.manifestRevision, expectedRecordHash: result.rows[0].recordHash }));
  ok(await command('cmd.project.lifecycle.open', { projectId: copied.projectId }));
  ok(await command('cmd.project.document.open', { projectId: copied.projectId, nodeId: a.source.sceneId }));
  const [corrected] = (await query()).rows;
  assert.equal(corrected.eventId, 'original');
  assert.equal(corrected.label, 'The revised warning');
  assert.deepEqual(corrected.origin, result.rows[0].origin);
  assert.deepEqual(corrected.evidence, result.rows[0].evidence);
  assert.deepEqual(a.snapshot(), exactBytes, 'copy correction and reopen leave donor bytes intact');

  const { rebindAtlasContinuityFactsForProjectCopy } = await import('../../src/core/runtime.mjs');
  const noMap = rebindAtlasContinuityFactsForProjectCopy(originalAtlas, a.projectId, 'unmapped-fork');
  const wrongBytes = new Map([[source.sceneId, { id: source.sceneId, sceneRevision: source.sceneRevision, text: 'Different text' }]]);
  const invalid = rebindAtlasContinuityFactsForProjectCopy(originalAtlas, a.projectId, 'invalid-fork', wrongBytes);
  for (const [atlas, projectId] of [[noMap, 'unmapped-fork'], [invalid, 'invalid-fork']]) {
    assert.deepEqual(atlas.storyEvents.records.original, { ...original, projectId, source: null });
  }
});

test('Atlas archive COPY verifies detached Event history on cold reopen', async t => {
  const copyName = 'Detached story event copy';
  const secondName = 'Second generation detached copy';
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t, false, root => {
    for (const name of [copyName, secondName]) {
      const carrier = path.join(root, 'Documents', 'craftsman', name, '.stage10-local', 'recovery', 'import-copy-source');
      if (!fs.existsSync(carrier)) continue;
      for (const entry of fs.readdirSync(carrier, { withFileTypes: true })) {
        assert.ok(entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name));
        fs.chmodSync(path.join(carrier, entry.name), 0o700);
      }
    }
  });
  const a = await create('Detached story event donor');
  const hash = value => createHash('sha256').update(value).digest('hex');
  const revision = file => 'sha256:' + hash(fs.readFileSync(file));
  const source = { sceneId: a.source.sceneId, sceneRevision: revision(a.source.file), sceneTextHash: hashCanonicalValue(a.source.text),
    quoteHash: hashCanonicalValue('Anna reads'), startOffset: 3, endOffset: 13 };
  const manifestEvents = bytes => JSON.parse(bytes).atlas.storyEvents.records;
  ok(await a.author('atlas.storyEvent.record', { operation: 'CONFIRM', eventId: 'original', label: 'The warning',
    expectedManifestRevision: revision(a.manifest), expectedRecordHash: 'NONE', source }));
  const original = manifestEvents(fs.readFileSync(a.manifest)).original;

  const changedText = a.source.text + ' Afterwards she pauses.';
  await a.save(a.source, changedText);
  assert.notEqual(revision(a.source.file), source.sceneRevision);
  const donor = a.snapshot();
  const archive = path.join(host.root, 'detached-story-event.zip');
  host.dialog.showSaveDialog = async () => ({ canceled: false, filePath: archive });
  ok(await command('cmd.project.exportFullArchiveV1', { requestId: 'detached-story-copy', confirmed: true }));
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archive] });
  const request = { requestId: 'detached-story-copy', mode: 'copy' };
  assert.equal(ok(await command('cmd.project.importFullArchiveV1', request)).value.copyAvailable, true);
  const copied = ok(await command('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport: false, projectName: copyName })).value;
  const copyRoot = path.join(host.documents, 'craftsman', copyName);
  const manifest = path.join(copyRoot, 'project.craftsman.json');
  const bytes = fs.readFileSync(manifest);
  assert.deepEqual(manifestEvents(bytes).original, { ...original, projectId: copied.projectId, source: null });
  assert.deepEqual(a.snapshot(), donor);

  const reopen = (projectId = copied.projectId, manifestPath = manifest) => JSON.parse(execFileSync(process.execPath, ['-e',
    '(' + coldStoryOpen + ')(JSON.parse(process.argv[1])).catch(error => { console.error(error); process.exitCode = 1; })',
    JSON.stringify({ root: host.root, projectId, sceneId: source.sceneId, reportOpen: true,
      fragment: { ...source, manifestRevision: revision(manifestPath), sceneRevision: revision(a.source.file),
        sceneTextHash: hashCanonicalValue(changedText) } }),
  ], { encoding: 'utf8', timeout: 20000 }));
  const genuine = reopen();
  assert.equal(genuine.opened.ok, true);
  assert.equal(genuine.events.state, 'partial');
  assert.equal(genuine.events.unavailable, 1);
  assert.deepEqual(genuine.events.rows, [], 'detached history cannot produce a Locate action');
  assert.deepEqual(fs.readFileSync(manifest), bytes, 'genuine detached history retains the original author and operation');

  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const anchorRoot = projectId => path.join(host.root, 'userData', 'stage10-integrity-anchors', stage10ProjectPathIdentity(projectId).canonicalKey);
  const snapshot = (rootPath = copyRoot, id = copied.projectId) => Object.fromEntries([rootPath, anchorRoot(id)].flatMap(root =>
    fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()
      && !/^(?:fencing-generation\.v1\.json|lease-heartbeat\.)/.test(entry.name))
      .map(entry => path.join(entry.parentPath, entry.name))).sort()
    .map(file => [file.slice(host.root.length), hash(fs.readFileSync(file))]));

  function assertRefused(reason) {
    const before = snapshot();
    const refused = reopen();
    assert.equal(refused.opened.ok, false, 'a cold reopen must refuse the forged detached author or missing proof');
    assert.equal(refused.opened.code, 'E_ATLAS_STORY_EVENT_SOURCE_STALE');
    assert.equal(refused.opened.value.code, 'E_STAGE10_APPLICATION_BOOTSTRAP_FAILED_CLOSED');
    assert.equal(refused.opened.value.details.message, reason);
    assert.equal(refused.events, undefined);
    assert.deepEqual(snapshot(), before, 'a refused cold reopen changes neither manuscript, Notes, recovery, WP201 nor receipts');
  }
  // These string substitutions preserve record shape. The retained replay proves the original actor and operation.
  for (const [field, value] of [['actorId', 'forged-author'], ['opId', 'forged-operation']]) {
    const forged = JSON.parse(bytes);
    forged.atlas.storyEvents.records.original.versions[0][field] = value;
    fs.writeFileSync(manifest, JSON.stringify(forged));
    try { assertRefused('STORY_EVENT_ARCHIVE_COPY_PROVENANCE_MISMATCH'); }
    finally { fs.writeFileSync(manifest, bytes); }
  }
  const orphan = JSON.parse(bytes);
  delete orphan.copiedFromProjectId;
  fs.writeFileSync(manifest, JSON.stringify(orphan));
  try { assertRefused('STORY_EVENT_ARCHIVE_COPY_OWNER_INVALID'); }
  finally { fs.writeFileSync(manifest, bytes); }

  const carrier = path.join(copyRoot, '.stage10-local', 'recovery', 'import-copy-source');
  const heldCarrier = carrier + '-held';
  fs.renameSync(carrier, heldCarrier);
  try { assertRefused('STORY_EVENT_ARCHIVE_COPY_PROVENANCE_REQUIRED'); }
  finally { fs.renameSync(heldCarrier, carrier); }
  assert.deepEqual(reopen().events, genuine.events);

  ok(await command('cmd.project.lifecycle.open', { projectId: copied.projectId }));
  const againArchive = path.join(host.root, 'detached-story-event-second.zip');
  host.dialog.showSaveDialog = async () => ({ canceled: false, filePath: againArchive });
  ok(await command('cmd.project.exportFullArchiveV1', { requestId: 'detached-story-recopy', confirmed: true }));
  const copySession = JSON.parse(fs.readFileSync(path.join(copyRoot, '.stage10-local', 'product-session.v2.json')));
  assert.equal(copySession.coreState.data.projects[copied.projectId].atlas?.storyEvents, undefined,
    'the immediate donor replay has no Event and the earlier COPY carrier must be used');
  const firstCopyBefore = snapshot(), archiveBytes = fs.readFileSync(againArchive);
  host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [againArchive] });
  const again = { requestId: 'detached-story-recopy', mode: 'copy' };
  assert.equal(ok(await command('cmd.project.importFullArchiveV1', again)).value.copyAvailable, true);
  const second = ok(await command('cmd.project.importFullArchiveV1', { ...again, confirmed: true,
    openAfterImport: false, projectName: secondName })).value;
  assert.equal(second.publication.namePublished, true);
  assert.equal(second.publication.readbackVerified, true);
  const secondManifest = path.join(host.documents, 'craftsman', secondName, 'project.craftsman.json');
  assert.deepEqual(manifestEvents(fs.readFileSync(secondManifest)).original, { ...original, projectId: second.projectId, source: null });
  const secondOpen = reopen(second.projectId, secondManifest);
  assert.equal(secondOpen.opened.ok, true);
  assert.equal(secondOpen.events.state, 'partial');
  assert.equal(secondOpen.events.unavailable, 1);
  assert.deepEqual(secondOpen.events.rows, []);
  assert.deepEqual(snapshot(), firstCopyBefore);
  assert.deepEqual(a.snapshot(), donor);
  assert.deepEqual(fs.readFileSync(againArchive), archiveBytes);

  const secondRoot = path.dirname(secondManifest);
  const carrierRelative = path.relative(copyRoot, carrier);
  const [originDigest] = fs.readdirSync(carrier);
  const secondAncestralCarrier = path.join(secondRoot, carrierRelative, originDigest);
  const heldAncestralCarrier = path.join(host.root, 'held-second-ancestral-carrier');
  fs.renameSync(secondAncestralCarrier, heldAncestralCarrier);
  try {
    const before = snapshot(secondRoot, second.projectId);
    const rejected = reopen(second.projectId, secondManifest);
    assert.equal(rejected.opened.ok, false);
    assert.equal(rejected.opened.value.details.message, 'STORY_EVENT_ARCHIVE_COPY_PROVENANCE_REQUIRED');
    assert.deepEqual(snapshot(secondRoot, second.projectId), before);
  } finally { fs.renameSync(heldAncestralCarrier, secondAncestralCarrier); }
  assert.deepEqual(reopen(second.projectId, secondManifest).events, secondOpen.events);

  const { readProjectArchivePayload, buildZipArchive, ARCHIVE_SCHEMA_VERSION_V2, ARCHIVE_MANIFEST_PATH_V2 } =
    require('../../src/export/archive/projectArchiveExportHandler.js');
  const portable = readProjectArchivePayload(archiveBytes);
  const { atlasGraphPackageEntries, ...header } = portable.manifest;
  const manifestName = path.basename(manifest);
  const entry = (relativePath, buffer) => ({ type: 'file', relativePath, archivePath: 'project/' + relativePath,
    size: buffer.length, sha256: hash(buffer), buffer });
  const dir = relativePath => ({ type: 'directory', relativePath, archivePath: 'project/' + relativePath + '/' });
  const provenance = portable.entries.find(row => row.relativePath === carrierRelative + '/' + originDigest + '/provenance.v1.json');
  const recordWithForgedOp = JSON.parse(bytes);
  recordWithForgedOp.atlas.storyEvents.records.original.versions[0].opId = 'forged-ancestor-operation';
  const carriedSession = portable.entries.find(row => row.relativePath === carrierRelative + '/' + originDigest + '/product-session.v2.json');
  const childIndex = JSON.parse(provenance.buffer);
  const alternativeFiles = childIndex.files.slice(0, 2).map(row => {
    const buffer = fs.readFileSync(path.join(secondRoot, row.relativePath));
    return { descriptor: { ...row, bytes: buffer.length, sha256: hash(buffer) }, buffer };
  });
  const descriptors = alternativeFiles.map(row => row.descriptor), alternativeDigest = hashCanonicalValue(descriptors);
  const alternate = carrierRelative + '/' + alternativeDigest;
  const [altSession, altAuthority] = alternativeFiles.map(row => JSON.parse(row.buffer));
  const alternativeIndex = { ...childIndex, sourceProjectId: second.projectId, rawPairDigest: alternativeDigest, files: descriptors,
    denominator: { events: altSession.eventLog.events.length, uiEvents: altSession.uiEvents.length, receipts: altAuthority.receipts.length } };
  const immediateDigest = hashCanonicalValue(childIndex.files.slice(0, 2).map(row => {
    const { size, sha256 } = portable.entries.find(item => item.relativePath === row.relativePath);
    return { ...row, bytes: size, sha256 };
  }));
  const faults = [
    { name: 'reserved-carrier', expected: 'CONFLICT', directory: dir(carrierRelative + '/' + immediateDigest) },
    { name: 'missing-edge', match: provenance.relativePath, expected: 'REQUIRED' },
    { name: 'wrong-owner', match: provenance.relativePath, expected: 'REQUIRED',
      buffer: Buffer.from(JSON.stringify({ ...childIndex, projectId: second.projectId }, null, 2) + '\n') },
    { name: 'changed-replay', match: carriedSession.relativePath, expected: 'MISMATCH',
      buffer: Buffer.concat([carriedSession.buffer, Buffer.from(' ')]) },
    { name: 'forged-operation', match: manifestName, expected: 'MISMATCH',
      buffer: Buffer.from(JSON.stringify(recordWithForgedOp)) },
    { name: 'two-parents', expected: 'AMBIGUOUS', directory: dir(alternate), additions: [
      ...alternativeFiles.map(row => entry(alternate + '/' + row.descriptor.name, row.buffer)),
      entry(alternate + '/provenance.v1.json', Buffer.from(JSON.stringify(alternativeIndex, null, 2) + '\n')),
    ] },
  ];
  const protectedRoots = [path.join(host.documents, 'craftsman'), path.join(host.root, 'userData')];
  const protectedSnapshot = () => protectedRoots.flatMap(root => fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .map(member => {
      const file = path.join(member.parentPath, member.name);
      return [file, member.isFile() ? hash(fs.readFileSync(file)) : null];
    })).sort(([left], [right]) => left.localeCompare(right));
  for (const fault of faults) {
    const files = portable.entries.filter(row => row.relativePath !== fault.match);
    if (fault.buffer) files.push(entry(fault.match, fault.buffer));
    files.push(...(fault.additions ?? []));
    const directories = [...portable.directories, ...(fault.directory ? [fault.directory] : [])];
    const carrierZip = { ...header, schemaVersion: ARCHIVE_SCHEMA_VERSION_V2,
      project: { ...header.project, manifestSha256: files.find(row => row.relativePath === manifestName).sha256 },
      entries: files.map(({ buffer, ...row }) => row), directories };
    const input = buildZipArchive([
      { archivePath: ARCHIVE_MANIFEST_PATH_V2, buffer: Buffer.from(JSON.stringify(carrierZip, null, 2) + '\n') },
      ...files, ...directories.map(row => ({ ...row, buffer: Buffer.alloc(0) })),
    ]);
    assert.equal(readProjectArchivePayload(input).manifest.project.projectId, copied.projectId);
    const candidate = path.join(host.root, fault.name + '.zip');
    fs.writeFileSync(candidate, input, { flag: 'wx' });
    host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [candidate] });
    const checkout = { requestId: fault.name, mode: 'copy' };
    assert.equal(ok(await command('cmd.project.importFullArchiveV1', checkout)).value.copyAvailable, true);
    const before = protectedSnapshot();
    const refused = await command('cmd.project.importFullArchiveV1', { ...checkout, confirmed: true, openAfterImport: false,
      projectName: 'Refused second copy ' + fault.name });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.value.error.code, 'E_ATLAS_STORY_EVENT_SOURCE_STALE');
    assert.equal(refused.value.error.reason, 'STORY_EVENT_ARCHIVE_COPY_PROVENANCE_' + fault.expected);
    assert.deepEqual(refused.value.error.details.publication,
      { namePublished: false, publicationOutcome: 'NOT_STARTED', directorySynced: false, readbackVerified: false });
    assert.equal(refused.value.error.details.cleanup, 'NO_OWNED_STAGING');
    assert.deepEqual(protectedSnapshot(), before, 'a refusal leaves the whole destination library and authority directory intact');
    assert.deepEqual(fs.readFileSync(candidate), input);
  }
});

test('Atlas story events inherit V20 without granting the command to older profiles', () => {
  const profile = require('../../src/core/writer-local-profile-v1.cjs');
  const registry = require('../../src/shared/productCommandRegistry.cjs');
  const options = { isPackaged: true, platform: 'darwin' };
  const prior = profile.createWriterAuthoredAlternativeProfileProjection(options);
  const current = profile.createWriterStoryEventProfileProjection(options);
  const id = 'atlas.storyEvent.record';
  assert.deepEqual(current, { ...prior, profileId: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21',
    schemaVersion: 'writer-local-profile.v21', admittedCommandIds: [...prior.admittedCommandIds, id] });
  const access = (which, commandId) => profile.evaluateWriterLocalCommandAccess({ profile: which, commandId,
    productCommandRecord: registry.getProductCommandRecord(commandId) }).allowed;
  for (const command of prior.admittedCommandIds) assert.equal(access(current, command), access(prior, command), command);
  for (const queryId of prior.admittedQueryIds) {
    assert.equal(profile.evaluateWriterLocalQueryAccess({ profile: current, queryId }).allowed,
      profile.evaluateWriterLocalQueryAccess({ profile: prior, queryId }).allowed, queryId);
  }
  assert.equal(access(current, id), true);
  for (const other of [prior, { ...current, admittedCommandIds: prior.admittedCommandIds }, null,
    profile.createWriterStoryEventProfileProjection({ isPackaged: true, platform: 'win32' })]) assert.equal(access(other, id), false);
});


async function recordCausalFromAssociationForm(host, scene, hashCanonicalValue, expectedDigest) {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { COMMAND_BUS_ROUTE, runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const registry = createCommandRegistry(), root = new Element('root'), reads = [];
  let wire;
  const electronAPI = { async invokeUiCommandBridge({ commandId, payload }) {
    assert.equal(commandId, 'atlas.association.record');
    assert.equal(payload.direction, 'DIRECTED');
    assert.equal(payload.scopeKind, 'FRAGMENT');
    assert.deepEqual([payload.source.startOffset, payload.source.endOffset], [3, 13]);
    assert.deepEqual([payload.causalIntentV1.relation, payload.causalIntentV1.sourcePropositionId, payload.causalIntentV1.targetPropositionId],
      ['CAUSES', 'warning', 'closing']);
    wire = await host.invoke('ui:command-bridge', commandId, structuredClone(payload));
    return wire;
  } };
  registerProjectCommands(registry, { electronAPI });
  const env = vm.createContext({
    root, document: { createElement: tag => new Element(tag), activeElement: null }, console,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20', electronAPI, crypto: { randomUUID } },
    ATLAS_CURRENT_SCENE_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE,
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: ledgerQuery,
    atlasCurrentSceneState: {}, atlasRelationDossierState: {}, atlasSelectedRelation: {},
    atlasAssociationAuthorDrafts: new Map(), atlasPublicationEpoch: 0, atlasQueryPublicationSequences: new Map(),
    atlasCommandPublicationSequence: 0, manualMapDraftOwnership: null, manualMapDraftRevision: 0, atlasJourneyDraftRevision: 0,
    currentProjectId: scene.projectId, currentDocumentId: scene.sceneId, currentDocumentTitle: '', currentRightTab: 'atlas',
    currentAtlasSurface: 'relation', currentTreeContentPublicationId: 1, localEditGeneration: 1, lastAckedGeneration: 1, localDirty: false,
    isTiptapMode: true, hashCanonicalValue, COMMAND_BUS_ROUTE, runCommandThroughBus,
    runCommand: createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } }),
    getSelectionOffsets: () => ({ start: 3, end: 13 }), getPlainText: () => scene.text,
    composeDocumentContent: () => host.editor.content,
    parseDocumentContent: content => require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload(content),
    async invokeWorkspaceQueryBridge(id, payload) {
      const request = structuredClone(payload);
      const response = await host.invoke('ui:workspace-query-bridge', id, request);
      if (request.causalAssociationChoices) {
        assert.equal(id, ledgerQuery);
        reads.push({ request, choices: response.atlasContinuityLedgerSurface?.causalAssociationChoices });
      }
      return response;
    },
    normalizeAtlasRelationDossier: value => value, normalizeAtlasCurrentSceneDossier: value => value,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    renderAtlasCurrentSceneState() {}, renderAtlasRelationDossierState() {}, renderAtlasWorkspaceState() {}, updateStatusText() {},
    getRangeLanguageAuthorDraft: () => ({ page: {} }), isAtlasWorkspaceAuthoredVisible: () => false,
  });
  const names = ['captureAtlasPublication', 'beginAtlasQueryPublication', 'readAtlasQueryProjection',
    'refreshAtlasCurrentScene', 'refreshAtlasRelationDossier', 'isIdeaMeaningSceneSourceCurrent', 'getIdeaMeaningSceneOrigin',
    'normalizeAtlasAuthoredAssociations', 'getAtlasAssociationDraft', 'getAtlasAssociationState', 'getAtlasAssociationSelectedRow',
    'isAtlasAssociationPresentationCurrent', 'isAtlasAssociationSourceCurrent', 'getAtlasAssociationCausalOptions',
    'refreshAtlasAssociationCausalChoices', 'syncAtlasAssociationForm', 'getAtlasAssociationAuthorForm', 'captureAtlasAssociationSource', 'runAtlasAssociationCommand',
    'withEditorModeCommandPayload', 'dispatchUiCommand'];
  vm.runInContext(names.map(name => rendererFunction(name)).join('\n'), env);
  await vm.runInContext('refreshAtlasRelationDossier()', env);
  const entry = vm.runInContext('getAtlasAssociationDraft()', env);
  root.append(vm.runInContext('getAtlasAssociationAuthorForm(getAtlasAssociationDraft())', env));
  vm.runInContext('syncAtlasAssociationForm(getAtlasAssociationDraft())', env);
  const choose = (key, value, event = 'change') => {
    const control = entry.controls[key];
    assert.equal(control.disabled, false, key);
    control.value = value;
    control.send(event);
  };
  choose('associationKind', 'warning and consequence', 'input');
  choose('sourceEntityId', 'anna');
  choose('targetEntityId', 'ben');
  choose('causalRelation', 'CAUSES');
  assert.equal(entry.actions.record.disabled, true);
  await entry.actions.source.send('click');
  const options = key => Array.from(entry.controls[key].children, option => option.value);
  for (const [key, owner, wanted] of [['sourcePropositionId', 'anna', 'warning'], ['targetPropositionId', 'ben', 'closing']]) {
    const next = entry.actions[key + 'Next'];
    assert.equal(next?.disabled, false, `the eligible ${owner} proposition beyond the initial page must be reachable through the form`);
    assert.deepEqual(options(key).filter(Boolean).map(id => id.split('-').slice(0, 2).join('-')), Array(16).fill(`early-${owner}`));
    await next.send('click');
    assert.ok(options(key).includes(wanted), 'the next page comes from the eligible set for this participant');
    choose(key, wanted);
  }
  await entry.actions.sourcePropositionIdPrevious.send('click');
  assert.equal(entry.controls.sourcePropositionId.value, 'warning', 'paging back keeps the qualified off-page selection visible');
  assert.deepEqual(reads.map(({ choices }) => [choices.source.offset, choices.target.offset]), [[0, 0], [16, 0], [16, 16], [0, 16]]);
  for (const { choices } of reads) {
    assert.equal(choices.timeKnowledgeProjectionDigest, expectedDigest);
    assert.deepEqual([choices.source.totalCount, choices.target.totalCount], [17, 17]);
    assert.ok(choices.source.rows.length <= 16 && choices.target.rows.length <= 16);
  }
  const last = structuredClone(reads.at(-1).request);
  assert.equal(last.causalAssociationChoices.expectedTimeKnowledgeDigest, expectedDigest);
  last.causalAssociationChoices.expectedTimeKnowledgeDigest = 'sha256:' + '0'.repeat(64);
  const stale = await host.invoke('ui:workspace-query-bridge', ledgerQuery, last);
  assert.equal(stale.atlasContinuityLedgerSurface.state, 'unavailable');
  assert.equal(stale.atlasContinuityLedgerSurface.causalAssociationChoices, undefined);
  const badRange = structuredClone(reads[0].request);
  badRange.causalAssociationChoices.scope.startOffset = 1; // Inside the opening non-BMP character.
  const refusedRange = await host.invoke('ui:workspace-query-bridge', ledgerQuery, badRange);
  assert.equal(refusedRange.atlasContinuityLedgerSurface.state, 'unavailable');
  assert.equal(refusedRange.atlasContinuityLedgerSurface.causalAssociationChoices, undefined);
  assert.equal(entry.actions.record.disabled, false);
  await entry.actions.record.send('click');
  assert.equal(entry.dirty, false, entry.notice.textContent);
  assert.match(entry.notice.textContent, /Авторская связь сохранена/);
  assert.equal(entry.source, null);
  return { wire, associationId: entry.selectedId };
}

test('MAC15 saves an authored causal link and selects its current quote in Why', async t => {
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t);
  const timeModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const whyModel = await import('../../src/renderer/atlasWseThreadsExplanationPresentationModel.mjs');
  const a = await create('Causal own book', { pagedChoices: true });
  const global = (await a.query()).atlasContinuityLedgerSurface.wseRevisionTimeObject.views.storyClock;
  assert.equal(global.totalCount, 34);
  assert.equal(global.rows.length, 32);
  assert.equal(global.rows.some(row => ['warning', 'closing'].includes(row.propositionId)), false);
  ok(await a.author('atlas.association.record', await a.recordAssociation('legacy-a', false)));
  const memory = (await a.query()).atlasContinuityLedgerSurface.authorDecisionMemory;
  const decision = memory.rows.find(row => row.factId === 'early-anna-00');
  assert.equal(decision.decisionEligible, true);
  const { projectRevisionId, snapshotId, generation, memoryDigest } = memory.context;
  ok(await a.author('atlas.authorDecision.record', { ledgerKind: 'knowledge', factId: decision.factId, candidateId: decision.candidateId,
    projectRevisionId, snapshotId, generation, memoryDigest, disposition: 'DEFER', reason: 'Existing independent author decision' }));
  const sceneBytes = [a.source, a.target].map(scene => fs.readFileSync(scene.file));
  const readAtlas = () => JSON.parse(fs.readFileSync(a.manifest, 'utf8')).atlas;
  const before = readAtlas();
  const currentClock = (await a.query()).atlasContinuityLedgerSurface.wseRevisionTimeObject.views.storyClock;
  const { wire: result, associationId } = await recordCausalFromAssociationForm(host, a.source, hashCanonicalValue, currentClock.projectionDigest);
  const projection = await a.query();
  const ui = ledgerRenderer(projection, a.source, { ...timeModel, ...whyModel, hashCanonicalValue });
  await ui.start(a.source)(projection);
  ui.click(ui.find('[data-atlas-wse-thread-view="whyWhyNot"]'));
  const state = () => walk(ui.why()).find(node => node.dataset.wseThreadStatus)?.dataset.wseThreadStatus;
  assert.equal(state(), 'EXPLICIT', JSON.stringify({
    expectation: 'registered causal input must reach the real Why DOM as an explicit relation',
    error: result.error || result.value?.result?.error, authority: result.value?.commandAuthority,
    projection: projection.atlasContinuityLedgerSurface.wseThreadsExplanation.availability,
  }));
  const receipt = ok(result).value.receipt;
  assert.equal(receipt.status, 'APPLIED');
  const saved = () => readAtlas().authoredAssociations[associationId];
  const stored = saved();
  assert.equal(stored.revisions.at(-1).causal.target.propositionId, 'closing');
  assert.equal(receipt.storageWritten, true);
  assert.deepEqual(readAtlas(), { ...before, authoredAssociations: { ...before.authoredAssociations, [associationId]: stored } });
  const { rebindAtlasContinuityFactsForProjectCopy } = await import('../../src/core/runtime.mjs');
  const copy = rebindAtlasContinuityFactsForProjectCopy(readAtlas(), a.projectId, 'synthetic-archive-copy');
  assert.deepEqual(copy.authoredAssociations[associationId], { ...stored, projectId: 'synthetic-archive-copy' });
  assert.equal(copy.authoredAssociations[associationId].revisions.at(-1).causal.originProjectId, a.projectId);
  const jump = () => ui.why() && walk(ui.why()).find(node => node.dataset.atlasCausalEvidence && !node.parentElement.hidden);
  assert.equal(jump().dataset.atlasContinuityEvidenceQuote, 'Anna reads');
  assert.equal(jump().dataset.atlasContinuityEvidenceQuoteHash, hashCanonicalValue('Anna reads'));
  assert.equal(jump().dataset.atlasContinuityEvidenceSceneHash, hashCanonicalValue(a.source.text));
  ui.useLiveLedger(() => a.query());
  await ui.click(jump());
  assert.deepEqual(ui.authoring(), { text: a.source.text, selection: [3, 13], navigation: ['atlas-continuity-ledger'], dirty: false });
  const liveButton = jump();
  ui.setEditorMounted(false);
  await ui.click(liveButton);
  ui.setEditorMounted(true);
  ui.previewText(a.source.text + '!');
  await ui.click(liveButton);
  ui.previewText(a.source.text);
  assert.equal(ui.authoring().navigation.length, 1, 'a detached editor or different full scene hash cannot focus');
  const pendingClick = (() => {
    let finish;
    ui.useLiveLedger(() => new Promise(resolve => { finish = resolve; }));
    const done = ui.click(liveButton);
    return async () => { finish(projection); await done; };
  })();
  ui.edit(a.source.text + ' Draft.');
  assert.equal(jump(), undefined, 'dirty presentation invalidates the previously mounted action synchronously');
  await pendingClick();
  await ui.start(a.source)(projection);
  assert.equal(state(), 'UNKNOWN', 'a response while dirty cannot publish an exact quote');
  assert.deepEqual(ui.authoring(), { text: a.source.text + ' Draft.', selection: [3, 13], navigation: ['atlas-continuity-ledger'], dirty: true });
  assert.deepEqual(readAtlas().authoredDecisionMemory, before.authoredDecisionMemory);
  assert.deepEqual([a.source, a.target].map(scene => fs.readFileSync(scene.file)), sceneBytes);
  ui.acknowledge(1);
  assert.equal(ui.authoring().dirty, true);
  ui.previewText(a.source.text);
  await ui.start(a.source, ack => ack({ ack: { kind: 'SAVED', savedGeneration: 2 } }))(projection);
  assert.equal(state(), 'EXPLICIT');
  await a.save(a.source);
  ok(await command('cmd.project.lifecycle.open', { projectId: a.projectId }));
  const settledA = await a.query();
  await ui.start(a.source)(settledA);
  assert.equal(state(), 'EXPLICIT', 'ordinary Save and reopen retain the same source basis');
  assert.deepEqual([a.source, a.target].map(scene => fs.readFileSync(scene.file)), sceneBytes);

  const heldA = ui.start(a.source);
  const b = await create('Identical manuscript without a causal edge');
  ok(await b.author('atlas.association.record', { ...await b.recordAssociation('legacy-b', false), associationKind: 'CAUSES' }));
  const fromB = await b.query();
  assert.equal(b.source.text, a.source.text);
  ui.adopt('window.electronAPI.onEditorSetText(', b.source);
  await ui.start(b.source)(fromB);
  assert.equal(state(), 'UNKNOWN', 'a free association label cannot publish a causal edge');
  assert.equal(jump(), undefined);
  const bBefore = ui.authoring();
  await heldA(settledA);
  assert.equal(state(), 'UNKNOWN', 'late A cannot overwrite actual B');
  assert.deepEqual(fromB.atlasContinuityLedgerSurface.wseThreadsExplanation.views.setupPayoffBoard.rows.map(row => row.label),
    settledA.atlasContinuityLedgerSurface.wseThreadsExplanation.views.setupPayoffBoard.rows.map(row => row.label));
  await ui.start(b.source)(settledA);
  assert.equal(jump(), undefined, 'same-text foreign evidence cannot place an action');
  assert.deepEqual(ui.authoring(), bBefore);

  ui.adopt('window.electronAPI.onEditorSetText(', a.source);
  const a1 = ui.start(a.source);
  ui.adopt('window.electronAPI.onEditorSetText(', b.source);
  const heldB = ui.start(b.source);
  ok(await command('cmd.project.lifecycle.open', { projectId: a.projectId }));
  ui.adopt('window.electronAPI.onEditorSetText(', a.source);
  const afterReopen = await a.query();
  await ui.start(a.source)(afterReopen);
  assert.equal(state(), 'EXPLICIT', 'switching away and reopening replays the typed journal');
  await a1(settledA);
  await heldB(fromB);
  assert.equal(state(), 'EXPLICIT', 'A1 → B → A2 ignores both superseded generations');
  assert.equal(jump().dataset.atlasContinuityEvidenceQuote, 'Anna reads');
  const staleButton = jump(), beforeStaleClick = ui.authoring();
  const changed = ok(composeDocumentContentFromBase({ baseContent: fs.readFileSync(a.target.file, 'utf8'),
    nextVisibleText: a.target.text + ' Changed.' }));
  fs.writeFileSync(a.target.file, changed.content);
  ui.useLiveLedger(() => a.query());
  await ui.click(staleButton);
  assert.deepEqual(ui.authoring(), beforeStaleClick, 'stale target evidence cannot change focus or the selection');
  await ui.start(a.source)(await a.query());
  assert.equal(state(), 'UNKNOWN');
  assert.equal(jump(), undefined);
  const currentManifestRevision = 'sha256:' + createHash('sha256').update(fs.readFileSync(a.manifest)).digest('hex');
  const retracted = ok(await a.author('atlas.association.record', { operation: 'retract', associationId,
    expectedManifestRevision: currentManifestRevision, expectedAssociationHash: hashCanonicalValue(stored) }));
  assert.equal(retracted.value.receipt.status, 'APPLIED');
  const history = saved().revisions;
  assert.equal(history.length, 2);
  assert.deepEqual(history[0], stored.revisions[0]);
  assert.deepEqual(history[1].causal, history[0].causal, 'withdrawal preserves typed evidence and the earlier journal');
  assert.equal(history[1].status, 'retracted');
  assert.deepEqual(readAtlas().authoredDecisionMemory, before.authoredDecisionMemory);
  assert.equal(fs.readFileSync(a.source.file).equals(sceneBytes[0]), true);
});

test('Atlas causal fragment uses the admitted target before the Ledger row limit', async t => {
  const { host, create, ok, hashCanonicalValue } = await causalBook(t, true);
  const book = await create('Causal fragment repeated evidence');
  const text = '🧭 Мира входит. Мира входит.';
  await book.save(book.target, text);
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  for (const [factId, entityId, startOffset, endOffset] of [
    ['target-a', 'ben', 3, 14], ['target-b', 'ben', 16, 27], ['within-source', 'anna', 3, 14],
  ]) {
    const quote = text.slice(startOffset, endOffset);
    ok(await book.author('atlas.continuityFact.record', {
      factId, ledgerKind: 'knowledge', subjectEntityId: entityId, sceneId: book.target.sceneId,
      factLabel: factId, factValue: factId,
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: factId + '-anchor', projectId: book.projectId,
        sceneId: book.target.sceneId, entityId, startOffset, endOffset, quote,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(text) },
      timeKnowledge: { schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState: 'KNOWN', modality: 'ASSERTED',
        storyTime: { certainty: 'EXACT', ordinal: 3 }, knowledgeTime: { certainty: 'EXACT', ordinal: 4 } },
    }));
  }
  await book.openScene(book.source);
  const record = async (associationId, targetPropositionId, relation, expectedAssociationHash = '') => {
    const clock = (await book.query()).atlasContinuityLedgerSurface.wseRevisionTimeObject.views.storyClock;
    return book.author('atlas.association.record', {
      operation: 'record', associationId, associationKind: associationId, direction: 'DIRECTED',
      sourceEntityId: 'anna', targetEntityId: 'ben', scopeKind: 'FRAGMENT', expectedAssociationHash,
      expectedManifestRevision: revision(book.manifest), expectedSceneRevision: revision(book.source.file),
      source: { sceneId: book.source.sceneId, startOffset: 3, endOffset: 13, sceneTextHash: hashCanonicalValue(book.source.text) },
      causalIntentV1: { schemaVersion: 'atlas.authoredCausalIntent.v1', relation, sourcePropositionId: 'warning',
        targetPropositionId, expectedTimeKnowledgeDigest: clock.projectionDigest },
    });
  };
  ok(await record('edge-a', 'target-a', 'CAUSES'));
  ok(await record('edge-b', 'target-b', 'CAUSES'));
  await book.openScene(book.target);
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const read = (overrides = {}, senderFrame = frame) => host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:workspace-query-bridge', ledgerQuery, {
      projectId: book.projectId, selectedSceneId: book.target.sceneId, explicitOpen: true, rowLimit: 1, ...overrides,
    }));
  const fragment = (startOffset, endOffset, scene = { ...book.target, text }) => ({
    manifestRevision: revision(book.manifest), sceneId: scene.sceneId, sceneRevision: revision(scene.file),
    sceneTextHash: hashCanonicalValue(scene.text), startOffset, endOffset,
    quoteHash: hashCanonicalValue(scene.text.slice(startOffset, endOffset)),
  });
  const scoped = async (start, end) => (await read({ causalFragment: fragment(start, end) })).atlasContinuityLedgerSurface.selectedCausality;
  const b = await scoped(16, 27);
  assert.equal(b?.scope, 'FRAGMENT', 'the registered Ledger must expose scoped causal evidence');
  assert.deepEqual([b.totalCount, b.visibleCount, b.omittedCount], [1, 1, 0]);
  assert.deepEqual(b.rows.map(row => [row.edgeId, row.selectedEvidenceSide, row.locateEvidence.startOffset, row.locateEvidence.endOffset]),
    [['edge-b', 'TARGET', 16, 27]]);
  assert.deepEqual(b.views.dependencyDag.rows.map(row => [row.id, row.sourcePropositionId, row.targetPropositionId]),
    [['edge-b', 'warning', 'target-b']]);
  assert.deepEqual(b.views.whyWhyNot.rows.map(row => [row.id, row.sourceQuote.quote, row.sourceQuote.targetLabel]),
    [['why:edge-b', 'Anna reads', 'target-b']]);
  assert.deepEqual([b.rows[0].locateEvidence.factId, b.rows[0].locateEvidence.anchorId, b.rows[0].locateEvidence.quote],
    ['target-b', 'target-b-anchor', text.slice(16, 27)]);
  assert.deepEqual((await scoped(3, 27)).rows.map(row => row.edgeId), ['edge-a']);
  const partial = await scoped(17, 27);
  assert.deepEqual([partial.state, partial.rows, partial.totalCount], ['unknown', [], 0]);

  const before = [book.snapshot(), fs.readFileSync(book.target.file)];
  const selected = fragment(16, 27);
  const refuse = async (overrides, senderFrame) => {
    const reply = (await read({ causalFragment: selected, ...overrides }, senderFrame)).atlasContinuityLedgerSurface.selectedCausality;
    assert.deepEqual([reply.scope, reply.state, reply.rows, reply.totalCount], ['FRAGMENT', 'unavailable', [], null]);
  };
  for (const overrides of [
    { causalFragment: null }, { causalFragment: fragment(1, 14) }, { causalFragment: fragment(16, text.length + 1) },
    { causalFragment: { ...selected, extra: true } }, { causalFragment: { ...selected, quoteHash: '0'.repeat(64) } },
    { causalFragment: { ...selected, sceneRevision: 'sha256:' + '0'.repeat(64) } },
    { selectedSceneId: book.source.sceneId }, { projectId: 'foreign-project' }, { explicitOpen: false },
    { timeFragment: selected }, { knowledgeFragment: selected }, { promiseFragment: selected },
    { storyEventFragment: selected }, { knowledgeScope: 'BOOK' }, { knowledgeLocateOutcome: {} },
  ]) await refuse(overrides);
  await refuse({}, { ...frame });
  const missingSource = book.source.file + '.temporarily-unavailable';
  fs.renameSync(book.source.file, missingSource);
  try { await refuse({}); }
  finally { fs.renameSync(missingSource, book.source.file); }
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  const { deriveAtlasContinuityLedgerSurface: derive } = await import('../../src/derived/atlas/deriveAtlasContinuityLedgerSurface.mjs');
  const { captureAtlasCausalAssociationBasis, buildAtlasAuthoredCausalContext } = await import('../../src/core/atlas-authored-associations-v1.mjs');
  const { buildAuthoredTimeKnowledgeInput } = await import('../../src/core/atlas-authored-time-knowledge-v1.mjs');
  const { isGraphemeBoundaryAligned: grapheme } = await import('../../src/core/runtime.mjs');
  const { coreState } = await host.main.causalTestBindings().readWhole();
  const project = coreState.data.projects[book.projectId];
  const deriveFragment = (selection, state = coreState) => derive({ coreState: state,
    params: { projectId: book.projectId, selectedSceneId: selection.sceneId, rowLimit: 1, causalFragment: selection },
  }).value.selectedCausality;
  const authoredTime = buildAuthoredTimeKnowledgeInput(project, book.projectId, grapheme);
  const makeRecord = (edgeId, sourceFact, targetFact) => {
    const source = sourceFact.evidenceAnchor;
    const sceneRevision = project.scenes[source.sceneId].sceneRevision, manifestRevision = project.manifestRevision;
    const selection = { sceneId: source.sceneId, startOffset: source.startOffset, endOffset: source.endOffset, sceneTextHash: source.sceneTextHash };
    const causal = captureAtlasCausalAssociationBasis(project, { projectId: book.projectId, associationId: edgeId, source: selection,
      sourceEntityId: sourceFact.subjectEntityId, targetEntityId: targetFact.subjectEntityId, expectedSceneRevision: sceneRevision,
      causalIntentV1: { relation: 'CAUSES', sourcePropositionId: sourceFact.id, targetPropositionId: targetFact.id,
        expectedTimeKnowledgeDigest: authoredTime.input.timeKnowledgeProjection.projectionDigest },
    }, grapheme);
    return { schemaVersion: 'atlas.authoredAssociation.v1', id: edgeId, projectId: book.projectId, source: 'author',
      revisions: [{ revision: 1, commandSeq: 1, status: 'active', associationKind: edgeId, direction: 'DIRECTED',
        scopeKind: 'FRAGMENT', sourceEntityId: sourceFact.subjectEntityId, targetEntityId: targetFact.subjectEntityId,
        source: { schemaVersion: 'atlas.authoredAssociationSource.v1', anchorId: edgeId + '-anchor', ...selection,
          quote: source.quote, quoteHash: source.quoteHash, sceneRevision, manifestRevision }, causal }] };
  };
  const withRecords = records => {
    const clone = structuredClone(coreState);
    clone.data.projects[book.projectId].atlas.authoredAssociations = structuredClone(records);
    return clone;
  };
  const facts = authoredTime.factsById;
  const within = makeRecord('edge-within', facts.get('within-source'), facts.get('target-b'));
  const withinOnly = withRecords({ 'edge-within': within });
  for (const [start, end, side, expected] of [[3, 27, 'SOURCE', 3], [3, 26, 'SOURCE', 3], [4, 27, 'TARGET', 16]]) {
    const value = deriveFragment(fragment(start, end), withinOnly);
    assert.deepEqual([value.totalCount, ...value.rows.map(row => [row.edgeId, row.selectedEvidenceSide, row.locateEvidence.startOffset])],
      [1, ['edge-within', side, expected]]);
  }
  assert.equal(deriveFragment(fragment(4, 26), withinOnly).totalCount, 0);
  const reverse = makeRecord('edge-reverse', facts.get('target-b'), facts.get('warning'));
  const outside = makeRecord('edge-outside', facts.get('target-a'), facts.get('within-source'));
  const reverseOutside = makeRecord('edge-outside-reverse', facts.get('within-source'), facts.get('target-a'));
  const edges = project.atlas.authoredAssociations;
  const cyclic = { ...edges, 'edge-outside': outside, 'edge-outside-reverse': reverseOutside };
  assert.throws(() => buildAtlasAuthoredCausalContext(project, authoredTime, cyclic), { code: 'E_ATLAS_THREADS_CAUSALITY_CYCLE' });
  const rejected = deriveFragment(selected, withRecords(cyclic));
  assert.deepEqual([rejected.state, rejected.reason, rejected.rows], ['unavailable', 'UNKNOWN_CAUSAL_PROJECTION', []]);
  const sourceOnly = deriveFragment(fragment(16, 27), withRecords({ 'edge-reverse': reverse }));
  assert.deepEqual(sourceOnly.rows.map(row => [row.edgeId, row.selectedEvidenceSide]), [['edge-reverse', 'SOURCE']]);
  for (const [name, value] of [['cellId', 'wrong-cell'], ['factSourceHash', '0'.repeat(64)], ['sceneRevision', 'sha256:' + '0'.repeat(64)]]) {
    const altered = structuredClone(edges);
    altered['edge-b'].revisions.at(-1).causal.source[name] = value;
    if (name === 'sceneRevision') altered['edge-b'].revisions.at(-1).source.sceneRevision = value;
    assert.deepEqual(deriveFragment(selected, withRecords(altered)).rows, [], name);
  }

  const timeModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const whyModel = await import('../../src/renderer/atlasWseThreadsExplanationPresentationModel.mjs');
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, { ...book.target, text }, {
    ...timeModel, ...whyModel, hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    composeDocumentContent: () => host.editor.content,
    parseDocumentContent: require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload,
  });
  let hold;
  const reads = [];
  ui.useQuery(async (id, payload) => {
    if (id !== ledgerQuery) return host.invoke('ui:workspace-query-bridge', id, structuredClone(payload));
    const reply = await read({ ...structuredClone(payload), ...(payload.causalFragment ? { rowLimit: 1 } : {}) });
    if (payload.causalFragment) {
      reads.push(structuredClone(payload.causalFragment));
      if (hold) { const barrier = hold; hold = null; barrier.arrived(); await barrier.wait; }
    }
    return reply;
  });
  const tab = id => ui.click(ui.find('[data-atlas-wse-thread-view="' + id + '"]'));
  const select = () => ui.find('[data-atlas-causal-fragment-read]').send('click');
  const jump = () => ui.find('[data-atlas-fragment-causal-edge]');
  const visible = () => jump()?.isConnected && !jump().parentElement.hidden ? jump().dataset.atlasFragmentCausalEdge : null;
  const delayed = async (start, during) => {
    let release, arrived;
    const observed = new Promise(resolve => { arrived = resolve; });
    hold = { arrived, wait: new Promise(resolve => { release = resolve; }) };
    const pending = start();
    await Promise.race([observed, pending.then(() => assert.fail('scoped request never reached barrier'))]);
    try { await during(); }
    finally { release(); }
    return pending;
  };
  await ui.refreshLive();
  await tab('whyWhyNot');
  ui.range(15, 27);
  await select();
  assert.equal(visible(), 'edge-b');
  assert.match(jump().parentElement.children[1].textContent, /CAUSES.*TARGET/);
  const status = () => ui.find('[data-atlas-fragment-causal-status]');
  for (const view of ['whyWhyNot', 'dependencyDag']) {
    await tab(view);
    assert.equal(visible(), 'edge-b');
    assert.match(status().textContent, /1 of 1 authored causal links/);
    const staleButton = jump(), staleStatus = status(), unchanged = ui.authoring();
    const content = host.editor.content;
    await delayed(() => ui.click(staleButton), async () => {
      assert.equal(ui.receiveTreeContextPublication({
        treePublication: true, projectId: book.projectId, documentId: book.target.sceneId, kind: 'scene',
        metaEnabled: false, expectedGeneration: 1, title: 'Target renamed in ' + view, expectedContent: content, content,
      }), true);
      assert.equal(visible(), null, 'the accepted path-only update invalidates the connected fragment row');
      assert.doesNotMatch(staleStatus.textContent, /1 of 1|authored causal links in selection/);
      const requests = reads.length;
      await ui.click(staleButton);
      assert.equal(reads.length, requests, 'the invalidated Locate cannot issue a query');
      assert.deepEqual(ui.authoring(), unchanged);
    });
    assert.equal(visible(), null);
    assert.deepEqual(ui.authoring(), unchanged);
    assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);
    await ui.refreshLive();
    assert.equal(visible(), 'edge-b', 'an ordinary refresh requalifies the same explicit scope');
    assert.match(status().textContent, /1 of 1 authored causal links/);
  }
  ui.range(3, 27);
  await select();
  assert.equal(visible(), 'edge-a');
  assert.match(status().textContent, /1 of 2 authored causal links/);
  assert.match(ui.find('[data-atlas-fragment-causal-omitted]').textContent, /1 thread rows omitted/);
  const renameContent = host.editor.content;
  assert.equal(ui.receiveTreeContextPublication({
    treePublication: true, projectId: book.projectId, documentId: book.target.sceneId, kind: 'scene',
    metaEnabled: false, expectedGeneration: 1, title: 'Target renamed once more', expectedContent: renameContent, content: renameContent,
  }), true);
  assert.equal(visible(), null);
  assert.equal(ui.find('[data-atlas-fragment-causal-omitted]'), null, 'the obsolete omitted count disappears too');
  ui.range(15, 27);
  await ui.refreshLive();
  assert.equal(visible(), 'edge-b');
  const beforeLocate = reads.length;
  await ui.click(jump());
  assert.equal(reads.length, beforeLocate + 1);
  assert.deepEqual(reads.at(-1), fragment(15, 27));
  assert.deepEqual(ui.authoring(), { text, selection: [16, 27], navigation: ['atlas-continuity-ledger'], dirty: false });
  await ui.refreshLive();
  await delayed(() => ui.click(jump()), () => ui.range(3, 14));
  assert.equal(visible(), null);
  assert.deepEqual(ui.authoring().selection, [3, 14]);
  assert.equal(ui.authoring().navigation.length, 1);
  await delayed(select, () => { ui.range(16, 27); ui.range(3, 14); });
  assert.equal(visible(), null, 'A → B → A may not publish the older A');
  await delayed(select, async () => { ui.range(16, 27); await select(); });
  assert.equal(visible(), 'edge-b');
  await delayed(() => ui.click(jump()), () => ui.refreshLive());
  assert.equal(ui.authoring().navigation.length, 1);
  ui.range(17, 27);
  await select();
  await ui.refreshLive();
  assert.equal(visible(), null, 'refresh keeps the empty fragment scope');
  assert.match(ui.find('[data-atlas-fragment-causal-status]').textContent, /No authored causal link/);
  await tab('setupPayoffBoard');
  assert.equal(ui.find('[data-atlas-causal-fragment-read]'), null);
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  ui.range(16, 27);
  await tab('whyWhyNot');
  await select();
  await delayed(() => ui.click(jump()), () => ui.edit(text + ' Unsaved.'));
  assert.equal(visible(), null);
  assert.equal(ui.authoring().text, text + ' Unsaved.');
  assert.equal(ui.authoring().navigation.length, 1);
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  await book.openScene(book.source);
  const saved = () => JSON.parse(fs.readFileSync(book.manifest, 'utf8')).atlas.authoredAssociations['edge-b'];
  const original = saved();
  ok(await record('edge-b', 'target-b', 'ENABLES', hashCanonicalValue(original)));
  assert.deepEqual(saved().revisions.slice(0, -1), original.revisions);
  await book.openScene(book.target);
  assert.equal((await scoped(16, 27)).views.whyWhyNot.rows[0].relation, 'ENABLES');
  await book.save(book.source, book.source.text + ' Changed.');
  await book.openScene(book.target);
  const staleOpposite = await scoped(16, 27);
  assert.deepEqual([staleOpposite.state, staleOpposite.rows, staleOpposite.totalCount], ['unknown', [], 0]);
});

test('MAC15 refuses changed causal sources inside the Save lease before any write', async t => {
  const { host, create, ok } = await causalBook(t, true);
  const a = await create('Causal drift before commit');
  const next = ok(composeDocumentContentFromBase({ baseContent: fs.readFileSync(a.target.file, 'utf8'),
    nextVisibleText: a.target.text + ' Changed.' }));
  const payload = await a.recordAssociation('must-not-commit');
  const exactLease = path.join(a.anchorHome, 'project-transaction.lease');
  const before = a.snapshot();
  function refused(result, code) {
    const refusal = result.error || result.value?.result?.error || result.value?.error;
    assert.equal(result.ok, false);
    assert.equal(refusal?.code, code, JSON.stringify(refusal));
    assert.equal(refusal.details?.storageWritten ?? result.storageWritten ?? result.value?.storageWritten, false);
    assert.notEqual(result.receipt?.status ?? result.value?.result?.receipt?.status, 'APPLIED');
    assert.deepEqual(a.snapshot(), before, 'causal refusal leaves all current project and recovery files byte-identical');
  }

  const { createStage10ApplicationCommandRoute } = await import('../../src/product/stage10ApplicationCommandRoute.mjs');
  const { getBootstrap, prepare } = host.main.causalTestBindings();
  let wrongCallbackReached = false;
  for (const check of [undefined, async () => {
    wrongCallbackReached = fs.existsSync(path.join(exactLease, 'owner.v3.json'));
    return null;
  }]) {
    const route = createStage10ApplicationCommandRoute({ getBootstrap, canonicalProjectTruthPort: {
      async prepare(commandId, payload) { return { ...await prepare(commandId, payload), assertSourceCurrent: check }; },
    } });
    refused(await route.dispatch('atlas.association.record', { ...payload, projectId: a.projectId }), 'E_ATLAS_ASSOCIATION_CAUSAL_SOURCE_STALE');
  }
  assert.equal(wrongCallbackReached, true, 'the real persistence guard distinguishes a wrong callback result from absence');

  const pending = path.join(a.anchorHome, 'pending-transaction.v1.json');
  const importCopy = path.join(a.anchorHome, 'import-copy-intent.v1.json');
  for (const blocked of [pending, importCopy, a.legacyAnchorHome]) {
    if (blocked === a.legacyAnchorHome) fs.mkdirSync(blocked);
    else fs.writeFileSync(blocked, 'unconsumed recovery fixture', { flag: 'wx' });
    const guardedBefore = a.snapshot();
    const failure = await a.author('atlas.association.record', payload);
    assert.deepEqual(a.snapshot(), guardedBefore, 'the recovery carrier stays byte-identical before fixture removal');
    assert.equal(fs.existsSync(blocked), true);
    if (blocked === a.legacyAnchorHome) fs.rmdirSync(blocked);
    else fs.unlinkSync(blocked);
    refused(failure, 'E_ATLAS_ASSOCIATION_CAUSAL_RECOVERY_REQUIRED');
  }

  const mkdir = fs.promises.mkdir, read = fs.promises.readFile;
  let drifted = false, leaseRead = false;
  const barrier = t.mock.method(fs.promises, 'mkdir', async (file, ...args) => {
    const result = await mkdir(file, ...args);
    if (file === exactLease && !drifted) {
      drifted = true;
      fs.writeFileSync(a.target.file, next.content);
    }
    return result;
  });
  const observer = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file === a.target.file && drifted && fs.existsSync(path.join(exactLease, 'owner.v3.json'))) leaseRead = true;
    return read(file, ...args);
  });
  const failed = await a.author('atlas.association.record', payload);
  barrier.mock.restore();
  observer.mock.restore();
  refused(failed, 'E_ATLAS_ASSOCIATION_CAUSAL_SOURCE_STALE');
  assert.ok(drifted && leaseRead, 'the physical target changed after prepare and was reread under the real Save lease');
});

test('Atlas shows and locates only a promise contained in the saved selection', async t => {
  const { host, create, ok, hashCanonicalValue } = await causalBook(t);
  const book = await create('Promises at two identical quotes');
  const text = '🧭 Мира входит. Мира входит.';
  await book.save(book.source, text);
  const sceneId = book.source.sceneId;
  for (const [factId, promiseState, startOffset, endOffset] of [
    ['promise-a', 'open', 3, 14],
    ['promise-b', 'fulfilled', 16, 27],
  ]) {
    const quote = text.slice(startOffset, endOffset);
    ok(await book.author('atlas.continuityFact.record', {
      factId, ledgerKind: 'promise', sceneId, subjectEntityId: 'anna', factLabel: factId, factValue: 'Return the key',
      promiseState, evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: factId + '-anchor',
        projectId: book.projectId, sceneId, entityId: 'anna', quote, startOffset, endOffset,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(text) },
    }));
  }
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const fragment = (startOffset, endOffset) => ({
    manifestRevision: revision(book.manifest), sceneId, sceneRevision: revision(book.source.file),
    sceneTextHash: hashCanonicalValue(text), startOffset, endOffset,
    quoteHash: hashCanonicalValue(text.slice(startOffset, endOffset)),
  });
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const read = (overrides, senderFrame = frame) => host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame },
    createEnvelope('ui:workspace-query-bridge', ledgerQuery, {
      projectId: book.projectId, selectedSceneId: sceneId, subjectEntityId: 'anna', explicitOpen: true,
      rowLimit: 1, ...overrides,
    }),
  );
  const physical = () => [book.snapshot(), fs.readFileSync(book.target.file)];
  const before = physical();
  const readPromises = async (overrides, senderFrame) => (await read(overrides, senderFrame)).atlasContinuityLedgerSurface.selectedPromises;
  const selected = await readPromises({ promiseFragment: fragment(16, 27) });
  assert.deepEqual(selected.rows.map(row => [row.factId, row.promiseState, row.evidence.startOffset, row.evidence.endOffset]),
    [['promise-b', 'fulfilled', 16, 27]]);
  assert.equal(selected.totalCount, 1, 'containment is evaluated before the row count and cap');
  assert.equal(selected.omittedCount, 0);
  assert.equal(selected.unknownCount, 0, 'old evidence in the other occurrence does not affect counts');
  assert.deepEqual(selected.fragment, fragment(16, 27));
  assert.deepEqual((await readPromises({ promiseFragment: fragment(3, 14) })).rows.map(row => row.factId), ['promise-a']);
  const partial = await readPromises({ promiseFragment: fragment(17, 27) });
  assert.deepEqual([partial.state, partial.rows, partial.totalCount, partial.omittedCount], ['unknown', [], 0, 0]);
  const sceneControl = await readPromises({});
  assert.deepEqual(sceneControl.rows.map(row => row.factId), ['promise-a']);
  assert.equal(sceneControl.fragment, undefined);
  const wholeBook = (await read({ selectedSceneId: '', subjectEntityId: '' })).atlasContinuityLedgerSurface;
  assert.ok(wholeBook.wseStateEvidence.views.livingEvidenceBible.rows.some(row => row.id === 'promise-a'));
  assert.ok(wholeBook.wseStateEvidence.views.livingEvidenceBible.rows.some(row => row.id === 'promise-b'));
  const refused = async (overrides, senderFrame) => {
    const projection = await readPromises({ promiseFragment: fragment(16, 27), ...overrides }, senderFrame);
    assert.deepEqual([projection.state, projection.rows, projection.fragment], ['unavailable', [], null]);
    assert.deepEqual(physical(), before);
  };
  const foreign = 'sha256:' + '0'.repeat(64);
  for (const overrides of [
    { projectId: 'foreign-project' }, { selectedSceneId: book.target.sceneId }, { subjectEntityId: 'not-registered' },
    { subjectEntityId: ['anna'] }, { explicitOpen: false }, { promiseFragment: null },
    { promiseFragment: fragment(1, 4) }, { promiseFragment: fragment(27, 16) },
    { promiseFragment: { ...fragment(16, 27), sceneId: book.target.sceneId } },
    { promiseFragment: { ...fragment(16, 27), manifestRevision: foreign } },
    { promiseFragment: { ...fragment(16, 27), sceneRevision: foreign } },
    { promiseFragment: { ...fragment(16, 27), sceneTextHash: '0'.repeat(64) } },
    { promiseFragment: { ...fragment(16, 27), quoteHash: '0'.repeat(64) } },
  ]) await refused(overrides);
  await refused({}, { ...frame });
  await refused({ selectedSceneId: book.target.sceneId, promiseFragment: {
    ...fragment(0, 3), sceneId: book.target.sceneId, sceneRevision: revision(book.target.file),
    sceneTextHash: hashCanonicalValue(book.target.text), quoteHash: hashCanonicalValue(book.target.text.slice(0, 3)),
  } });

  const model = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const source = { ...book.source, text };
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, source, {
    ...model, hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    composeDocumentContent: () => host.editor.content,
    parseDocumentContent: require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload,
  });
  await ui.start(source)(read);
  let hold = null;
  const seen = [];
  const liveQuery = async (id, payload) => {
    const request = structuredClone(payload);
    if (id !== ledgerQuery) return host.invoke('ui:workspace-query-bridge', id, request);
    seen.push(request.promiseFragment);
    const reply = await read(request);
    if (hold) {
      const current = hold;
      hold = null;
      current.reached();
      await current.wait;
    }
    return reply;
  };
  ui.useQuery(liveQuery);
  function holdNextReply() {
    let reached, release;
    const received = new Promise(resolve => { reached = resolve; });
    const wait = new Promise(resolve => { release = resolve; });
    hold = { reached, wait };
    return {
      release,
      waitFor(pending) {
        return Promise.race([received, pending.then(() => assert.fail('the requested scoped read never reached the reply barrier'))]);
      },
    };
  }
  const select = (...range) => ui.range(...range);
  const query = () => ui.find('[data-atlas-promise-fragment-read]').send('click');
  const jump = () => ui.find('[data-atlas-selected-promise-fragment-evidence]');
  const sceneJump = () => ui.find('[data-atlas-selected-promise-evidence]');
  const sceneControlButton = () => ui.find('[data-atlas-promise-fragment-scene]');
  const showing = id => assert.equal(jump()?.dataset.atlasSelectedPromiseFragmentEvidence, id);
  const refresh = async trigger => {
    await ui.start(source, trigger)(read);
    ui.useQuery(liveQuery);
  };

  select(3, 14);
  const oldA = holdNextReply(), readingA = query();
  await oldA.waitFor(readingA);
  select(16, 27);
  await query();
  showing('promise-b');
  oldA.release();
  await readingA;
  showing('promise-b');
  const bButton = jump();
  const readsBeforeLocate = seen.length;
  await ui.click(bButton);
  assert.equal(seen.length, readsBeforeLocate + 1, 'Locate performs a new scoped read');
  assert.deepEqual(seen.at(-1), fragment(16, 27));
  assert.deepEqual(ui.authoring(), { text, selection: [16, 27], navigation: ['atlas-continuity-ledger'], dirty: false });
  bButton.dataset.atlasContinuityEvidenceStart = '3';
  bButton.dataset.atlasContinuityEvidenceEnd = '14';
  await ui.click(bButton);
  assert.deepEqual(ui.authoring().selection, [16, 27], 'an identical quote in the DOM cannot redirect a verified Locate');
  assert.equal(ui.authoring().navigation.length, 1);
  bButton.dataset.atlasContinuityEvidenceStart = '16';
  bButton.dataset.atlasContinuityEvidenceEnd = '27';

  const lateLocate = holdNextReply(), locating = ui.click(bButton);
  await lateLocate.waitFor(locating);
  select(3, 14);
  select(16, 27);
  assert.equal(jump(), null, 'changing the range revokes the old button even after returning to the same offsets');
  lateLocate.release();
  await locating;
  assert.equal(ui.authoring().navigation.length, 1);
  assert.deepEqual(ui.authoring().selection, [16, 27]);

  select(3, 14);
  const aba = holdNextReply(), readingA1 = query();
  await aba.waitFor(readingA1);
  select(16, 27);
  select(3, 14);
  aba.release();
  await readingA1;
  assert.equal(jump(), null, 'A1 cannot revive itself after A→B→A');
  await query();
  showing('promise-a');
  select(17, 27);
  await query();
  assert.equal(jump(), null, 'the partial fragment never falls back to Scene promises');
  const beforeRefresh = ui.authoring();
  await refresh();
  assert.equal(sceneJump()?.dataset.atlasSelectedPromiseEvidence, undefined,
    'ordinary refresh cannot put a Scene fact in the explicit empty Fragment view');
  assert.equal(jump(), null);
  assert.deepEqual(ui.authoring(), beforeRefresh);
  assert.deepEqual(physical(), before);
  assert.equal(sceneControlButton().hidden, false, 'the Scene transition is still available in Fragment');
  await sceneControlButton().send('click');
  assert.equal(sceneJump().dataset.atlasSelectedPromiseEvidence, 'promise-a');

  select(16, 27);
  const lateRead = holdNextReply(), readingDuringRefresh = query();
  await lateRead.waitFor(readingDuringRefresh);
  const beforeLateRead = ui.authoring();
  await refresh();
  lateRead.release();
  await readingDuringRefresh;
  assert.deepEqual([jump(), sceneJump()], [null, null], 'a pending Fragment read cannot publish through refresh');
  assert.deepEqual(ui.authoring(), beforeLateRead);
  await query();
  showing('promise-b');
  const lateRefreshLocate = holdNextReply(), locatingDuringRefresh = ui.click(jump());
  await lateRefreshLocate.waitFor(locatingDuringRefresh);
  await refresh();
  lateRefreshLocate.release();
  await locatingDuringRefresh;
  assert.deepEqual([jump(), sceneJump()], [null, null], 'refresh revokes both the row and its pending Locate');
  assert.deepEqual(ui.authoring(), beforeLateRead);
  await query();
  showing('promise-b');
  await ui.click(jump());
  assert.deepEqual(seen.at(-1), fragment(16, 27));
  assert.deepEqual(ui.authoring().selection, [16, 27]);
  assert.equal(ui.authoring().navigation.length, beforeLateRead.navigation.length + 1);

  ui.subject('another-subject');
  ui.subject('anna');
  await refresh();
  assert.equal(sceneJump().dataset.atlasSelectedPromiseEvidence, 'promise-a', 'a real subject switch clears the old Fragment scope');
  select(16, text.length + 1);
  const readsBeforeInvalid = seen.length;
  await query();
  assert.equal(seen.length, readsBeforeInvalid, 'a selection beyond the saved scene is rejected locally');
  assert.equal(ui.find('[data-atlas-selected-promise-evidence]'), null, 'an invalid explicit selection clears Scene rows');

  select(16, 27);
  const beforeEdit = holdNextReply(), readingBeforeEdit = query();
  await beforeEdit.waitFor(readingBeforeEdit);
  const rendererGeneration = ui.edit(text + ' Unsaved.');
  const dirty = ui.authoring();
  beforeEdit.release();
  await readingBeforeEdit;
  assert.equal(jump(), null);
  assert.deepEqual(ui.authoring(), dirty);
  const generation = host.editor.generation + 1;
  host.editor = { ...host.editor, generation };
  ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  await refused({});
  assert.deepEqual(physical(), before, 'all Locate and query paths preserve manuscript, sibling and authored state');
  const savedSelection = fragment(16, 27);
  await book.save(book.source, text + ' Saved.');
  const afterSave = physical();
  const stale = await readPromises({ promiseFragment: savedSelection });
  assert.deepEqual([stale.state, stale.rows], ['unavailable', []], 'a saved edit invalidates the old range even when its quote survives');
  assert.deepEqual(physical(), afterSave);
  ui.previewText(text + ' Saved.');
  await refresh(acknowledge => acknowledge({ state: false, ack: { kind: 'SAVED', savedGeneration: rendererGeneration } }));
  assert.equal(sceneControlButton().hidden, false, 'the SAVED refresh retains the explicit Fragment choice');
  assert.deepEqual([jump(), sceneJump()], [null, null]);
  assert.deepEqual(ui.authoring(), { ...dirty, text: text + ' Saved.', dirty: false });
  assert.deepEqual(physical(), afterSave);
});

test('Atlas Ask counts complete saved scene knowledge and locates only a current answer', async t => {
  const { host, create, command, ok, hashCanonicalValue } = await causalBook(t);
  const book = await create('Saved scene Knowledge Ask');
  const text = 'е\u0308';
  const sceneId = book.target.sceneId;
  const frame = host.window.webContents.mainFrame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const invoke = (payload, senderFrame = frame) => host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:workspace-query-bridge', ledgerQuery, payload));
  const read = async (overrides = {}, senderFrame = frame) => (await invoke({
    projectId: book.projectId, selectedSceneId: sceneId, subjectEntityId: 'anna',
    explicitOpen: true, knowledgeAsk: 'SCENE_AUTHOR_KNOWLEDGE', rowLimit: 1, ...overrides,
  }, senderFrame)).atlasContinuityLedgerSurface?.knowledgeAsk;
  const record = async ({ id, scene, savedText, start, end, subject = 'anna', timed, claim = id }) => {
    const quote = savedText.slice(start, end);
    ok(await book.author('atlas.continuityFact.record', { factId: id, ledgerKind: 'knowledge', subjectEntityId: subject,
      sceneId: scene, factLabel: claim, factValue: claim,
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: id + '-anchor', projectId: book.projectId,
        sceneId: scene, entityId: subject, startOffset: start, endOffset: end, quote,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(savedText) },
      ...(timed ? { timeKnowledge: { schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState: 'KNOWN', modality: 'ASSERTED',
        storyTime: { certainty: 'EXACT', ordinal: 3 }, knowledgeTime: { certainty: 'EXACT', ordinal: 4 } } } : {}),
    }));
  };
  const physical = () => [book.snapshot(), fs.readFileSync(book.target.file)];
  ok(await book.author('atlas.association.record', await book.recordAssociation('ask-causal-neighbor')));
  const causalNeighbor = await read({ selectedSceneId: book.source.sceneId });
  assert.deepEqual(causalNeighbor?.rows.map(row => row.id), ['warning']);

  const revisionModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const stateModel = await import('../../src/renderer/atlasWseStateEvidencePresentationModel.mjs');
  const { parseObservablePayload: parseDocumentContent } = require('../../src/core/document-content-envelope-v1.cjs');
  const mounted = (documentId, visible, canonical) => {
    assert.equal(parseDocumentContent(host.editor.content).text, canonical);
    const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } },
      { projectId: book.projectId, sceneId: documentId, text: visible }, {
        ...revisionModel, ...stateModel, hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
        sceneKnowledgeAsk: { generation: host.editor.generation }, composeDocumentContent: () => host.editor.content, parseDocumentContent,
      });
    const ask = () => {
      const button = ui.find('[data-atlas-scene-knowledge-ask]');
      assert.ok(button && !button.disabled);
      return button.send('click');
    };
    const locate = (id = '') => ui.find(id ? `[data-atlas-scene-knowledge-ask-fact="${id}"]` : '[data-atlas-scene-knowledge-ask-fact]');
    return { ui, ask, locate };
  };
  const { readVerifiedProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');
  const verifiedSave = async file => {
    const saved = await readVerifiedProjectTransaction({ scenePath: file, manifestPath: book.manifest });
    assert.equal(saved.revision, host.editor.generation);
    assert.equal(saved.sceneDigest, createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    assert.equal(saved.manifestDigest, createHash('sha256').update(fs.readFileSync(book.manifest)).digest('hex'));
    return saved;
  };
  await book.save(book.target, text + '\n');
  const firstSave = await verifiedSave(book.target.file);
  const firstManifest = fs.readFileSync(book.manifest);
  const firstAnswer = await read();
  assert.deepEqual([firstAnswer.state, firstAnswer.totalMatched, firstAnswer.rows], ['ready', 0, []]);
  await record({ id: 'without-time', scene: sceneId, savedText: text, start: 0, end: 2, claim: 'Untimed claim' });
  const before = physical();
  const answer = await read();
  assert.ok(answer, 'registered saved-scene Ask is missing');
  assert.deepEqual([answer.state, answer.totalMatched, answer.returned, answer.truncated], ['ready', 1, 1, false]);
  assert.deepEqual(answer.rows.map(row => [
    row.id, row.claim, row.epistemicState, row.modality, row.evidence.anchorId,
    row.evidence.startOffset, row.evidence.endOffset, row.evidence.quote,
  ]), [['without-time', 'Untimed claim', undefined, undefined, 'without-time-anchor', 0, 2, 'е\u0308']]);
  const untimed = mounted(sceneId, text + '\n', text);
  untimed.ui.useLiveLedger(payload => invoke(structuredClone(payload)));
  await untimed.ask();
  await untimed.ui.click(untimed.locate('without-time'));
  assert.deepEqual(untimed.ui.authoring().selection, [0, 2]);
  assert.deepEqual(untimed.ui.authoring().navigation, ['atlas-continuity-ledger']);
  assert.deepEqual(physical(), before);

  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
  const verifyManifestContinuation = request => authority.verifyManifestContinuation({ ...request, projectId: book.projectId });
  const readCommit = () => readVerifiedProjectTransaction({ scenePath: book.target.file, manifestPath: book.manifest,
    verifyManifestContinuation });
  const currentManifest = fs.readFileSync(book.manifest);
  const currentDigest = createHash('sha256').update(currentManifest).digest('hex');
  assert.notEqual(currentDigest, firstSave.manifestDigest, 'the registered author write continued the save manifest');
  assert.equal(answer.manifestRevision, 'sha256:' + currentDigest);
  assert.equal((await readCommit()).transactionId, firstSave.transactionId);
  const unboundManifest = Buffer.concat([currentManifest, Buffer.from(' \n')]);
  assert.deepEqual(JSON.parse(unboundManifest), JSON.parse(currentManifest));
  try {
    fs.writeFileSync(book.manifest, unboundManifest);
    await assert.rejects(readCommit, { code: 'E_PROJECT_TRANSACTION_COMMIT_READBACK' });
    const unbound = physical();
    assert.deepEqual(unbound[1], before[1], 'the scene bytes and saved range did not change');
    const refusal = await read();
    assert.deepEqual([refusal.state, refusal.totalMatched, refusal.rows],
      ['unavailable', null, []], 'Ask requires a saved WP201/manifest pair');
    untimed.ui.range(1, 1);
    await untimed.ui.click(untimed.locate('without-time'));
    assert.deepEqual(untimed.ui.authoring().selection, [1, 1]);
    assert.deepEqual(untimed.ui.authoring().navigation, ['atlas-continuity-ledger']);
    assert.equal(untimed.locate(), null);
    assert.deepEqual(physical(), unbound);
  } finally { fs.writeFileSync(book.manifest, currentManifest); }
  assert.deepEqual(physical(), before);
  assert.equal((await readCommit()).transactionId, firstSave.transactionId);
  assert.deepEqual(await read(), answer, 'the original saved pair still answers');

  await t.test('refuses a valid older Save pair when active Stage10 has newer author facts', async () => {
    assert.equal(createHash('sha256').update(firstManifest).digest('hex'), firstSave.manifestDigest);
    try {
      fs.writeFileSync(book.manifest, firstManifest);
      const old = physical();
      assert.deepEqual(old[1], before[1]);
      assert.equal((await readCommit()).transactionId, firstSave.transactionId);
      const refusal = await read();
      assert.deepEqual([refusal.state, refusal.totalMatched, refusal.rows],
        ['unavailable', null, []], 'a valid older Save cannot suppress current Stage10 author facts');
      assert.deepEqual(physical(), old);
    } finally { fs.writeFileSync(book.manifest, currentManifest); }
    assert.deepEqual(await read(), answer);
    assert.deepEqual(physical(), before);
  });

  const tree = ok(await host.invoke('ui:workspace-query-bridge', WORKSPACE_QUERY_IDS.PROJECT_TREE, {
    projectId: book.projectId, tab: 'roman',
  }));
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
  const { nodeId: timedId } = ok(ok(await command('cmd.project.tree.createNode', {
    projectId: book.projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Timed saved knowledge',
  })).value);
  const timedFile = (await host.main.resolveProjectTreeNodeIdentity(timedId, book.projectId)).nodePath;
  const timedText = '🧭 Мира входит. Мира входит.';
  await book.save({ sceneId: timedId }, timedText + '\n');
  await verifiedSave(timedFile);
  const atTimed = (overrides, senderFrame) => read({ selectedSceneId: timedId, ...overrides }, senderFrame);
  const count = value => [value.state, value.totalMatched, value.returned, value.truncated, value.rows.map(row => row.id)];
  assert.deepEqual(count(await atTimed()), ['ready', 0, 0, false, []]);
  await record({ id: 'a-ben', scene: timedId, savedText: timedText, start: 3, end: 14, subject: 'ben', timed: true });
  await record({ id: 'b', scene: timedId, savedText: timedText, start: 16, end: 27, timed: true });
  const one = await atTimed();
  assert.deepEqual(count(one), ['ready', 1, 1, false, ['b']]);
  assert.deepEqual(one.rows.map(row => [row.entryId, row.modality, row.evidence.startOffset, row.evidence.endOffset]),
    [['computed:time:b', 'ASSERTED', 16, 27]]);
  await record({ id: 'a', scene: timedId, savedText: timedText, start: 3, end: 14, timed: true });
  const two = await atTimed();
  assert.deepEqual(count(two), ['ready', 2, 1, true, ['a']]);
  assert.deepEqual(two.rows.map(row => [row.entryId, row.evidence.startOffset, row.evidence.endOffset]), [['computed:time:a', 3, 14]]);
  assert.deepEqual(count(await atTimed({ rowLimit: 2 })), ['ready', 2, 2, false, ['a', 'b']]);
  const unavailable = value => assert.deepEqual(count(value), ['unavailable', null, 0, null, []]);
  for (const invalid of [{ projectId: 'foreign-project' }, { selectedSceneId: book.target.sceneId }, { subjectEntityId: 'not-an-entity' },
    { knowledgeAsk: 'FREE_TEXT' }, { knowledgeFragment: {} }, { rowLimit: '1' }]) unavailable(await atTimed(invalid));
  unavailable(await atTimed({}, { ...frame }));

  const { ui, ask, locate } = mounted(timedId, timedText + '\n', timedText);
  const stable = physical();
  const timedBytes = fs.readFileSync(timedFile);
  let requests = 0, transform = reply => reply;
  ui.useLiveLedger(async payload => {
    assert.equal(payload.knowledgeAsk, 'SCENE_AUTHOR_KNOWLEDGE');
    const reply = await invoke(structuredClone(payload));
    requests++;
    return transform(reply);
  });
  async function holdAsk(action) {
    let arrived, release;
    const received = new Promise(resolve => { arrived = resolve; });
    const held = new Promise(resolve => { release = resolve; });
    transform = async reply => {
      assert.equal(reply.atlasContinuityLedgerSurface.knowledgeAsk.state, 'ready');
      arrived();
      await held;
      return reply;
    };
    const pending = ui.activateFocusedButton();
    try {
      await Promise.race([received, pending.then(() => assert.fail('Ask finished before receiving its registered reply'))]);
      action();
    } finally {
      release();
      await pending;
      transform = reply => reply;
    }
  }
  await t.test('retains the focused Ask action while pending and upon publication', async () => {
    const original = ui.find('[data-atlas-scene-knowledge-ask]');
    original.focus();
    await holdAsk(() => {
      assert.equal(original.isConnected, false);
      assert.ok(ui.focused() === ui.find('[data-atlas-scene-knowledge-ask]'), 'pending Ask keeps its focused action');
    });
    assert.ok(ui.focused() === ui.find('[data-atlas-scene-knowledge-ask]'), 'published Ask keeps its focused action');
  });
  assert.equal(locate()?.dataset.atlasSceneKnowledgeAskFact, 'a');
  for (const changedText of ['\n' + timedText, timedText.replace('Мира', 'Кира') + '\n']) {
    ui.previewText(changedText);
    await ui.click(locate('b'));
    assert.deepEqual(ui.authoring().selection, [2, 2]);
    assert.deepEqual(ui.authoring().navigation, []);
  }
  ui.previewText(timedText + '\n');
  locate('b').focus();
  await ui.activateFocusedButton();
  assert.deepEqual(ui.authoring().selection, [16, 27]);
  assert.deepEqual(ui.authoring().navigation, ['atlas-continuity-ledger']);
  assert.equal(requests, 2);
  ui.range(1, 1);
  locate('b').focus();
  let outsideLocate;
  await holdAsk(() => { outsideLocate = ui.leaveLedger(); });
  assert.equal(ui.focused(), outsideLocate);
  assert.deepEqual(ui.authoring().selection, [1, 1]);
  assert.deepEqual(ui.authoring().navigation, ['atlas-continuity-ledger']);
  transform = reply => {
    const forged = structuredClone(reply);
    forged.atlasContinuityLedgerSurface.knowledgeAsk.rows[0].evidence.factId = 'b';
    return forged;
  };
  await ui.click(locate());
  assert.equal(locate(), null);
  assert.deepEqual(ui.authoring().navigation, ['atlas-continuity-ledger']);
  transform = reply => reply;
  await ask(); // Return to the ordinary scene view.
  await ask();

  const changed = ok(composeDocumentContentFromBase({ baseContent: host.editor.content, nextVisibleText: 'A new saved source' }));
  try {
    fs.writeFileSync(timedFile, changed.content);
    const stale = await atTimed();
    unavailable(stale);
    assert.equal(stale.reason, 'UNKNOWN_STALE_SOURCE');
    await ui.click(locate());
    assert.equal(locate(), null);
    assert.deepEqual(ui.authoring().navigation, ['atlas-continuity-ledger']);
  } finally { fs.writeFileSync(timedFile, timedBytes); }
  assert.deepEqual(physical(), stable);
  assert.deepEqual(fs.readFileSync(timedFile), timedBytes);

  await ask();
  ui.find('[data-atlas-scene-knowledge-ask]').focus();
  let outside;
  await holdAsk(() => { outside = ui.leaveLedger(); });
  assert.equal(ui.focused(), outside, 'a late answer leaves focus outside the Ledger');
  assert.equal(locate('b')?.dataset.atlasSceneKnowledgeAskFact, 'b');
  await ask();
  let markReceived, release;
  const received = new Promise(resolve => { markReceived = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  transform = async reply => {
    assert.equal(reply.atlasContinuityLedgerSurface.knowledgeAsk.state, 'ready');
    markReceived();
    await held;
    return reply;
  };
  const pending = ask();
  try {
    await Promise.race([received, pending.then(() => assert.fail('Ask finished before receiving its registered reply'))]);
    ui.select({ ...book.target, text });
  } finally { release(); }
  await pending;
  assert.equal(locate(), null);
  assert.deepEqual(ui.authoring().navigation, ['atlas-continuity-ledger']);
  assert.deepEqual(physical(), stable);
});

test('Atlas Knowledge Matrix scopes authored knowledge to the exact saved fragment', async t => {
  const { host, create, ok, hashCanonicalValue } = await causalBook(t);
  const book = await create('Knowledge at two identical quotes');
  const text = '🧭 Мира входит. Мира входит.';
  const sceneId = book.source.sceneId;
  await book.save(book.source, text);
  for (const [factId, epistemicState, modality, startOffset, endOffset] of [
    ['knowledge-a', 'BELIEVED', 'POSSIBLE', 3, 14],
    ['knowledge-b', 'KNOWN', 'ASSERTED', 16, 27],
  ]) {
    const quote = text.slice(startOffset, endOffset);
    ok(await book.author('atlas.continuityFact.record', {
      factId, ledgerKind: 'knowledge', subjectEntityId: 'anna', sceneId,
      factLabel: factId, factValue: factId,
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: factId + '-anchor', projectId: book.projectId,
        sceneId, entityId: 'anna', startOffset, endOffset, quote,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(text) },
      timeKnowledge: { schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState, modality,
        storyTime: { certainty: 'EXACT', ordinal: 3 }, knowledgeTime: { certainty: 'EXACT', ordinal: 4 } },
    }));
  }
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const fragment = (startOffset, endOffset) => ({
    manifestRevision: revision(book.manifest), sceneId, sceneRevision: revision(book.source.file),
    sceneTextHash: hashCanonicalValue(text), startOffset, endOffset,
    quoteHash: hashCanonicalValue(text.slice(startOffset, endOffset)),
  });
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const read = (overrides = {}, senderFrame = frame) => host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:workspace-query-bridge', ledgerQuery, {
      projectId: book.projectId, selectedSceneId: sceneId, subjectEntityId: 'anna', explicitOpen: true,
      rowLimit: 1, ...overrides,
    }),
  );
  const readKnowledge = async (overrides, senderFrame) => (await read(overrides, senderFrame)).atlasContinuityLedgerSurface.selectedKnowledge;
  const physical = () => [book.snapshot(), fs.readFileSync(book.target.file)];
  const before = physical();
  const selected = await readKnowledge({ knowledgeFragment: fragment(16, 27) });
  assert.equal(selected.scope, 'FRAGMENT', 'the registered query must not fall through to Scene knowledge');
  assert.deepEqual(selected.rows.map(row => [row.id, row.epistemicState, row.modality,
    row.evidence.anchorId, row.evidence.startOffset, row.evidence.endOffset]),
  [['knowledge-b', 'KNOWN', 'ASSERTED', 'knowledge-b-anchor', 16, 27]]);
  assert.deepEqual([selected.totalCount, selected.visibleCount, selected.omittedCount, selected.unknownCount], [1, 1, 0, 0]);
  assert.deepEqual(selected.fragment, fragment(16, 27));
  const partial = await readKnowledge({ knowledgeFragment: fragment(17, 27) });
  assert.deepEqual([partial.state, partial.reason, partial.rows, partial.totalCount, partial.omittedCount],
    ['unknown', 'UNKNOWN_NOT_RECORDED', [], 0, 0]);
  assert.deepEqual((await readKnowledge({})).rows.map(row => row.id), ['knowledge-a']);
  assert.deepEqual((await readKnowledge({ knowledgeScope: 'BOOK', rowLimit: 16 })).rows
    .filter(row => row.evidence.sceneId === sceneId).map(row => row.id), ['knowledge-a', 'knowledge-b']);
  const refused = async (overrides = {}, senderFrame) => {
    const value = await readKnowledge({ knowledgeFragment: fragment(16, 27), ...overrides }, senderFrame);
    assert.deepEqual([value.scope, value.state, value.rows, value.totalCount, value.fragment],
      ['FRAGMENT', 'unavailable', [], null, null]);
    assert.deepEqual(physical(), before);
  };
  const expected = fragment(16, 27), stale = 'sha256:' + '0'.repeat(64);
  for (const overrides of [
    { knowledgeFragment: null }, { knowledgeFragment: fragment(1, 4) }, { knowledgeFragment: fragment(28, 29) },
    { knowledgeScope: 'BOOK' }, { knowledgeLocateOutcome: {} }, { promiseFragment: expected },
    { storyEventFragment: expected }, { causalAssociationChoices: {} }, { explicitOpen: false },
    { projectId: 'foreign-project' }, { subjectEntityId: 'ben-now-unregistered' }, { subjectEntityId: 'ben' },
    { selectedSceneId: book.target.sceneId }, { knowledgeFragment: { ...expected, manifestRevision: stale } },
    { knowledgeFragment: { ...expected, sceneRevision: stale } },
    { knowledgeFragment: { ...expected, quoteHash: '0'.repeat(64) } },
    { knowledgeFragment: { ...expected, sceneTextHash: '0'.repeat(64) } },
  ]) {
    if (overrides.subjectEntityId === 'ben') {
      const otherCharacter = await readKnowledge({ knowledgeFragment: expected, ...overrides });
      assert.deepEqual([otherCharacter.reason, otherCharacter.rows, otherCharacter.totalCount], ['UNKNOWN_NOT_RECORDED', [], 0]);
    } else await refused(overrides);
  }
  await refused({}, { ...frame });

  const revisionModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const stateModel = await import('../../src/renderer/atlasWseStateEvidencePresentationModel.mjs');
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, { ...book.source, text }, {
    ...revisionModel, ...stateModel, hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    composeDocumentContent: () => host.editor.content,
    parseDocumentContent: require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload,
    trackFocus: true,
  });
  let hold = null, scopedRequests = 0;
  ui.useQuery(async (id, payload) => {
    if (id !== ledgerQuery) return host.invoke('ui:workspace-query-bridge', id, structuredClone(payload));
    const reply = await read({ ...structuredClone(payload), ...(payload.knowledgeFragment ? { rowLimit: 1 } : {}) });
    if (payload.knowledgeFragment) {
      scopedRequests++;
      if (hold) {
        const waiter = hold;
        hold = null;
        waiter.arrived();
        await waiter.wait;
      }
    }
    return reply;
  });
  const clickFragment = () => ui.find('[data-atlas-knowledge-fragment-read]').send('click');
  const locate = () => ui.find('[data-atlas-fragment-knowledge-fact]');
  async function defer(run, action) {
    let arrived, release;
    const observed = new Promise(resolve => { arrived = resolve; });
    hold = { arrived, wait: new Promise(resolve => { release = resolve; }) };
    const pending = run();
    await Promise.race([observed, pending.then(() => assert.fail('scoped request never reached barrier'))]);
    action();
    release();
    await pending;
  }
  await ui.refreshLive();
  ui.range(16, 27);
  ui.find('[data-atlas-knowledge-fragment-read]').focus();
  await ui.activateFocusedButton();
  assert.equal(ui.focused(), ui.find('[data-atlas-knowledge-fragment-read]'));
  assert.equal(locate().dataset.atlasFragmentKnowledgeFact, 'knowledge-b');
  const queriesBeforeLocate = scopedRequests;
  await ui.click(locate());
  assert.equal(scopedRequests, queriesBeforeLocate + 1);
  assert.deepEqual(ui.authoring(), { text, selection: [16, 27], navigation: ['atlas-continuity-ledger'], dirty: false });
  await defer(() => ui.click(locate()), () => ui.range(3, 14));
  assert.deepEqual(ui.authoring().selection, [3, 14], 'late Locate cannot move the caret');
  await defer(clickFragment, () => { ui.range(16, 27); ui.range(3, 14); });
  assert.equal(locate(), null, 'range ABA cannot publish the older A');
  ui.range(17, 27);
  await clickFragment();
  assert.equal(locate(), null);
  assert.match(ui.visible().status, /No author statement recorded in this selection/);
  await ui.refreshLive();
  assert.equal(locate(), null, 'ordinary refresh cannot fall through to Scene');
  assert.match(ui.visible().status, /saved selection/);
  const scene = ui.find('[data-atlas-knowledge-fragment-scene]');
  await scene.send('click');
  assert.equal(ui.find('[data-atlas-knowledge-fragment-scene]'), null);
  ui.range(16, 27);
  let selectingBook;
  await defer(clickFragment, () => { selectingBook = ui.selectBook(); });
  await selectingBook;
  assert.equal(locate(), null, 'the late Fragment projection cannot replace BOOK');
  assert.ok(ui.find('[data-atlas-book-knowledge-fact="knowledge-b"]'));
  await ui.selectBook();
  ui.range(16, 27);
  await defer(clickFragment, () => ui.subject('ben'));
  assert.equal(locate(), null, 'late old subject cannot publish');
  assert.deepEqual(physical(), before, 'reads and Locate leave both saved scenes and authored bytes intact');

  const combining = 'е\u0308 входит';
  await book.save(book.target, combining);
  const targetId = book.target.sceneId;
  ok(await book.author('atlas.continuityFact.record', {
    factId: 'without-time', ledgerKind: 'knowledge', subjectEntityId: 'anna', sceneId: targetId,
    factLabel: 'Untimed claim', factValue: 'Untimed claim',
    evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'without-time-anchor', projectId: book.projectId,
      sceneId: targetId, entityId: 'anna', startOffset: 0, endOffset: 2, quote: combining.slice(0, 2),
      quoteHash: hashCanonicalValue(combining.slice(0, 2)), sceneTextHash: hashCanonicalValue(combining) },
  }));
  const targetFragment = (startOffset, endOffset) => ({
    manifestRevision: revision(book.manifest), sceneId: targetId, sceneRevision: revision(book.target.file),
    startOffset, endOffset, sceneTextHash: hashCanonicalValue(combining), quoteHash: hashCanonicalValue(combining.slice(startOffset, endOffset)),
  });
  const unqualified = await readKnowledge({ selectedSceneId: targetId, knowledgeFragment: targetFragment(1, 2) });
  assert.deepEqual([unqualified.state, unqualified.totalCount, unqualified.rows], ['unavailable', null, []]);
  const untimed = await readKnowledge({ selectedSceneId: targetId, knowledgeFragment: targetFragment(0, 2) });
  assert.deepEqual([untimed.temporalState, untimed.rows.map(row => [row.id, row.epistemicState, row.modality])],
    ['UNKNOWN', [['without-time', undefined, undefined]]]);
  const generation = host.editor.generation + 1;
  ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  const dirty = await readKnowledge({ selectedSceneId: targetId, knowledgeFragment: targetFragment(0, 2) });
  assert.deepEqual([dirty.state, dirty.rows, dirty.totalCount], ['unavailable', [], null]);
});

test('Atlas Story Clock reads and locates only authored time in the selected saved fragment', async t => {
  const { host, create, ok, hashCanonicalValue } = await causalBook(t);
  const book = await create('Story Clock at two identical quotes');
  const text = '🧭 Мира входит. Мира входит.';
  const sceneId = book.source.sceneId;
  await book.save(book.source, text);
  const recordTime = async (factId, startOffset, endOffset, ordinal, expectedFactHash) => {
    const quote = text.slice(startOffset, endOffset);
    ok(await book.author('atlas.continuityFact.record', {
      factId, ledgerKind: 'knowledge', subjectEntityId: 'anna', sceneId,
      factLabel: factId, factValue: factId,
      ...(expectedFactHash ? { expectedFactHash } : {}),
      evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: factId + '-anchor', projectId: book.projectId,
        sceneId, entityId: 'anna', startOffset, endOffset, quote,
        quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(text) },
      ...(ordinal === undefined ? {} : { timeKnowledge: {
        schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState: 'KNOWN', modality: 'ASSERTED',
        storyTime: { certainty: 'EXACT', ordinal }, knowledgeTime: { certainty: 'EXACT', ordinal: 4 },
      } }),
    }));
  };
  await recordTime('time-a', 3, 14, 3);
  await recordTime('time-b', 16, 27);
  const bHash = () => hashCanonicalValue(JSON.parse(fs.readFileSync(book.manifest, 'utf8')).atlas.continuityFactLedgers.knowledge['time-b']);
  const revision = file => 'sha256:' + createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const fragment = (startOffset, endOffset) => ({
    manifestRevision: revision(book.manifest), sceneId, sceneRevision: revision(book.source.file),
    sceneTextHash: hashCanonicalValue(text), startOffset, endOffset,
    quoteHash: hashCanonicalValue(text.slice(startOffset, endOffset)),
  });
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const read = (overrides = {}, senderFrame = frame) => host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:workspace-query-bridge', ledgerQuery, {
      projectId: book.projectId, selectedSceneId: sceneId, explicitOpen: true, rowLimit: 1, ...overrides,
    }),
  );
  const readClock = async (overrides, senderFrame) => (await read(overrides, senderFrame)).atlasContinuityLedgerSurface.selectedStoryClock;
  const physical = () => [book.snapshot(), fs.readFileSync(book.target.file)];
  const untimed = await readClock({ timeFragment: fragment(16, 27) });
  assert.deepEqual([untimed?.state, untimed?.reason, untimed?.rows, untimed?.totalCount],
    ['unknown', 'UNKNOWN_NOT_RECORDED', [], 0]);
  await recordTime('time-b', 16, 27, 11, bHash());
  const before = physical(), expected = fragment(16, 27);
  const selected = await readClock({ timeFragment: expected });
  assert.equal(selected?.scope, 'FRAGMENT', 'the registered query must use the scoped Clock instead of the globally capped clock');
  assert.deepEqual(selected.rows.map(row => [row.id, row.storyTime.certainty, row.storyTime.ordinal,
    row.evidence.anchorId, row.evidence.startOffset, row.evidence.endOffset]),
  [['time-b', 'EXACT', 11, 'time-b-anchor', 16, 27]]);
  assert.deepEqual([selected.totalCount, selected.visibleCount, selected.omittedCount, selected.unknownCount], [1, 1, 0, 0]);
  assert.deepEqual(selected.fragment, expected);
  const partial = await readClock({ timeFragment: fragment(17, 27) });
  assert.deepEqual([partial.state, partial.reason, partial.rows, partial.totalCount], ['unknown', 'UNKNOWN_NOT_RECORDED', [], 0]);
  const all = await readClock({ timeFragment: fragment(3, 27) });
  assert.deepEqual([all.rows[0].id, all.totalCount, all.visibleCount, all.omittedCount], ['time-a', 2, 1, 1]);
  const stale = 'sha256:' + '0'.repeat(64);
  const refuse = async (overrides, senderFrame) => {
    const reply = await readClock({ timeFragment: expected, ...overrides }, senderFrame);
    assert.deepEqual([reply.scope, reply.state, reply.rows, reply.totalCount, reply.fragment], ['FRAGMENT', 'unavailable', [], null, null]);
    assert.deepEqual(physical(), before);
  };
  for (const overrides of [
    { timeFragment: null }, { timeFragment: fragment(1, 14) }, { timeFragment: fragment(16, text.length + 1) },
    { timeFragment: { ...expected, extra: true } }, { timeFragment: { ...expected, sceneRevision: stale } },
    { timeFragment: { ...expected, manifestRevision: stale } }, { timeFragment: { ...expected, sceneTextHash: '0'.repeat(64) } },
    { timeFragment: { ...expected, quoteHash: '0'.repeat(64) } },
    { projectId: 'another-project' }, { selectedSceneId: book.target.sceneId }, { explicitOpen: false },
    { knowledgeFragment: expected }, { knowledgeScope: 'BOOK' }, { knowledgeLocateOutcome: {} },
    { promiseFragment: expected }, { storyEventFragment: expected }, { causalAssociationChoices: {} },
  ]) await refuse(overrides);
  await refuse({}, { ...frame });
  const unavailableSibling = book.target.file + '.temporarily-unavailable';
  fs.renameSync(book.target.file, unavailableSibling);
  try {
    const incomplete = await readClock({ timeFragment: expected });
    assert.deepEqual([incomplete.state, incomplete.rows, incomplete.totalCount], ['unavailable', [], null]);
  } finally { fs.renameSync(unavailableSibling, book.target.file); }
  assert.deepEqual(physical(), before);

  const revisionModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, { ...book.source, text }, {
    ...revisionModel, hashCanonicalValue, window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    composeDocumentContent: () => host.editor.content,
    parseDocumentContent: require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload,
  });
  let hold = null;
  const reads = [];
  ui.useQuery(async (id, payload) => {
    if (id !== ledgerQuery) return host.invoke('ui:workspace-query-bridge', id, structuredClone(payload));
    const selection = payload.timeFragment;
    const reply = await read({ ...structuredClone(payload), ...(selection ? { rowLimit: 1 } : {}) });
    if (selection) {
      reads.push(structuredClone(selection));
      if (hold) {
        const waiter = hold;
        hold = null;
        waiter.arrived();
        await waiter.wait;
      }
    }
    return reply;
  });
  const scoped = () => ui.find('[data-atlas-story-clock-fragment-read]').send('click');
  const locate = () => ui.find('[data-atlas-fragment-story-clock-fact]');
  const scopeStatus = () => ui.visible().status;
  const defer = async (run, during) => {
    let release, arrived;
    const observed = new Promise(resolve => { arrived = resolve; });
    hold = { arrived, wait: new Promise(resolve => { release = resolve; }) };
    const pending = run();
    await Promise.race([observed, pending.then(() => assert.fail('scoped request never reached barrier'))]);
    try { await during(); }
    finally { release(); }
    await pending;
  };
  await ui.refreshLive();
  await ui.click(ui.find('[data-atlas-wse-revision-view="storyClock"]'));
  ui.range(15, 27);
  await scoped();
  assert.equal(locate().dataset.atlasFragmentStoryClockFact, 'time-b');
  assert.match(locate().parentElement.children[1].textContent, /story 11 \(EXACT\).*knowledge 4/);
  assert.match(scopeStatus(), /1 of 1/);
  const beforeLocate = reads.length;
  await ui.click(locate());
  assert.equal(reads.length, beforeLocate + 1);
  assert.deepEqual(reads.at(-1), fragment(15, 27));
  assert.deepEqual(ui.authoring(), { text, selection: [16, 27], navigation: ['atlas-continuity-ledger'], dirty: false });

  await ui.refreshLive();
  await defer(() => ui.click(locate()), () => ui.range(3, 14));
  assert.deepEqual(ui.authoring().selection, [3, 14]);
  assert.equal(ui.authoring().navigation.length, 1);
  await defer(scoped, () => { ui.range(16, 27); ui.range(3, 14); });
  assert.equal(locate(), null, 'A → B → A may not publish the older A');
  await defer(scoped, async () => {
    ui.range(16, 27);
    await scoped();
    assert.equal(locate().dataset.atlasFragmentStoryClockFact, 'time-b');
  });
  assert.equal(locate().dataset.atlasFragmentStoryClockFact, 'time-b', 'late A leaves the newer B in place');
  await defer(() => ui.click(locate()), () => ui.refreshLive());
  assert.equal(ui.authoring().navigation.length, 1, 'refresh invalidates a pending Locate');
  ui.range(17, 27);
  await scoped();
  assert.equal(locate(), null);
  assert.match(scopeStatus(), /No authored story time/);
  await ui.refreshLive();
  assert.equal(locate(), null);
  assert.match(scopeStatus(), /No authored story time/);
  await ui.find('[data-atlas-story-clock-project]').send('click');
  assert.equal(ui.find('[data-atlas-story-clock-project]'), null);
  ui.range(16, 27);
  await scoped();
  await defer(() => ui.click(locate()), () => ui.edit(text + ' Unsaved.'));
  assert.equal(locate()?.isConnected && !locate().parentElement.parentElement.hidden, false);
  assert.equal(ui.authoring().text, text + ' Unsaved.');
  assert.equal(ui.authoring().navigation.length, 1);
  assert.deepEqual(physical(), before, 'reads, refresh and Locate preserve both scenes and all saved author facts');

  await recordTime('time-b', 16, 27, 12, bHash());
  const afterCorrection = await readClock({ timeFragment: fragment(16, 27) });
  assert.deepEqual(afterCorrection.rows.map(row => [row.id, row.storyTime.ordinal, row.evidence.anchorId]),
    [['time-b', 12, 'time-b-anchor']]);
  const combining = text + ' е\u0308';
  await book.save(book.source, combining);
  const live = { ...fragment(16, 27), sceneTextHash: hashCanonicalValue(combining) };
  const split = await readClock({ timeFragment: {
    ...live,
    startOffset: combining.length - 1, endOffset: combining.length,
    quoteHash: hashCanonicalValue(combining.slice(-1)),
  } });
  assert.deepEqual([split.state, split.rows, split.totalCount], ['unavailable', [], null]);
  const staleAfterSave = await readClock({ timeFragment: afterCorrection.fragment });
  assert.deepEqual([staleAfterSave.state, staleAfterSave.rows], ['unavailable', []]);
  const newSource = await readClock({ timeFragment: live });
  assert.equal(newSource.state, 'unknown', 'the edited scene does not inherit old authored evidence');
  const generation = host.editor.generation + 1;
  ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  const dirty = await readClock({ timeFragment: live });
  assert.deepEqual([dirty.state, dirty.rows, dirty.totalCount], ['unavailable', [], null]);
});

test('Atlas BOOK Knowledge reads the selected character across saved scenes', { timeout: 25000 }, async t => {
  const { host, create, ok, hashCanonicalValue } = await causalBook(t);
  const book = await create('One character across two scenes');
  const targetText = '🧭 Мира входит. Мира входит.';
  const quote = targetText.slice(16, 27);
  await book.save(book.target, targetText);
  ok(await book.author('atlas.continuityFact.record', {
    factId: 'target-belief', ledgerKind: 'knowledge', subjectEntityId: 'anna', sceneId: book.target.sceneId,
    factLabel: 'The key is hidden', factValue: 'The key is hidden',
    evidenceAnchor: { schemaVersion: 'atlas.evidenceAnchor.v1', anchorId: 'target-belief-anchor', projectId: book.projectId,
      sceneId: book.target.sceneId, entityId: 'anna', startOffset: 16, endOffset: 27, quote,
      quoteHash: hashCanonicalValue(quote), sceneTextHash: hashCanonicalValue(targetText) },
    timeKnowledge: { schemaVersion: 'atlas.authoredTimeKnowledgeIntent.v1', epistemicState: 'BELIEVED', modality: 'ASSERTED',
      storyTime: { certainty: 'EXACT', ordinal: 3 }, knowledgeTime: { certainty: 'EXACT', ordinal: 4 } },
  }));
  await book.openScene(book.source);
  ok(await host.invoke('ui:command-bridge', 'cmd.project.notes.create', { projectId: book.projectId,
    title: 'Book Knowledge no-loss note', body: 'Keep this note alongside the original manuscript.' }));
  const frame = { url: host.url, detached: false };
  host.window.webContents.mainFrame = frame;
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  const read = async (overrides = {}, senderFrame = frame) => ok(await host.handlers.get('ui:workspace-query-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:workspace-query-bridge', ledgerQuery, {
      projectId: book.projectId, selectedSceneId: book.source.sceneId, subjectEntityId: 'anna', explicitOpen: true,
      rowLimit: 16, ...overrides,
    }))).atlasContinuityLedgerSurface;
  const ids = result => result?.rows.map(row => row.id);
  const before = [book.snapshot(), fs.readFileSync(book.target.file)];
  assert.deepEqual(ids((await read()).selectedKnowledge), ['warning']);
  const knowledge = (await read({ knowledgeScope: 'BOOK' })).selectedKnowledge;
  assert.deepEqual(ids(knowledge), ['warning', 'target-belief'], 'BOOK uses both scenes in the saved narrative order');
  assert.deepEqual(knowledge.rows.map(row => row.epistemicState), ['KNOWN', 'BELIEVED']);
  assert.deepEqual(knowledge.rows.map(row => row.evidence.sceneId), [book.source.sceneId, book.target.sceneId]);
  const row = knowledge.rows.find(candidate => candidate.id === 'target-belief');
  assert.deepEqual([row.evidence.startOffset, row.evidence.endOffset], [16, 27]);
  assert.equal(row.evidence.quote, quote);
  const capped = (await read({ knowledgeScope: 'BOOK', rowLimit: 1 })).selectedKnowledge;
  assert.deepEqual([ids(capped), capped.totalCount, capped.omittedCount], [['warning'], 2, 1]);
  for (const [overrides, sender] of [[{ knowledgeScope: null }, frame], [{ knowledgeScope: 'BOOK' }, { ...frame }],
    [{ knowledgeScope: 'BOOK', selectedSceneId: book.target.sceneId }, frame],
    [{ knowledgeScope: 'BOOK', subjectEntityId: 'unregistered' }, frame]]) {
    const refused = (await read(overrides, sender)).selectedKnowledge;
    assert.deepEqual([refused.state, refused.rows], ['unknown', []]);
  }
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  const missing = path.join(host.root, 'temporarily-unavailable-scene.txt');
  fs.renameSync(book.target.file, missing);
  try {
    const subset = (await read({ knowledgeScope: 'BOOK' })).selectedKnowledge;
    assert.deepEqual([subset.state, subset.reason, ids(subset)], ['partial', 'PARTIAL_SCENE_SOURCE_UNAVAILABLE', ['warning']]);
    assert.deepEqual(subset.sceneCoverage, { registered: 2, verified: 1, unavailable: 1 });
    assert.equal(subset.temporalState, 'UNKNOWN', 'no complete narrative coordinates are inferred from the subset');
    const manifest = fs.readFileSync(book.manifest);
    try {
      fs.writeFileSync(book.manifest, Buffer.concat([manifest, Buffer.from('\n ')]));
      const badAuthority = (await read({ knowledgeScope: 'BOOK' })).selectedKnowledge;
      assert.deepEqual([badAuthority.state, ids(badAuthority)], ['unknown', []]);
    } finally { fs.writeFileSync(book.manifest, manifest); }
  } finally { fs.renameSync(missing, book.target.file); }
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  const command = async (payload, senderFrame = frame) => host.handlers.get('ui:command-bridge')(
    { sender: host.window.webContents, senderFrame }, createEnvelope('ui:command-bridge', 'cmd.project.document.open', payload));
  const { factId, evidenceState, ...anchor } = row.evidence;
  assert.equal(evidenceState, 'current');
  const digest = value => createHash('sha256').update(value).digest('hex');
  const request = { nonce: randomUUID(), epoch: 1, generation: host.editor.generation,
    originId: book.source.sceneId, subjectEntityId: 'anna', factId, factSourceHash: row.factSourceHash,
    manifestRevision: row.manifestRevision, sceneRevision: row.sceneRevision,
    anchorHash: hashCanonicalValue(anchor), contentDigest: digest(host.editor.content) };
  const issue = (action, changes = {}, senderFrame = frame) => command({ projectId: book.projectId, nodeId: book.target.sceneId,
    bookKnowledgeLocate: { ...request, action, ...changes } }, senderFrame);
  const sent = [];
  let ordinaryPublication;
  const contents = host.window.webContents;
  const send = contents.send;
  contents.send = (channel, payload) => {
    if (channel === 'editor:set-text' && payload?.bookKnowledgeLocate) sent.push(payload);
    else {
      if (channel === 'editor:set-text') ordinaryPublication = payload;
      return send.call(contents, channel, payload);
    }
  };
  const normalOpenStarted = Promise.withResolvers(), normalOpenRelease = Promise.withResolvers();
  const normalRead = fs.promises.readFile;
  let holdNormalOpen = true;
  const normalBarrier = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (holdNormalOpen && file === book.manifest) {
      holdNormalOpen = false;
      normalOpenStarted.resolve();
      await normalOpenRelease.promise;
    }
    return normalRead(file, ...args);
  });
  const ordinaryPending = command({ projectId: book.projectId, nodeId: book.source.sceneId });
  await Promise.race([normalOpenStarted.promise, ordinaryPending.then(() => assert.fail('ordinary Open did not reach its read barrier'))]);
  assert.equal((await issue('PREPARE', { nonce: randomUUID() })).reason, 'E_ATLAS_BOOK_LOCATE_HELD');
  assert.equal(sent.length, 0);
  normalOpenRelease.resolve();
  ok(await ordinaryPending);
  normalBarrier.mock.restore();
  assert.equal((await issue('PREPARE', {}, { ...frame })).ok, false);
  const staleNonce = randomUUID();
  const staleSource = ok(await issue('PREPARE', { nonce: staleNonce, anchorHash: '0'.repeat(64) })).value.bookKnowledgeLocate;
  assert.equal(staleSource.status, 'PRECOMMIT_ABORT');
  assert.equal(staleSource.opened, false);
  assert.equal(sent.length, 0);
  request.epoch++;
  const preparing = ok(await issue('PREPARE')).value.bookKnowledgeLocate;
  assert.equal(preparing.phase, 'OFFERED', preparing.reason);
  assert.equal(sent.length, 1);
  assert.equal(host.editor.documentId, book.source.sceneId, 'offering a transition leaves the active scene unchanged');
  const offer = sent[0].bookKnowledgeLocate.offer;
  assert.equal((await issue('ADOPTED', { offer: randomUUID() })).reason, 'E_ATLAS_BOOK_LOCATE_RECEIPT');
  const beforeAdoption = ok(await issue('DECLINE', { offer })).value.bookKnowledgeLocate;
  assert.equal(beforeAdoption.status, 'PRECOMMIT_ABORT', beforeAdoption.reason);
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  assert.equal((await issue('PREPARE', { nonce: staleNonce, epoch: 1 })).reason, 'E_ATLAS_BOOK_LOCATE_REPLAY');
  assert.equal((await issue('PREPARE', { nonce: staleNonce, epoch: 3 })).reason, 'E_ATLAS_BOOK_LOCATE_REPLAY');
  assert.equal(sent.length, 1, 'a consumed intent cannot send a second offer');
  const expiryClock = performance.now.bind(performance);
  let timeOffset = 0;
  const clock = t.mock.method(performance, 'now', () => expiryClock() + timeOffset);
  for (const observeByOpen of [false, true]) {
    timeOffset = 0;
    request.nonce = randomUUID();
    request.epoch++;
    host.editor.treeContentPublicationId = '';
    const physicalSettings = path.join(host.root, 'userData', 'settings.json');
    const beforeExpiry = fs.readFileSync(physicalSettings);
    const offered = ok(await issue('PREPARE')).value.bookKnowledgeLocate;
    assert.equal(offered.phase, 'OFFERED', offered.reason);
    assert.equal((await command({ projectId: book.projectId, nodeId: book.source.sceneId })).reason, 'E_ATLAS_BOOK_LOCATE_HELD');
    timeOffset = 120001;
    if (observeByOpen) {
      ok(await command({ projectId: book.projectId, nodeId: book.source.sceneId }));
      assert.equal(host.editor.documentId, book.source.sceneId);
    } else {
      const expired = (await read({ knowledgeLocateOutcome: request })).knowledgeLocateOutcome;
      assert.deepEqual([expired.status, expired.reason, expired.opened], ['PRECOMMIT_ABORT', 'E_ATLAS_BOOK_LOCATE_EXPIRED', false]);
      assert.deepEqual(fs.readFileSync(physicalSettings), beforeExpiry);
    }
    assert.equal((await issue('PREPARE')).reason, 'E_ATLAS_BOOK_LOCATE_REPLAY');
  }
  clock.mock.restore();

  const { normalizeWseStateEvidencePresentation, wseRowEvidence } = await import('../../src/renderer/atlasWseStateEvidencePresentationModel.mjs');
  const revisionModel = await import('../../src/renderer/atlasWseRevisionTimeObjectPresentationModel.mjs');
  const threadsModel = await import('../../src/renderer/atlasWseThreadsExplanationPresentationModel.mjs');
  const { sha256Hex } = await import('../../src/core/browser-safe-hash.mjs');
  const parseDocumentContent = require('../../src/core/document-content-envelope-v1.cjs').parseObservablePayload;
  const settings = path.join(host.root, 'userData', 'settings.json');
  const settingsBefore = fs.readFileSync(settings);
  let adoptionCount = 0;
  let bookCommand = (id, payload) => {
    assert.equal(id, 'cmd.project.document.open');
    return command(payload);
  };
  host.editor.treeContentPublicationId = '';
  const ui = ledgerRenderer({ atlasContinuityLedgerSurface: { state: 'empty' } }, book.source, {
    ...revisionModel, ...threadsModel, normalizeWseStateEvidencePresentation, wseRowEvidence, hashCanonicalValue, sha256Hex, parseDocumentContent,
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    composeDocumentContent: () => host.editor.content,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    bookPort: { generation: host.editor.generation, initialEpoch: request.epoch, snapshot: () => host.editor,
      readText: payload => parseDocumentContent(payload.content).text,
      command: (...args) => bookCommand(...args), adopt(payload) {
        adoptionCount++;
        host.editor = { ...host.editor, documentId: payload.documentId, content: payload.content, plainText: targetText };
        return targetText;
      } },
  });
  let loseOutcomeRead = false;
  let useForeignOutcomeFrame = false;
  ui.useQuery(async (id, args) => {
    if (id !== ledgerQuery) return host.invoke('ui:workspace-query-bridge', id, structuredClone(args));
    if (args.knowledgeLocateOutcome && loseOutcomeRead) throw Object.assign(new Error('synthetic outcome transport loss'), { code: 'E_BRIDGE_TIMEOUT' });
    const queryFrame = args.knowledgeLocateOutcome && useForeignOutcomeFrame ? { ...frame } : frame;
    return { ok: true, atlasContinuityLedgerSurface: await read(args, queryFrame) };
  });
  const targetButton = () => ui.find('[data-atlas-book-knowledge-fact="target-belief"]');
  await ui.refreshLive();
  assert.equal(targetButton(), null);
  await ui.selectBook();
  assert.ok(targetButton());
  ui.range(3, 5);
  const original = ui.authoring();
  const settingsIdentity = () => {
    const { ino, mtimeNs, ctimeNs, size } = fs.statSync(settings, { bigint: true });
    return [ino, mtimeNs, ctimeNs, size, fs.readFileSync(settings)];
  };
  const originSettings = settingsIdentity();
  const ordinaryBefore = ordinaryPublication;
  const phaseReplies = [];
  const originalBookCommand = bookCommand;
  bookCommand = async (id, payload) => {
    const reply = await originalBookCommand(id, payload);
    phaseReplies.push({ request: payload.bookKnowledgeLocate, outcome: reply.value?.bookKnowledgeLocate });
    return reply;
  };
  try {
    const existingOffers = sent.length;
    await ui.click(targetButton());
    assert.equal(sent.length, existingOffers + 1);
    const selectionOffer = sent.at(-1);
    assert.equal(phaseReplies[0].outcome?.phase, 'OFFERED');
    assert.equal(selectionOffer.documentId, book.target.sceneId);
    ui.range(6, 8);
    assert.deepEqual(ui.authoring().selection, [6, 8]);
    ui.range(3, 5);
    assert.deepEqual(ui.authoring(), original);
    await ui.receiveBookOffer(selectionOffer);
    assert.equal(adoptionCount, 0, 'selection ABA invalidates the queued BOOK offer before mounted adoption');
    assert.deepEqual(phaseReplies.map(({ request }) => request.action), ['PREPARE', 'DECLINE']);
    assert.equal(phaseReplies[1].request.offer, selectionOffer.bookKnowledgeLocate.offer);
    const terminal = phaseReplies[1].outcome;
    assert.deepEqual([terminal.status, terminal.phase, terminal.opened], ['PRECOMMIT_ABORT', 'PRECOMMIT_ABORT', false]);
    assert.deepEqual((await read({ knowledgeLocateOutcome: selectionOffer.bookKnowledgeLocate })).knowledgeLocateOutcome, terminal);
    assert.equal(ordinaryPublication, ordinaryBefore);
    assert.equal(host.editor.documentId, book.source.sceneId);
    assert.deepEqual(ui.authoring(), original, 'the draft, selection and highlight history remain unchanged');
    assert.deepEqual(settingsIdentity(), originSettings);
    assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);
  } finally {
    bookCommand = originalBookCommand;
  }

  await ui.click(targetButton());
  const revokedOffer = sent.at(-1);
  assert.equal(revokedOffer.documentId, book.target.sceneId);
  ui.subject('ben');
  ui.subject('anna');
  await ui.receiveBookOffer(revokedOffer);
  assert.equal(adoptionCount, 0, 'subject ABA invalidates an offer already sent through editor:set-text');
  assert.deepEqual(ui.authoring(), original);
  assert.deepEqual(fs.readFileSync(settings), settingsBefore);
  assert.equal((await read({ knowledgeLocateOutcome: revokedOffer.bookKnowledgeLocate })).knowledgeLocateOutcome.status, 'PRECOMMIT_ABORT');

  await ui.refreshLive();
  await ui.click(targetButton());
  const replacedOffer = sent.at(-1);
  await ui.find('[data-atlas-knowledge-fragment-read]').send('click');
  await ui.receiveBookOffer(replacedOffer);
  assert.equal(adoptionCount, 0, 'Fragment choice revokes the queued BOOK intent before adoption');
  assert.equal((await read({ knowledgeLocateOutcome: replacedOffer.bookKnowledgeLocate })).knowledgeLocateOutcome.status, 'PRECOMMIT_ABORT');
  assert.deepEqual(fs.readFileSync(settings), settingsBefore);
  assert.deepEqual(ui.authoring(), original);
  await ui.selectBook();
  await ui.click(targetButton());
  const clockOffer = sent.at(-1);
  await ui.click(ui.find('[data-atlas-wse-revision-view="storyClock"]'));
  await ui.find('[data-atlas-story-clock-fragment-read]').send('click');
  await ui.receiveBookOffer(clockOffer);
  assert.equal(adoptionCount, 0, 'entering Fragment Story Clock revokes the queued BOOK intent before adoption');
  const clockDecline = (await read({ knowledgeLocateOutcome: clockOffer.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.deepEqual([clockDecline.status, clockDecline.phase, clockDecline.opened], ['PRECOMMIT_ABORT', 'PRECOMMIT_ABORT', false]);
  assert.deepEqual(fs.readFileSync(settings), settingsBefore);
  assert.deepEqual(ui.authoring(), original);
  await ui.find('[data-atlas-story-clock-project]').send('click');
  await ui.click(targetButton());
  const causalOffer = sent.at(-1);
  await ui.click(ui.find('[data-atlas-wse-thread-view="whyWhyNot"]'));
  await ui.find('[data-atlas-causal-fragment-read]').send('click');
  await ui.receiveBookOffer(causalOffer);
  assert.equal(adoptionCount, 0, 'entering causal Fragment revokes the queued BOOK intent before adoption');
  const causalDecline = (await read({ knowledgeLocateOutcome: causalOffer.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.deepEqual([causalDecline.status, causalDecline.phase, causalDecline.opened], ['PRECOMMIT_ABORT', 'PRECOMMIT_ABORT', false]);
  assert.deepEqual(settingsIdentity(), originSettings);
  assert.deepEqual(ui.authoring(), original);
  await ui.find('[data-atlas-causal-fragment-scene]').send('click');
  await ui.click(targetButton());
  const target = sent.at(-1);
  assert.notEqual(target.bookKnowledgeLocate.nonce, revokedOffer.bookKnowledgeLocate.nonce);
  assert.deepEqual(fs.readFileSync(settings), settingsBefore, 'no metadata write precedes mounted adoption');
  await ui.receiveBookOffer(target);
  assert.equal(adoptionCount, 1);
  assert.deepEqual(ui.authoring(), { text: targetText, selection: [16, 27], navigation: ['atlas-continuity-ledger'], dirty: false });
  const completed = (await read({ knowledgeLocateOutcome: target.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.equal(completed.status, 'COMMITTED', completed.reason);
  const duplicate = { ...target.bookKnowledgeLocate, contentDigest: digest(host.editor.content) };
  assert.equal(ok(await issue('ADOPTED', duplicate)).value.bookKnowledgeLocate.status, 'COMMITTED');
  const scopedOutcome = (await read({ knowledgeLocateOutcome: target.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.deepEqual(scopedOutcome, completed);
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  const library = path.join(host.root, 'userData', 'project-library-index.v1.json');
  const { withTimeoutBudget } = require('../../src/core/ipc-envelope-v1.cjs');
  const restart = async () => {
    await book.openScene(book.source);
    host.editor.treeContentPublicationId = '';
    ui.select(book.source);
    await ui.refreshLive();
    assert.ok(targetButton());
    return [fs.readFileSync(settings), fs.readFileSync(library)];
  };

  const [beforeTimeout, beforeLibrary] = await restart();
  const enteredPrepare = Promise.withResolvers(), releasePrepare = Promise.withResolvers();
  const readFile = fs.promises.readFile;
  let holdManifest = true;
  const preparingBarrier = t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (holdManifest && file === book.manifest) {
      holdManifest = false;
      enteredPrepare.resolve();
      await releasePrepare.promise;
    }
    return readFile(file, ...args);
  });
  let latePrepare;
  bookCommand = (id, payload) => {
    const pending = command(payload);
    if (payload.bookKnowledgeLocate.action !== 'PREPARE') return pending;
    latePrepare = pending;
    return enteredPrepare.promise.then(() => withTimeoutBudget(() => pending, { timeoutMs: 5 }));
  };
  const timeoutSelection = ui.authoring();
  const timedPrepare = ui.click(targetButton());
  await Promise.race([enteredPrepare.promise, timedPrepare.then(() => assert.fail('prepare did not reach the held manifest read'))]);
  ui.subject('ben');
  ui.subject('anna');
  await timedPrepare;
  assert.equal(ui.bookOutcome(), 'RECONCILING');
  assert.deepEqual(fs.readFileSync(settings), beforeTimeout);
  releasePrepare.resolve();
  await latePrepare;
  preparingBarrier.mock.restore();
  await ui.receiveBookOffer(sent.at(-1));
  assert.deepEqual(ui.authoring(), timeoutSelection, 'late prepare cannot touch the editor after the waiter and subject ABA');
  assert.deepEqual(fs.readFileSync(settings), beforeTimeout);
  assert.deepEqual(fs.readFileSync(library), beforeLibrary);
  assert.equal(adoptionCount, 1);

  bookCommand = (id, payload) => command(payload);
  const [, libraryBeforePublish] = await restart();
  const publishedRename = Promise.withResolvers(), allowDurability = Promise.withResolvers();
  const rename = fs.promises.rename;
  let settingsRenames = 0;
  const heldRename = t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === settings) {
      settingsRenames++;
      publishedRename.resolve();
      await allowDurability.promise;
    }
  });
  let lateAdoption;
  bookCommand = (id, payload) => {
    const pending = command(payload);
    if (payload.bookKnowledgeLocate.action !== 'ADOPTED') return pending;
    lateAdoption = pending;
    return publishedRename.promise.then(() => withTimeoutBudget(() => pending, { timeoutMs: 5 }));
  };
  await ui.click(targetButton());
  const timedOffer = sent.at(-1);
  const timedAdoption = ui.receiveBookOffer(timedOffer);
  await Promise.race([publishedRename.promise, timedAdoption.then(() => assert.fail('adoption did not reach the settings rename'))]);
  const mountedCaret = ui.authoring().selection;
  const navigationCount = ui.authoring().navigation.length;
  ui.subject('ben');
  await timedAdoption;
  assert.equal(ui.bookOutcome(), 'RECONCILING', 'the expired waiter did not cancel the in-progress settings operation');
  assert.equal((await read({ knowledgeLocateOutcome: timedOffer.bookKnowledgeLocate })).knowledgeLocateOutcome.phase, 'PUBLISHING');
  allowDurability.resolve();
  const late = ok(await lateAdoption).value.bookKnowledgeLocate;
  heldRename.mock.restore();
  assert.equal(late.status, 'COMMITTED', late.reason);
  assert.equal(late.phase, 'COMMITTED');
  const durable = fs.readFileSync(settings);
  assert.equal((await command({ projectId: book.projectId, nodeId: book.source.sceneId })).reason, 'E_ATLAS_BOOK_LOCATE_HELD');
  assert.deepEqual(fs.readFileSync(settings), durable, 'a competing Open cannot move Main or last-file before renderer agreement');
  assert.equal(settingsRenames, 1);
  assert.deepEqual(fs.readFileSync(library), libraryBeforePublish);
  const releaseProcessed = Promise.withResolvers(), returnRelease = Promise.withResolvers();
  bookCommand = (id, payload) => {
    const pending = command(payload);
    if (payload.bookKnowledgeLocate.action !== 'RELEASE') return pending;
    return pending.then(async reply => {
      releaseProcessed.resolve(ok(reply).value.bookKnowledgeLocate);
      await returnRelease.promise;
      return reply;
    });
  };
  const reconciling = ui.reconcileBook();
  const released = await Promise.race([releaseProcessed.promise, reconciling.then(() => assert.fail('renderer did not acknowledge the committed outcome'))]);
  assert.equal(released.phase, 'RELEASED');
  assert.deepEqual(ui.authoring().selection, mountedCaret);
  ok(await command({ projectId: book.projectId, nodeId: book.source.sceneId }));
  assert.equal(ordinaryPublication.documentId, book.source.sceneId);
  assert.equal(ui.receiveOrdinaryPublication(ordinaryPublication), true, 'the agreed release lets renderer adopt a competing ordinary Open before the release reply');
  returnRelease.resolve();
  await reconciling;
  assert.equal(ui.bookOutcome(), undefined);
  assert.equal(ui.authoring().text, book.source.text);
  assert.equal(ui.authoring().navigation.length, navigationCount, 'a late release cannot select a superseded quote');
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);

  for (const lost of ['request', 'reply']) {
    bookCommand = (id, payload) => command(payload);
    const [, libraryAtRelease] = await restart();
    let renames = 0;
    const observeSettings = t.mock.method(fs.promises, 'rename', async (from, to) => {
      await rename(from, to);
      if (to === settings) renames++;
    });
    const beforeOffer = sent.length;
    const releases = [];
    let deliveredRelease;
    const neverReplies = () => new Promise(() => {});
    bookCommand = async (id, payload) => {
      const request = payload.bookKnowledgeLocate;
      if (request.action !== 'RELEASE') return command(payload);
      releases.push(structuredClone(request));
      if (releases.length > 1) return command(payload);
      if (lost === 'reply') {
        deliveredRelease = ok(await command(payload)).value.bookKnowledgeLocate;
        loseOutcomeRead = true;
      }
      return withTimeoutBudget(neverReplies, { timeoutMs: 5 });
    };
    const beforeNavigation = ui.authoring().navigation.length;
    await ui.click(targetButton());
    const offer = sent.at(-1);
    await ui.receiveBookOffer(offer);
    assert.equal(releases.length, 1, 'a transport loss cannot automatically repeat RELEASE');
    assert.equal(renames, 1);
    const committedSettings = fs.readFileSync(settings);
    if (lost === 'request') {
      assert.equal((await read({ knowledgeLocateOutcome: offer.bookKnowledgeLocate })).knowledgeLocateOutcome.phase, 'COMMITTED');
      assert.equal((await command({ projectId: book.projectId, nodeId: book.source.sceneId })).reason, 'E_ATLAS_BOOK_LOCATE_HELD');
      await ui.reconcileBook();
      assert.equal(releases.length, 1, 'an automatic/read-only check cannot resend RELEASE');
      useForeignOutcomeFrame = true;
      await ui.checkBookOutcome();
      assert.equal(releases.length, 1, 'an unchecked owner cannot resend RELEASE');
      assert.equal((await command({ projectId: book.projectId, nodeId: book.source.sceneId })).reason, 'E_ATLAS_BOOK_LOCATE_HELD');
      useForeignOutcomeFrame = false;
      await ui.checkBookOutcome();
      assert.equal(releases.length, 2, 'explicit Check resends the same RELEASE after verifying that Main still has B');
      assert.deepEqual(releases[1], releases[0]);
      assert.equal((await read({ knowledgeLocateOutcome: offer.bookKnowledgeLocate })).knowledgeLocateOutcome.phase, 'RELEASED');
      assert.deepEqual(ui.authoring().selection, [16, 27]);
      assert.deepEqual(fs.readFileSync(settings), committedSettings);
    } else {
      assert.equal(deliveredRelease.phase, 'RELEASED');
      const otherSettings = Buffer.from(JSON.stringify({ ...JSON.parse(committedSettings), unrelatedPreference: 'preserve' }));
      fs.writeFileSync(settings, otherSettings);
      loseOutcomeRead = false;
      const readback = (await read({ knowledgeLocateOutcome: offer.bookKnowledgeLocate })).knowledgeLocateOutcome;
      assert.deepEqual([readback.phase, readback.status, readback.opened], ['RELEASED', 'OUTCOME_UNKNOWN', false]);
      await ui.checkBookOutcome();
      assert.equal(releases.length, 1);
      assert.equal(ui.authoring().navigation.length, beforeNavigation, 'an uncertain old outcome cannot select a quote');
      assert.match(ui.statusText(), /OUTCOME_UNKNOWN/);
      assert.deepEqual(fs.readFileSync(settings), otherSettings);
    }
    assert.equal(ui.bookOutcome(), undefined, 'the confirmed RELEASED phase clears the publication gate');
    assert.equal(renames, 1, 'reconciling RELEASE cannot publish settings again');
    assert.equal(sent.length, beforeOffer + 1, 'reconciling RELEASE cannot send another offer');
    assert.deepEqual(fs.readFileSync(library), libraryAtRelease);
    observeSettings.mock.restore();
    ok(await command({ projectId: book.projectId, nodeId: book.source.sceneId }));
    assert.equal(ordinaryPublication.documentId, book.source.sceneId);
    assert.equal(ui.receiveOrdinaryPublication(ordinaryPublication), true);
    assert.equal(ui.authoring().text, book.source.text);
    assert.equal(JSON.parse(fs.readFileSync(settings)).lastProjectRelativePath, path.relative(book.book, book.source.file));
    assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);
  }

  bookCommand = (id, payload) => command(payload);
  const [, libraryBeforeFailure] = await restart();
  const beforeFailureNavigation = ui.authoring().navigation.length;
  const open = fs.promises.open;
  let renamed = false;
  const failedRename = t.mock.method(fs.promises, 'rename', async (from, to) => {
    await rename(from, to);
    if (to === settings) renamed = true;
  });
  const failedParentSync = t.mock.method(fs.promises, 'open', async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (renamed && file === path.dirname(settings) && flags === 'r') {
      return { close: () => handle.close(), sync: async () => { throw Object.assign(new Error('synthetic fsync failure'), { code: 'EIO' }); } };
    }
    return handle;
  });
  await ui.click(targetButton());
  const uncertain = sent.at(-1);
  await ui.receiveBookOffer(uncertain);
  failedParentSync.mock.restore();
  failedRename.mock.restore();
  assert.equal(renamed, true);
  assert.equal(ui.bookOutcome(), 'RECOVERY_REQUIRED');
  const recovery = (await read({ knowledgeLocateOutcome: uncertain.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.deepEqual([recovery.status, recovery.reason, recovery.settingsImage], ['RECOVERY_REQUIRED', 'E_SAVE_PARENT_FSYNC', 'DESTINATION']);
  const uncertainSettings = fs.readFileSync(settings);
  assert.deepEqual(fs.readFileSync(library), libraryBeforeFailure);
  const guardedSave = await host.invoke('ui:command-bridge', 'cmd.project.save');
  assert.equal(guardedSave.reason, 'E_ATLAS_BOOK_LOCATE_HELD');
  const ordinaryOpen = await command({ projectId: book.projectId, nodeId: book.source.sceneId });
  assert.equal(ordinaryOpen.reason, 'E_ATLAS_BOOK_LOCATE_HELD');
  await ui.reconcileBook();
  assert.equal(ui.bookOutcome(), 'RECOVERY_REQUIRED');
  assert.equal(ui.authoring().navigation.length, beforeFailureNavigation);
  assert.deepEqual(fs.readFileSync(settings), uncertainSettings, 'outcome reads do not repeat or roll back the possible publication');
  const foreignSettings = Buffer.from(JSON.stringify({ ...JSON.parse(uncertainSettings), anotherSettingsWriter: true }));
  fs.writeFileSync(settings, foreignSettings);
  const drift = (await read({ knowledgeLocateOutcome: uncertain.bookKnowledgeLocate })).knowledgeLocateOutcome;
  assert.deepEqual([drift.status, drift.settingsImage, drift.opened], ['RECOVERY_REQUIRED', 'OTHER', false]);
  await ui.reconcileBook();
  assert.deepEqual(fs.readFileSync(settings), foreignSettings, 'the committed-image check leaves an intervening settings writer intact');
  assert.deepEqual([book.snapshot(), fs.readFileSync(book.target.file)], before);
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
