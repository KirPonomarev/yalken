'use strict';

const assert = require('node:assert/strict');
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
      'getBootstrap: () => activeStage10ApplicationBootstrap, prepare: prepareCanonicalProjectTruthCommand });\n' : bytes;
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
  replaceChildren(...nodes) { this.innerHTML = ''; this.append(...nodes); }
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
  let text = source.text || '';
  const env = vm.createContext({
    ...model,
    Element,
    HTMLElement: Element,
    document: { createElement: tag => new Element(tag) },
    editor: editorSurface,
    getPlainText: () => text,
    getSelectionOffsets: () => ({ start: selection[0], end: selection[1] }),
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
  if (model.normalizeWseThreadsExplanationPresentation) functions.push('appendAtlasWseThreadsExplanation');
  for (const name of ['invalidateAtlasSemanticDiffForProjectChange', 'invalidateAtlasSelectedPromises',
    'getAtlasSelectedPromises', 'appendAtlasSelectedPromises', 'invalidateAtlasCausalWhy',
    'isAtlasCausalWhyCurrent', 'focusAtlasCausalWhyEvidence']) {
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
      env.currentTreeContentPublicationId += 1;
      run('invalidateAtlasPublications(); renderAtlasContinuityLedgerState()');
    },
    edit(nextText) { text = nextText; run('markAsModified()'); },
    acknowledge(generation) { acknowledge({ ack: { kind: 'SAVED', savedGeneration: generation } }); },
    previewText(nextText) { text = nextText; },
    setEditorMounted(mounted) { editorSurface.isConnected = mounted; },
    useLiveLedger(read) { env.invokeWorkspaceQueryBridge = (id, args) => { assert.equal(id, ledgerQuery); return read(args); }; },
    click(target) { env.target = target; return run('handleAtlasContinuityLedgerClick({ target })'); },
    find(selector) { return host.querySelector(selector); },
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

async function causalBook(t, inspectCausalAuthority = false) {
  const host = await openHeadlessMain(t, { completeStartup: true }, inspectCausalAuthority);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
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
