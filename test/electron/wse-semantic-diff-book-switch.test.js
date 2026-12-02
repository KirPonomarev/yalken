'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { composeDocumentContentFromBase } = require('../../src/core/document-content-envelope-v1.cjs');

const editor = fs.readFileSync(require.resolve('../../src/renderer/editor.js'), 'utf8');
const ledgerQuery = 'query.atlasContinuityLedgerSurface';
const addedRow = 'ADDED · ∅ → the key is under the mat';

function rendererFunction(name) {
  const match = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(editor);
  const end = match && editor.indexOf('\n}\n', match.index);
  assert.ok(match && end > match.index, name);
  return editor.slice(match.index, end + 2);
}

function adoptionBlock(marker) {
  const start = editor.indexOf(marker);
  const assignment = editor.indexOf('      if (nextProjectId !== currentProjectId) {', start);
  const end = editor.indexOf('\n      }', assignment);
  assert.ok(start >= 0 && assignment > start && end > assignment, marker);
  return editor.slice(assignment, end + '\n      }'.length);
}

class Element {
  constructor() {
    this.attributes = {};
    this.dataset = {};
    this.children = [];
  }
  setAttribute(key, value) { this.attributes[key] = value; }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); }
  set innerHTML(value) {
    assert.equal(value, '');
    this.children = [];
  }
  querySelector() { return null; }
}

function ledgerRenderer(initial, source, model) {
  const host = new Element();
  const shell = new Element();
  const env = vm.createContext({
    ...model,
    HTMLElement: Element,
    document: { createElement: () => new Element() },
    atlasContinuityLedgerHost: host,
    atlasContinuityLedgerShell: shell,
    atlasContinuityLedgerState: initial.atlasContinuityLedgerSurface,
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
    manualMapDraftOwnership: null,
    manualMapDraftRevision: 0,
    atlasJourneyDraftRevision: 0,
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: ledgerQuery,
    reviewSurfaceIsPlainObject: value => !!value && typeof value === 'object' && !Array.isArray(value),
    isAtlasSurfaceActive: surface => surface === 'continuity',
    createNavigatorSelectionState: () => ({}),
    appendAtlasOverviewSection: () => new Element(),
  });
  for (const name of [
    'applyAtlasResolvedSurfaceBinding', 'appendAtlasOverviewMetric', 'appendAtlasWseView',
    'appendAtlasWseThreadsExplanation', 'appendAtlasWseSeriesMultiLayer', 'appendAtlasWseClaims',
    'appendPulseHistory', 'appendAtlasContinuityAuthorControls', 'appendAtlasContinuityLedgerRows',
    'invalidateDocxImportAttempt', 'restoreSpatialLayoutState',
  ]) env[name] = () => {};

  const functions = [
    'updateStatusText', 'clearPeriodicBackupStatus',
    'isOrdinarySaveViewCurrent', 'clearOrdinarySaveFailureStatus', 'resetOrdinarySavePresentation',
    'invalidateAtlasPublications', 'captureAtlasPublication', 'beginAtlasQueryPublication',
    'isAtlasSelectedKnowledgeCurrent', 'normalizeAtlasContinuityLedgerSurface',
    'appendAtlasWseEvidenceButton', 'appendAtlasWseRevisionTimeObject',
    'renderAtlasContinuityLedgerState', 'refreshAtlasContinuityLedgerSurface',
  ];
  if (editor.includes('function invalidateAtlasSemanticDiffForProjectChange(')) {
    functions.push('invalidateAtlasSemanticDiffForProjectChange');
  }
  const run = code => vm.runInContext(code, env);
  run(functions.map(rendererFunction).join('\n'));
  run('renderAtlasContinuityLedgerState()');

  const walk = node => [node, ...node.children.flatMap(walk)];
  return {
    adopt(marker, book) {
      env.nextProjectId = book.projectId;
      env.currentDocumentId = book.sceneId;
      env.currentTreeContentPublicationId += 1;
      if (marker.startsWith('window.')) run('invalidateAtlasPublications()');
      run(adoptionBlock(marker));
      assert.equal(env.currentProjectId, book.projectId);
    },
    start(expectedBook) {
      let finish;
      env.invokeWorkspaceQueryBridge = (id, payload) => {
        assert.equal(id, ledgerQuery);
        assert.equal(payload.projectId, expectedBook.projectId);
        assert.equal(payload.selectedSceneId, expectedBook.sceneId);
        return new Promise(resolve => { finish = resolve; });
      };
      const pending = run('refreshAtlasContinuityLedgerSurface()');
      assert.equal(typeof finish, 'function');
      return reply => { finish(reply); return pending; };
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
        quotes: nodes.filter(node => node.dataset.atlasContinuityEvidenceJump).map(node => node.dataset.atlasContinuityEvidenceQuote),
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
