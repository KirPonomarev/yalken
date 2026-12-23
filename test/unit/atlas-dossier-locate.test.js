'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { readFileSync } = fs;
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
const { Schema } = require('@tiptap/pm/model');
const { buildParagraphDocumentFromText, composeObservablePayload, parseObservablePayload } =
  require('../../src/core/document-content-envelope-v1.cjs');
const { commitPathFor, journalPathFor, readVerifiedProjectTransaction, readVerifiedProjectTreeMutation } =
  require('../../src/core/project-transaction-v1.cjs');
const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');
const openMain = require('../support/atlas-reader-main.cjs');

const editor = readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const tiptap = readFileSync(path.join(__dirname, '../../src/renderer/tiptap/index.js'), 'utf8');
const textSchema = new Schema({ nodes: {
  doc: { content: 'paragraph+' }, paragraph: { content: 'text*' }, text: {},
} });
const oneParagraph = text => textSchema.node('doc', null, [textSchema.node('paragraph', null, textSchema.text(text))]);

function editorSection(start, end, source = editor) {
  const first = source.indexOf(start);
  const last = source.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, 'Missing editor section: ' + start);
  assert.equal(source.indexOf(start, first + start.length), -1, 'Ambiguous editor section: ' + start);
  return source.slice(first, last);
}

const clickHandler = [
  editorSection('function captureAtlasPublication(', '\nfunction beginAtlasQueryPublication('),
  editorSection('let atlasDossierEvidenceRequest = null;', '\nasync function runAtlasSurfaceProductCommand('),
  editorSection("atlasWorkspace?.addEventListener('click', (event) => {", "\natlasWorkspace?.addEventListener('keydown',"),
].join('\n');

class EvidenceButton {
  constructor(link) {
    this.dataset = { atlasDeepLinkKind: link.kind, atlasDeepLinkTargetId: link.targetId };
  }

  closest(selector) {
    return selector === '[data-atlas-deep-link-kind]' ? this : null;
  }
}

async function dossier(kind, { changedText = false, holdQuery = false, adoptDestination = true, editorPort } = {}) {
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const projectId = 'bridge-story';
  const opening = '🧭 Anna crossed the bridge.';
  const manuscript = { 'scene-a': changedText ? 'Before ' + opening : opening, 'scene-b': 'Mira waits at the gate.' };
  const entity = kind === 'ENTITY';
  const owner = entity ? 'anna' : 'pair:anna|mira';
  const rowId = kind.toLowerCase() + ':' + owner;
  const anchor = {
    anchorId: 'bridge-quote', sceneId: 'scene-a', startOffset: 3, endOffset: 7, quote: 'Anna',
    quoteHash: hashCanonicalValue('Anna'), sceneTextHash: hashCanonicalValue(opening),
  };
  const record = {
    [entity ? 'ledgerRowId' : 'evidenceRowId']: 'bridge-evidence',
    rowKind: 'sourceRecord', evidenceState: 'CURRENT',
    sceneId: anchor.sceneId, startOffset: anchor.startOffset, endOffset: anchor.endOffset,
    quote: anchor.quote, currentEvidenceAnchor: anchor,
  };
  const projection = entity
    ? { state: 'ready', projectId, selectedEntityId: owner, evidenceLedger: { rows: [record] } }
    : { state: 'ready', projectId, selectedPairId: owner, evidencePacket: { rows: [record] } };
  const presentation = buildAtlasDossierLayoutPresentation({
    surfacePresentation: { selectedRowId: rowId, rows: [{ rowId, kind, title: 'Bridge', subtitle: 'Evidence' }] },
    [entity ? 'entityDossier' : 'relationDossier']: projection,
  });
  const link = presentation.dossier.typedLinks.find(entry => entry.kind === ATLAS_DEEP_LINK_KIND.EVIDENCE);
  assert.equal(link?.label, 'Locate evidence');
  const button = new EvidenceButton(link);
  const events = [];
  const query = Promise.withResolvers();
  const queryEntered = Promise.withResolvers();
  const document = new EventTarget();
  let click;
  let selection = [1, 2];
  let editorText = manuscript['scene-b'];
  // Run the editor's actual delegated listener and guards. The fixture owns
  // only the DOM, command bridge, scene adoption and editor selection ports.
  const sceneText = () => editorText;
  const sandbox = {
    Element: EvidenceButton, HTMLElement: EvidenceButton, AbortController, document, hashCanonicalValue,
    ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS,
    ATLAS_ENTITY_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER,
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    atlasWorkspace: { addEventListener(type, listener) { assert.equal(type, 'click'); click = listener; } },
    atlasWorkspaceContent: { contains: element => element === button },
    atlasDossierPresentationState: presentation,
    atlasEntityDossierState: entity ? projection : null,
    atlasRelationDossierState: entity ? null : projection,
    atlasSelectedEntityId: entity ? owner : '',
    atlasSelectedRelation: { pairId: entity ? '' : owner },
    atlasSurfaceSelectedRowId: rowId, atlasSurfacePosture: 'workspace',
    currentProjectId: projectId, currentDocumentId: 'scene-b', currentRightTab: 'atlas',
    currentAtlasSurface: kind.toLowerCase(), currentTreeContentPublicationId: 'publication-b',
    currentPeriodicBackupPublicationId: 'publication-b', atlasPublicationEpoch: 1,
    localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false, flowModeState: { active: false, dirty: false },
    isTiptapMode: false, editor: { isConnected: true },
    metadataUpdatePending: false, metadataUpdateInFlight: false, manualMapDraftOwnership: null,
    atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0,
    isNavigatorContextCommandAvailable: command => command === EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN,
    isProjectTreeDocumentId: id => Object.hasOwn(manuscript, id),
    async dispatchUiCommand(command, payload, options) {
      assert.equal(command, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
      assert.equal(payload.projectId, projectId);
      assert.equal(payload.atlasDossierLocate, true);
      assert.ok(options.isCurrentPresentation());
      events.push(['open', payload.nodeId]);
      if (adoptDestination) {
        editorText = manuscript[payload.nodeId];
        sandbox.currentDocumentId = payload.nodeId;
        sandbox.currentTreeContentPublicationId = 'publication-a';
        sandbox.currentPeriodicBackupPublicationId = 'publication-a';
        sandbox.atlasPublicationEpoch += 1;
        vm.runInContext('atlasDossierEvidenceRequest.onDestinationRefresh(Promise.resolve())', sandbox);
      }
      return { ok: true, value: { opened: true, projectId, documentId: payload.nodeId, editorPublicationId: 'publication-a' } };
    },
    async invokeWorkspaceQueryBridge(command, payload) {
      assert.equal(command, entity ? WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER : WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER);
      assert.equal(payload.projectId, projectId);
      assert.equal(entity ? payload.entityId : payload.pairId, owner);
      events.push(['query', sandbox.currentDocumentId]);
      queryEntered.resolve();
      if (holdQuery) await query.promise;
      return { ok: true, [entity ? 'atlasEntityDossier' : 'atlasRelationDossier']: projection };
    },
    composeDocumentContent: sceneText,
    parseDocumentContent: text => ({ text }),
    getPlainText: sceneText,
    focusEditorSurface: () => {
      events.push(['focus', sandbox.currentDocumentId]);
      return { performed: true };
    },
    setSelectionRange(start, end) {
      selection = [start, end];
      events.push(['select', sandbox.currentDocumentId, start, end, sceneText().slice(start, end)]);
    },
    updateStatusText: text => events.push(['status', text]),
    console: { error(message, error) { throw new Error(message, { cause: error }); } },
  };
  editorPort?.(sandbox, events);
  vm.createContext(sandbox);
  vm.runInContext(clickHandler, sandbox, { filename: 'editor.js (Atlas dossier)' });
  return {
    locate: () => click({ target: button }),
    scene: () => sandbox.currentDocumentId,
    text: sceneText,
    selection: () => selection,
    selectedRow: () => sandbox.atlasSurfaceSelectedRowId,
    editorEffects: () => events.filter(([event]) => event !== 'status'),
    queryEntered: queryEntered.promise,
    settleQuery: query.resolve,
    view: sandbox,
    chooseSelection() {
      selection = [10, 12];
      document.dispatchEvent(new Event('keydown'));
    },
  };
}

for (const kind of ['ENTITY', 'RELATION']) {
  test(kind + ' Locate opens the other scene and selects the exact current quote', async () => {
    const ui = await dossier(kind);
    const row = ui.selectedRow();
    assert.equal(ui.scene(), 'scene-b');
    await ui.locate();
    assert.deepEqual(ui.editorEffects(), [
      ['open', 'scene-a'], ['query', 'scene-a'], ['focus', 'scene-a'], ['select', 'scene-a', 3, 7, 'Anna'],
    ]);
    assert.equal(ui.scene(), 'scene-a');
    assert.equal(ui.text(), '🧭 Anna crossed the bridge.');
    assert.equal(ui.selectedRow(), row);
  });
}

test('Locate leaves the selection unchanged when the destination text has changed', async () => {
  const ui = await dossier('ENTITY', { changedText: true });
  const previous = ui.selection();
  await ui.locate();
  assert.deepEqual(ui.editorEffects(), [['open', 'scene-a'], ['query', 'scene-a']]);
  assert.deepEqual(ui.selection(), previous);
});

test('Dossier Locate fences the frame that actually applies focus and exact selection', async t => {
  const { commands } = require('@tiptap/core');
  const { EditorState, TextSelection } = require('@tiptap/pm/state');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const doc = oneParagraph('🧭 Anna crossed the bridge.');
  const originalFrame = Object.getOwnPropertyDescriptor(globalThis, 'requestAnimationFrame');
  t.after(() => {
    if (originalFrame) Object.defineProperty(globalThis, 'requestAnimationFrame', originalFrame);
    else delete globalThis.requestAnimationFrame;
  });

  async function observe(kind, beforeFrame, duringFocus) {
    const queued = Promise.withResolvers();
    const frames = [];
    const queue = callback => { frames.push(callback); queued.resolve(); return frames.length; };
    Object.defineProperty(globalThis, 'requestAnimationFrame', { value: queue, configurable: true });
    const effects = [];
    let active = {};
    let callbacks = 0;
    let view;
    let state = EditorState.create({ doc, selection: TextSelection.create(doc, 2, 3) });
    const targetView = {
      dom: { isConnected: true }, get state() { return state; },
      hasFocus: () => active === targetView.dom,
      focus() {
        effects.push(['focus', callbacks, view.currentPeriodicBackupPublicationId]);
        active = targetView.dom;
        duringFocus?.(view);
      },
    };
    const target = {
      view: targetView, isDestroyed: false, isEditable: true, get state() { return state; },
      commands: { scrollIntoView: () => true,
        focus: () => commands.focus()({ editor: target, view: targetView, tr: state.tr, dispatch: () => {} }) },
      chain() {
        const tr = state.tr;
        const command = name => (...args) => {
          commands[name](...args)({ editor: target, view: targetView, tr, dispatch: () => {} });
          return chain;
        };
        const chain = { focus: command('focus'), setTextSelection: command('setTextSelection'),
          scrollIntoView: command('scrollIntoView'),
          run() {
            if (tr.selectionSet) effects.push(['select', callbacks, view.currentPeriodicBackupPublicationId,
              textOffsetForPosition(doc, tr.selection.from), textOffsetForPosition(doc, tr.selection.to)]);
            state = state.apply(tr);
            return true;
          } };
        return chain;
      },
    };
    const ui = await dossier('ENTITY', { editorPort(sandbox) {
      view = sandbox;
      Object.assign(view, { isTiptapMode: true, primaryTiptapEditor: target, currentEditorInstance: target,
        requestAnimationFrame: queue, positionForTextOffset, notifyFormattingStateChange() {} });
      Object.defineProperty(view.document, 'activeElement', { get: () => active });
    } });
    vm.runInContext([
      editorSection('function focusEditorSurface(', '\nfunction normalizeProjectId('),
      editorSection('function setSelectionRange(', '\nfunction selectAllEditor('),
      editorSection('export function focusTiptapSurface(', '\nexport function getTiptapSelectionOffsets(', tiptap).replace(/^export /u, ''),
      editorSection('function getDocumentPositionForTextOffset(', '\nfunction createIpcSession(', tiptap),
      editorSection('export function setTiptapSelectionOffsets(', '\nexport function getTiptapPlainText(', tiptap).replace(/^export /u, ''),
    ].join('\n'), view);
    const locating = ui.locate();
    await Promise.race([queued.promise, locating]);
    assert.ok(frames.length, 'Locate reached a queued editor effect');
    const initiallyQueued = frames.length;
    const before = effects.slice();
    beforeFrame?.(view, target);
    while (frames.length) {
      callbacks++;
      frames.shift()();
      await Promise.resolve();
    }
    await locating;
    assert.equal(frames.length, 0);
    const result = { kind, initiallyQueued, callbacks, before, effects,
      selection: [textOffsetForPosition(doc, state.selection.from), textOffsetForPosition(doc, state.selection.to)] };
    t.diagnostic(JSON.stringify(result));
    return result;
  }

  const replacePublication = view => {
    assert.equal(view.currentDocumentId, 'scene-a');
    view.currentPeriodicBackupPublicationId = 'same-scene-new-publication';
    view.atlasPublicationEpoch += 1;
  };
  const stale = await observe('same-scene-republished-before-frame', replacePublication);
  const fresh = await observe('fresh');
  assert.deepEqual(stale.effects, [], 'A replaced publication cannot focus or select from a queued Locate');
  assert.deepEqual(stale.selection, [1, 2]);
  assert.equal(stale.callbacks, 1);
  assert.deepEqual(fresh.effects, [['focus', 1, 'publication-a'], ['select', 1, 'publication-a', 3, 7]]);
  assert.deepEqual(fresh.selection, [3, 7]);
  assert.equal(fresh.callbacks, 1);

  for (const [kind, invalidate] of [
    ['row-withdrawn', view => { view.atlasDossierPresentationState = null; }],
    ['pointer-down', view => view.document.dispatchEvent(new Event('pointerdown'))],
    ['key-down', view => view.document.dispatchEvent(new Event('keydown'))],
    ['dirty', view => { view.localDirty = true; }],
    ['detached', (_, target) => { target.view.dom.isConnected = false; }],
    ['editor-view-replaced', (_, target) => { target.view = { ...target.view }; }],
  ]) {
    const declined = await observe(kind, invalidate);
    assert.equal(declined.callbacks, 1);
    assert.deepEqual(declined.effects, []);
    assert.deepEqual(declined.selection, [1, 2]);
  }
  for (const [kind, invalidate] of [
    ['publication-changed-during-focus', replacePublication],
    ['row-withdrawn-during-focus', view => { view.atlasDossierPresentationState = null; }],
    ['dirty-during-focus', view => { view.localDirty = true; }],
  ]) {
    const focusInvalidated = await observe(kind, undefined, invalidate);
    assert.equal(focusInvalidated.callbacks, 1);
    assert.deepEqual(focusInvalidated.effects, [['focus', 1, 'publication-a']]);
    assert.deepEqual(focusInvalidated.selection, [1, 2]);
  }
});

test('an open receipt alone cannot select a quote before editor content is adopted', async () => {
  const ui = await dossier('ENTITY', { adoptDestination: false });
  const previous = ui.selection();
  await ui.locate();
  assert.equal(ui.scene(), 'scene-b');
  assert.equal(ui.text(), 'Mira waits at the gate.');
  assert.deepEqual(ui.editorEffects(), [['open', 'scene-a']]);
  assert.deepEqual(ui.selection(), previous);
});

test('a newer editor interaction keeps its selection when an older Locate reply arrives', async () => {
  const ui = await dossier('RELATION', { holdQuery: true });
  const locating = ui.locate();
  assert.equal(await Promise.race([ui.queryEntered.then(() => true), locating.then(() => false)]), true);
  ui.chooseSelection();
  ui.settleQuery();
  await locating;
  assert.deepEqual(ui.editorEffects(), [['open', 'scene-a'], ['query', 'scene-a']]);
  assert.deepEqual(ui.selection(), [10, 12]);
});

function mountPublishedDossier({ projectId, entityId, sceneId, projection, api, bridges, withdraw,
  range = [3, 7], initialRefreshGate, savedEvidenceId }) {
  const { ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
    positionForTextOffset, textOffsetForPosition, getAtlasDossierSavedReattachments } = api;
  const rowId = 'entity:' + entityId;
  const presentation = dossier => buildAtlasDossierLayoutPresentation({
    surfacePresentation: { selectedRowId: rowId, rows: [{ rowId, kind: 'ENTITY', title: 'Anna', subtitle: 'Evidence' }] },
    entityDossier: dossier, projectId,
  });
  const row = savedEvidenceId
    ? projection.evidenceLedger.sourceRecords.find(item => item.ledgerRowId === savedEvidenceId)
    : projection.evidenceLedger.rows.find(item => item.sceneId === sceneId && item.rowKind === 'observation');
  assert.deepEqual([row?.quote, row?.startOffset, row?.endOffset], ['Anna', ...range]);
  const initial = presentation(projection);
  const link = initial.dossier.typedLinks.find(item => item.kind === ATLAS_DEEP_LINK_KIND.EVIDENCE && item.targetId === row.ledgerRowId);
  assert.ok(link, savedEvidenceId ? 'The retained source record must have its own Locate link outside Exact evidence' : 'Locate link');
  if (savedEvidenceId) assert.equal(link.label, 'Найти сохранённую привязку');
  const button = new EvidenceButton(link);
  const effects = [];
  const explicitQueryRead = Promise.withResolvers();
  let click, receive, manuscript, readSnapshot;
  let refresh = Promise.resolve();
  let firstRefresh = true;
  let withdrawn = false;
  const statuses = [];
  let selection = [1, 2];
  const getText = () => manuscript.text;
  const noop = () => {};
  const tiptapView = { dom: { isConnected: true }, state: {}, hasFocus: () => true };
  const select = (start, end) => {
    selection = [start, end];
    effects.push(['select', view.currentDocumentId, start, end, getText().slice(start, end)]);
  };
  const tiptapEditor = {
    isDestroyed: false, isEditable: true, view: tiptapView,
    chain() {
      let range;
      const chain = {
        setTextSelection(selection) { range = selection; return chain; },
        scrollIntoView: () => chain,
        run() {
          select(textOffsetForPosition(tiptapView.state.doc, range.from), textOffsetForPosition(tiptapView.state.doc, range.to));
          return true;
        },
      };
      return chain;
    },
  };
  const view = {
    Element: EvidenceButton, HTMLElement: EvidenceButton, AbortController, document: new EventTarget(),
    hashCanonicalValue, ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS,
    ATLAS_ENTITY_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER,
    atlasWorkspace: { addEventListener(type, fn) { assert.equal(type, 'click'); click = fn; } },
    atlasWorkspaceContent: { contains: element => element === button },
    atlasDossierPresentationState: initial, atlasEntityDossierState: projection,
    atlasSelectedEntityId: entityId, atlasSurfaceSelectedRowId: rowId, atlasSurfacePosture: 'workspace',
    currentProjectId: projectId, currentDocumentId: null, currentDocumentKind: null,
    currentRightTab: 'atlas', currentAtlasSurface: 'entity', atlasPublicationEpoch: 0,
    currentTreeContentPublicationId: '', currentPeriodicBackupPublicationId: '', editorTextPublicationSequence: 0,
    localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false, flowModeState: { active: false, dirty: false },
    metadataUpdatePending: false, metadataUpdateInFlight: false, manualMapDraftOwnership: null,
    atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0,
    initialDocumentAdopted: true, isTiptapMode: true, primaryTiptapEditor: tiptapEditor,
    positionForTextOffset, requestAnimationFrame: queueMicrotask, getAtlasDossierSavedReattachments,
    editor: { isConnected: true }, toolbarConfiguratorProjectId: projectId,
    activeDocumentRevealRequested: false, projectSearchReplacePending: null, projectSearchState: { sequence: 0 }, leftSearchInput: null,
    projectSearchRefreshTimer: null, projectSearchWorkspace: null, treeDetachedOrigin: null,
    currentMetadataBaselineHash: '', metaEnabled: false, currentMeta: null, currentCards: null, plainTextBuffer: '',
    wordCommentDraft: false, wordCommentBusy: false, manuscriptDrafts: new Map(), notesMutationPending: false,
    storyDrafts: new Map(), storyMutationPending: false,
    isNavigatorContextCommandAvailable: id => id === EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN,
    dispatchUiCommand: bridges.open,
    async invokeWorkspaceQueryBridge(...args) {
      try { return await bridges.query(...args); } finally { explicitQueryRead.resolve(); }
    },
    parseDocumentContent: parseObservablePayload,
    setTiptapDocumentSnapshot(snapshot) {
      manuscript = snapshot;
      tiptapView.state = { doc: snapshot.doc ? textSchema.nodeFromJSON(snapshot.doc) : oneParagraph(snapshot.text) };
      return true;
    },
    composeDocumentContent: () => composeObservablePayload({ doc: manuscript.doc, text: manuscript.text }),
    getPlainText: getText, getActiveBookProfile: () => null,
    getSelectionOffsets: () => ({ start: selection[0], end: selection[1] }),
    getTiptapImageInsertionPosition: () => null, getTiptapRootSplitBoundary: () => null,
    getTiptapCommentEditIntentsJson: () => null,
    statusElement: null,
    focusEditorSurface: () => {
      effects.push(['focus', view.currentDocumentId]);
      return { performed: true };
    },
    setSelectionRange: select,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21',
      electronAPI: { onEditorSetText(fn) { receive = fn; }, onEditorSnapshotRequest(fn) { readSnapshot = fn; },
        onEditorTextRequest: noop, sendEditorSnapshotResponse(id, snapshot) { view.lastSnapshot = { id, snapshot }; } } },
    refreshActiveAtlasSurface() {
      const withdrawAtDestination = withdraw && view.currentDocumentId === sceneId;
      const gate = firstRefresh && initialRefreshGate;
      firstRefresh = false;
      refresh = bridges.query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId, entityId, limit: 8 }).then(async current => {
        if (gate) await gate;
        assert.equal(current.ok, true, JSON.stringify(current));
        const dossier = current.atlasEntityDossier;
        if (withdrawAtDestination) {
          await explicitQueryRead.promise;
          dossier.evidenceLedger.rows = dossier.evidenceLedger.rows.filter(item => item.ledgerRowId !== row.ledgerRowId);
          withdrawn = true;
        }
        view.atlasEntityDossierState = dossier;
        view.atlasDossierPresentationState = presentation(dossier);
      });
      return refresh;
    },
    revealActiveDocumentAncestors: () => ({ found: false }),
    reviewSurfaceResolveIncomingPayload: () => null, recordDocxOpeningPublication: () => null,
    shouldUseCentralSheetLargePayloadFastPath: () => false,
    updateStatusText: text => statuses.push(text),
    console: { error(message, error) { throw new Error(message, { cause: error }); } },
  };
  for (const name of [
    'cancelLinkDialog', 'invalidateProjectArchiveImport', 'clearProjectSearchSaveFailureStatus',
    'resetOrdinarySavePresentation', 'renderProjectSearchResults', 'clearFlowModeState',
    'clearPendingMetadataUpdate', 'clearPeriodicBackupStatus', 'applyIncomingBookProfile',
    'setReviewSurfaceState', 'clearCentralSheetLargePayloadFastPath', 'resetCentralSheetStripForIncomingPayload',
    'updateMetaInputs', 'updateMetaVisibility', 'updateCardsList', 'updateWordCount', 'scheduleCentralSheetStripProofRefresh',
    'showEditorPanelFor', 'renderTree', 'updateSaveStateText', 'refreshManuscriptNoteReferences', 'refreshVisibleCommentProjection',
    'updatePerfHintText', 'updateInspectorSnapshot', 'refreshMetadataInspector', 'applyPendingProjectSearchJump',
    'hydrateFullEnvironmentForProject',
  ]) view[name] = noop;
  vm.createContext(view);
  vm.runInContext([
    clickHandler,
    editorSection('function normalizeProjectId(', '\nfunction getActiveDocumentTitleStorageKey('),
    editorSection('function isProjectTreeDocumentId(', '\nfunction findTreeNodeById('),
    editorSection('function invalidateAtlasPublications(', '\nfunction captureAtlasPublication('),
    editorSection('function composeEditorSnapshot(', '\n}').concat('\n}'),
    editorSection('function rememberOrdinarySaveAttempt(', '\n}').concat('\n}'),
    editorSection('function acceptPeriodicBackupPublication(', '\nif (window.electronAPI) {'),
    editorSection('  window.electronAPI.onEditorSetText((payload) => {', '\n  window.electronAPI.onEditorSetFontSize('),
  ].join('\n'), view, { filename: 'editor.js (registered Dossier publication)' });
  return {
    receive,
    locate: () => click({ target: button }),
    effects,
    statuses,
    evidenceId: row.ledgerRowId,
    wasWithdrawn: () => withdrawn,
    view,
    awaitRefresh: () => refresh,
    snapshot() {
      readSnapshot({ requestId: 'read-accepted-publication', periodicBackupSnapshot: true });
      return view.lastSnapshot.snapshot;
    },
  };
}

test('Dossier Locate finds a saved reattachment outside Exact evidence', async () => {
  const { CORE_COMMAND_IDS: ids, createInitialCoreState, reduceCoreState } = await import('../../src/core/runtime.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasTextAnchorPacket } = await import('../../src/derived/atlas/atlasTextAnchorNormalization.mjs');
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const { EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation, getAtlasDossierSavedReattachments } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
    getAtlasDossierSavedReattachments, positionForTextOffset, textOffsetForPosition };
  const projectId = 'saved-reattachment-locate', entityId = 'anna';
  const sceneId = 'tree-node-' + 'a'.repeat(32), originId = 'tree-node-' + 'b'.repeat(32);
  const original = 'Anna walks.', text = 'Now Anna Anna.', aId = 'decision-review', bId = 'decision-neighbor';
  const transaction = (state, type, payload) => {
    const result = reduceCoreState(state, { type, payload: { projectId, ...payload } });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return result.state;
  };
  const anchor = (sceneId, sceneText, startOffset, endOffset) => buildAtlasTextAnchorPacket({
    projectId, sceneId, entityId, termId: 'anna', sceneText, startOffset, endOffset,
  }).evidenceAnchor;
  let before = transaction(createInitialCoreState(), ids.PROJECT_CREATE, { sceneId, title: 'Saved reattachment' });
  before = transaction(before, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text: original });
  before = transaction(before, ids.ATLAS_ENTITY_CREATE, { entityId, entityKind: 'character', name: 'Anna' });
  const old = anchor(sceneId, original, 0, 4), current = anchor(sceneId, text, 4, 8);
  for (const decisionId of [aId, bId]) before = transaction(before, ids.ATLAS_MENTION_CONFIRM,
    { sceneId, entityId, decisionId, mentionId: old.anchorId, evidenceAnchor: old });
  before = transaction(before, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text });
  const project = before.data.projects[projectId];
  const neighbors = Array.from({ length: 6 }, (_, index) => 'neighbor-' + index);
  project.sceneOrder = [sceneId, ...neighbors];
  for (const id of neighbors) project.scenes[id] = { id, title: id, text: 'Anna waits.' };
  const save = (state, sourceRecordId, reattachmentId, staleEvidenceAnchor = old, newEvidenceAnchor = current) =>
    transaction(state, ids.ATLAS_EVIDENCE_REATTACH, {
      sourceRecordKind: 'decision', sourceRecordId, reattachmentId,
      expectedSourceRecordHash: hashCanonicalValue(state.data.projects[projectId].atlas.decisions[sourceRecordId]),
      staleEvidenceAnchor, newEvidenceAnchor, reason: 'author-reviewed',
    });
  const capabilitySnapshot = { platformId: 'node', capabilities: {
    atlasMentionIndex: true, 'atlas.mentionIndex': true, atlasEntityDossier: true,
    atlasObservationAggregate: true, atlasTemporalContinuity: true, atlasEvidenceReattachmentInbox: true,
  } };
  const read = coreState => {
    const reply = deriveAtlasEntityDossier({ coreState, params: { projectId, entityId, limit: 8 }, capabilitySnapshot });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    return reply.value;
  };
  const ledgerRowId = 'atlas-ledger-source:decision:' + aId;
  const accepted = save(before, aId, 'reattachment-a');
  const published = read(accepted);
  const savedA = result => result.evidenceLedger.sourceRecords.find(row => row.ledgerRowId === ledgerRowId);
  assert.deepEqual([published.summary.currentEvidenceCount, published.evidenceLedger.rows.some(row => row.ledgerRowId === ledgerRowId),
    savedA(published).evidenceAnchor, savedA(published).currentEvidenceAnchor], [8, false, old, current]);
  const changedId = read(save(accepted, aId, 'reattachment-a-later'));
  assert.deepEqual(savedA(changedId), { ...savedA(published), reattachmentId: 'reattachment-a-later' });
  let crowded = accepted;
  const ordinary = anchor(neighbors[0], 'Anna waits.', 0, 4);
  for (let index = 0; index < 7; index++) crowded = transaction(crowded, ids.ATLAS_MENTION_CONFIRM, {
    sceneId: neighbors[0], entityId, decisionId: 'ordinary-' + index, mentionId: ordinary.anchorId, evidenceAnchor: ordinary,
  });
  const partialA = read(crowded), partialB = read(save(crowded, bId, 'reattachment-b'));
  assert.deepEqual([partialA.evidenceLedger.sourceRecordCount, partialA.evidenceLedger.sourceRecordsComplete,
    partialA.evidenceLedger.sourceRecords.at(-1).ledgerRowId], [9, false, ledgerRowId]);
  const nearby = partialB.evidenceLedger.sourceRecords.at(-1);
  assert.deepEqual([partialB.evidenceLedger.sourceRecordCount, partialB.evidenceLedger.sourceRecordsComplete, savedA(partialB),
    nearby.sourceRecordId, nearby.currentEvidenceAnchor], [9, false, undefined, bId, current]);

  const content = value => composeObservablePayload({ doc: buildParagraphDocumentFromText(value) });
  const manuscript = content(text);
  assert.ok(manuscript.includes('[doc-v2 '));
  const publication = (documentId, value, id) => ({ projectId, documentId, kind: 'scene', content: content(value),
    periodicBackupPublicationId: id });
  const target = publication(sceneId, text, 'saved-target-publication');
  const ordinaryOrigin = publication(originId, 'Another scene.', 'saved-origin-publication');

  const { ATLAS_SURFACE_POSTURE, ATLAS_SURFACE_VIEW } = await import('../../src/core/atlas-surface-v1.mjs');
  const workspaceApi = {
    ...await import('../../src/renderer/atlasSurfacePresentationModel.mjs'),
    ...await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs'),
    ATLAS_DEEP_LINK_KIND, ATLAS_SURFACE_POSTURE, ATLAS_SURFACE_VIEW,
  };
  const measureFocus = (initial, fresh, options) => observeSavedDossierWorkspaceRefresh({
    projectId, entityId, sceneId, ledgerRowId, initial, fresh, api: workspaceApi, ...options,
  });
  const retained = await measureFocus(published, published, { redrawWhileLoading: true });
  const versionChanged = await measureFocus(published, changedId);
  const displaced = await measureFocus(partialA, partialB);
  const outside = await measureFocus(published, published, { moveOutside: true });
  const reopened = await measureFocus(published, published, { newOpening: true });
  const scope = await measureFocus(published, published, { focusAttribute: 'data-atlas-matrices-source-scope', focusId: 'BOOK' });
  const row = await measureFocus(published, published, { focusAttribute: 'data-atlas-row-id', focusId: 'entity:' + entityId });
  assert.equal(versionChanged.linkIds.includes(ledgerRowId), true);
  assert.equal(displaced.linkIds.includes(ledgerRowId), false);
  assert.equal(displaced.linkIds.includes(nearby.ledgerRowId), true);
  assert.deepEqual([retained.focus, versionChanged.focus, displaced.focus, outside.focus, reopened.focus, scope.focus, row.focus],
    [ledgerRowId, 'BODY', 'BODY', 'outside', 'BODY', 'BOOK', 'entity:' + entityId],
    'Accepted workspace refresh must restore focus to the same saved source only');
  assert.deepEqual([retained.calls, versionChanged.calls, displaced.calls, outside.calls, reopened.calls, scope.calls, row.calls],
    [[ledgerRowId], [], [], [], [], ['BOOK'], ['entity:' + entityId]]);

  const longQuote = '🦊👩‍💻a'.repeat(40);
  const longOriginal = 'p'.repeat(23) + ' ' + longQuote + ' ' + 's'.repeat(23);
  let longBook = transaction(createInitialCoreState(), ids.PROJECT_CREATE, { sceneId, title: 'Saved reattachment' });
  longBook = transaction(longBook, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text: longOriginal });
  longBook = transaction(longBook, ids.ATLAS_ENTITY_CREATE, { entityId, entityKind: 'character', name: 'Anna' });
  const longAnchor = anchor(sceneId, longOriginal, 24, 344);
  assert.deepEqual([longAnchor.quote.length, longAnchor.prefixSelector.length, longAnchor.suffixSelector.length], [320, 24, 24]);
  for (const decisionId of [aId, bId]) longBook = transaction(longBook, ids.ATLAS_MENTION_CONFIRM,
    { sceneId, entityId, decisionId, mentionId: longAnchor.anchorId, evidenceAnchor: longAnchor });
  longBook = transaction(longBook, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text });
  const longProject = longBook.data.projects[projectId];
  longProject.sceneOrder = [sceneId, ...neighbors];
  for (const id of neighbors) longProject.scenes[id] = { id, title: id, text: 'Anna waits.' };
  for (const [sourceRecordId, reattachmentId] of [[aId, 'long-a'], [bId, 'long-b']]) {
    longBook = transaction(longBook, ids.ATLAS_EVIDENCE_REATTACH, { sourceRecordKind: 'decision', sourceRecordId, reattachmentId,
      expectedSourceRecordHash: hashCanonicalValue(longBook.data.projects[projectId].atlas.decisions[sourceRecordId]),
      staleEvidenceAnchor: longAnchor, newEvidenceAnchor: current, reason: 'author-reviewed' });
  }
  const bothLong = read(longBook), labelled = await measureFocus(bothLong, bothLong);
  const savedButtons = labelled.buttons.filter(button => button.id.startsWith('atlas-ledger-source:'));
  assert.deepEqual(savedButtons.map(({ id, role, start, end }) => [id, role, start, end]),
    [[nearby.ledgerRowId, 'ATLAS_EVIDENCE', '4', '8'], [ledgerRowId, 'ATLAS_EVIDENCE', '4', '8']]);
  assert.match(savedButtons[0].name, /Источник 1/u);
  assert.match(savedButtons[1].name, /Источник 2/u);
  for (const button of savedButtons) {
    const excerpt = button.name.match(/исходно (.+) · \[24, 344\)/u)?.[1];
    assert.match(excerpt, /🦊👩‍💻a/u);
    assert.match(excerpt, /(?:🦊|👩‍💻|a)…$/u);
    assert.doesNotMatch(button.name, /[\uD800-\uDFFF]/u);
    assert.ok(button.detailLength <= 320);
    assert.match(button.name, /\[4, 8\)$/u);
  }
  const ordinaryButton = labelled.buttons.find(button => button.sceneId === sceneId && button.start === '9' && button.end === '13');
  assert.match(ordinaryButton?.name, /^Locate evidence /u);

  function overlappingSources(secondText) {
    let sourceBook = transaction(createInitialCoreState(), ids.PROJECT_CREATE, { sceneId, title: 'Saved reattachment' });
    sourceBook = transaction(sourceBook, ids.ATLAS_ENTITY_CREATE, { entityId, entityKind: 'character', name: 'Anna' });
    const originals = new Map();
    for (const [decisionId, originalText] of [[aId, original], [bId, secondText]]) {
      sourceBook = transaction(sourceBook, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text: originalText });
      const evidenceAnchor = anchor(sceneId, originalText, 0, 4);
      originals.set(decisionId, evidenceAnchor);
      sourceBook = transaction(sourceBook, ids.ATLAS_MENTION_CONFIRM,
        { sceneId, entityId, decisionId, mentionId: evidenceAnchor.anchorId, evidenceAnchor });
    }
    sourceBook = transaction(sourceBook, ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text });
    const sourceProject = sourceBook.data.projects[projectId];
    sourceProject.sceneOrder = [sceneId, ...neighbors];
    for (const id of neighbors) sourceProject.scenes[id] = { id, title: id, text: 'Anna waits.' };
    const acceptedA = save(sourceBook, aId, 'overlap-a', originals.get(aId));
    const acceptedBoth = save(acceptedA, bId, 'overlap-b', originals.get(bId));
    return {
      projection: read(acceptedBoth),
      changeB: () => read(save(acceptedBoth, bId, 'overlap-b-new', originals.get(bId))),
      separateB: () => read(save(acceptedA, bId, 'separate-b', originals.get(bId), anchor(sceneId, text, 9, 13))),
    };
  }
  const exactBId = nearby.ledgerRowId;
  const equalContexts = overlappingSources(original).projection;
  const hiddenContext = overlappingSources('Anna walks\u200B.');
  const overlap = hiddenContext.projection;
  const oldSuffix = (projection, id) => projection.evidenceLedger.sourceRecords.find(record => record.ledgerRowId === id).evidenceAnchor.suffixSelector;
  assert.equal(oldSuffix(overlap, ledgerRowId), ' walks.');
  assert.equal(oldSuffix(overlap, exactBId), ' walks\u200B.');
  const typedSources = async (projection) => (await measureFocus(projection, projection)).buttons
    .filter(button => [ledgerRowId, exactBId].includes(button.id));
  const evidenceOrdinal = button => button.name.match(/Источник (\d+)/u)?.[1];
  assert.deepEqual((await typedSources(equalContexts)).map(evidenceOrdinal), ['1', '2']);
  const overlappingButtons = await typedSources(overlap);
  assert.deepEqual(overlappingButtons.map(button => [button.id, evidenceOrdinal(button), button.role, button.start, button.end]),
    [[exactBId, '1', 'ATLAS_EVIDENCE', '4', '8'], [ledgerRowId, '2', 'ATLAS_EVIDENCE', '4', '8']],
    'Saved sources sharing a destination must have distinct visible ordinals even with an invisible context difference');

  const reversedSourceRecords = {
    ...overlap,
    evidenceLedger: { ...overlap.evidenceLedger, sourceRecords: [...overlap.evidenceLedger.sourceRecords].reverse() },
  };
  assert.deepEqual((await typedSources(reversedSourceRecords)).map(button => [button.id, evidenceOrdinal(button)]),
    [[ledgerRowId, '2'], [exactBId, '1']]);
  assert.deepEqual((await typedSources(hiddenContext.separateB())).map(button => [button.start, button.end, evidenceOrdinal(button)]),
    [['9', '13', undefined], ['4', '8', undefined]]);
  const revisedB = hiddenContext.changeB();
  const changedOwner = await measureFocus(overlap, revisedB, { focusId: exactBId });
  assert.deepEqual([changedOwner.focus, changedOwner.calls], ['BODY', []]);

  async function locate({ initial = published, fresh = initial, saved = true, otherScene = false, change,
    reject = false, expectedReads = saved ? 1 : 0, savedEvidenceId = ledgerRowId }) {
    let ui, opens = 0, reads = 0, established = false;
    const targetEffect = [['focus', sceneId], ['select', sceneId, 4, 8, 'Anna']];
    ui = mountPublishedDossier({ projectId, entityId, sceneId, projection: structuredClone(initial), api, range: [4, 8],
      ...(saved ? { savedEvidenceId } : {}), bridges: {
        async open(id, payload, options) {
          opens++;
          assert.ok(otherScene && options.isCurrentPresentation());
          assert.deepEqual([id, { ...payload }], [EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN,
            { projectId, nodeId: sceneId, atlasDossierLocate: true }]);
          ui.receive(target);
          return { ok: true, value: { opened: true, projectId, documentId: sceneId,
            editorPublicationId: target.periodicBackupPublicationId } };
        },
        async query(id, payload) {
          assert.deepEqual([id, { ...payload }], [WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId, entityId, limit: 8 }]);
          if (established) reads++;
          if (established && change === 'read-error') return { ok: false };
          if (established && change === 'publication') ui.view.currentTreeContentPublicationId = 'replaced-in-query';
          if (established && change === 'generation') ui.view.localEditGeneration++;
          if (established && change === 'owner') ui.view.atlasSelectedEntityId = 'another-entity';
          if (established && change === 'project') ui.view.currentProjectId = 'another-project';
          return { ok: true, atlasEntityDossier: structuredClone(established ? fresh : initial) };
        },
      } });
    ui.receive(otherScene ? ordinaryOrigin : target);
    await ui.awaitRefresh();
    const before = ui.snapshot();
    assert.deepEqual(before.selectionRange, { start: 1, end: 2 });
    if (change === 'dirty') ui.view.localDirty = true;
    if (change === 'text') ui.view.setTiptapDocumentSnapshot({
      doc: buildParagraphDocumentFromText('new ' + text), text: 'new ' + text,
    });
    const textBefore = ui.view.composeDocumentContent();
    established = true;
    await ui.locate();
    await ui.awaitRefresh();
    assert.equal(opens, otherScene ? 1 : 0);
    assert.equal(reads, expectedReads);
    assert.deepEqual(ui.effects, reject ? [] : targetEffect);
    assert.deepEqual(ui.view.getSelectionOffsets(), reject ? before.selectionRange : { start: 4, end: 8 });
    assert.equal(ui.view.composeDocumentContent(), otherScene ? manuscript : textBefore);
    if (!reject) assert.equal(ui.statuses.at(-1), 'Atlas exact evidence opened in the manuscript');
  }

  await locate({});
  await locate({ saved: false });
  await locate({ fresh: changedId, reject: true });
  await locate({ initial: overlap, fresh: revisedB });
  await locate({ initial: overlap, savedEvidenceId: exactBId });
  await locate({ initial: overlap, fresh: revisedB, savedEvidenceId: exactBId, reject: true });
  await locate({ initial: partialA });
  await locate({ initial: partialA, fresh: partialB, reject: true });
  await locate({ otherScene: true, expectedReads: 2 });
  await locate({ otherScene: true, fresh: changedId, reject: true, expectedReads: 2 });
  for (const change of ['publication', 'generation', 'owner', 'project', 'text', 'read-error']) {
    await locate({ change, reject: true });
  }
  await locate({ change: 'dirty', reject: true, expectedReads: 0 });
});

async function observeSavedDossierWorkspaceRefresh({ projectId, entityId, sceneId, ledgerRowId, initial, fresh, api,
  redrawWhileLoading = false, moveOutside = false, newOpening = false,
  focusAttribute = 'data-atlas-deep-link-target-id', focusId = ledgerRowId }) {
  const calls = [];
  class Element {
    children = [];
    dataset = {};
    attributes = {};
    textContent = '';
    parent = null;
    constructor(tag) { this.tag = tag; }
    appendChild(child) { child.parent = this; this.children.push(child); return child; }
    append(...children) { for (const child of children) this.appendChild(child); }
    contains(node) { return this === node || this.children.some(child => child.contains(node)); }
    set innerHTML(html) {
      assert.equal(html, '');
      if (this.contains(document.activeElement)) document.activeElement = document.body;
      for (const child of this.children) child.parent = null;
      this.children = [];
    }
    get isConnected() { return document.body.contains(this); }
    setAttribute(key, value) { this.attributes[key] = String(value); }
    getAttribute(key) {
      const field = key.startsWith('data-') ? key.slice(5).replace(/-([a-z])/gu, (_, char) => char.toUpperCase()) : '';
      return this.attributes[key] ?? this.dataset[field] ?? null;
    }
    querySelectorAll(selector) {
      const attr = /^\[([a-z-]+)\]$/u.exec(selector)?.[1];
      assert.ok(attr, selector);
      return this.children.flatMap(child => [
        ...(child.getAttribute(attr) !== null ? [child] : []), ...child.querySelectorAll(selector),
      ]);
    }
    focus(options) {
      assert.equal(this.isConnected, true);
      assert.deepEqual({ ...options }, { preventScroll: true });
      document.activeElement = this;
      calls.push(identity(this));
    }
  }
  const document = { body: new Element('body'), activeElement: null,
    createElement: tag => new Element(tag), querySelectorAll: selector => document.body.querySelectorAll(selector) };
  const identity = element => element === document.body ? 'BODY'
    : element.dataset.atlasDeepLinkTargetId || element.dataset.atlasRowId || element.dataset.atlasMatricesSourceScope;
  const workspace = new Element('section'), content = new Element('div'), external = new Element('button');
  external.dataset.atlasRowId = 'outside';
  document.body.append(workspace, external);
  workspace.appendChild(content);
  const reply = Promise.withResolvers();
  let requests = 0;
  const state = {
    ...api, HTMLElement: Element, document, window: { innerWidth: 1512, __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    atlasWorkspace: workspace, atlasWorkspaceContent: content, atlasWorkspaceMeta: null, atlasWorkspaceStatus: null,
    atlasEntityDossierHost: null, atlasRelationDossierState: {}, atlasEntityDossierState: initial,
    atlasSurfacePresentationState: null, atlasSurfaceSelectedRowId: 'entity:' + entityId,
    atlasDossierLod: 'CONTEXT', atlasSurfacePosture: api.ATLAS_SURFACE_POSTURE.FULL, atlasSurfaceView: api.ATLAS_SURFACE_VIEW.LIST,
    atlasOverviewState: { state: 'ready', projectId, topEntities: [{ entityId, name: 'Anna', entityKind: 'character' }] },
    atlasSelectedEntityId: entityId, atlasViewButtons: [], atlasMatricesState: {}, atlasMatricesSourceScope: { kind: 'BOOK' },
    atlasWorkspaceAssociationPublication: null, atlasPublicationEpoch: 1, atlasCommandPublicationSequence: 0,
    currentProjectId: projectId, currentDocumentId: sceneId, currentRightTab: 'atlas', currentAtlasSurface: 'entity',
    currentTreeContentPublicationId: 'workspace-focus', localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false,
    manualMapDraftOwnership: null, atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0, atlasQueryPublicationSequences: new Map(),
    ATLAS_ENTITY_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER,
    applyAtlasResolvedSurfaceBinding() {}, syncAtlasWorkspaceLayout() {},
    invokeWorkspaceQueryBridge(id, payload) {
      requests++;
      assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER);
      assert.deepEqual({ ...payload }, { projectId, entityId, limit: 8 });
      return reply.promise;
    },
  };
  const workspaceFunctions = [
    editorSection('let atlasDossierPresentationState = null;', '\nlet atlasEntityDossierState = {'),
    editorSection('function reviewSurfaceIsPlainObject(', '\nfunction reviewSurfaceText('),
    editorSection('function normalizeAtlasOverview(', '\nfunction appendAtlasOverviewMetric('),
    editorSection('function renderAtlasWorkspaceDossier(', '\nfunction renderAtlasWorkspaceTable('),
    editorSection('function isAtlasWorkspaceAuthoredVisible(', '\nfunction createAtlasWorkspaceAuthoredSource('),
    editorSection('function renderAtlasWorkspaceState(', '\nfunction setAtlasSurfacePosture('),
    editorSection('function captureAtlasPublication(', '\nfunction manualMapNumber('),
    editorSection('function normalizeAtlasEntityDossier(', '\nfunction selectAtlasEntity('),
    editorSection('function appendAtlasMatricesSourceScopeControls(', '\nfunction appendAtlasMatrixAuthoredAssociations('),
    '({ renderAtlasWorkspaceState, refreshAtlasEntityDossier })',
  ].join('\n');
  const entry = vm.runInNewContext(workspaceFunctions, state);
  entry.renderAtlasWorkspaceState();
  const old = content.querySelectorAll('[' + focusAttribute + ']').find(element => element.getAttribute(focusAttribute) === focusId);
  assert.ok(old, focusId);
  document.activeElement = old;
  if (newOpening) state.atlasPublicationEpoch++;
  const pending = entry.refreshAtlasEntityDossier();
  if (moveOutside) document.activeElement = external;
  if (redrawWhileLoading) entry.renderAtlasWorkspaceState();
  reply.resolve({ ok: true, atlasEntityDossier: fresh });
  await pending;
  assert.equal(requests, 1);
  assert.equal(state.atlasEntityDossierState.state, 'ready');
  assert.equal(old.isConnected, false);
  const buttons = content.querySelectorAll('[data-atlas-deep-link-target-id]').map(button => ({
    id: button.dataset.atlasDeepLinkTargetId, role: button.dataset.atlasDeepLinkKind, sceneId: button.dataset.atlasDeepLinkSceneId,
    start: button.dataset.atlasDeepLinkStart, end: button.dataset.atlasDeepLinkEnd,
    name: button.children.map(child => child.textContent).join(' '),
    detailLength: button.children[1].textContent.slice('evidence · '.length).length,
  }));
  return { focus: identity(document.activeElement), calls, linkIds: buttons.map(button => button.id), buttons };
}

test('registered Dossier Locate selects only the publication from its own Open', { timeout: 30000 }, async t => {
  const host = await openMain(t, { completeStartup: true });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const contents = host.window.webContents;
  const frame = contents.mainFrame = host.event().senderFrame;
  const invoke = (channel, id, payload) => host.handlers.get(channel)({ sender: contents, senderFrame: frame },
    createEnvelope(channel, id, payload));
  const rawCommand = (id, payload = {}) => invoke('ui:command-bridge', id, payload);
  const command = async (id, payload) => {
    const reply = await rawCommand(id, payload);
    assert.equal(reply.ok, true, JSON.stringify({ id, reply }));
    return reply.value;
  };
  const query = (id, payload) => invoke('ui:workspace-query-bridge', id, payload);
  const { projectId, documentId: first } = await command('cmd.project.lifecycle.create', { projectName: 'Locate publication proof' });
  const tree = await query(WORKSPACE_QUERY_IDS.PROJECT_TREE, { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree.error));
  const parentOfFirst = node => node.children?.some(child => child.nodeId === first) ? node
    : (node.children || []).map(parentOfFirst).find(Boolean);
  const parent = parentOfFirst(tree.root);
  assert.ok(parent);
  const { nodeId: second } = await command('cmd.project.tree.createNode',
    { projectId, parentNodeId: parent.nodeId, kind: 'scene', name: 'Same quote neighbor' });
  assert.notEqual(first, second);
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
    positionForTextOffset, textOffsetForPosition };
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const openScene = async nodeId => {
    const ordinary = await command(openId, { projectId, nodeId });
    assert.equal(ordinary.documentId, nodeId);
    assert.equal(Object.hasOwn(ordinary, 'editorPublicationId'), false);
    return structuredClone(host.editor);
  };
  const dossier = async () => {
    const result = await query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId, entityId, limit: 8 });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.atlasEntityDossier;
  };
  const source = '🧭 Anna crossed the bridge.';
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(source) });
  const scene = id => host.main.resolveProjectTreeNodeIdentity(id, projectId);
  const savedBodies = [];
  for (const documentId of [first, second]) {
    await openScene(documentId);
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, generation, plainText: source, content };
    const dirty = await invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await command('cmd.project.save');
    const { nodePath, manifestPath } = await scene(documentId);
    await readVerifiedProjectTransaction({ scenePath: nodePath, manifestPath });
    savedBodies.push(readFileSync(nodePath));
  }
  assert.deepEqual(savedBodies[0], savedBodies[1]);
  const entityId = 'locate-anna';
  await command('atlas.entity.create', { projectId, entityId, entityKind: 'character', name: 'Anna' });
  const prior = await openScene(first);
  assert.ok(prior.periodicBackupPublicationId);
  assert.equal(prior.documentId, first);
  const firstOriginalPath = (await scene(first)).nodePath;
  const secondPath = (await scene(second)).nodePath;

  async function locate(kind, options = {}) {
    const { from = second, to = first, deliver, omit, withdraw, beforeLocate } = options;
    const origin = await openScene(from);
    assert.equal(origin.documentId, from);
    assert.equal(origin.content, prior.content);
    const projection = await dossier();
    const sends = [];
    let rawReply, requested, actualOpen, openResult, bridgeError, active = false;
    const electronAPI = {
      async invokeUiCommandBridge({ commandId, payload, route }) {
        assert.equal(commandId, openId);
        assert.equal(route, 'command.bus');
        assert.equal(active, false);
        assert.equal(payload.atlasDossierLocate, true);
        requested = payload.nodeId;
        active = true;
        try {
          rawReply = await rawCommand(commandId, payload);
          if (!rawReply.ok) return rawReply;
          assert.equal(sends.length, 1);
          ui.receive(deliver === 'old' ? prior : deliver === 'origin' ? origin : sends[0]);
          if (omit) {
            const value = { ...rawReply.value };
            assert.ok(Object.hasOwn(value, omit));
            delete value[omit];
            return { ...rawReply, value };
          }
          return rawReply;
        } catch (error) {
          bridgeError = error.message;
          throw error;
        } finally { active = false; }
      },
    };
    registerProjectCommands({ registerCommand(spec, run) {
      if (spec.id === openId) actualOpen = run;
    } }, { electronAPI });
    assert.equal(typeof actualOpen, 'function');
    const ui = mountPublishedDossier({ projectId, entityId, sceneId: to, projection, api, withdraw,
      bridges: { query, async open(id, payload, options) {
        assert.equal(id, openId);
        assert.equal(options.isCurrentPresentation(), true);
        openResult = await actualOpen(payload);
        return openResult;
      } } });
    ui.receive(origin);
    await ui.awaitRefresh();
    const before = ui.snapshot();
    assert.equal(before.documentId, from);
    const send = contents.send;
    contents.send = function (channel, message) {
      if (active && channel === 'editor:set-text') {
        assert.equal(this, contents);
        assert.equal(contents.mainFrame, frame);
        sends.push(structuredClone(message));
      }
      return send.call(this, channel, message);
    };
    let mutation;
    try {
      mutation = await beforeLocate?.();
      await ui.locate();
      if (openResult?.ok !== true && withdraw) throw Error(JSON.stringify({ kind, openResult, bridgeError }));
      await ui.awaitRefresh();
    } finally { contents.send = send; }
    const accepted = ui.snapshot();
    assert.equal(bridgeError, undefined);
    assert.equal(requested, to);
    assert.ok(rawReply, JSON.stringify({ kind, openResult, statuses: ui.statuses }));
    const raw = rawReply.value ?? rawReply;
    assert.equal(accepted.projectId, projectId);
    if (beforeLocate) {
      assert.equal(rawReply.ok, false, JSON.stringify(rawReply));
      assert.ok([rawReply.reason, raw.error].includes('E_TREE_NODE_NOT_FOUND'), JSON.stringify(rawReply));
      assert.equal(sends.length, 0);
      assert.equal(accepted.documentId, from);
      assert.equal(accepted.periodicBackupPublicationId, before.periodicBackupPublicationId);
    } else {
      assert.equal(rawReply.ok, true, JSON.stringify(rawReply));
      assert.equal(sends.length, 1, JSON.stringify({ kind, openResult, statuses: ui.statuses }));
      const fresh = sends[0];
      assert.deepEqual([raw.documentId, fresh.documentId, fresh.projectId], [to, to, projectId]);
      assert.equal(fresh.content, prior.content);
      assert.ok(fresh.periodicBackupPublicationId);
      assert.notEqual(fresh.periodicBackupPublicationId, prior.periodicBackupPublicationId);
      assert.equal(raw.editorPublicationId, fresh.periodicBackupPublicationId);
      const delivered = deliver === 'old' ? prior : deliver === 'origin' ? origin : fresh;
      assert.equal(accepted.periodicBackupPublicationId, delivered.periodicBackupPublicationId);
      assert.equal(accepted.documentId, delivered.documentId);
    }
    const outcome = { kind, requested, rawId: raw.documentId ?? null, adopted: accepted.documentId,
      old: prior.periodicBackupPublicationId, sent: sends[0]?.periodicBackupPublicationId ?? null,
      receipt: raw.editorPublicationId ?? null, accepted: accepted.periodicBackupPublicationId,
      bridgeReason: openResult?.error?.reason ?? null, evidenceId: ui.evidenceId, withdrawn: ui.wasWithdrawn(),
      effects: ui.effects, before: before.selectionRange, selection: accepted.selectionRange };
    t.diagnostic(JSON.stringify(outcome));
    if (deliver || omit || withdraw || beforeLocate) {
      assert.deepEqual(ui.effects, []);
      assert.deepEqual(accepted.selectionRange, before.selectionRange);
      if (omit) assert.equal(outcome.bridgeReason, 'DOCUMENT_PUBLICATION_REQUIRED');
      if (withdraw) assert.equal(outcome.withdrawn, true);
    } else {
      assert.deepEqual(ui.effects, [['focus', to], ['select', to, 3, 7, 'Anna']]);
      assert.deepEqual(accepted.selectionRange, { start: 3, end: 7 });
    }
    return { ...outcome, mutation };
  }

  const fresh = await locate('fresh');
  await locate('old-only', { deliver: 'old' });
  await locate('wrong-scene-same-quote', { deliver: 'origin' });
  await locate('missing-raw-document-id', { omit: 'documentId' });
  await locate('missing-raw-publication-id', { omit: 'editorPublicationId' });
  await locate('withdrawn-after-destination-refresh', { withdraw: true });
  const neighbor = await locate('healthy-neighbor-after-refusals', { from: first, to: second });
  assert.notEqual(neighbor.evidenceId, fresh.evidenceId);

  const readTree = async () => {
    const result = await query(WORKSPACE_QUERY_IDS.PROJECT_TREE, { tab: 'roman' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result;
  };
  const { treeRevision } = await readTree();
  const rename = await command('cmd.project.tree.renameNode', { projectId, nodeId: first, name: 'Renamed destination',
    expectedTreeRevision: treeRevision });
  assert.equal(rename.nodeId, first);
  assert.equal(rename.changed, true);
  const renamed = (await scene(first)).nodePath;
  assert.notEqual(renamed, firstOriginalPath);
  assert.equal(fs.existsSync(firstOriginalPath), false);
  assert.equal((await locate('after-rename')).evidenceId, fresh.evidenceId);

  const roman = (await readTree()).root.children.find(node => node.kind === 'roman-root');
  assert.ok(roman);
  const chapter = await command('cmd.project.tree.createNode',
    { projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Moved destination chapter' });
  const move = await command('cmd.project.tree.moveNode', { projectId, nodeId: first, targetParentNodeId: chapter.nodeId,
    targetIndex: 0, expectedTreeRevision: (await readTree()).treeRevision });
  assert.equal(move.nodeId, first);
  assert.equal(move.moved, true);
  const moved = (await scene(first)).nodePath;
  assert.notEqual(moved, renamed);
  assert.equal(fs.existsSync(renamed), false);
  assert.deepEqual(readFileSync(moved), savedBodies[0]);
  assert.equal((await locate('after-move')).evidenceId, fresh.evidenceId);
  const secondAfterMove = (await scene(second)).nodePath;
  assert.equal(secondAfterMove, path.join(path.dirname(secondPath), '01_Same quote neighbor.txt'));
  assert.equal(fs.existsSync(secondPath), false);
  assert.deepEqual(readFileSync(secondAfterMove), savedBodies[1]);

  const afterDelete = await locate('retired-stale-link', { beforeLocate: () => command('cmd.project.tree.deleteNode', { projectId, nodeId: first }) });
  assert.equal(afterDelete.mutation.nodeId, first);
  assert.equal(afterDelete.mutation.removed, true);
  assert.equal(afterDelete.evidenceId, fresh.evidenceId);
  assert.equal(afterDelete.adopted, second);
  assert.equal((await dossier()).evidenceLedger.rows.some(row => row.ledgerRowId === fresh.evidenceId), false);
  assert.equal((await scene(second)).nodePath, secondAfterMove);
  assert.deepEqual(readFileSync(secondAfterMove), savedBodies[1]);
  const surviving = await dossier();
  assert.ok(surviving.evidenceLedger.rows.some(row => row.ledgerRowId === neighbor.evidenceId && row.sceneId === second));
  const healthyB = mountPublishedDossier({ projectId, entityId, sceneId: second, projection: surviving, api,
    bridges: { query, open: () => assert.fail('Current B must not dispatch another Open') } });
  healthyB.receive(await openScene(second));
  await healthyB.awaitRefresh();
  await healthyB.locate();
  assert.deepEqual(healthyB.effects, [['focus', second], ['select', second, 3, 7, 'Anna']]);
  assert.deepEqual(healthyB.snapshot().selectionRange, { start: 3, end: 7 });
  t.diagnostic(JSON.stringify({ kind: 'healthy-current-neighbor-after-delete', adopted: second, evidenceId: healthyB.evidenceId,
    effects: healthyB.effects, selection: healthyB.snapshot().selectionRange, paths: { renamed, moved, secondAfterMove } }));
});

function paragraphs(raw) {
  const parsed = parseObservablePayload(raw.toString('utf8'));
  assert.equal(parsed.issue, null);
  return parsed.doc.content.map(block => {
    assert.equal(block.type, 'paragraph');
    return block.content.map(node => node.text).join('');
  });
}

async function openSavedTopologyDossierBook(st, projectName, specs, entityId, openId) {
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const host = await openMain(st, { completeStartup: true });
  st.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await host.startup.ready;
  const contents = host.window.webContents;
  const frame = contents.mainFrame = host.event().senderFrame;
  const invoke = (channel, id, payload) => host.handlers.get(channel)({ sender: contents, senderFrame: frame },
    createEnvelope(channel, id, payload));
  const raw = (id, payload = {}) => invoke('ui:command-bridge', id, payload);
  const ok = async (id, payload) => {
    const reply = await raw(id, payload);
    assert.equal(reply.ok, true, JSON.stringify({ id, reply }));
    return reply.value;
  };
  const query = (id, payload) => invoke('ui:workspace-query-bridge', id, payload);
  const { projectId, documentId: first } = await ok('cmd.project.lifecycle.create', { projectName });
  const tree = async () => {
    const value = await query(WORKSPACE_QUERY_IDS.PROJECT_TREE, { tab: 'roman' });
    assert.equal(value.ok, true, JSON.stringify(value));
    assert.equal(value.projectId, projectId);
    return value;
  };
  const parentOf = (node, id) => node.children?.some(child => child.nodeId === id) ? node
    : (node.children || []).map(child => parentOf(child, id)).find(Boolean);
  const initialTree = await tree();
  const parent = parentOf(initialTree.root, first);
  assert.ok(parent);
  if (specs.some(spec => spec.chapter)) {
    // Number both default Imported entries before the fixture creates numbered siblings.
    const rename = async (nodeId, name) => {
      const { treeRevision } = await tree();
      const changed = await ok('cmd.project.tree.renameNode', { projectId, nodeId, name, expectedTreeRevision: treeRevision });
      assert.equal(changed.changed, true);
    };
    await rename(parent.nodeId, '01_Imported');
    await rename(first, '01_Left section');
    assert.equal(parentOf((await tree()).root, first).nodeId, parent.nodeId);
  }
  const ids = [first];
  if (specs[0].chapterFile) {
    const roman = initialTree.root.children.find(node => node.kind === 'roman-root');
    const chapter = await ok('cmd.project.tree.createNode',
      { projectId, parentNodeId: roman.nodeId, kind: 'chapter-file', name: 'First chapter' });
    ids.unshift(chapter.nodeId);
  }
  for (const spec of specs.slice(ids.length)) {
    let parentNodeId = parent.nodeId;
    if (spec.chapter) {
      const roman = (await tree()).root.children.find(node => node.kind === 'roman-root');
      assert.ok(roman);
      const chapter = await ok('cmd.project.tree.createNode',
        { projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: spec.chapter });
      parentNodeId = chapter.nodeId;
    }
    const { nodeId } = await ok('cmd.project.tree.createNode',
      { projectId, parentNodeId, kind: 'scene', name: spec.name });
    ids.push(nodeId);
  }
  assert.equal(new Set(ids).size, specs.length);
  const scene = id => host.main.resolveProjectTreeNodeIdentity(id, projectId);
  const { manifestPath } = await scene(first);
  const root = path.dirname(manifestPath);
  const manifest = () => JSON.parse(readFileSync(manifestPath, 'utf8'));
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors') });
  const saved = async id => {
    const { nodePath } = await scene(id);
    const wp201 = await readVerifiedProjectTransaction({ scenePath: nodePath, manifestPath,
      verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId }) });
    const bytes = readFileSync(nodePath);
    assert.equal(wp201.sceneDigest, sha(bytes));
    return { id, nodePath, wp201, bytes, markerSha: sha(readFileSync(commitPathFor(nodePath))) };
  };
  const openScene = async id => {
    const reply = await ok(openId, { projectId, nodeId: id });
    assert.equal(reply.documentId, id);
    assert.equal(host.editor.documentId, id);
    assert.equal(host.editor.projectId, projectId);
    return structuredClone(host.editor);
  };
  const acks = [];
  const replacement = [];
  const send = contents.send;
  contents.send = function(channel, message) {
    if (channel === 'set-dirty' && message?.ack?.kind === 'SAVED') acks.push(message.ack.savedGeneration);
    if (channel === 'editor:set-text' && message?.treeContentReplacement === true) replacement.push(structuredClone(message));
    return send.call(this, channel, message);
  };
  for (const [index, id] of ids.entries()) {
    const { blocks } = specs[index];
    await openScene(id);
    const generation = host.editor.generation + 1;
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(blocks.join('\n')) });
    host.editor = { ...host.editor, generation, content, plainText: blocks.join('\n') };
    assert.equal((await invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
    await ok('cmd.project.save');
    assert.equal(acks.at(-1), generation);
    assert.deepEqual(paragraphs((await saved(id)).bytes), blocks);
  }
  const dossier = async () => {
    const reply = await query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId, entityId, limit: 8 });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.atlasEntityDossier;
  };
  return { host, contents, invoke, raw, ok, query, tree, parentOf, ids, projectId, root, manifest, manifestPath, saved, openScene, dossier, acks, replacement };
}

test('registered Split retires the old Dossier range without selecting an identical neighbor', { timeout: 30000 }, async t => {
  const { EditorState, TextSelection } = require('@tiptap/pm/state');
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
    positionForTextOffset, textOffsetForPosition };
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const leftText = 'The lamps go out.';
  const quotedText = '🧭 Anna crossed the bridge.';
  const oldRange = [leftText.length + 4, leftText.length + 8];
  const splitId = 'cmd.project.tree.splitScene';
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const entityId = 'split-locate-anna';

  async function book(st, projectName) {
    const f = await openSavedTopologyDossierBook(st, projectName, [
      { blocks: [leftText, quotedText] }, { name: 'Same quote B', blocks: [quotedText] },
    ], entityId, openId);
    const { host, openScene, tree, projectId, ids: [first, neighbor] } = f;
    async function prepareSplit() {
      const publication = await openScene(first);
      const parsed = parseObservablePayload(publication.content);
      assert.equal(parsed.issue, null);
      const initial = EditorState.create({ doc: textSchema.nodeFromJSON(parsed.doc) });
      assert.equal(initial.doc.childCount, 2);
      const position = initial.doc.firstChild.nodeSize + 1;
      const state = initial.apply(initial.tr.setSelection(TextSelection.create(initial.doc, position)));
      const boundary = structuredClone(vm.runInNewContext(
        editorSection('export function getTiptapRootSplitBoundary()', '\n}', tiptap).replace(/^export /u, '')
          + '\n}\ngetTiptapRootSplitBoundary()', {
          currentEditorInstance: { state }, document: {}, getFocusedManuscriptBodyEditor: () => null,
        }));
      const offset = textOffsetForPosition(state.doc, position);
      assert.deepEqual(boundary, { boundaryRootIndex: 1, position: leftText.length + 3 });
      assert.equal(offset, leftText.length + 1);
      host.editor = { ...host.editor, selectionRange: { start: offset, end: offset }, rootSplitBoundary: boundary };
      const treeRevision = (await tree()).treeRevision;
      const expectedTreeContentPublicationId = publication.treeContentPublicationId || '';
      assert.ok(publication.periodicBackupPublicationId);
      assert.ok(Number.isSafeInteger(publication.generation) && publication.generation > 0);
      return { projectId, nodeId: first, expectedDocumentId: first, expectedTreeRevision: treeRevision,
        expectedGeneration: publication.generation, expectedTreeContentPublicationId, boundaryRootIndex: 1, name: 'Right section' };
    }
    return { ...f, first, neighbor, prepareSplit };
  }

  await t.test('stale-generation intent refuses before persistence in a separate book', async st => {
    const f = await book(st, 'Split admission refusal');
    const intent = await f.prepareSplit();
    const roster = () => fs.readdirSync(f.root, { recursive: true }).sort().map(relative => {
      const entry = path.join(f.root, relative);
      const info = fs.lstatSync(entry);
      assert.ok(info.isFile() || info.isDirectory());
      return [relative, info.isDirectory() ? 'directory' : sha(readFileSync(entry))];
    });
    const before = roster();
    const editorBefore = structuredClone(f.host.editor);
    const acks = [...f.acks];
    const reply = await f.raw(splitId, { ...intent, expectedGeneration: intent.expectedGeneration - 1 });
    assert.equal(reply.ok, false, JSON.stringify(reply));
    assert.ok([reply.reason, reply.code, reply.value?.error?.code].includes('E_TREE_TOPOLOGY_SELECTION_STALE'), JSON.stringify(reply));
    assert.deepEqual(roster(), before);
    assert.deepEqual(f.host.editor, editorBefore);
    assert.deepEqual(f.acks, acks);
    assert.deepEqual(f.replacement, []);
    assert.equal(fs.existsSync(journalPathFor(f.manifestPath)), false);
    st.diagnostic(JSON.stringify({ kind: 'pre-effect-refusal', reason: 'E_TREE_TOPOLOGY_SELECTION_STALE',
      documentId: f.first, generation: intent.expectedGeneration, treeRevision: intent.expectedTreeRevision, physicalEntries: before.length }));
  });

  await t.test('durable Split keeps L/R/B and rejects the held old A evidence', async st => {
    const f = await book(st, 'Split and stale evidence');
    await f.ok('atlas.entity.create', { projectId: f.projectId, entityId, entityKind: 'character', name: 'Anna' });
    const intent = await f.prepareSplit();
    const beforeProjection = await f.dossier();
    const old = beforeProjection.evidenceLedger.rows.find(row => row.sceneId === f.first && row.rowKind === 'observation');
    assert.deepEqual([old.quote, old.startOffset, old.endOffset], ['Anna', ...oldRange]);
    const beforeIds = Object.keys(f.manifest().treeIdentity.nodes);
    const beforeA = await f.saved(f.first);
    const beforeB = await f.saved(f.neighbor);
    assert.deepEqual(paragraphs(beforeA.bytes), [leftText, quotedText]);
    assert.deepEqual(paragraphs(beforeB.bytes), [quotedText]);
    const split = await f.ok(splitId, intent);
    assert.equal(split.changed, true);
    assert.equal(split.treeRevision, intent.expectedTreeRevision + 1);
    const verified = await readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId: f.projectId });
    const { plan } = verified.retainedPacket;
    assert.equal(verified.receipt.kind, 'split');
    assert.equal(verified.receipt.transactionId, split.lastMutation.id);
    assert.equal(verified.treeRevision, split.treeRevision);
    const nodes = Object.entries(f.manifest().treeIdentity.nodes);
    const added = nodes.filter(([id, node]) => !beforeIds.includes(id) && node.present && node.kind === 'scene').map(([id]) => id);
    assert.equal(added.length, 1);
    const [right] = added;
    assert.notEqual(right, f.first);
    assert.notEqual(right, f.neighbor);
    assert.deepEqual(plan.createdNodeIds, [right]);
    assert.deepEqual(plan.scenePartitions.map(row => [row.sourceNodeId, row.targetNodeId, row.rootFrom, row.rootTo]),
      [[f.first, f.first, 0, 1], [f.first, right, 1, 2]]);
    assert.deepEqual(f.parentOf((await f.tree()).root, f.first).children.filter(row => row.kind === 'scene').map(row => row.nodeId),
      [f.first, right, f.neighbor]);
    assert.equal(f.replacement.length, 1);
    assert.equal(f.replacement[0].documentId, f.first);
    assert.ok(f.replacement[0].treeContentPublicationId);
    assert.notEqual(f.replacement[0].treeContentPublicationId, intent.expectedTreeContentPublicationId);
    assert.equal(fs.existsSync(journalPathFor(f.manifestPath)), false);
    const [left, tail, neighbor] = await Promise.all([f.saved(f.first), f.saved(right), f.saved(f.neighbor)]);
    assert.deepEqual(paragraphs(left.bytes), [leftText]);
    assert.deepEqual(paragraphs(tail.bytes), [quotedText]);
    assert.deepEqual(neighbor.bytes, beforeB.bytes);
    for (const part of [left, tail, neighbor]) {
      assert.equal(part.wp201.transactionId, verified.receipt.transactionId);
      assert.deepEqual(Buffer.from((await f.openScene(part.id)).content), part.bytes);
    }
    const after = await f.dossier();
    assert.equal(after.evidenceLedger.rows.some(row => row.ledgerRowId === old.ledgerRowId), false);
    const freshRanges = [right, f.neighbor].map(id => {
      const row = after.evidenceLedger.rows.find(item => item.sceneId === id && item.rowKind === 'observation');
      assert.deepEqual([row.quote, row.startOffset, row.endOffset], ['Anna', 3, 7]);
      return row.ledgerRowId;
    });
    assert.equal(new Set([old.ledgerRowId, ...freshRanges]).size, 3);

    // Keep the pre-Split card displayed until the old click reaches the stock reader.
    const initialRefresh = Promise.withResolvers();
    const opens = [];
    let active = false;
    let sent;
    let enterOpen;
    registerProjectCommands({ registerCommand(spec, run) {
      if (spec.id === openId) enterOpen = run;
    } }, { electronAPI: { async invokeUiCommandBridge({ commandId, payload }) {
      opens.push(payload.nodeId);
      active = true;
      try {
        const reply = await f.raw(commandId, payload);
        assert.equal(reply.ok, true, JSON.stringify(reply));
        assert.equal(reply.value.documentId, f.first);
        assert.equal(sent?.documentId, f.first);
        assert.equal(reply.value.editorPublicationId, sent.periodicBackupPublicationId);
        stale.receive(sent);
        return reply;
      } finally { active = false; }
    } } });
    const stale = mountPublishedDossier({ projectId: f.projectId, entityId, sceneId: f.first, projection: beforeProjection,
      api, range: oldRange, initialRefreshGate: initialRefresh.promise, bridges: { query: f.query, open: (id, payload) => {
        assert.equal(id, openId);
        return enterOpen(payload);
      } } });
    stale.receive(await f.openScene(right));
    const initialRead = stale.awaitRefresh();
    const before = stale.snapshot();
    const send = f.contents.send;
    f.contents.send = function(channel, message) {
      if (active && channel === 'editor:set-text') {
        assert.equal(sent, undefined);
        sent = structuredClone(message);
      }
      return send.call(this, channel, message);
    };
    try { await stale.locate(); } finally {
      f.contents.send = send;
      initialRefresh.resolve();
      await initialRead;
      await stale.awaitRefresh();
    }
    assert.deepEqual(opens, [f.first]);
    const readback = stale.snapshot();
    assert.equal(readback.documentId, f.first);
    assert.equal(readback.periodicBackupPublicationId, sent.periodicBackupPublicationId);
    assert.equal(stale.evidenceId, old.ledgerRowId);
    assert.match(stale.statuses.at(-1), /Источник Atlas недоступен/u);
    assert.deepEqual(stale.effects, []);
    assert.deepEqual(readback.selectionRange, before.selectionRange);

    const healthy = mountPublishedDossier({ projectId: f.projectId, entityId, sceneId: f.neighbor, projection: after,
      api, bridges: { query: f.query, open: () => assert.fail('Current B must not dispatch another Open') } });
    healthy.receive(await f.openScene(f.neighbor));
    await healthy.awaitRefresh();
    const origin = healthy.snapshot();
    await healthy.locate();
    const selected = healthy.snapshot();
    assert.equal(selected.documentId, f.neighbor);
    assert.equal(selected.periodicBackupPublicationId, origin.periodicBackupPublicationId);
    assert.deepEqual(healthy.effects, [['focus', f.neighbor], ['select', f.neighbor, 3, 7, 'Anna']]);
    assert.deepEqual(selected.selectionRange, { start: 3, end: 7 });
    const proof = [left, tail, neighbor].map(part => ({ id: part.id, revision: part.wp201.revision,
      rawSha256: sha(part.bytes), wp201Sha256: part.markerSha, bytes: part.bytes.length }));
    st.diagnostic(JSON.stringify({ kind: 'split-locate', projectId: f.projectId, intent,
      transactionId: verified.receipt.transactionId, beforeA: sha(beforeA.bytes), beforeB: sha(beforeB.bytes), proof,
      stale: { evidenceId: stale.evidenceId, originalRange: oldRange, opens, acceptedId: readback.documentId, effects: stale.effects,
        before: before.selectionRange, selection: readback.selectionRange }, healthy: { evidenceId: healthy.evidenceId,
        acceptedId: selected.documentId, selection: selected.selectionRange, effects: healthy.effects }, freshRanges }));
  });
});

test('registered Merge locates the accepted L and refuses the retired R evidence', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
    positionForTextOffset, textOffsetForPosition };
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const leftText = 'The lamps go out.';
  const quotedText = '🧭 Anna crossed the bridge.';
  const mergedRange = [21, 25];
  assert.equal(leftText.length + '\n🧭 '.length, mergedRange[0]);
  const entityId = 'merge-locate-anna';
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const f = await openSavedTopologyDossierBook(t, 'Merge and retired evidence', [
    { blocks: [leftText] }, { name: 'Right section', blocks: [quotedText] },
    { chapter: 'Independent neighbor chapter', name: 'Same quote B', blocks: [quotedText] },
  ], entityId, openId);
  const [leftId, rightId, neighborId] = f.ids;
  await f.ok('atlas.entity.create', { projectId: f.projectId, entityId, entityKind: 'character', name: 'Anna' });
  const activeScenes = node => node.kind === 'scene' ? [node.nodeId] : (node.children || []).flatMap(activeScenes);
  const beforeTree = await f.tree();
  assert.deepEqual(activeScenes(beforeTree.root), f.ids);
  const before = await f.dossier();
  const observation = (dossier, id) => dossier.evidenceLedger.rows.find(row => row.sceneId === id && row.rowKind === 'observation');
  const assertRange = (row, id, range, text) => {
    assert.deepEqual([row?.sceneId, row?.evidenceAnchor?.sceneId, row?.startOffset, row?.endOffset, row?.quote],
      [id, id, ...range, 'Anna']);
    assert.equal(row.evidenceAnchor.sceneTextHash, hashCanonicalValue(text));
  };
  assert.equal(observation(before, leftId), undefined);
  assertRange(observation(before, rightId), rightId, [3, 7], quotedText);
  assertRange(observation(before, neighborId), neighborId, [3, 7], quotedText);
  const [leftBefore, right, neighborBefore] = await Promise.all(f.ids.map(f.saved));
  const publication = await f.openScene(leftId);
  const mergeId = 'cmd.project.tree.mergeNextScene';
  const intent = { projectId: f.projectId, nodeId: leftId, expectedDocumentId: leftId,
    expectedGeneration: publication.generation, expectedTreeRevision: beforeTree.treeRevision,
    expectedTreeContentPublicationId: publication.treeContentPublicationId || '' };
  const merge = await f.ok(mergeId, intent);
  assert.equal(merge.changed, true);
  assert.equal(merge.treeRevision, beforeTree.treeRevision + 1);
  const { receipt, retainedPacket: { plan, entries } } = await readVerifiedProjectTreeMutation({
    manifestPath: f.manifestPath, projectId: f.projectId,
  });
  assert.equal(receipt.kind, 'merge');
  assert.equal(receipt.transactionId, merge.lastMutation.id);
  assert.equal(receipt.treeRevision, merge.treeRevision);
  assert.deepEqual(plan.createdNodeIds, []);
  assert.deepEqual(plan.removedNodeIds, [rightId]);
  assert.deepEqual(plan.scenePartitions.map(row => [row.sourceNodeId, row.targetNodeId, row.rootFrom, row.rootTo, row.targetRootFrom]),
    [[leftId, leftId, 0, 1, 0], [rightId, leftId, 0, 1, 1]]);
  const active = await f.tree();
  assert.deepEqual(activeScenes(active.root), [leftId, neighborId]);
  assert.equal(f.manifest().treeIdentity.nodes[rightId].present, false);
  assert.equal(f.manifest().treeIdentity.nodes[rightId].bindingKey, 'virtual:retired:' + rightId);
  assert.equal(f.replacement.length, 1);
  const [replacement] = f.replacement;
  assert.equal(replacement.documentId, leftId);
  assert.ok(replacement.treeContentPublicationId);
  assert.notEqual(replacement.treeContentPublicationId, intent.expectedTreeContentPublicationId);
  assert.deepEqual(paragraphs(replacement.content), [leftText, quotedText]);
  assert.equal(fs.existsSync(journalPathFor(f.manifestPath)), false);
  const entryFor = file => entries.find(entry => entry.relativePath === path.relative(f.root, file));
  const rightImage = entryFor(right.nodePath);
  assert.equal(rightImage.afterBase64, null);
  assert.deepEqual(Buffer.from(rightImage.beforeBase64, 'base64'), right.bytes);
  assert.equal(fs.existsSync(right.nodePath), false);
  const rightMarker = entryFor(commitPathFor(right.nodePath));
  assert.equal(rightMarker.afterBase64, null);
  assert.equal(sha(Buffer.from(rightMarker.beforeBase64, 'base64')), right.markerSha);
  assert.equal(fs.existsSync(commitPathFor(right.nodePath)), false);
  const [left, neighbor] = await Promise.all([f.saved(leftId), f.saved(neighborId)]);
  assert.deepEqual(paragraphs(left.bytes), [leftText, quotedText]);
  const manifestSha = sha(readFileSync(f.manifestPath));
  assert.equal(manifestSha, sha(plan.manifestText));
  assert.equal(neighbor.nodePath, neighborBefore.nodePath);
  assert.deepEqual(neighbor.bytes, neighborBefore.bytes);
  const neighborPath = path.relative(f.root, neighbor.nodePath);
  assert.equal(plan.affectedScenes.some(({ from, to }) => from === neighborPath || to === neighborPath), false);
  // The Merge receipt binds both surviving scenes to the new manifest, including unchanged B.
  for (const [prior, scene] of [[leftBefore, left], [neighborBefore, neighbor]]) {
    const body = entryFor(scene.nodePath);
    const marker = entryFor(commitPathFor(scene.nodePath));
    assert.deepEqual(Buffer.from(body.beforeBase64, 'base64'), prior.bytes);
    assert.deepEqual(Buffer.from(body.afterBase64, 'base64'), scene.bytes);
    assert.equal(sha(Buffer.from(marker.beforeBase64, 'base64')), prior.markerSha);
    assert.equal(sha(Buffer.from(marker.afterBase64, 'base64')), scene.markerSha);
    assert.equal(scene.wp201.transactionId, receipt.transactionId);
    assert.equal(scene.wp201.manifestDigest, manifestSha);
    assert.deepEqual(Buffer.from((await f.openScene(scene.id)).content), scene.bytes);
  }

  const after = await f.dossier();
  const mergedEvidence = observation(after, leftId);
  const retiredEvidence = observation(before, rightId);
  assertRange(mergedEvidence, leftId, mergedRange, leftText + '\n' + quotedText);
  assert.equal(observation(after, rightId), undefined);
  assert.deepEqual(observation(after, neighborId), observation(before, neighborId));

  async function fromNeighbor(sceneId, projection, range, expectRetired = false) {
    const opens = [], sends = [];
    const gate = expectRetired ? Promise.withResolvers() : null;
    let activeOpen = false;
    let rawReply, open, bridgeError;
    registerProjectCommands({ registerCommand(spec, run) {
      if (spec.id === openId) open = run;
    } }, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
      assert.equal(commandId, openId);
      assert.equal(route, 'command.bus');
      assert.equal(payload.atlasDossierLocate, true);
      opens.push(payload.nodeId);
      activeOpen = true;
      try {
        rawReply = await f.raw(commandId, payload);
        if (rawReply.ok) {
          assert.equal(sends.length, 1);
          ui.receive(sends[0]);
        }
        return rawReply;
      } catch (error) {
        bridgeError = error;
        throw error;
      } finally { activeOpen = false; }
    } } });
    const ui = mountPublishedDossier({ projectId: f.projectId, entityId, sceneId, projection, api, range,
      initialRefreshGate: gate?.promise, bridges: { query: f.query, open: (id, payload) => {
        assert.equal(id, openId);
        return open(payload);
      } } });
    ui.receive(await f.openScene(neighborId));
    const initialRefresh = ui.awaitRefresh();
    if (!gate) await initialRefresh;
    const origin = ui.snapshot();
    const send = f.contents.send;
    f.contents.send = function(channel, message) {
      if (activeOpen && channel === 'editor:set-text') sends.push(structuredClone(message));
      return send.call(this, channel, message);
    };
    try { await ui.locate(); } finally {
      f.contents.send = send;
      gate?.resolve();
      await initialRefresh;
      await ui.awaitRefresh();
    }
    assert.ifError(bridgeError);
    assert.deepEqual(opens, [sceneId]);
    assert.ok(rawReply);
    const adopted = ui.snapshot();
    if (expectRetired) {
      assert.equal(rawReply.ok, false, JSON.stringify(rawReply));
      assert.ok([rawReply.reason, rawReply.code, rawReply.value?.error].includes('E_TREE_NODE_NOT_FOUND'), JSON.stringify(rawReply));
      assert.deepEqual(sends, []);
      assert.equal(adopted.documentId, neighborId);
      assert.equal(adopted.periodicBackupPublicationId, origin.periodicBackupPublicationId);
      assert.deepEqual(adopted.selectionRange, origin.selectionRange);
      assert.deepEqual(ui.effects, []);
      assert.match(ui.statuses.at(-1), /Источник Atlas недоступен/u);
    } else {
      assert.equal(rawReply.ok, true, JSON.stringify(rawReply));
      assert.equal(rawReply.value.documentId, leftId);
      assert.equal(sends.length, 1);
      assert.equal(sends[0].documentId, leftId);
      assert.ok(sends[0].periodicBackupPublicationId);
      assert.equal(rawReply.value.editorPublicationId, sends[0].periodicBackupPublicationId);
      assert.equal(adopted.documentId, leftId);
      assert.equal(adopted.periodicBackupPublicationId, rawReply.value.editorPublicationId);
      assert.notEqual(adopted.periodicBackupPublicationId, origin.periodicBackupPublicationId);
      assert.deepEqual(adopted.selectionRange, { start: 21, end: 25 });
      assert.deepEqual(ui.effects, [['focus', leftId], ['select', leftId, 21, 25, 'Anna']]);
    }
    return { requested: opens[0], reason: rawReply.reason ?? null, evidenceId: ui.evidenceId,
      acceptedId: adopted.documentId, acceptedUuid: adopted.periodicBackupPublicationId,
      sentUuid: sends[0]?.periodicBackupPublicationId ?? null, selection: adopted.selectionRange, effects: ui.effects };
  }

  const located = await fromNeighbor(leftId, after, mergedRange);
  assert.equal(located.evidenceId, mergedEvidence.ledgerRowId);
  const refused = await fromNeighbor(rightId, before, [3, 7], true);
  assert.equal(refused.evidenceId, retiredEvidence.ledgerRowId);
  const healthy = mountPublishedDossier({ projectId: f.projectId, entityId, sceneId: neighborId, projection: after,
    api, bridges: { query: f.query, open: () => assert.fail('Current B must not dispatch another Open') } });
  healthy.receive(await f.openScene(neighborId));
  await healthy.awaitRefresh();
  const origin = healthy.snapshot();
  await healthy.locate();
  const selected = healthy.snapshot();
  assert.equal(selected.documentId, neighborId);
  assert.equal(selected.periodicBackupPublicationId, origin.periodicBackupPublicationId);
  assert.deepEqual(selected.selectionRange, { start: 3, end: 7 });
  assert.deepEqual(healthy.effects, [['focus', neighborId], ['select', neighborId, 3, 7, 'Anna']]);
  const physical = [leftBefore, right, neighborBefore, left, neighbor].map(scene => ({
    id: scene.id, revision: scene.wp201.revision, raw: sha(scene.bytes), wp201: scene.markerSha,
  }));
  t.diagnostic(JSON.stringify({ kind: 'merge-locate', projectId: f.projectId, leftId, rightId, neighborId, intent,
    transactionId: receipt.transactionId, manifestSha, physical, located, refused, neighbor: {
      evidenceId: healthy.evidenceId, acceptedId: selected.documentId, selection: selected.selectionRange, effects: healthy.effects,
    } }));
});

const suppressCommand = 'atlas.observation.suppress';

function mountSuppression({ projectId, entityId, snapshot, currentScene, mentionId, hash, send, reread }) {
  class Button extends EventTarget {
    dataset = {};
    isConnected = true;
    setAttribute() {}
  }
  const state = {
    completion: null, suppressButton: null,
    currentProjectId: projectId, currentDocumentId: snapshot.documentId, atlasSelectedEntityId: entityId,
    atlasCurrentSceneState: currentScene, currentRightTab: 'atlas', currentAtlasSurface: 'journey',
    atlasPublicationEpoch: 1, atlasCommandPublicationSequence: 0, atlasJourneyState: {},
    currentTreeContentPublicationId: snapshot.treeContentPublicationId || '',
    localEditGeneration: snapshot.generation, lastAckedGeneration: snapshot.generation, localDirty: false,
    manualMapDraftOwnership: null, atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0,
    atlasJourneyDraft: { sourceEntityId: entityId, mentionId, suppressionTarget: mentionId },
    document: { createElement: () => new Button() },
    crypto: globalThis.crypto, hashCanonicalValue: hash, console,
    getPlainText: () => parseObservablePayload(snapshot.content).text,
    composeDocumentContent: () => snapshot.content, parseDocumentContent: parseObservablePayload,
    dispatchUiCommand: send,
    updateStatusText: text => assert.fail(text),
    renderAtlasJourneyState() {},
    async refreshAtlasCurrentScene({ isCurrent }) {
      const current = await reread();
      if (isCurrent()) state.atlasCurrentSceneState = current;
    },
    async refreshAtlasProductSurfaces() {},
  };
  const button = vm.runInNewContext([
    editorSection('function captureAtlasPublication(', '\nfunction beginAtlasQueryPublication('),
    editorSection('function makeAtlasCommandButton(', '\nlet atlasDossierEvidenceRequest = null;'),
    editorSection('function getAtlasJourneyMentions(', '\nfunction makeStableUiId('),
    editorSection('async function runProductJourneyCommand(', '\nfunction renderAtlasJourneyState('),
    editorSection('function getAtlasSuppressionContext(', '\nfunction getAtlasSavedMergeContext('),
    `const journey = runProductJourneyCommand;
     runProductJourneyCommand = (...args) => completion = journey(...args);
     atlasJourneyDraft.suppressionContext = getAtlasSuppressionContext();
     const actionBar = { appendChild(button) { suppressButton = button; } };
     const suppressionSelected = Boolean(getAtlasSuppressionIntent());
     ${editorSection("  actionBar.appendChild(makeAtlasCommandButton('Suppress'", "\n  actionBar.appendChild(makeAtlasCommandButton('Reassign'")}
     suppressButton;`,
  ].join('\n'), state);
  return () => {
    assert.equal(button.dataset.productCommandId, suppressCommand);
    assert.equal(button.dataset.atlasJourneyAction, 'suppress-observation');
    assert.equal(button.disabled, false);
    state.completion = null;
    button.dispatchEvent(new Event('click'));
    assert.ok(state.completion);
    return state.completion;
  };
}

test('registered Suppress keeps the original witness, the identical neighbor, and one durable decision', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const text = '🧭 Anna crossed the bridge.';
  const entityId = 'suppression-proof-anna';
  const refusalCode = (reply, expected) => {
    assert.deepEqual([reply.ok, reply.error?.code, reply.error?.details?.innerCode],
      [false, 'E_COLLAB_EVENTLOG_APPLY_COMMAND_FAILED', expected]);
    return reply.error.details.innerCode;
  };

  async function book(st, name) {
    const f = await openSavedTopologyDossierBook(st, name, [
      { blocks: [text] }, { name: 'Same quote B', blocks: [text] },
    ], entityId, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
    await f.ok('atlas.entity.create', { projectId: f.projectId, entityId, entityKind: 'character', name: 'Anna' });
    const [a, b] = f.ids;
    const scene = async id => {
      const result = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId: f.projectId, nodeId: id });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.atlasCurrentScene.state, 'ready', JSON.stringify(result));
      return result.atlasCurrentScene;
    };
    const physical = () => Promise.all(f.ids.map(f.saved));
    const roleBytes = () => [f.manifestPath, ...['product-session.v2.json', 'command-receipt-authority-store.v2.json']
      .map(file => path.join(f.root, '.stage10-local', file))].map(file => readFileSync(file));
    const authorState = () => {
      const [manifest, session, authority] = roleBytes().map(bytes => JSON.parse(bytes.toString('utf8')));
      return { suppressions: manifest.atlas.suppressions || {}, events: session.eventLog.events, receipts: authority.receipts };
    };
    const inputs = [], replies = [];
    let run;
    let dropReply = false;
    registerProjectCommands({ registerCommand(spec, handler) {
      if (spec.id === suppressCommand) run = handler;
    } }, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
      assert.equal(route, 'command.bus');
      assert.equal(commandId, suppressCommand);
      inputs.push(structuredClone(payload));
      const reply = await f.raw(commandId, payload);
      replies.push(reply);
      if (dropReply) {
        dropReply = false;
        throw new Error('Owned fixture lost the return delivery');
      }
      return reply;
    } } });
    assert.equal(typeof run, 'function');
    async function mount(id) {
      const snapshot = await f.openScene(id);
      const currentScene = await scene(id);
      assert.equal(currentScene.projectId, f.projectId);
      assert.equal(currentScene.sceneId, id);
      assert.equal(currentScene.mentions.length, 1);
      const [mention] = currentScene.mentions;
      assert.deepEqual([mention.entityId, mention.startOffset, mention.endOffset, mention.matchedText], [entityId, 3, 7, 'Anna']);
      return { mention, click: mountSuppression({ projectId: f.projectId, entityId, snapshot, currentScene,
        mentionId: mention.mentionId, hash, send: (id, payload) => {
          assert.equal(id, suppressCommand);
          return run({ ...structuredClone(payload), editorMode: 'tiptap' });
        }, reread: () => scene(id) }) };
    }
    function committed(before, receipt, mention) {
      assert.deepEqual([receipt.commandId, receipt.status, receipt.storageWritten, receipt.capabilityRevalidated],
        [suppressCommand, 'APPLIED', true, true]);
      const state = authorState();
      const suppressionId = inputs.at(-1).suppressionId;
      const decision = state.suppressions[suppressionId];
      assert.deepEqual(state.suppressions, { ...before.suppressions, [suppressionId]: decision });
      assert.deepEqual([decision.id, decision.projectId, decision.sceneId, decision.entityId, decision.mentionId, decision.reason],
        [suppressionId, f.projectId, a, entityId, mention.mentionId, 'author-reviewed']);
      assert.deepEqual(decision.evidenceAnchor, mention.evidenceAnchor);
      const event = state.events.at(-1);
      assert.deepEqual(state.events.slice(0, -1), before.events);
      assert.deepEqual([event.commandId, event.opId, event.preStateHash, event.postStateHash],
        [suppressCommand, receipt.operationId, receipt.preStateHash, receipt.postStateHash]);
      assert.equal(event.operationEnvelope.payload.suppressionId, suppressionId);
      assert.equal(event.operationEnvelopeDigest, hash(event.operationEnvelope));
      assert.deepEqual(state.receipts, [...before.receipts, receipt]);
      return decision;
    }
    async function assertPhysical(expected) {
      const after = await physical();
      for (const [i, scene] of after.entries()) {
        assert.deepEqual([scene.id, scene.nodePath, scene.wp201, scene.markerSha, scene.bytes],
          [expected[i].id, expected[i].nodePath, expected[i].wp201, expected[i].markerSha, expected[i].bytes]);
      }
    }
    return { ...f, a, b, mount, roleBytes, authorState, physical, assertPhysical, committed, inputs, replies,
      loseNextReply: () => { dropReply = true; } };
  }

  await t.test('one author decision affects A only and survives ordinary readback', async st => {
    const f = await book(st, 'Suppression A and identical B');
    const before = f.authorState();
    const saved = await f.physical();
    const prior = await f.dossier();
    const observations = d => d.evidenceLedger.rows.filter(row => row.rowKind === 'observation')
      .sort((a, b) => a.sceneId.localeCompare(b.sceneId));
    const originals = observations(prior);
    assert.deepEqual(originals.map(x => x.sceneId).sort(), [f.a, f.b].sort());
    assert.ok(originals.every(x => x.evidenceState === 'CURRENT' && x.quote === 'Anna' && x.startOffset === 3 && x.endOffset === 7));
    const { click, mention } = await f.mount(f.a);
    const result = await click();
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([result.value.commandAuthority, result.value.commandId], ['CommandKernel', suppressCommand]);
    assert.equal(f.inputs.length, 1);
    const receipt = result.value.result.receipt;
    const decision = f.committed(before, receipt, mention);
    await f.assertPhysical(saved);
    const after = await f.dossier();
    assert.deepEqual(await f.dossier(), after);
    assert.deepEqual(observations(after), originals.map(row => row.sceneId === f.a ? { ...row, evidenceState: 'SUPPRESSED' } : row));
    const authored = after.evidenceLedger.rows.filter(row => row.rowKind === 'sourceRecord' && row.sourceRecordKind === 'suppression');
    assert.equal(authored.length, 1);
    assert.deepEqual([authored[0].sourceRecordId, authored[0].sourceRecordHash, authored[0].currentEvidenceAnchor],
      [decision.id, hash(decision), mention.evidenceAnchor]);
    st.diagnostic(JSON.stringify({ kind: 'suppression-applied', projectId: f.projectId, a: f.a, b: f.b, decision,
      opId: receipt.operationId, range: [3, 7], physical: saved.map(scene => [scene.id, sha(scene.bytes), scene.markerSha]) }));
  });

  await t.test('stale saved anchor is refused and a lost reply preserves one durable decision', async st => {
    const f = await book(st, 'Suppression stale and lost reply');
    const stale = await f.mount(f.a);
    const { host } = f;
    async function save(plainText) {
      const generation = host.editor.generation + 1;
      const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(plainText) });
      host.editor = { ...host.editor, generation, content, plainText };
      assert.equal((await f.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
      await f.ok('cmd.project.save');
      assert.equal(f.acks.at(-1), generation);
    }
    await save(text + ' Later.');
    const saved = await f.physical();
    const clean = f.roleBytes();
    const refused = await stale.click();
    const staleCode = refusalCode(refused, 'E_ATLAS_EVIDENCE_STALE');
    assert.deepEqual(f.roleBytes(), clean);
    await f.assertPhysical(saved);

    const before = f.authorState();
    const current = await f.mount(f.a);
    assert.notEqual(current.mention.evidenceAnchor.sceneTextHash, stale.mention.evidenceAnchor.sceneTextHash);
    f.loseNextReply();
    const lost = await current.click();
    assert.deepEqual([lost.ok, lost.error.code], [false, 'E_PRODUCT_COMMAND_BRIDGE_FAILED']);
    const first = f.replies.at(-1);
    assert.equal(first.ok, true, JSON.stringify(first));
    const decision = f.committed(before, first.value.receipt, current.mention);
    const committed = f.roleBytes();
    const duplicate = await current.click();
    const duplicateCode = refusalCode(duplicate, 'E_ATLAS_SUPPRESSION_ALREADY_EXISTS');
    assert.equal(f.inputs.length, 3);
    assert.deepEqual(f.inputs[1], f.inputs[2]);
    assert.deepEqual(f.roleBytes(), committed);
    const observations = (await f.dossier()).evidenceLedger.rows.filter(row => row.rowKind === 'observation');
    assert.deepEqual(observations.map(row => [row.sceneId, row.evidenceState]).sort(), [[f.a, 'SUPPRESSED'], [f.b, 'CURRENT']].sort());
    await f.assertPhysical(saved);

    // A same-length edit outside Anna revokes the old observation's suppression, not the author's record.
    await save(text + ' Latxr.');
    const refreshed = (await f.dossier()).evidenceLedger.rows;
    const revived = refreshed.find(row => row.rowKind === 'observation' && row.sceneId === f.a);
    assert.deepEqual([revived.evidenceState, revived.quote, revived.startOffset, revived.endOffset], ['CURRENT', 'Anna', 3, 7]);
    assert.equal(revived.evidenceAnchor.quoteHash, decision.evidenceAnchor.quoteHash);
    assert.notEqual(revived.evidenceAnchor.sceneTextHash, decision.evidenceAnchor.sceneTextHash);
    assert.deepEqual(refreshed.find(row => row.rowKind === 'observation' && row.sceneId === f.b),
      observations.find(row => row.sceneId === f.b));
    assert.deepEqual(f.authorState().suppressions, { [decision.id]: decision });
    const [changedA, unchangedB] = await f.physical();
    assert.notDeepEqual(changedA.bytes, saved[0].bytes);
    assert.deepEqual(unchangedB, saved[1]);
    st.diagnostic(JSON.stringify({ kind: 'suppression-refused-and-replayed', projectId: f.projectId, decisionId: decision.id,
      opId: first.value.receipt.operationId, stale: staleCode, lost: lost.error.code, duplicate: duplicateCode,
      sourceAfterEdit: revived.evidenceAnchor.sceneTextHash }));
  });
});

test('registered Reassign binds the current witness before projecting attribution', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const command = 'atlas.observation.reassign';
  const initialText = '🧭 Anna crossed the bridge. Later.';
  const editedText = '🧭 Anna crossed the bridge. Latxr.';
  const source = 'reassign-source-anna';
  const firstTarget = 'reassign-target-c';
  const nextTarget = 'reassign-target-d';
  const firstId = 'atlas-reassign-ffffffff-ffff-4fff-8fff-ffffffffffff';
  const nextId = 'atlas-reassign-00000000-0000-4000-8000-000000000001';
  const entityIds = [source, firstTarget, nextTarget];
  const outcomes = [];

  for (const withHistory of [true, false]) {
    await t.test(withHistory ? 'stale C yields to the original and to a fresh lower-ID D' : 'fresh D works without historical C', async st => {
      const f = await openSavedTopologyDossierBook(st, withHistory ? 'Reassign with historical C' : 'Reassign with fresh D', [
        { blocks: [initialText] }, { name: 'Same quote B', blocks: [initialText] },
      ], source, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
      const [a, b] = f.ids;
      await f.openScene(a);
      for (const [entityId, name] of [[source, 'Anna'], [firstTarget, 'Mira'], [nextTarget, 'Lena']]) {
        await f.ok('atlas.entity.create', { projectId: f.projectId, entityId, entityKind: 'character', name });
      }
      const paths = ['product-session.v2.json', 'command-receipt-authority-store.v2.json']
        .map(name => path.join(f.root, '.stage10-local', name));
      const readRoles = () => [f.manifestPath, ...paths].map(file => readFileSync(file));
      const state = () => {
        const [manifest, session, authority] = readRoles().map(bytes => JSON.parse(bytes.toString('utf8')));
        return { records: manifest.atlas.reassignments || {}, events: session.eventLog.events, receipts: authority.receipts };
      };
      const mention = async id => {
        const result = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId: f.projectId, nodeId: id });
        const current = result.atlasCurrentScene;
        assert.deepEqual([result.ok, current?.state, current?.projectId, current?.sceneId], [true, 'ready', f.projectId, id]);
        const [item] = current.mentions;
        assert.equal(current.mentions.length, 1);
        assert.deepEqual([item.sceneId, item.entityId, item.startOffset, item.endOffset, item.matchedText], [id, source, 3, 7, 'Anna']);
        return item;
      };
      const dossier = async entityId => {
        const result = await f.query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId: f.projectId, entityId, limit: 8 });
        assert.equal(result.ok, true, JSON.stringify({ entityId, error: result.error, reason: result.reason }));
        const view = result.atlasEntityDossier;
        assert.deepEqual([view?.projectId, view?.requestedEntityId], [f.projectId, entityId]);
        assert.ok(entityIds.includes(view.selectedEntityId));
        assert.ok(['ready', 'empty'].includes(view.state), view.unavailableReason);
        assert.equal(view.evidenceLedger.sourceRecordsComplete, true);
        return view;
      };
      const projectObservation = async () => {
        const ledgers = new Map();
        for (const entityId of entityIds) {
          const view = await dossier(entityId);
          // A request for an entity without observations can offer a current fallback dossier.
          const prior = ledgers.get(view.selectedEntityId);
          if (prior) assert.deepEqual(view.evidenceLedger, prior);
          ledgers.set(view.selectedEntityId, view.evidenceLedger);
        }
        const observations = [...ledgers.values()].flatMap(ledger => ledger.rows.filter(row => row.rowKind === 'observation'));
        assert.equal(observations.length, 2);
        const rowFor = sceneId => observations.find(row => row.sceneId === sceneId);
        const A = rowFor(a), B = rowFor(b);
        assert.deepEqual([A.evidenceState, A.quote, A.startOffset, A.endOffset], ['CURRENT', 'Anna', 3, 7]);
        const wire = await f.query(WORKSPACE_QUERY_IDS.ATLAS_MATRICES, { projectId: f.projectId });
        const matrix = wire.atlasMatrices;
        assert.deepEqual([wire.ok, matrix?.state, matrix?.projectId], [true, 'ready', f.projectId]);
        assert.equal(matrix.summary.omittedEntitySceneCellCount, 0);
        const cells = matrix.entitySceneMatrix.rows.flatMap(row => row.cells);
        const presence = id => Object.fromEntries(entityIds.map(entity => [entity,
          cells.find(cell => cell.entityId === entity && cell.sceneId === id)?.appearanceCount ?? 0]));
        const Bcell = cells.find(cell => cell.entityId === source && cell.sceneId === b);
        assert.deepEqual([Bcell.appearanceCount, Bcell.observationIds, Bcell.evidenceAnchorIds],
          [1, [B.observationId], [B.evidenceAnchor.anchorId]]);
        const acell = cells.find(cell => cell.entityId === A.entityId && cell.sceneId === a);
        assert.deepEqual([acell.appearanceCount, acell.observationIds, acell.evidenceAnchorIds],
          [1, [A.observationId], [A.evidenceAnchor.anchorId]]);
        return { A, B, active: presence(a), neighbor: presence(b), records: ledgers.get(source).sourceRecords };
      };
      const presenceOf = entity => Object.fromEntries(entityIds.map(id => [id, Number(id === entity)]));
      let send;
      registerProjectCommands({ registerCommand(spec, run) {
        if (spec.id === command) send = run;
      } }, { electronAPI: { invokeUiCommandBridge({ commandId, payload, route }) {
        assert.deepEqual([commandId, route, Object.hasOwn(payload, 'observationId')], [command, 'command.bus', false]);
        return f.raw(commandId, payload);
      } } });
      assert.equal(typeof send, 'function');
      const reassign = async (item, targetEntityId, reassignmentId) => {
        const before = state();
        const reply = await send({ projectId: f.projectId, sceneId: a, sourceEntityId: source, targetEntityId,
          mentionId: item.mentionId, evidenceAnchor: item.evidenceAnchor, reassignmentId, reason: 'author-reviewed', editorMode: 'tiptap' });
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        const { receipt } = reply.value.result;
        assert.deepEqual([reply.value.commandAuthority, receipt.commandId, receipt.status, receipt.storageWritten, receipt.capabilityRevalidated],
          ['CommandKernel', command, 'APPLIED', true, true]);
        const after = state();
        const record = after.records[reassignmentId];
        assert.deepEqual(after.records, { ...before.records, [reassignmentId]: record });
        assert.deepEqual([record.id, record.projectId, record.sceneId, record.sourceEntityId, record.targetEntityId, record.mentionId, record.observationId],
          [reassignmentId, f.projectId, a, source, targetEntityId, item.mentionId, '']);
        assert.deepEqual(record.evidenceAnchor, item.evidenceAnchor);
        assert.deepEqual(after.events.slice(0, -1), before.events);
        const event = after.events.at(-1);
        assert.deepEqual([event.commandId, event.opId, event.preStateHash, event.postStateHash, event.operationEnvelope.payload.reassignmentId],
          [command, receipt.operationId, receipt.preStateHash, receipt.postStateHash, reassignmentId]);
        assert.equal(event.operationEnvelopeDigest, hash(event.operationEnvelope));
        assert.deepEqual(after.receipts, [...before.receipts, receipt]);
        return { id: reassignmentId, record, opId: receipt.operationId };
      };
      const assertSceneReadsOnly = async saved => {
        assert.deepEqual(await Promise.all(f.ids.map(f.saved)), saved);
      };
      const [first, neighbor] = await Promise.all(f.ids.map(f.saved));
      const firstMention = await mention(a);
      const baseline = await projectObservation();
      assert.equal(baseline.A.entityId, source);
      assert.equal(baseline.B.entityId, source);
      assert.deepEqual(baseline.active, presenceOf(source));
      assert.deepEqual(baseline.neighbor, presenceOf(source));
      let historical = null;
      const assertHistorical = (view, evidenceState) => {
        const record = view.records.find(row => row.sourceRecordId === historical?.id);
        assert.deepEqual([record?.sourceRecordKind, record?.sourceRecordHash, record?.evidenceState],
          ['reassignment', hash(historical.record), evidenceState]);
        assert.deepEqual(record.evidenceAnchor, historical.record.evidenceAnchor);
        assert.deepEqual(record.currentEvidenceAnchor, evidenceState === 'CURRENT' ? historical.record.evidenceAnchor : null);
      };
      if (withHistory) {
        historical = await reassign(firstMention, firstTarget, firstId);
        const warm = await projectObservation();
        assert.equal(warm.A.entityId, firstTarget);
        assert.equal(warm.A.observationId, baseline.A.observationId);
        assert.deepEqual(warm.A.evidenceAnchor, baseline.A.evidenceAnchor);
        assert.deepEqual(warm.B, baseline.B);
        assert.deepEqual(warm.active, presenceOf(firstTarget));
        assert.deepEqual(warm.neighbor, baseline.neighbor);
        assertHistorical(warm, 'CURRENT');
        await assertSceneReadsOnly([first, neighbor]);
      }

      const generation = f.host.editor.generation + 1;
      const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(editedText) });
      f.host.editor = { ...f.host.editor, generation, content, plainText: editedText };
      assert.equal((await f.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
      await f.ok('cmd.project.save');
      assert.equal(f.acks.at(-1), generation);
      const aAfter = await f.saved(a);
      assert.deepEqual([aAfter.id, aAfter.nodePath, aAfter.wp201.revision, paragraphs(aAfter.bytes)], [a, first.nodePath, generation, [editedText]]);
      assert.notEqual(sha(aAfter.bytes), sha(first.bytes));
      assert.notEqual(aAfter.markerSha, first.markerSha);
      assert.deepEqual(await f.saved(b), neighbor);
      const fresh = await mention(a);
      assert.equal(fresh.mentionId, firstMention.mentionId);
      assert.equal(fresh.evidenceAnchor.quoteHash, firstMention.evidenceAnchor.quoteHash);
      assert.notEqual(fresh.evidenceAnchor.sceneTextHash, firstMention.evidenceAnchor.sceneTextHash);
      const afterSaveRoles = readRoles();
      const afterSave = await projectObservation();
      assert.deepEqual(readRoles(), afterSaveRoles);
      assert.notEqual(afterSave.A.observationId, baseline.A.observationId);
      assert.equal(afterSave.A.evidenceAnchor.anchorId, fresh.evidenceAnchor.anchorId);
      if (withHistory) assertHistorical(afterSave, 'REVIEW_REQUIRED');

      const current = await reassign(fresh, nextTarget, nextId);
      const committedRoles = readRoles();
      const afterD = await projectObservation();
      assert.deepEqual(readRoles(), committedRoles);
      assert.equal(afterD.A.observationId, afterSave.A.observationId);
      assert.deepEqual(afterSave.B, baseline.B);
      assert.deepEqual(afterD.B, baseline.B);
      assert.deepEqual(afterSave.neighbor, baseline.neighbor);
      assert.deepEqual(afterD.neighbor, baseline.neighbor);
      await assertSceneReadsOnly([aAfter, neighbor]);
      const currentRow = afterD.records.find(row => row.sourceRecordId === nextId);
      assert.deepEqual([currentRow?.evidenceState, currentRow?.sourceRecordHash, currentRow?.currentEvidenceAnchor],
        ['CURRENT', hash(current.record), fresh.evidenceAnchor]);
      if (withHistory) {
        assertHistorical(afterD, 'REVIEW_REQUIRED');
        assert.deepEqual(state().records[firstId], historical.record);
        assert.notEqual(historical.opId, current.opId);
        assert.ok(current.record.createdByCommandSeq > historical.record.createdByCommandSeq);
        assert.ok(firstId.localeCompare(nextId, 'en', { sensitivity: 'variant' }) > 0);
      }

      const observed = { withHistory, projectId: f.projectId, a, b,
        history: historical && { id: historical.id, opId: historical.opId, hash: hash(historical.record) },
        fresh: { id: current.id, opId: current.opId, hash: hash(current.record) },
        mentionId: fresh.mentionId, quoteHash: fresh.evidenceAnchor.quoteHash,
        sceneHashes: [firstMention.evidenceAnchor.sceneTextHash, fresh.evidenceAnchor.sceneTextHash],
        observationIds: [baseline.A.observationId, afterSave.A.observationId],
        sceneFiles: [first, aAfter, neighbor].map(scene => [scene.id, sha(scene.bytes), scene.markerSha]),
        owners: [afterSave.A.entityId, afterD.A.entityId], matrix: [afterSave.active, afterD.active, afterD.neighbor] };
      outcomes.push(observed);
      st.diagnostic(JSON.stringify({ kind: 'reassign-source-freshness', ...observed }));
      assert.deepEqual({ owners: observed.owners, matrix: observed.matrix },
        { owners: [source, nextTarget], matrix: [presenceOf(source), presenceOf(nextTarget), presenceOf(source)] });
    });
  }
  assert.equal(outcomes.length, 2);
  assert.deepEqual([outcomes[0].fresh.id, outcomes[0].owners[1]], [outcomes[1].fresh.id, outcomes[1].owners[1]]);
});

function mountExplicitDossierSelection(snapshot, currentScene, read, hashCanonicalValue) {
  class Element {
    children = [];
    parent = null;
    dataset = {};
    attributes = {};
    listeners = new Map();
    get isConnected() { return true; }
    set innerHTML(value) {
      assert.equal(value, '');
      this.children = [];
    }
    appendChild(child) {
      child.parent = this;
      this.children.push(child);
      return child;
    }
    append(...children) { for (const child of children) this.appendChild(child); }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    closest(selector) {
      const field = { '[data-atlas-entity-id]': 'atlasEntityId', '[data-atlas-mention-id]': 'atlasMentionId' }[selector];
      assert.ok(field, selector);
      return Object.hasOwn(this.dataset, field) ? this : this.parent?.closest(selector) ?? null;
    }
  }
  const walk = node => [node, ...node.children.flatMap(walk)];
  const currentHost = new Element();
  const dossierHost = new Element();
  const requests = [];
  const noop = () => {};
  const empty = () => null;
  const state = {
    Element, HTMLElement: Element, document: { createElement: () => new Element() }, hashCanonicalValue,
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_STORY_EVENTS_V21' },
    atlasCurrentSceneHost: currentHost, atlasEntityDossierHost: dossierHost, atlasCurrentSceneState: currentScene,
    atlasEntityDossierState: {}, atlasSelectedEntityId: '', completion: null,
    ATLAS_ENTITY_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER,
    currentProjectId: snapshot.projectId, currentDocumentId: snapshot.documentId, currentDocumentTitle: '',
    localEditGeneration: snapshot.generation, currentTreeContentPublicationId: snapshot.treeContentPublicationId || '',
    currentRightTab: 'atlas', currentAtlasSurface: 'currentScene', atlasPublicationEpoch: 0,
    atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0, atlasCommandPublicationSequence: 0,
    atlasQueryPublicationSequences: new Map(), manualMapDraftOwnership: null,
    applyAtlasResolvedSurfaceBinding: noop, renderAtlasWorkspaceState: noop, updateStatusText: noop,
    syncRangeLanguageAuthorForm: noop, syncProjectLanguageAuthorForm: noop,
    getRangeLanguageAuthorDraft: empty, getProjectLanguageAuthorDraft: empty,
    normalizeProjectLanguageTag: empty, normalizeProjectLanguageSceneDefault: empty,
    normalizeRangeLanguageTags: empty, normalizeSceneLanguageTag: empty,
    renderAtlasLanguageAnalysis: () => new Element(), renderAtlasSavedMergeSelection: noop,
    focusAtlasMention: () => assert.fail('Entity header must not take the mention route'),
    setCurrentAtlasSurface(surface, options) {
      assert.equal(options.refresh, false);
      state.currentAtlasSurface = surface;
    },
    async invokeWorkspaceQueryBridge(id, payload) {
      assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER);
      const request = structuredClone(payload);
      const reply = await read(id, request);
      requests.push({ request, reply });
      return reply;
    },
  };
  const entry = vm.runInNewContext([
    editorSection('function reviewSurfaceIsPlainObject(', '\nfunction reviewSurfaceText('),
    editorSection('function captureAtlasPublication(', '\nfunction manualMapNumber('),
    editorSection('function appendAtlasOverviewMetric(', '\nfunction createAtlasWorkspacePostureControls('),
    editorSection('function getAtlasReattachmentSources(', '\nasync function runAtlasReattachmentCommand('),
    editorSection('function normalizeAtlasEntityDossier(', '\nfunction normalizeAtlasAuthoredAssociations('),
    editorSection('function normalizeAtlasCurrentSceneDossier(', '\nfunction renderAtlasLanguageAnalysis('),
    editorSection('function renderAtlasCurrentSceneState(', '\nasync function refreshAtlasCurrentScene('),
    editorSection("atlasCurrentSceneHost?.addEventListener('click', (event) => {", "\natlasCurrentSceneHost?.addEventListener('keydown',"),
    `const refresh = refreshAtlasEntityDossier;
     refreshAtlasEntityDossier = (...args) => completion = refresh(...args);
     renderAtlasCurrentSceneState();
     ({ selectAtlasEntity, refreshAtlasEntityDossier });`,
  ].join('\n'), state);
  const observed = async action => {
    const next = requests.length;
    state.completion = null;
    action();
    assert.ok(state.completion);
    await state.completion;
    assert.equal(requests.length, next + 1);
    const { request, reply } = requests.at(-1);
    assert.deepEqual([request.projectId, request.limit, reply.ok], [snapshot.projectId, 8, true]);
    const raw = reply.atlasEntityDossier;
    const rendered = dossierHost.dataset.atlasSelectedEntityId;
    assert.equal(rendered, state.atlasSelectedEntityId);
    assert.equal(dossierHost.dataset.atlasEntityDossierStatus, raw.state);
    const title = walk(dossierHost).find(node => node.className === 'right-rail-atlas-entity-dossier-name').textContent;
    const sourceButtons = walk(dossierHost).filter(node => Object.hasOwn(node.dataset, 'atlasSourceRecordSelect'))
      .map(node => ({ id: node.dataset.atlasSourceRecordSelect, text: node.textContent, disabled: node.disabled }));
    return { requested: request.entityId, echoed: raw.requestedEntityId, selected: raw.selectedEntityId, rendered, title, raw, sourceButtons };
  };
  return {
    click(entityId) {
      const button = walk(currentHost).find(node => node.className === 'right-rail-atlas-entity__head' && node.dataset.atlasEntityId === entityId);
      assert.ok(button);
      assert.equal(button.attributes.role, 'button');
      return observed(() => currentHost.listeners.get('click')({ target: button }));
    },
    select: entityId => observed(() => entry.selectAtlasEntity(entityId)),
    default: () => observed(() => entry.refreshAtlasEntityDossier()),
    view: state,
  };
}

test('registered Entity Dossier continues saved source records at the same limit', { timeout: 30000 }, async t => {
  const f = await openDossierPair(t);
  const { projectId, entityId, ids: [sceneId] } = f;
  await f.openScene(sceneId);
  const sceneDossier = async () => {
    const reply = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId, nodeId: sceneId });
    assert.equal(reply.ok, true, JSON.stringify(reply.error));
    return reply.atlasCurrentScene;
  };
  const original = (await sceneDossier()).mentions.find(row => row.entityId === entityId);
  const limit = 8;
  const visibleIds = Array.from({ length: limit }, (_, index) => `decision-0${index + 1}-visible`);
  const nextId = 'decision-review';
  const ids = [...visibleIds, nextId];
  for (const decisionId of ids) {
    await f.ok('atlas.mention.confirm', { projectId, sceneId, entityId, decisionId, mentionId: original.mentionId,
      evidenceAnchor: original.evidenceAnchor, editorMode: 'tiptap' });
  }
  await saveDossierText(f, '🧭 walks Anna.');
  const read = (selectors = {}) => f.query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER,
    { projectId, entityId, limit, ...selectors });
  const schedulerCalls = [];
  f.observed.schedule = (input, stock) => {
    const observed = { retain: input.retain !== false, runs: 0, revisions: 0 };
    schedulerCalls.push(observed);
    return stock.schedule({ ...input,
      run(job) {
        observed.runs += 1;
        return input.run(job);
      },
      getCurrentRevision() {
        observed.revisions += 1;
        return input.getCurrentRevision();
      },
    });
  };
  const retainedDossierIds = () => f.observed.scheduler.inspect().retainedJobs
    .filter(job => job.projectId === projectId && job.queryId === WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER)
    .map(job => job.jobId);
  const neighbor = await read({ limit: 4 });
  const first = await read();
  assert.equal(neighbor.ok, true, JSON.stringify(neighbor.error));
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.deepEqual([neighbor.analyticsScheduler.mode, first.analyticsScheduler.mode], ['completed', 'completed']);
  const reusableJobs = [neighbor.analyticsScheduler.jobId, first.analyticsScheduler.jobId];
  assert.deepEqual(retainedDossierIds(), reusableJobs);
  const initial = first.atlasEntityDossier.evidenceLedger;
  assert.deepEqual(initial.sourceRecords.map(record => record.sourceRecordId), visibleIds);
  assert.equal(initial.sourceRecords.every(record => record.evidenceState === 'REVIEW_REQUIRED'), true);
  assert.deepEqual([initial.sourceRecordsComplete, initial.sourceRecordCount], [false, ids.length]);

  const token = initial.sourceRecordsContinuation;
  assert.equal(typeof token, 'string');
  for (const selector of [
    { sourceRecordsContinuation: { token } },
    { sourceRecordsContinuation: '00000000-0000-4000-8000-000000000001' },
    { sourceRecordsContinuation: token, projectId: 'other-book' },
    { sourceRecordsContinuation: token, entityId: 'dossier-mira' },
    { sourceRecordsContinuation: token, limit: 3 },
  ]) {
    checkDossierRefusal(await read(selector));
  }
  const next = await read({ sourceRecordsContinuation: token });
  assert.equal(next.ok, true, JSON.stringify(next.error));
  assert.equal(next.analyticsScheduler.mode, 'completed');
  assert.ok(!reusableJobs.includes(next.analyticsScheduler.jobId));
  const continued = next.atlasEntityDossier.evidenceLedger;
  assert.deepEqual(continued.sourceRecords.map(record => record.sourceRecordId), [nextId]);
  const [selected] = continued.sourceRecords;
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  assert.deepEqual([selected.ledgerRowId, selected.rowKind, selected.sourceRecordKind, selected.evidenceState,
    selected.sourceRecordHash, selected.evidenceAnchor],
  ['atlas-ledger-source:decision:' + nextId, 'sourceRecord', 'decision', 'REVIEW_REQUIRED',
    hashCanonicalValue(f.manifest().atlas.decisions[nextId]), original.evidenceAnchor]);
  assert.deepEqual([continued.sourceRecordsComplete, continued.sourceRecordCount], [false, ids.length]);
  assert.equal(Object.hasOwn(continued, 'sourceRecordsContinuation'), false);
  assert.deepEqual(continued.rows, initial.rows);
  assert.deepEqual([initial.sourceRecordsOffset, continued.sourceRecordsOffset], [0, limit]);
  assert.deepEqual(retainedDossierIds(), reusableJobs, 'A published one-shot continuation takes no retained slot');
  assert.deepEqual(schedulerCalls, [
    { retain: true, runs: 1, revisions: 1 },
    { retain: true, runs: 1, revisions: 1 },
    { retain: false, runs: 1, revisions: 1 },
  ]);
  const replayReads = traceDossierReads(t, f);
  replayReads.paths.set(f.manifestPath, 'manifest');
  const synchronizations = f.observed.syncs.length;
  checkDossierRefusal(await read({ sourceRecordsContinuation: token }));
  assert.deepEqual(replayReads.attempts, []);
  assert.equal(f.observed.syncs.length, synchronizations);
  assert.equal(schedulerCalls.length, 3);

  const firstHit = await read();
  const neighborHit = await read({ limit: 4 });
  assert.deepEqual([firstHit.analyticsScheduler.mode, neighborHit.analyticsScheduler.mode], ['retained', 'retained']);
  assert.deepEqual([neighborHit.analyticsScheduler.jobId, firstHit.analyticsScheduler.jobId], reusableJobs);
  assert.deepEqual(firstHit.atlasEntityDossier.evidenceLedger.sourceRecords, initial.sourceRecords);
  assert.deepEqual(neighborHit.atlasEntityDossier.evidenceLedger.sourceRecords, neighbor.atlasEntityDossier.evidenceLedger.sourceRecords);
  assert.deepEqual(schedulerCalls.slice(3), [
    { retain: true, runs: 0, revisions: 0 },
    { retain: true, runs: 0, revisions: 0 },
  ]);
  t.diagnostic('DOSSIER_RETENTION ' + JSON.stringify({
    reusableJobs, continued: next.analyticsScheduler.jobId, schedulerCalls,
  }));
  f.observed.schedule = null;

  const current = await sceneDossier();
  const target = current.mentions.find(row => row.entityId === entityId);
  const attach = source => f.ok('atlas.evidence.reattach', { projectId, sourceRecordKind: source.sourceRecordKind,
    sourceRecordId: source.sourceRecordId, expectedSourceRecordHash: source.sourceRecordHash, staleEvidenceAnchor: source.evidenceAnchor,
    newEvidenceAnchor: target.evidenceAnchor, reattachmentId: 'reattached-' + source.sourceRecordId,
    reason: 'author-reviewed', editorMode: 'tiptap' });
  const reorderToken = (await read()).atlasEntityDossier.evidenceLedger.sourceRecordsContinuation;
  await attach(initial.sourceRecords[1]);
  checkDossierRefusal(await read({ sourceRecordsContinuation: reorderToken }));
  const reordered = await read();
  const reorderedRows = reordered.atlasEntityDossier.evidenceLedger.sourceRecords;
  assert.deepEqual(reorderedRows.map(row => row.sourceRecordId), [ids[1], ids[0], ...visibleIds.slice(2)]);
  assert.deepEqual(reorderedRows[1], initial.sourceRecords[0]);

  for (const record of initial.sourceRecords.filter(row => row.sourceRecordId !== ids[1])) await attach(record);
  const before = (await read()).atlasEntityDossier.evidenceLedger;
  assert.deepEqual(before.sourceRecords.map(row => row.sourceRecordId), visibleIds);
  assert.ok(before.sourceRecords.every(row => row.evidenceState === 'REATTACHED'));
  await attach(selected);

  const held = pauseDossier();
  let schedules = 0;
  f.observed.schedule = async (input, stock) => {
    const position = ++schedules;
    const result = await stock.schedule(input);
    if (position === 1) await held.stop(result);
    return result;
  };
  const pending = read();
  await held.wait(pending);
  let stale;
  try {
    const synchronizations = f.observed.syncs.length;
    stale = await read({ sourceRecordsContinuation: before.sourceRecordsContinuation });
    checkDossierRefusal(stale);
    assert.equal(schedules, 1);
    assert.equal(f.observed.syncs.length, synchronizations);
  } finally {
    held.resume();
  }
  const refreshed = await pending;
  f.observed.schedule = null;
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed.error));
  assert.deepEqual(refreshed.atlasEntityDossier.evidenceLedger.sourceRecords, before.sourceRecords);
  const revisedToken = refreshed.atlasEntityDossier.evidenceLedger.sourceRecordsContinuation;
  assert.equal(typeof revisedToken, 'string');
  assert.notEqual(revisedToken, before.sourceRecordsContinuation);
  await saveDossierText(f, '🧭 walks Anna still.');
  checkDossierRefusal(await read({ sourceRecordsContinuation: revisedToken }));

  // Use the physical fixture's two checked pages behind the renderer's virtual query port.
  let firstResponse = () => first;
  let continuedResponse = () => Promise.resolve(stale);
  const queries = [];
  const ui = mountExplicitDossierSelection({ projectId, documentId: sceneId, generation: 1,
    treeContentPublicationId: 'before' }, current, (id, payload) => {
    assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER);
    assert.deepEqual([payload.projectId, payload.entityId, payload.limit], [projectId, entityId, 8]);
    queries.push(payload);
    if (!payload.sourceRecordsContinuation) return firstResponse();
    assert.ok([token, revisedToken].includes(payload.sourceRecordsContinuation));
    return continuedResponse();
  }, hashCanonicalValue);
  const { view } = ui;
  const dispatches = [];
  const statusElement = { textContent: '', style: {} };
  Object.assign(view, {
    atlasJourneyDraft: {}, atlasJourneyState: { lastCommandId: '' }, lastAckedGeneration: 1, localDirty: false,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000002' },
    statusElement, initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    currentDocumentKind: 'scene', updateStatusIndicators() {},
    renderAtlasJourneyState() {}, refreshAtlasCurrentScene: async () => {}, refreshAtlasProductSurfaces: async () => {},
    findAtlasJourneyMention: id => current.mentions.find(row => row.mentionId === id),
    parseDocumentContent: parseObservablePayload,
    composeDocumentContent: () => composeObservablePayload({ doc: buildParagraphDocumentFromText('🧭 walks Anna.') }),
    getPlainText: () => '🧭 walks Anna.',
    async dispatchUiCommand(id, payload, options) {
      assert.equal(options.isCurrentPresentation(), true);
      dispatches.push([id, structuredClone(payload)]);
      return { ok: true, value: { performed: true, commandAuthority: 'CommandKernel', commandId: id,
        result: { ok: true, receipt: { schemaVersion: 'command-kernel.receipt.v1', commandId: id, status: 'APPLIED',
          capabilityRevalidated: true, storageWritten: true } } } };
    },
  });
  const { refresh, rememberSave, presentSave } = vm.runInContext(
    editorSection('function updateStatusText(', '\nfunction clearAcknowledgedSaveStatuses(')
    + '\n({ refresh: refreshAtlasEntityDossier, rememberSave: rememberOrdinarySaveAttempt, presentSave: presentOrdinarySaveOutcome });', view);
  await ui.select(entityId);
  const walk = node => [node, ...node.children.flatMap(walk)];
  function button(key, value) {
    return walk(view.atlasEntityDossierHost).find(node => node.dataset[key] === value);
  }
  const sourceButton = id => button('atlasSourceRecordSelect', id);
  function choose(node, record) {
    assert.equal(node.disabled, false);
    assert.equal(Object.hasOwn(node.attributes, 'aria-label') || Object.hasOwn(node.attributes, 'aria-labelledby'), false);
    node.listeners.get('click')();
    assert.equal(view.atlasJourneyDraft.reattachmentSource.ledgerRowId, record.ledgerRowId);
    assert.equal(view.atlasJourneyDraft.reattachmentSource.sourceRecordHash, record.sourceRecordHash);
    assert.equal(hashCanonicalValue(view.atlasJourneyDraft.reattachmentSource), hashCanonicalValue(record));
    assert.equal(dispatches.length, 0);
  }
  const ordinal = /^Источник (\d+) · /u;
  const originalFirst = sourceButton(ids[0]);
  const lastOnFirst = sourceButton(visibleIds.at(-1));
  assert.deepEqual([originalFirst.textContent.match(ordinal)?.[1], lastOnFirst.textContent.match(ordinal)?.[1]],
    ['1', '8'], 'Equal Review Inbox labels have distinct visible names on page one');
  const boundaryText = lastOnFirst.textContent.replace(ordinal, '');
  assert.equal(originalFirst.textContent.replace(ordinal, ''), boundaryText);
  assert.deepEqual([initial.sourceRecordsOffset, continued.sourceRecordsOffset], [0, 8]);
  choose(originalFirst, initial.sourceRecords[0]);
  choose(lastOnFirst, initial.sourceRecords.at(-1));
  const draftBeforeReorder = view.atlasJourneyDraft;

  firstResponse = () => reordered;
  await ui.select(entityId);
  const currentFirst = sourceButton(ids[0]);
  assert.ok(!walk(view.atlasEntityDossierHost).includes(originalFirst));
  assert.equal(currentFirst.textContent.match(ordinal)?.[1], '2');
  originalFirst.listeners.get('click')();
  assert.equal(view.atlasJourneyDraft, draftBeforeReorder);
  Object.defineProperty(originalFirst, 'isConnected', { value: false });
  originalFirst.listeners.get('click')();
  assert.equal(view.atlasJourneyDraft, draftBeforeReorder);
  choose(currentFirst, initial.sourceRecords[0]);

  firstResponse = () => first;
  await ui.select(entityId);
  const warning = 'Список источников изменился. Обновите досье.';
  const hasWarning = () => walk(view.atlasEntityDossierHost).some(node =>
    node.attributes.role === 'alert' && !node.hidden && node.textContent === warning);
  const follow = () => button('atlasSourceRecordsNext', '').listeners.get('click')();
  choose(sourceButton(ids[1]), initial.sourceRecords[1]);
  const draft = view.atlasJourneyDraft;
  const displayed = view.atlasEntityDossierState;
  assert.equal(draft.reattachmentSource.sourceRecordId, ids[1]);
  const draftHash = draft.reattachmentSource.sourceRecordHash;
  await follow();
  assert.equal(view.atlasEntityDossierState, displayed);
  assert.equal(view.atlasJourneyDraft, draft);
  const visibleAfterRefusal = hasWarning();

  const delayedFirst = Promise.withResolvers();
  firstResponse = () => delayedFirst.promise;
  const oldRefresh = refresh();
  const visibleWhileLoading = hasWarning();
  firstResponse = () => stale;
  await refresh();
  const visibleAfterUnacceptedRefresh = hasWarning();
  delayedFirst.resolve(refreshed);
  await oldRefresh;
  const visibleAfterLateReply = hasWarning();

  firstResponse = () => refreshed;
  const count = queries.length;
  await ui.select(entityId);
  assert.deepEqual(queries.slice(count), [{ projectId, entityId, limit: 8 }]);
  assert.equal(view.atlasEntityDossierState.evidenceLedger.sourceRecordsContinuation, revisedToken);
  view.updateStatusText('Прежний источник всё ещё выбран.');
  assert.equal(statusElement.textContent, 'Прежний источник всё ещё выбран.', 'An accepted first page releases stale feedback');
  assert.deepEqual([visibleAfterRefusal, visibleWhileLoading, visibleAfterUnacceptedRefresh, visibleAfterLateReply, hasWarning()],
    [true, true, true, true, false]);
  assert.equal(view.atlasJourneyDraft, draft);
  assert.equal(view.atlasJourneyDraft.reattachmentSource.sourceRecordHash, draftHash);
  assert.equal(dispatches.length, 0);

  for (const [attempt, saveFirst] of [[1, true], [2, false]]) {
    view.updateStatusText('Готово', { clear: true });
    const revision = statusElement.commandStatusRevision;
    if (saveFirst) rememberSave({ ordinarySaveAttempt: attempt });
    await follow();
    assert.equal(hasWarning(), true);
    assert.equal(statusElement.commandStatusRevision, revision);
    if (!saveFirst) rememberSave({ ordinarySaveAttempt: attempt });
    assert.equal(statusElement.ordinarySavePending?.attempt, attempt);
    presentSave({ attempt, projectId, outcome: 'failed-before-write', message: 'Ошибка сохранения' });
    assert.deepEqual([statusElement.textContent, statusElement.style.visibility], ['Ошибка сохранения', 'visible']);
    const saveOwner = statusElement.ordinarySaveFailureOwner;
    const saveRevision = statusElement.commandStatusRevision;
    await ui.select(entityId);
    assert.equal(hasWarning(), false);
    assert.deepEqual([statusElement.textContent, statusElement.style.visibility, statusElement.commandStatusRevision],
      ['Ошибка сохранения', 'visible', saveRevision]);
    assert.equal(statusElement.ordinarySaveFailureOwner, saveOwner);
    assert.equal(view.atlasJourneyDraft, draft);
    assert.equal(view.atlasJourneyDraft.reattachmentSource.sourceRecordHash, draftHash);
    assert.equal(dispatches.length, 0);
  }

  const beforeLateReply = view.atlasEntityDossierState;
  const late = Promise.withResolvers();
  continuedResponse = () => late.promise;
  const following = follow();
  view.currentTreeContentPublicationId = 'new-publication';
  late.resolve(next);
  await following;
  assert.equal(view.atlasEntityDossierState, beforeLateReply);
  assert.equal(view.atlasJourneyDraft, draft);
  assert.equal(hasWarning(), false);
  assert.equal(dispatches.length, 0);

  await ui.select(entityId);
  for (const offset of [Number.MAX_SAFE_INTEGER + 1, limit - 1]) {
    continuedResponse = () => Promise.resolve({ ...next, atlasEntityDossier: { ...next.atlasEntityDossier,
      evidenceLedger: { ...continued, sourceRecordsOffset: offset } } });
    await follow();
    assert.equal(hasWarning(), true);
    assert.equal(sourceButton(nextId), undefined);
    assert.equal(view.atlasJourneyDraft, draft);
    assert.equal(dispatches.length, 0);
  }
  await ui.select(entityId);
  continuedResponse = () => Promise.resolve(next);
  const locateDossier = view.atlasEntityDossierState;
  await follow();
  assert.equal(view.atlasEntityDossierState, locateDossier);
  assert.deepEqual(locateDossier.evidenceLedger.rows, refreshed.atlasEntityDossier.evidenceLedger.rows);
  assert.deepEqual(locateDossier.evidenceLedger.sourceRecords, refreshed.atlasEntityDossier.evidenceLedger.sourceRecords);
  assert.equal(view.atlasJourneyDraft, draft);
  assert.equal(sourceButton(ids[1]), undefined);
  const firstOnNext = sourceButton(nextId);
  assert.equal(firstOnNext.textContent.match(ordinal)?.[1], '9');
  assert.equal(firstOnNext.textContent.replace(ordinal, ''), boundaryText);
  choose(firstOnNext, selected);
  view.atlasJourneyDraft.reattachmentTarget = target.mentionId;
  const submit = vm.runInContext(editorSection('async function runAtlasReattachmentCommand(',
    '\nfunction getAtlasSuppressionContext(') + '\nrunAtlasReattachmentCommand;', view);
  assert.equal((await submit()).ok, true);
  assert.deepEqual(dispatches.map(([id, payload]) => [id, payload.sourceRecordKind, payload.sourceRecordId,
    payload.expectedSourceRecordHash, payload.staleEvidenceAnchor, payload.newEvidenceAnchor]),
  [['atlas.evidence.reattach', 'decision', nextId, selected.sourceRecordHash, selected.evidenceAnchor, target.evidenceAnchor]]);
});

test('registered Entity Dossier settles only the submitted reattachment across an Atlas panel visit', async () => {
  const { CORE_COMMAND_IDS: ids, createInitialCoreState, hashCoreState, reduceCoreState } = await import('../../src/core/runtime.mjs');
  const { applyCommandWithEventLog, createEmptyEventLog } = await import('../../src/collab/eventLog.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasTextAnchorPacket } = await import('../../src/derived/atlas/atlasTextAnchorNormalization.mjs');
  const { deriveAtlasCurrentSceneDossier } = await import('../../src/derived/atlas/deriveAtlasCurrentSceneDossier.mjs');
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const { registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { makeCommandBridgeSuccess, makeCommandBridgeFailure } = require('../../src/shared/commandBridgeResponse.cjs');
  const { withTimeoutBudget } = require('../../src/core/ipc-envelope-v1.cjs');
  const projectId = 'synthetic-reattachment-book', sceneId = 'scene-a', entityId = 'anna';
  const original = 'Anna walks.', text = 'Now Anna Anna.', commandId = 'atlas.evidence.reattach';
  const sourceIds = ['decision-review', 'decision-neighbor'];
  const { evidenceAnchor } = buildAtlasTextAnchorPacket({ projectId, sceneId, entityId, termId: 'anna',
    sceneText: original, startOffset: 0, endOffset: 4 });
  const createCore = decisionIds => {
    let coreState = createInitialCoreState();
    const apply = (type, payload) => {
      const next = reduceCoreState(coreState, { type, payload: { projectId, ...payload } });
      assert.equal(next.ok, true, JSON.stringify(next.error));
      coreState = next.state;
    };
    apply(ids.PROJECT_CREATE, { sceneId, title: 'Synthetic' });
    apply(ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text: original });
    apply(ids.ATLAS_ENTITY_CREATE, { entityId, entityKind: 'character', name: 'Anna' });
    for (const decisionId of decisionIds) apply(ids.ATLAS_MENTION_CONFIRM, { sceneId, entityId, decisionId,
      mentionId: evidenceAnchor.anchorId, evidenceAnchor });
    apply(ids.PROJECT_APPLY_TEXT_EDIT, { sceneId, text });
    return coreState;
  };
  const coreState = createCore(sourceIds);
  const changedSource = createCore([...sourceIds].reverse());
  const capabilitySnapshot = { platformId: 'node', capabilities: {
    atlasMentionIndex: true, 'atlas.mentionIndex': true, atlasEntityDossier: true,
    atlasObservationAggregate: true, atlasTemporalContinuity: true, atlasEvidenceReattachmentInbox: true,
  } };
  const scene = deriveAtlasCurrentSceneDossier({ coreState, params: { projectId, sceneId }, capabilitySnapshot }).value;
  const dossier = deriveAtlasEntityDossier({ coreState, params: { projectId, entityId, limit: 8 }, capabilitySnapshot }).value;
  assert.deepEqual(scene.mentions.map(row => [row.startOffset, row.endOffset]), [[4, 8], [9, 13]]);
  assert.equal(dossier.evidenceLedger.sourceRecordsComplete, true);
  assert.deepEqual(dossier.evidenceLedger.sourceRecords.map(row => row.sourceRecordId).sort(), [...sourceIds].sort());
  assert.ok(dossier.evidenceLedger.sourceRecords.every(row => row.evidenceState === 'REVIEW_REQUIRED'));
  const [target] = scene.mentions;
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(text) });
  const opA = 'stage10:0001:atlas-evidence-reattach', opB = 'stage10:0002:atlas-evidence-reattach';
  const applied = operationId => makeCommandBridgeSuccess({ ok: true, receipt: { schemaVersion: 'command-kernel.receipt.v1',
    commandId, status: 'APPLIED', capabilityRevalidated: true, storageWritten: true, operationId } });
  const refuse = (state, payload, innerCode) => {
    const eventLog = createEmptyEventLog();
    const result = applyCommandWithEventLog({ eventLog, currentState: state, currentStateHash: hashCoreState(state),
      commandId, payload, opId: opA, projectId, sessionId: 'synthetic-session', lifecycleId: 'synthetic-lifecycle',
      applyCommand: reduceCoreState });
    assert.deepEqual(result.error, { code: 'E_COLLAB_EVENTLOG_APPLY_COMMAND_FAILED', op: 'collab.eventlog.applyCommand',
      reason: 'APPLY_COMMAND_FAILED', details: { commandId, innerCode } });
    assert.equal(result.applyResult.error.code, innerCode);
    assert.deepEqual(result.eventLog, eventLog);
    assert.deepEqual(result.applyResult.state, state);
    return makeCommandBridgeFailure(result.error.reason, result);
  };

  for (const outcome of ['reselected-applied', 'ordinary-applied', 'hidden-refusal', 'ordinary-refusal', 'hidden-applied',
    'timeout', 'reselected-refusal', 'reselected-timeout', 'pending-neighbor', 'prior-publication-refusal',
    'prior-publication-applied', 'duplicate-id']) {
    let dossierReply = dossier;
    const mounted = mountExplicitDossierSelection({ projectId, documentId: sceneId, generation: 0,
      treeContentPublicationId: 'accepted-scene' }, scene, (id, payload) => {
      assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER);
      assert.deepEqual(payload, { projectId, entityId, limit: 8 });
      return { ok: true, atlasEntityDossier: structuredClone(dossierReply) };
    }, hashCanonicalValue);
    const { view } = mounted;
    await mounted.select(entityId);
    view.window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_READ_SURFACES_V8';
    const node = () => Object.assign(view.document.createElement('div'), { classList: { toggle() {} } });
    const journey = node(), inspector = node(), atlas = node();
    const dossierHost = view.atlasEntityDossierHost;
    journey.dataset.atlasSurfaceShell = 'journey';
    dossierHost.dataset.atlasSurfaceShell = 'entity';
    const walk = element => [element, ...element.children.flatMap(walk)];
    const noop = () => {};
    const calls = [], refreshes = [];
    let run, serial = 0;
    registerProjectCommands({ registerCommand(spec, handler) { if (spec.id === commandId) run = handler; } },
      { electronAPI: { invokeUiCommandBridge(request) {
        assert.equal(request.commandId, commandId);
        assert.equal(request.route, 'command.bus');
        const reply = Promise.withResolvers();
        calls.push({ payload: structuredClone(request.payload), reply });
        return reply.promise.then(value => value === 'timeout'
          ? withTimeoutBudget(() => new Promise(() => {}), { timeoutMs: 1, correlationId: 'corr-reattachment-regression' })
          : value);
      } } });
    assert.equal(typeof run, 'function');
    Object.assign(view, {
      atlasJourneyHost: journey, rightAtlasPanel: atlas, rightInspectorPanel: inspector,
      rightTabsHost: node(), rightTabButtons: [], atlasSurfaceButtons: [], atlasSurfaceShells: [journey, dossierHost],
      ATLAS_SURFACE_PROVIDER_BY_ID: { journey: 'atlas.journey', entity: WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER },
      METADATA_INSPECTOR_QUERY_ID: WORKSPACE_QUERY_IDS.METADATA_INSPECTOR,
      REVIEW_SURFACE_QUERY_ID: WORKSPACE_QUERY_IDS.REVIEW_SURFACE, SCENE_HISTORY_QUERY_ID: WORKSPACE_QUERY_IDS.SCENE_HISTORY,
      ATLAS_CURRENT_SCENE_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE,
      localDirty: false, lastAckedGeneration: 0, fullEnvironmentProjecting: false, fullEnvironmentFormGeneration: 0,
      fullEnvironmentView: null, atlasStoryEventPanel: null, atlasStoryClockFragmentScope: null, atlasCausalFragmentScope: null,
      atlasJourneyEntityDraftOwner: null, atlasJourneyState: { status: 'idle', lastCommandId: '', lastResult: '', commandSeq: 0 },
      syncAtlasReachabilityOpenerState: noop, ensureCommandsOpenerInRightInspectorSurface: noop, refreshMetadataInspector: noop,
      syncInspectorStateSurface: noop, syncToolbarShellState: noop, syncVisibleAuthoringSurfacesSurface: noop,
      getPlainText: () => text, composeDocumentContent: () => content, parseDocumentContent: parseObservablePayload,
      crypto: { randomUUID: () => '00000000-0000-4000-8000-00000000000' + ++serial },
      dispatchUiCommand(id, payload) { assert.equal(id, commandId); return run({ ...payload, editorMode: 'tiptap' }); },
      async invokeWorkspaceQueryBridge(id, payload) {
        if (id === WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER) {
          assert.deepEqual({ ...payload }, { projectId, entityId, limit: 8 });
          return { ok: true, atlasEntityDossier: structuredClone(dossierReply) };
        }
        assert.deepEqual([id, { ...payload }], [WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId, nodeId: sceneId }]);
        refreshes.push(id);
        return { ok: true, atlasCurrentScene: structuredClone(scene) };
      },
    });
    for (const name of ['rightCommentsPanel', 'rightHistoryPanel', 'reviewSurfaceHost', 'manualMapWorkbenchHost',
      'projectionInspectorHost', 'atlasOverviewHost', 'atlasWorkspace', 'atlasRelationDossierHost', 'atlasMatricesHost',
      'atlasHeatmapHost', 'atlasTemporalLayoutHost', 'atlasContinuityLedgerHost', 'atlasReportsHost', 'atlasDiagnosticsHost']) view[name] = null;
    const fn = name => editorSection((editor.includes('async function ' + name + '(') ? 'async ' : '') +
      'function ' + name + '(', '\n}') + '\n}';
    const controls = vm.runInContext([
      editorSection('const RIGHT_RAIL_SURFACE_PROVIDERS =', '\nconst METADATA_UPDATE_COMMAND_ID'),
      editorSection('let atlasJourneyDraft =', '\nlet atlasTemporalAuthorDraft'),
      ...['normalizeRightTab', 'normalizeAtlasSurface', 'syncAtlasSurfaceCompositionState', 'refreshActiveAtlasSurface',
        'setCurrentAtlasSurface', 'syncRightRailCompositionState', 'applyRightTab', 'noteFullEnvironmentFormChanged',
        'isAtlasWorkspaceAuthoredVisible', 'makeAtlasCommandButton', 'getAtlasJourneyEntities', 'getAtlasJourneyMentions',
        'findAtlasJourneyEntity', 'findAtlasJourneyMention', 'reconcileAtlasJourneyDraft', 'appendAtlasJourneyField',
        'appendAtlasJourneySelect', 'formatAtlasJourneyEntityOption', 'formatAtlasJourneyMentionOption',
        'runProductJourneyCommand', 'renderAtlasJourneyState', 'runAtlasReattachmentCommand', 'getAtlasSuppressionContext',
        'isAtlasSuppressionCurrent', 'refreshAtlasCurrentScene', 'refreshAtlasProductSurfaces'].map(fn),
      'const dispatchReattachment = runAtlasReattachmentCommand;',
      'runAtlasReattachmentCommand = (...args) => reattachmentReply = dispatchReattachment(...args);',
      'const refreshJourney = refreshActiveAtlasSurface;',
      'refreshActiveAtlasSurface = (...args) => journeyRefresh = refreshJourney(...args);',
      `({ applyRightTab, setCurrentAtlasSurface, intent: getAtlasReattachmentIntent, draft: () => atlasJourneyDraft,
        intentKey: () => { const intent = getAtlasReattachmentIntent(); return intent && getAtlasReattachmentAttemptKey(intent); },
        attempts: () => atlasReattachmentAttempts.size, render: renderAtlasJourneyState });`,
    ].join('\n'), view);
    const action = () => walk(journey).find(element => element.dataset.atlasJourneyAction === 'reattach-evidence');
    const status = () => [view.atlasJourneyState.status, view.atlasJourneyState.lastResult];
    const draft = () => {
      const current = controls.draft();
      return [current.reattachmentId, current.reattachmentIntentKey, current.reattachmentTarget, current.reattachmentPending];
    };
    const choose = async (sourceId, chosenTarget = target) => {
      controls.setCurrentAtlasSurface('entity', { refresh: false });
      assert.equal(dossierHost.hidden, false);
      const source = walk(dossierHost).find(element => element.dataset.atlasSourceRecordSelect === sourceId);
      assert.ok(source && !source.disabled);
      source.listeners.get('click')();
      controls.setCurrentAtlasSurface('journey');
      await view.journeyRefresh;
      const mention = walk(journey).find(element => element.dataset.atlasJourneyField === 'mentionId');
      assert.ok(mention.children.some(option => option.value === chosenTarget.mentionId));
      mention.value = chosenTarget.mentionId;
      mention.listeners.get('change')();
    };
    const send = sourceId => {
      const before = calls.length;
      assert.equal(action().disabled, false);
      action().listeners.get('click')();
      assert.equal(calls.length, before + 1);
      const call = calls.at(-1);
      assert.deepEqual([call.payload.sourceRecordId, call.payload.newEvidenceAnchor.anchorId], [sourceId, target.evidenceAnchor.anchorId]);
      return [call.reply, view.reattachmentReply];
    };
    await choose(sourceIds[0]);
    const [answerA, resultA] = send(sourceIds[0]);
    const originalA = draft(), payloadA = calls[0].payload;
    const stale = () => refuse(changedSource, payloadA, 'E_ATLAS_SOURCE_RECORD_STALE');
    if (outcome === 'ordinary-applied') {
      const readsBefore = refreshes.length;
      answerA.resolve(applied(opA));
      const { receipt } = (await resultA).value.result;
      assert.deepEqual([receipt.operationId, receipt.status], [opA, 'APPLIED']);
      assert.deepEqual([draft(), status(), action().disabled, calls.length], [['', '', '', false], ['applied', 'persisted'], true, 1]);
      assert.ok(refreshes.length > readsBefore);
      continue;
    }
    if (outcome === 'reselected-applied') {
      await choose(sourceIds[1]);
      assert.notEqual(controls.intentKey(), originalA[1]);
      assert.equal(action().disabled, false);
      await choose(sourceIds[0]);
      const owner = view.atlasJourneyEntityDraftOwner;
      const publication = view.currentTreeContentPublicationId;
      const dossierHash = hashCanonicalValue(view.atlasEntityDossierState);
      const oldTarget = originalA[2];
      assert.deepEqual([controls.intentKey(), draft(), controls.attempts(), action().disabled, calls.length],
        [originalA[1], ['', '', oldTarget, false], 1, true, 1]);

      answerA.resolve(applied(opA));
      const { receipt } = (await resultA).value.result;
      assert.deepEqual([receipt.operationId, receipt.status, receipt.storageWritten], [opA, 'APPLIED', true]);
      controls.render();
      assert.equal(action().disabled, true, 'a stale rerender must not offer a second command for the accepted exact intent');
      assert.deepEqual([controls.intentKey(), draft(), status(), calls.length, controls.attempts()],
        [originalA[1], ['', '', oldTarget, false], ['applied', 'persisted'], 1, 1]);
      assert.equal(view.atlasJourneyEntityDraftOwner, owner);
      assert.equal(view.currentTreeContentPublicationId, publication);
      assert.equal(hashCanonicalValue(view.atlasEntityDossierState), dossierHash);

      await choose(sourceIds[1]);
      assert.deepEqual([action().disabled, calls.length], [false, 1]);
      const accepted = reduceCoreState(coreState, { type: commandId, payload: payloadA });
      assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
      dossierReply = deriveAtlasEntityDossier({ coreState: accepted.state, params: { projectId, entityId, limit: 8 },
        capabilitySnapshot }).value;
      const confirmed = dossierReply.evidenceLedger.sourceRecords.find(row => row.sourceRecordId === sourceIds[0]);
      assert.deepEqual([confirmed.evidenceState, confirmed.reattachmentId, confirmed.currentEvidenceAnchor],
        ['REATTACHED', payloadA.reattachmentId, payloadA.newEvidenceAnchor]);
      controls.setCurrentAtlasSurface('entity');
      await view.journeyRefresh;
      await choose(sourceIds[0]);
      assert.notEqual(hashCanonicalValue(view.atlasEntityDossierState), dossierHash);
      assert.deepEqual([controls.intent(), controls.attempts(), action().disabled, calls.length], [null, 0, true, 1]);
      await choose(sourceIds[0], scene.mentions[1]);
      assert.deepEqual([controls.intent().newEvidenceAnchor.startOffset, action().disabled, calls.length], [9, false, 1]);
      continue;
    }
    if (outcome === 'ordinary-refusal' || outcome === 'duplicate-id') {
      if (outcome === 'duplicate-id') {
        const accepted = reduceCoreState(coreState, { type: commandId, payload: payloadA });
        assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
        assert.ok(accepted.state.data.projects[projectId].atlas.evidenceReattachments[payloadA.reattachmentId]);
        answerA.resolve(refuse(accepted.state, payloadA, 'E_ATLAS_REATTACHMENT_ALREADY_EXISTS'));
        const { error } = await resultA;
        assert.equal(error.details.innerCode, 'E_ATLAS_REATTACHMENT_ALREADY_EXISTS');
        assert.equal(status()[0], 'unknown');
        assert.deepEqual([draft(), action().disabled, calls.length], [originalA, true, 1]);
      } else {
        answerA.resolve(stale());
        const { error } = await resultA;
        assert.deepEqual([error.reason, error.details.innerCode], ['APPLY_COMMAND_FAILED', 'E_ATLAS_SOURCE_RECORD_STALE']);
        assert.deepEqual([draft(), status(), action().disabled, calls.length],
          [[...originalA.slice(0, 3), false], ['failed', 'SOURCE_RECORD_STALE'], false, 1]);
      }
      continue;
    }
    if (outcome.startsWith('reselected-')) {
      const firstIntent = hashCanonicalValue(controls.intent());
      await choose(sourceIds[1]);
      assert.notEqual(hashCanonicalValue(controls.intent()), firstIntent);
      assert.equal(action().disabled, false);
      await choose(sourceIds[0]);
      const reselected = draft(), beforeReply = refreshes.length;
      assert.deepEqual([hashCanonicalValue(controls.intent()), reselected, status(), action().disabled, calls.length],
        [firstIntent, ['', '', originalA[2], false], ['idle', ''], true, 1]);
      const timeout = outcome === 'reselected-timeout';
      answerA.resolve(timeout ? 'timeout' : stale());
      const { error } = await resultA;
      assert.equal(error.reason, timeout ? 'PRODUCT_COMMAND_IPC_FAILED' : 'APPLY_COMMAND_FAILED');
      if (!timeout) assert.equal(error.details.innerCode, 'E_ATLAS_SOURCE_RECORD_STALE');
      if (timeout) assert.match(error.details.message, /^E_BRIDGE_TIMEOUT\b/);
      assert.deepEqual([hashCanonicalValue(controls.intent()), draft(), status()[0], action().disabled, calls.length, refreshes.length],
        [firstIntent, reselected, timeout ? 'unknown' : 'failed', timeout, 1, beforeReply]);
      if (timeout) {
        assert.match(status()[1], /Исход перепривязки неизвестен/);
        assert.match(action().title, /Исход перепривязки неизвестен/);
      } else {
        assert.equal(status()[1], 'SOURCE_RECORD_STALE');
      }
      continue;
    }
    const originalOwner = view.atlasJourneyEntityDraftOwner;
    controls.applyRightTab('inspector');
    assert.deepEqual([atlas.hidden, inspector.hidden, draft()], [true, false, originalA]);
    const returnToAtlas = async () => {
      const before = refreshes.length;
      controls.applyRightTab('atlas');
      assert.equal(typeof view.journeyRefresh?.then, 'function');
      await view.journeyRefresh;
      assert.equal(refreshes.length, before + 1);
      assert.deepEqual([atlas.hidden, inspector.hidden, view.atlasCurrentSceneState.state], [false, true, 'ready']);
    };

    if (outcome === 'hidden-refusal') {
      answerA.resolve(stale());
      const { error } = await resultA;
      assert.deepEqual([error.reason, error.details.innerCode], ['APPLY_COMMAND_FAILED', 'E_ATLAS_SOURCE_RECORD_STALE']);
      assert.deepEqual([draft()[3], status(), atlas.hidden, calls.length], [false, ['running', ''], true, 1],
        'verified EventLog prewrite refusal received in Inspector must settle only its attempt');
      await returnToAtlas();
      assert.deepEqual([draft(), status(), action().disabled, calls.length],
        [[...originalA.slice(0, 3), false], ['failed', 'SOURCE_RECORD_STALE'], false, 1]);
    } else if (outcome === 'prior-publication-refusal' || outcome === 'prior-publication-applied') {
      view.currentTreeContentPublicationId = 'new-accepted-scene';
      view.atlasPublicationEpoch += 1;
      await returnToAtlas();
      assert.notEqual(view.atlasJourneyEntityDraftOwner, originalOwner);
      assert.equal(view.atlasJourneyEntityDraftOwner.publicationEpoch, view.atlasPublicationEpoch);
      await choose(sourceIds[0]);
      const before = [hashCanonicalValue(controls.intent()), draft(), status(), action().disabled, refreshes.length];
      assert.deepEqual(before.slice(2, 4), [['idle', ''], true]);
      if (outcome === 'prior-publication-applied') {
        answerA.resolve(applied(opA));
        const { receipt } = (await resultA).value.result;
        assert.deepEqual([receipt.operationId, receipt.status], [opA, 'APPLIED']);
        controls.render();
      } else {
        answerA.resolve(stale());
        assert.equal((await resultA).error.details.innerCode, 'E_ATLAS_SOURCE_RECORD_STALE');
      }
      assert.deepEqual([hashCanonicalValue(controls.intent()), draft(), status(), action().disabled, refreshes.length], before);
      assert.equal(calls.length, 1);
    } else if (outcome === 'hidden-applied') {
      answerA.resolve(applied(opA));
      const { receipt } = (await resultA).value.result;
      assert.deepEqual([receipt.operationId, receipt.status], [opA, 'APPLIED']);
      assert.deepEqual([draft()[3], status(), atlas.hidden, calls.length], [false, ['running', ''], true, 1],
        'verified APPLIED received in Inspector must settle only its attempt');
      await returnToAtlas();
      assert.deepEqual([draft(), status(), action().disabled, calls.length], [['', '', '', false], ['applied', 'persisted'], true, 1]);
    } else if (outcome === 'timeout') {
      await returnToAtlas();
      answerA.resolve('timeout');
      const { error } = await resultA;
      assert.equal(error.reason, 'PRODUCT_COMMAND_IPC_FAILED');
      assert.match(error.details.message, /^E_BRIDGE_TIMEOUT\b/);
      assert.deepEqual([draft(), action().disabled, calls.length], [originalA, true, 1]);
      controls.applyRightTab('inspector');
      await returnToAtlas();
      assert.equal(status()[0], 'unknown');
      assert.deepEqual([draft(), action().disabled, calls.length], [originalA, true, 1]);
    } else {
      await returnToAtlas();
      await choose(sourceIds[1]);
      const [answerB, resultB] = send(sourceIds[1]);
      assert.notEqual(calls[0].payload.expectedSourceRecordHash, calls[1].payload.expectedSourceRecordHash);
      assert.deepEqual(calls[0].payload.newEvidenceAnchor, calls[1].payload.newEvidenceAnchor);
      const beforeB = [draft(), status(), action().disabled, refreshes.length];
      assert.deepEqual(beforeB.slice(1, 3), [['running', ''], true]);
      assert.notEqual(beforeB[0][0], originalA[0]);
      answerA.resolve(applied(opA));
      const { receipt } = (await resultA).value.result;
      assert.deepEqual([receipt.operationId, receipt.status], [opA, 'APPLIED']);
      assert.deepEqual([draft(), status(), action().disabled, refreshes.length], beforeB);
      assert.equal(calls.length, 2);
      answerB.resolve(applied(opB));
      const { receipt: neighborReceipt } = (await resultB).value.result;
      assert.deepEqual([neighborReceipt.operationId, neighborReceipt.status], [opB, 'APPLIED']);
      assert.notEqual(neighborReceipt.operationId, receipt.operationId);
      assert.deepEqual([draft(), status(), action().disabled, calls.length], [['', '', '', false], ['applied', 'persisted'], true, 2]);
    }
  }
});

test('registered Entity Dossier preserves an explicit source entity after Reassign', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const source = 'dossier-author-anna', target = 'dossier-target-mira', other = 'unknown-dossier-entity';
  const command = 'atlas.observation.reassign';
  const reassignmentId = 'atlas-reassign-00000000-0000-4000-8000-000000000311';

  for (const remaining of [false, true]) {
    await t.test(remaining ? 'a second current observation keeps the same explicit dossier' : 'the explicit source remains selectable with no owned observations', async st => {
      const sceneText = '🧭 Anna crossed the bridge.' + (remaining ? ' Anna waited.' : '');
      const f = await openSavedTopologyDossierBook(st, remaining ? 'Dossier with another observation' : 'Dossier survives reassignment',
        [{ blocks: [sceneText] }, { name: 'Other scene B', blocks: ['Олег ждёт.'] }], source, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
      const [a, b] = f.ids;
      await f.ok('atlas.entity.create', { projectId: f.projectId, entityId: source, name: 'Anna', entityKind: 'character' });
      await f.ok('atlas.entity.create', { projectId: f.projectId, entityId: target, name: 'Mira', entityKind: 'character' });
      const snapshot = await f.openScene(a);
      const scene = async () => {
        const reply = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId: f.projectId, nodeId: a });
        const view = reply.atlasCurrentScene;
        assert.deepEqual([reply.ok, view?.state, view?.projectId, view?.sceneId], [true, 'ready', f.projectId, a]);
        return view;
      };
      const paths = [f.manifestPath, ...['product-session.v2.json', 'command-receipt-authority-store.v2.json']
        .map(name => path.join(f.root, '.stage10-local', name))];
      const bytes = () => paths.map(file => readFileSync(file));
      const saved = await Promise.all(f.ids.map(f.saved));
      const before = bytes().map(bytes => JSON.parse(bytes.toString('utf8')));
      const input = (await scene()).mentions.find(row => row.entityId === source && row.startOffset === 3);
      assert.deepEqual([input.sceneId, input.matchedText, input.startOffset, input.endOffset], [a, 'Anna', 3, 7]);

      let send;
      registerProjectCommands({ registerCommand(spec, run) {
        if (spec.id === command) send = run;
      } }, { electronAPI: { invokeUiCommandBridge({ commandId, payload, route }) {
        assert.deepEqual([commandId, route, Object.hasOwn(payload, 'observationId')], [command, 'command.bus', false]);
        return f.raw(commandId, payload);
      } } });
      assert.equal(typeof send, 'function');
      const result = await send({ projectId: f.projectId, sceneId: a, sourceEntityId: source, targetEntityId: target,
        mentionId: input.mentionId, evidenceAnchor: input.evidenceAnchor, reassignmentId, reason: 'author-reviewed', editorMode: 'tiptap' });
      assert.equal(result.ok, true, JSON.stringify(result.error));
      const receipt = result.value.result.receipt;
      assert.deepEqual([result.value.commandAuthority, receipt.commandId, receipt.status, receipt.storageWritten, receipt.capabilityRevalidated],
        ['CommandKernel', command, 'APPLIED', true, true]);
      const committed = bytes();
      const [manifest, session, authority] = committed.map(bytes => JSON.parse(bytes.toString('utf8')));
      const decision = manifest.atlas.reassignments[reassignmentId];
      assert.deepEqual(manifest.atlas.reassignments, { ...(before[0].atlas.reassignments || {}), [reassignmentId]: decision });
      assert.deepEqual([decision.id, decision.projectId, decision.sceneId, decision.sourceEntityId, decision.targetEntityId, decision.mentionId],
        [reassignmentId, f.projectId, a, source, target, input.mentionId]);
      assert.deepEqual(decision.evidenceAnchor, input.evidenceAnchor);
      const currentEvent = session.eventLog.events.at(-1);
      assert.deepEqual(session.eventLog.events.slice(0, -1), before[1].eventLog.events);
      assert.deepEqual([currentEvent.commandId, currentEvent.opId, currentEvent.preStateHash, currentEvent.postStateHash,
        currentEvent.operationEnvelope.payload.reassignmentId], [command, receipt.operationId, receipt.preStateHash, receipt.postStateHash, reassignmentId]);
      assert.deepEqual(authority.receipts, [...before[2].receipts, receipt]);

      const currentScene = await scene();
      const mount = () => mountExplicitDossierSelection(snapshot, currentScene, f.query, hash);
      const own = await mount().click(source);
      const auto = await mount().default();
      const missing = await mount().select(other);
      const inherited = await mount().select('constructor');
      const ownedTarget = await mount().select(target);
      const ids = row => [row.requested, row.echoed, row.selected, row.rendered];
      const sourceRecords = own.raw.evidenceLedger.sourceRecords;
      assert.deepEqual(bytes(), committed);
      assert.deepEqual(await Promise.all(f.ids.map(f.saved)), saved);

      st.diagnostic(JSON.stringify({ kind: 'dossier-explicit-selection', remaining, projectId: f.projectId, a, b,
        opId: receipt.operationId, decisionId: decision.id, decisionHash: hash(decision),
        physical: saved.map(scene => [scene.id, sha(scene.bytes), scene.markerSha]),
        source: { ids: ids(own), title: own.title, observations: own.raw.summary.observationCount,
          authorRows: sourceRecords, renderedSources: own.sourceButtons },
        auto: { ids: ids(auto), title: auto.title }, missing: { ids: ids(missing), title: missing.title, state: missing.raw.state },
        inherited: { ids: ids(inherited), state: inherited.raw.state }, target: { ids: ids(ownedTarget), title: ownedTarget.title } }));

      assert.deepEqual([ids(own), own.title, own.raw.summary.observationCount, own.raw.entity.entityId],
        [[source, source, source, source], 'Anna', Number(remaining), source]);
      assert.equal(own.raw.state, 'ready');
      assert.equal(own.raw.evidenceLedger.sourceRecordsComplete, true);
      assert.equal(sourceRecords.length, 1);
      assert.deepEqual([sourceRecords[0].sourceRecordKind, sourceRecords[0].sourceRecordId, sourceRecords[0].sourceRecordHash,
        sourceRecords[0].sceneId, sourceRecords[0].evidenceState, sourceRecords[0].startOffset, sourceRecords[0].endOffset],
      ['reassignment', reassignmentId, hash(decision), a, 'CURRENT', 3, 7]);
      assert.deepEqual(sourceRecords[0].evidenceAnchor, input.evidenceAnchor);
      assert.deepEqual(sourceRecords[0].currentEvidenceAnchor, input.evidenceAnchor);
      assert.equal(own.sourceButtons.length, 1);
      assert.equal(own.sourceButtons[0].id, reassignmentId);
      assert.match(own.sourceButtons[0].text, /\[Anna\].*3–7.*CURRENT/u);
      assert.equal(own.sourceButtons[0].disabled, true);
      assert.deepEqual([ids(ownedTarget), ownedTarget.title, ownedTarget.raw.summary.observationCount, ownedTarget.sourceButtons],
        [[target, target, target, target], 'Mira', 1, []]);
      assert.equal(ownedTarget.raw.evidenceLedger.rows[0].sceneId, a);
      if (!remaining) assert.deepEqual([ids(auto), auto.title], [['', '', target, target], 'Mira']);
      for (const [result, request] of [[missing, other], [inherited, 'constructor']]) {
        assert.deepEqual([ids(result), result.raw.state, result.raw.entity, result.raw.evidenceLedger.rows, result.sourceButtons],
          [[request, request, '', request], 'empty', null, [], []]);
        assert.equal(result.raw.evidenceLedger.sourceRecordCount, 0);
      }
    });
  }
});

function mountRelationDossier(publication, read, authoring) {
  class Element {
    children = [];
    dataset = {};
    parentNode = null;
    listeners = new Map();
    get parentElement() { return this.parentNode; }
    get isConnected() { return this === host || this.parentNode?.isConnected === true; }
    get childElementCount() { return this.children.length; }
    set innerHTML(html) { assert.equal(html, ''); this.replaceChildren(); }
    appendChild(child) { return this.insertBefore(child, null); }
    append(...children) { for (const child of children) this.appendChild(child); }
    insertBefore(child, before) {
      const index = before === null ? this.children.length : this.children.indexOf(before);
      assert.ok(index >= 0);
      child.parentNode = this;
      this.children.splice(index, 0, child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
      this.parentNode = null;
    }
    replaceChildren(...children) {
      for (const child of [...this.children]) child.remove();
      this.append(...children);
    }
    setAttribute() {}
    addEventListener(event, handler) { this.listeners.set(event, handler); }
    click() {
      assert.equal(this.isConnected, true);
      assert.equal(this.disabled, false);
      return this.listeners.get('click')();
    }
  }
  const { view } = publication;
  view.document.createElement = () => new Element();
  view.console = { error(label, error) { throw new Error(label + ': ' + (error?.stack || error)); } };
  const host = new Element();
  const requests = [];
  const noop = () => {};
  Object.assign(view, {
    HTMLElement: Element,
    currentRightTab: 'manuscript',
    currentAtlasSurface: 'relation',
    ATLAS_RELATION_DOSSIER_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER,
    atlasRelationDossierHost: host, atlasRelationDossierState: {},
    atlasSelectedRelation: { pairId: '', leftEntityId: '', rightEntityId: '' },
    atlasCommandPublicationSequence: 0, atlasQueryPublicationSequences: new Map(), completion: null,
    atlasAssociationAuthorDrafts: new Map(),
    syncAtlasSurfaceCompositionState: noop, applyAtlasResolvedSurfaceBinding: noop, renderAtlasWorkspaceState: noop,
    isAtlasWorkspaceAuthoredVisible: () => false,
    renderAtlasAuthoredAssociations: noop,
    isAtlasRelationReviewActionCommandId: () => false,
    setCurrentAtlasSurface(surface, options) {
      assert.equal(options.refresh, false);
      view.currentAtlasSurface = surface;
    },
    async invokeWorkspaceQueryBridge(id, payload) {
      assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER);
      const request = structuredClone(payload);
      const publicationId = view.currentPeriodicBackupPublicationId;
      const reply = await read(id, request);
      requests.push({ request, reply, publicationId });
      return reply;
    },
  });
  const authoringSource = authoring ? [
    editorSection('function withEditorModeCommandPayload(', '\nasync function invokePreloadUiCommandBridge('),
    editorSection('function getAtlasAssociationState(', '\nfunction guardAtlasAssociationDraftUnload('),
    editorSection('function appendAtlasReportsRow(', '\nfunction renderAtlasReportsSavedQueriesState('),
  ] : [];
  if (authoring) Object.assign(view, authoring);
  const commands = vm.runInContext([
    editorSection('function reviewSurfaceIsPlainObject(', '\nfunction reviewSurfaceText('),
    editorSection('const ATLAS_SURFACE_IDS = Object.freeze([', '\n]);') + '\n]);',
    editorSection('function normalizeAtlasSurface(', '\nfunction '),
    editorSection('function refreshActiveAtlasSurface(', '\nfunction '),
    editorSection('function beginAtlasQueryPublication(', '\nfunction manualMapNumber('),
    editorSection('function appendAtlasOverviewMetric(', '\nfunction createAtlasWorkspacePostureControls('),
    editorSection('function normalizeAtlasAuthoredAssociations(', '\nfunction getAtlasAssociationState('),
    editorSection('function normalizeAtlasRelationDossier(', '\nfunction normalizeAtlasMatrixAxis('),
    editorSection('function activateAtlasMatrixCell(', '\nfunction handleAtlasMatrixGridKeydown('),
    editorSection('async function readAtlasTemporalSceneTimeBasis(', '\nfunction appendAtlasTemporalSceneTime('),
    ...authoringSource,
    `const refreshRelation = refreshAtlasRelationDossier;
     refreshAtlasRelationDossier = (...args) => completion = refreshRelation(...args);
     ({ selectAtlasRelation, activateAtlasMatrixCell, readAtlasTemporalSceneTimeBasis, openAtlasDossierEvidenceInScene });`,
  ].join('\n'), view, { filename: 'editor.js (registered Relation Dossier refresh)' });
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const rendered = () => {
    const title = descendants(host).find(node => node.className === 'right-rail-atlas-relation-dossier-name');
    const evidence = host.children.find(node => node.children[0]?.textContent === 'Pair evidence');
    const quotes = evidence?.children[1].children.map(row => row.children[0].textContent) || [];
    return { status: host.dataset.atlasRelationDossierStatus, title: title.textContent, quotes: quotes.sort() };
  };
  return {
    ...commands, requests, rendered, find: predicate => descendants(host).find(predicate),
    completion: () => view.completion,
    begin(pair) {
      view.currentRightTab = 'atlas';
      commands.selectAtlasRelation(pair);
    },
  };
}

async function openSavedRelationDossierBook(t, projectName, openId, hashCanonicalValue) {
  const queryId = WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER;
  const [anna, xenia, mira, oleg] = ['relation-a-anna', 'relation-b-xenia', 'relation-c-mira', 'relation-d-oleg'];
  const original = '🧭 Anna met Xenia.', other = 'Mira met Oleg.';
  const f = await openSavedTopologyDossierBook(t, projectName,
    [{ blocks: [original] }, { name: 'Other scene B', blocks: [other] }], anna, openId);
  const [a, b] = f.ids;
  for (const [entityId, name] of [[anna, 'Anna'], [xenia, 'Xenia'], [mira, 'Mira'], [oleg, 'Oleg']]) {
    await f.ok('atlas.entity.create', { projectId: f.projectId, entityId, name, entityKind: 'character' });
  }
  await f.openScene(b);
  const shaRevision = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const initialA = await f.saved(a), initialB = await f.saved(b);
  const associationId = 'relation-fixture-authored';
  await f.ok('atlas.association.record', {
    projectId: f.projectId, editorMode: 'tiptap', operation: 'record', associationId, associationKind: 'ordinary',
    direction: 'DIRECTED', sourceEntityId: mira, targetEntityId: oleg, scopeKind: 'FRAGMENT', expectedAssociationHash: '',
    expectedManifestRevision: shaRevision(readFileSync(f.manifestPath)), expectedSceneRevision: shaRevision(initialB.bytes),
    source: { sceneId: b, startOffset: 0, endOffset: 4, sceneTextHash: hashCanonicalValue(other) },
  });
  const read = async selectors => {
    const response = await f.query(queryId, { projectId: f.projectId, limit: 8, ...selectors });
    assert.equal(response.ok, true, JSON.stringify(response));
    assert.equal(response.atlasRelationDossier.projectId, f.projectId);
    return response.atlasRelationDossier;
  };
  const expectedA = [[a, 'Anna', 3, 7], [a, 'Xenia', 12, 17]];
  const expectedB = [[b, 'Mira', 0, 4], [b, 'Oleg', 9, 13]];
  const evidence = dossier => dossier.evidencePacket.rows.filter(row => row.rowKind === 'observation')
    .map(row => [row.sceneId, row.quote, row.startOffset, row.endOffset]).sort((l, r) => l[2] - r[2]);
  return { f, a, b, anna, xenia, mira, oleg, original, initialA, initialB, associationId, shaRevision, read, evidence, expectedA, expectedB };
}

test('registered Relation Dossier keeps an explicit pair across ordinary scene publications', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const { f, a, b, anna, xenia, mira, oleg, original, initialA, initialB, associationId, read, evidence, expectedA, expectedB }
    = await openSavedRelationDossierBook(t, 'Relation selection across saved scenes', openId, hashCanonicalValue);
  const changed = '🧭 Anna met Nadia.';
  const first = await read({ leftEntityId: anna, rightEntityId: xenia });
  const another = await read({ leftEntityId: mira, rightEntityId: oleg });
  assert.equal(first.state, 'ready');
  assert.equal(another.state, 'ready');
  assert.deepEqual(evidence(first), expectedA);
  assert.deepEqual(evidence(another), expectedB);
  const pair = { pairId: first.selectedPairId, leftEntityId: anna, rightEntityId: xenia };
  assert.ok(pair.pairId && another.selectedPairId && pair.pairId !== another.selectedPairId);

  let publication;
  const open = async (command, payload) => {
    const before = publication.view.currentPeriodicBackupPublicationId;
    const sends = [];
    const send = f.contents.send, frame = f.contents.mainFrame;
    f.contents.send = function(channel, message) {
      if (channel === 'editor:set-text') {
        assert.equal(this, f.contents);
        assert.equal(this.mainFrame, frame);
        sends.push(structuredClone(message));
      }
      return send.call(this, channel, message);
    };
    let reply;
    try { reply = await f.raw(command, payload); } finally { f.contents.send = send; }
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.value.documentId, payload.nodeId);
    assert.equal(sends.length, 1);
    const [sent] = sends;
    assert.deepEqual([sent.projectId, sent.documentId], [f.projectId, payload.nodeId]);
    assert.match(sent.periodicBackupPublicationId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
    assert.notEqual(sent.periodicBackupPublicationId, before);
    if (payload.atlasDossierLocate) assert.equal(reply.value.editorPublicationId, sent.periodicBackupPublicationId);
    publication.receive(sent);
    const accepted = publication.snapshot();
    assert.deepEqual([accepted.projectId, accepted.documentId, accepted.periodicBackupPublicationId, accepted.content],
      [f.projectId, payload.nodeId, sent.periodicBackupPublicationId, sent.content]);
    return reply;
  };
  const ordinaryOpen = nodeId => open(openId, { projectId: f.projectId, nodeId });
  let locateOpen, locateReceipt;
  registerProjectCommands({ registerCommand(spec, run) {
    if (spec.id === openId) locateOpen = run;
  } }, { electronAPI: { invokeUiCommandBridge({ commandId, payload, route }) {
    assert.deepEqual([commandId, route, payload.atlasDossierLocate], [openId, 'command.bus', true]);
    return open(commandId, payload);
  } } });
  assert.equal(typeof locateOpen, 'function');
  publication = mountPublishedDossier({
    projectId: f.projectId, entityId: anna, sceneId: a, projection: await f.dossier(),
    api: { ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS, hashCanonicalValue, buildAtlasDossierLayoutPresentation,
      positionForTextOffset, textOffsetForPosition },
    bridges: { query: f.query, async open(id, payload) {
      assert.equal(id, openId);
      locateReceipt = await locateOpen(payload);
      return locateReceipt;
    } },
  });
  const ui = mountRelationDossier(publication, f.query);
  await ordinaryOpen(a);

  const snapshot = () => publication.snapshot();
  const observe = async () => {
    assert.ok(ui.completion());
    await ui.completion();
    const { request, reply, publicationId } = ui.requests.at(-1);
    assert.equal(publicationId, snapshot().periodicBackupPublicationId);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const raw = reply.atlasRelationDossier, state = ui.rendered();
    return {
      requested: [request.pairId, request.leftEntityId, request.rightEntityId],
      echoed: [raw.requestedPairId, raw.requestedLeftEntityId, raw.requestedRightEntityId],
      selected: raw.selectedPairId, state: raw.state, rendered: state, evidence: evidence(raw),
    };
  };
  const save = async text => {
    const generation = f.host.editor.generation + 1;
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(text) });
    f.host.editor = { ...f.host.editor, generation, content, plainText: text };
    assert.deepEqual([f.host.editor.projectId, f.host.editor.documentId], [f.projectId, a]);
    assert.equal((await f.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
    await f.ok('cmd.project.save');
    assert.equal(f.acks.at(-1), generation);
    const saved = await f.saved(a);
    assert.deepEqual(paragraphs(saved.bytes), [text]);
    return saved;
  };

  ui.begin(pair);
  const started = await observe();
  const edited = await save(changed);
  await ordinaryOpen(a);
  const absent = await observe();
  assert.deepEqual(evidence(await read({ pairId: another.selectedPairId })), expectedB);
  const during = await f.saved(b);
  const restored = await save(original);
  await ordinaryOpen(a);
  const returned = await observe();
  const after = await f.saved(b);
  assert.equal(ui.requests.length, 3);
  assert.deepEqual(restored.bytes, initialA.bytes);
  assert.notEqual(edited.wp201.sceneDigest, initialA.wp201.sceneDigest);
  for (const saved of [during, after]) {
    assert.deepEqual([saved.id, saved.nodePath, saved.bytes, saved.markerSha, saved.wp201.sceneDigest],
      [initialB.id, initialB.nodePath, initialB.bytes, initialB.markerSha, initialB.wp201.sceneDigest]);
  }
  const triple = [pair.pairId, anna, xenia];
  const healthy = { requested: triple, echoed: triple, selected: pair.pairId, state: 'ready',
    rendered: { status: 'ready', title: 'Anna - Xenia', quotes: ['Anna', 'Xenia'] }, evidence: expectedA };
  t.diagnostic('RELATION_REFRESH ' + JSON.stringify({ started, absent, returned }));
  assert.deepEqual([started, absent, returned], [healthy, {
    requested: triple, echoed: triple, selected: '', state: 'empty',
    rendered: { status: 'empty', title: 'Entity pair', quotes: [] }, evidence: [],
  }, healthy]);

  for (const [left, right] of [[anna, xenia], [xenia, anna]]) {
    const cell = new publication.view.HTMLElement();
    Object.assign(cell.dataset, { atlasMatrixMode: 'relation', atlasRelationLeftEntityId: left, atlasRelationRightEntityId: right });
    ui.activateAtlasMatrixCell(cell);
    const matrix = await observe();
    assert.deepEqual([matrix.requested, matrix.echoed, matrix.selected, matrix.evidence],
      [['', left, right], ['', left, right], pair.pairId, expectedA]);
  }
  const basis = await ui.readAtlasTemporalSceneTimeBasis(f.projectId, a, () => true);
  assert.ok(basis);
  assert.deepEqual(ui.requests.at(-1).request, { projectId: f.projectId, limit: 1 });
  const { authoredAssociations: authored, selectedPairId: defaultPair } = await read({ authoredOffset: 1, selectedAssociationId: associationId });
  assert.ok([pair.pairId, another.selectedPairId].includes(defaultPair));
  assert.deepEqual([authored.state, authored.total, authored.offset, authored.rows, authored.selected.associationId, authored.selected.sourceState],
    ['ready', 1, 1, [], associationId, 'current']);
  assert.deepEqual([basis.projectRevisionId, basis.selection.manifestRevision], [authored.projectRevisionId, authored.manifestRevision]);

  const selectedRowId = 'relation:' + pair.pairId;
  const present = dossier => buildAtlasDossierLayoutPresentation({
    surfacePresentation: { selectedRowId, rows: [{ rowId: selectedRowId, kind: 'RELATION', title: 'Anna - Xenia', subtitle: 'Evidence' }] },
    relationDossier: dossier,
  });
  await ordinaryOpen(b);
  await ui.completion();
  const current = ui.requests.at(-1).reply.atlasRelationDossier;
  const row = current.evidencePacket.rows.find(row => row.sceneId === a && row.quote === 'Anna');
  const presentation = present(current);
  const link = presentation.dossier.typedLinks.find(link => link.kind === ATLAS_DEEP_LINK_KIND.EVIDENCE && link.targetId === row.evidenceRowId);
  assert.ok(link);
  const button = new EvidenceButton(link);
  Object.assign(publication.view, {
    atlasSurfaceSelectedRowId: selectedRowId, atlasDossierPresentationState: presentation,
    atlasWorkspaceContent: { contains: element => element === button },
    renderAtlasWorkspaceState() { publication.view.atlasDossierPresentationState = present(publication.view.atlasRelationDossierState); },
  });
  const locateStart = ui.requests.length;
  await ui.openAtlasDossierEvidenceInScene(button);
  await ui.completion();
  assert.equal(locateReceipt?.ok, true, JSON.stringify(locateReceipt));
  assert.deepEqual([locateReceipt.value.projectId, locateReceipt.value.documentId, locateReceipt.value.editorPublicationId],
    [f.projectId, a, snapshot().periodicBackupPublicationId]);
  const locateRequests = ui.requests.slice(locateStart).filter(({ request }) => !Object.hasOwn(request, 'leftEntityId'));
  assert.deepEqual(locateRequests.map(entry => entry.request), [{ projectId: f.projectId, pairId: pair.pairId, limit: 8 }]);
  assert.deepEqual([snapshot().documentId, snapshot().selectionRange, publication.effects],
    [a, { start: 3, end: 7 }, [['focus', a], ['select', a, 3, 7, 'Anna']]]);
});

function mountAssociationSourceReads(view, readScene) {
  const relationRead = view.invokeWorkspaceQueryBridge;
  view.invokeWorkspaceQueryBridge = (id, p) => id === WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE
    ? readScene(id, structuredClone(p)) : relationRead(id, p);
  vm.runInContext([
    editorSection('function guardAtlasAssociationDraftUnload(', '\nfunction normalizeAtlasRelationDossier('),
    editorSection('function isIdeaMeaningSceneSourceCurrent(', '\nfunction syncIdeaMeaningAuthorForm('),
    editorSection('function normalizeSceneLanguageTag(', '\nfunction '),
    editorSection('function normalizeAtlasCurrentSceneDossier(', '\nfunction renderAtlasLanguageAnalysis('),
    editorSection('async function refreshAtlasCurrentScene(', '\nfunction focusAtlasMention('),
  ].join('\n'), view);
}

test('Relation Dossier binds edits and withdrawals to the chosen revision and keeps the author draft', async t => {
  const { createInitialCoreState, reduceCoreState, CORE_COMMAND_IDS: ids } = await import('../../src/core/runtime.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const { buildAtlasProductRevisionBridge } = await import('../../src/product/atlasProductRevisionBridge.mjs');
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const { deriveAtlasRelationDossier } = await import('../../src/derived/atlas/deriveAtlasRelationDossier.mjs');
  const { deriveAtlasCurrentSceneDossier } = await import('../../src/derived/atlas/deriveAtlasCurrentSceneDossier.mjs');
  const { deriveAtlasAuthoredAssociations } = await import('../../src/derived/atlas/deriveAtlasAuthoredAssociations.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const api = { hashCanonicalValue: hash, ATLAS_DEEP_LINK_KIND, buildAtlasDossierLayoutPresentation };
  const capabilitySnapshot = { platformId: 'node', capabilities: {
    atlasEntityDossier: true, atlasRelationDossier: true, atlasObservationAggregate: true,
    atlasTemporalContinuity: true, atlasEvidenceReattachmentInbox: true,
  } };
  const chosen = 'relation-fixture-authored', other = 'ordinary-other';
  const typed = '  Связь между е\u0301 🦊А  ';
  const digest = s => 'sha256:' + createHash('sha256').update(s).digest('hex');
  function apply(state, type, payload) {
    const result = reduceCoreState(state, { type, payload });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    return structuredClone(result.state);
  }
  function snapshot(coreState, projectId, sceneId) {
    const project = coreState.data.projects[projectId], scene = project.scenes[sceneId];
    const sceneOrder = [sceneId], { atlas } = project;
    project.sceneOrder = sceneOrder;
    const manifestRevision = digest(JSON.stringify({ projectId, atlas, sceneOrder }));
    scene.sceneRevision = digest(scene.text);
    const bridge = buildAtlasProductRevisionBridge({
      projectId, manifestRevision, revisionScope: 'WHOLE_PROJECT', sceneOrder,
      scenesById: { [sceneId]: { sceneId, title: sceneId, text: scene.text, sceneRevision: scene.sceneRevision } },
    });
    assert.equal(bridge.ok, true, JSON.stringify(bridge.error));
    Object.assign(project, { manifestRevision, revisionScope: bridge.value.revisionScope,
      revisionBridgeSchemaVersion: bridge.value.schemaVersion, projectRevisionId: bridge.value.projectRevisionId });
    return { coreState, projectId, sceneId, scene, manifestRevision, records: atlas.authoredAssociations || {} };
  }
  function book(key, names) {
    const projectId = 'book-' + key, sceneId = 'tree-node-' + key.repeat(32);
    let s = apply(createInitialCoreState(), ids.PROJECT_CREATE, { projectId, sceneId, title: projectId });
    s = apply(s, ids.PROJECT_APPLY_TEXT_EDIT, { projectId, sceneId, text: names.join(' ') + '.' });
    for (const [i, name] of names.entries()) s = apply(s, ids.ATLAS_ENTITY_CREATE,
      { projectId, entityId: 'person-' + i, name, entityKind: 'character' });
    return snapshot(s, projectId, sceneId);
  }
  function change(b, associationId, direction) {
    const { projectId, sceneId, scene, records } = b;
    const common = { projectId, associationId, expectedManifestRevision: b.manifestRevision,
      expectedAssociationHash: records[associationId] ? hash(records[associationId]) : '' };
    const i = associationId === chosen ? 0 : 2, startOffset = i ? scene.text.indexOf('Dora') : 0;
    const body = direction ? { ...common, operation: 'record', direction, associationKind: 'знакомство',
      sourceEntityId: 'person-' + i, targetEntityId: 'person-' + (i + 1), scopeKind: 'FRAGMENT',
      expectedSceneRevision: scene.sceneRevision, source: { sceneId, startOffset, endOffset: startOffset + 4,
        sceneTextHash: hash(scene.text) } } : { ...common, operation: 'retract' };
    return snapshot(apply(b.coreState, ids.ATLAS_ASSOCIATION_RECORD, body), projectId, sceneId);
  }
  const a = book('a', ['Anna', 'Boris', 'Dora', 'Emil']);
  const base = change(change(a, chosen, 'DIRECTED'), other, 'DIRECTED');
  const neighbor = change(base, other, 'UNDIRECTED');
  const changed = change(base, chosen, 'UNDIRECTED');
  const retired = change(base, chosen, null);
  const oldHash = hash(base.records[chosen]);
  assert.deepEqual(neighbor.records[chosen], base.records[chosen]);
  assert.notDeepEqual(neighbor.records[other], base.records[other]);
  for (const b of [neighbor, changed, retired]) {
    assert.notEqual(b.manifestRevision, base.manifestRevision);
    assert.deepEqual(b.scene, base.scene);
  }
  function derive(b, fn, params) {
    const r = fn({ coreState: b.coreState, params: { ...params, projectId: b.projectId }, capabilitySnapshot });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.equal(r.value.state, 'ready', fn.name);
    return r.value;
  }
  const refusal = { ok: false, error: { code: 'E_COMMAND_FAILED', reason: 'SYNTHETIC_REFUSAL' } };
  async function form(first = base) {
    let b = first, held = null;
    const calls = [], busy = new WeakMap(), noop = () => {};
    const entityId = 'person-0';
    const publication = mountPublishedDossier({
      projectId: b.projectId, sceneId: b.sceneId, entityId, range: [0, 4], api,
      projection: derive(b, deriveAtlasEntityDossier, { entityId, limit: 8 }),
      bridges: { open: assert.fail, query: assert.fail },
    });
    const { view } = publication;
    view.window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_ASSOCIATIONS_V13';
    const ui = mountRelationDossier(publication, async (id, p) => {
      assert.equal(id, WORKSPACE_QUERY_IDS.ATLAS_RELATION_DOSSIER);
      assert.equal(p.projectId, b.projectId);
      const { projectId, pairId, leftEntityId, rightEntityId, limit, authoredOffset, selectedAssociationId } = p;
      const projection = derive(b, deriveAtlasRelationDossier, { pairId, leftEntityId, rightEntityId, limit });
      const authoredAssociations = deriveAtlasAuthoredAssociations({ coreState: b.coreState,
        params: { projectId, offset: authoredOffset, selectedAssociationId } });
      assert.equal(authoredAssociations.manifestRevision, b.manifestRevision);
      return { ok: true, atlasRelationDossier: { ...projection, authoredAssociations } };
    }, {
      currentDocumentId: b.sceneId, currentDocumentKind: 'scene', currentDocumentTitle: b.sceneId,
      atlasCurrentSceneState: {}, atlasCurrentSceneHost: null,
      ATLAS_CURRENT_SCENE_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE,
      getSelectionOffsets: () => ({ start: 0, end: 4 }), composeDocumentContent: () => b.scene.text,
      getPlainText: () => b.scene.text, renderAtlasCurrentSceneState: noop, atlasContinuityLedgerState: {},
      invalidateDocxImportAttempt: noop, createNavigatorSelectionState: projectId => ({ projectId }),
      restoreSpatialLayoutState: noop, adoptToolbarConfiguratorState: noop, refreshTreeForProjectPublication: noop,
      setTiptapDocumentSnapshot: doc => doc.text === b.scene.text,
    });
    mountAssociationSourceReads(view, async (id, p) => {
      assert.deepEqual([p.projectId, p.nodeId], [b.projectId, b.sceneId]);
      return { ok: true, atlasCurrentScene: derive(b, deriveAtlasCurrentSceneDossier, { sceneId: p.nodeId }) };
    });
    view.dispatchUiCommand = async (id, payload) => {
      calls.push({ id, ...structuredClone(payload) });
      return held ? held.promise : refusal;
    };
    view.HTMLElement.prototype.setAttribute = function(key, value) {
      if (key === 'aria-busy') busy.set(this, value);
    };
    vm.runInContext(editorSection('function invalidateAtlasSemanticDiffForProjectChange(', '\nfunction isAtlasSelectedKnowledgeCurrent('), view);
    ui.begin({ leftEntityId: 'person-0', rightEntityId: 'person-1' });
    await ui.completion();
    const entry = view.atlasAssociationAuthorDrafts.get(first.projectId), field = entry.controls.associationKind;
    const edit = () => ui.find(n => n.dataset.atlasAssociationSavedAction === 'select' && n.dataset.atlasAssociationId === chosen);
    const row = () => entry.savedButtons.find(item => item.button === edit()).row;
    const { source, record, retract, reload, discard } = entry.actions;
    const protectedExit = () => {
      const e = { preventDefault() { this.prevented = true; }, stopImmediatePropagation() {} };
      view.guardAtlasAssociationDraftUnload(e);
      return e.prevented === true && e.returnValue === false;
    };
    const select = async () => {
      assert.equal(edit().textContent, 'Изменить связь');
      await edit().click();
      assert.equal(entry.selectedId, chosen);
      assert.equal(entry.controls.direction.value, row().latest.direction);
      assert.equal(row().recordHash, hash(b.records[chosen]));
    };
    await select();
    return {
      calls, entry, field, record, retract, reload, discard, edit, row, protectedExit, select,
      busy: () => busy.get(entry.form),
      hold() { held = Promise.withResolvers(); return () => held.resolve(refusal); },
      async enter() {
        assert.ok(field.isConnected && !field.disabled);
        view.document.activeElement = field;
        field.listeners.get('keydown')({ target: field, key: 'Enter', isComposing: false, preventDefault: noop });
        await new Promise(resolve => setImmediate(resolve));
      },
      async update(next, dirty = true) {
        if (dirty) {
          assert.ok(field.isConnected && !field.disabled);
          field.value = typed;
          await field.listeners.get('input')({ target: field });
          assert.ok(entry.dirty && protectedExit());
        }
        b = next;
        await (dirty ? source : reload).click();
        assert.equal(row().recordHash, hash(next.records[chosen]));
        assert.equal(entry.selectedId, chosen);
        assert.equal(entry.dirty, dirty);
        if (dirty) assert.equal(entry.source?.quote, 'Anna');
      },
      async visit(next) {
        b = next;
        const previous = ui.completion();
        publication.receive({ projectId: b.projectId, documentId: b.sceneId, title: b.projectId, kind: 'scene', content: b.scene.text });
        assert.notEqual(ui.completion(), previous);
        await ui.completion();
        assert.equal(view.atlasRelationDossierState.projectId, b.projectId);
        assert.equal(view.atlasRelationDossierState.state, 'ready');
        return view.atlasAssociationAuthorDrafts.get(b.projectId);
      },
    };
  }
  function sentOnce(f, b, operation) {
    assert.equal(f.calls.length, 1);
    const [p] = f.calls;
    assert.deepEqual([p.id, p.operation, p.projectId, p.associationId, p.expectedAssociationHash, p.expectedManifestRevision],
      ['atlas.association.record', operation, b.projectId, chosen, hash(b.records[chosen]), b.manifestRevision]);
    if (operation === 'record') assert.deepEqual([p.associationKind, p.direction, p.source.startOffset, p.source.endOffset],
      [typed, b.records[chosen].revisions.at(-1).direction, 0, 4]);
  }
  const valid = await form();
  await valid.update(neighbor);
  await valid.record.click();
  sentOnce(valid, neighbor, 'record');
  const clean = await form();
  await clean.update(neighbor, false);
  await clean.retract.click();
  sentOnce(clean, neighbor, 'retract');
  const edited = snapshot(apply(neighbor.coreState, ids.PROJECT_APPLY_TEXT_EDIT, {
    projectId: neighbor.projectId, sceneId: neighbor.sceneId, text: neighbor.scene.text + ' More.',
  }), neighbor.projectId, neighbor.sceneId);
  const oldQuote = await form(edited);
  assert.equal(oldQuote.row().recordHash, oldHash);
  assert.equal(oldQuote.row().sourceState, 'stale');
  assert.ok(oldQuote.entry.savedButtons.find(({ row, button }) =>
    row.associationId === chosen && button.dataset.atlasAssociationSavedAction === 'open').button.disabled);
  assert.ok(oldQuote.record.disabled);
  await oldQuote.retract.click();
  sentOnce(oldQuote, edited, 'retract');

  const restore = await form(retired);
  await restore.update(retired);
  assert.equal(restore.record.textContent, 'Восстановить связь');
  await restore.record.click();
  sentOnce(restore, retired, 'record');
  t.diagnostic('Unrelated change permits record and retract. Explicit restoration reaches the port.');

  const reset = await form();
  await reset.update(changed);
  const unchanged = reset.entry.revision;
  await reset.reload.click();
  assert.equal(reset.entry.revision, unchanged);
  assert.ok(reset.edit().disabled && reset.protectedExit());
  assert.equal(reset.entry.selectedId, chosen);
  assert.equal(reset.field.value, typed);
  await reset.discard.click();
  assert.deepEqual([reset.field.value, reset.entry.selectedId, reset.entry.dirty, reset.protectedExit()], ['', '', false, false]);
  await reset.select();
  assert.deepEqual([reset.field.value, reset.entry.controls.direction.value, reset.entry.fields.scopeKind],
    ['знакомство', 'UNDIRECTED', 'FRAGMENT']);
  assert.ok(reset.record.disabled && !reset.entry.source);
  assert.equal(reset.calls.length, 0);
  t.diagnostic('Refresh keeps the draft. Explicit discard permits selection of the current row.');

  const stale = await form();
  assert.equal(stale.row().recordHash, oldHash);
  await stale.update(changed);
  assert.notEqual(stale.row().recordHash, oldHash);
  assert.equal(stale.row().recordHash, hash(changed.records[chosen]));
  assert.equal(stale.entry.controls.direction.value, 'DIRECTED');
  assert.equal(stale.row().latest.direction, 'UNDIRECTED');
  if (!stale.record.disabled) await stale.record.click();
  t.diagnostic(JSON.stringify({ operation: 'record', chosen: oldHash, refreshed: stale.row().recordHash,
    sent: stale.calls.map(p => [p.operation, p.direction, p.expectedAssociationHash, p.expectedManifestRevision]) }));
  assert.equal(stale.calls.length, 0, 'record must not adopt a newer hash for fields from the earlier selection');
  assert.ok(stale.protectedExit() && stale.entry.dirty);
  assert.match(stale.entry.notice.textContent, /Ввод сохранён.*заново/u);
  assert.equal(stale.field.value, typed);

  const withdrawal = await form();
  await withdrawal.update(changed, false);
  if (!withdrawal.retract.disabled) await withdrawal.retract.click();
  assert.equal(withdrawal.calls.length, 0, 'a clean form cannot retract an unseen revision');
  await withdrawal.select();
  await withdrawal.retract.click();
  sentOnce(withdrawal, changed, 'retract');

  const enter = await form();
  await enter.update(retired);
  await enter.enter();
  assert.equal(enter.calls.length, 0, 'Enter cannot restore a link retired after selection');
  assert.equal(enter.field.value, typed);
  assert.ok(enter.entry.dirty && enter.protectedExit());

  const away = book('b', ['Mira', 'Oleg', 'Clara', 'David']);
  for (const releaseInB of [false, true]) {
    const f = await form();
    await f.update(base);
    const release = f.hold(), completion = f.record.click();
    try {
      sentOnce(f, base, 'record');
      assert.ok(f.entry.pending?.active);
      assert.equal(f.busy(), 'true');
      const otherEntry = await f.visit(away);
      assert.equal(otherEntry.controls.associationKind.value, '');
      assert.ok(!otherEntry.dirty && !f.field.isConnected && f.protectedExit());
      if (releaseInB) { release(); await completion; }
      assert.equal(await f.visit(base), f.entry);
      if (!releaseInB) assert.ok(f.entry.pending?.active);
    } finally { release(); await completion; }
    assert.equal(f.entry.pending, null);
    assert.equal(f.busy(), 'false');
    assert.equal(f.entry.notice.textContent, f.entry.status);
    assert.match(f.entry.notice.textContent, /Ввод сохранён/u);
    assert.equal(f.entry.controls.associationKind, f.field);
    assert.equal(f.field.value, typed);
    assert.ok(f.field.isConnected && !f.field.disabled && !f.reload.disabled && !f.discard.disabled);
    assert.ok(f.entry.dirty && f.protectedExit());
    sentOnce(f, base, 'record');
  }
});

test('registered Relation Dossier continues only the association revision its command applied', { timeout: 30000 }, async t => {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { COMMAND_BUS_ROUTE, runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const { f, a, anna, xenia, original, read } = await openSavedRelationDossierBook(t, 'Association versions',
    EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN, hash);
  await f.openScene(a);
  const registry = createCommandRegistry(), calls = [];
  const associationId = 'atlas-association:' + require('node:crypto').randomUUID();
  const current = async () => (await read({ leftEntityId: anna, rightEntityId: xenia, selectedAssociationId: associationId })).authoredAssociations;
  let later;
  registerProjectCommands(registry, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
    assert.deepEqual([commandId, route, payload.associationId], ['atlas.association.record', COMMAND_BUS_ROUTE, associationId]);
    const wire = structuredClone(payload);
    const reply = await f.raw(commandId, wire);
    assert.equal(reply.value?.receipt?.status, 'APPLIED', JSON.stringify(reply.error));
    const own = reply.value.session.coreState.data.projects[f.projectId].atlas.authoredAssociations[associationId];
    calls.push({ wire, recordHash: hash(own) });
    if (calls.length === 2) {
      // A newer revision with exactly the same visible fields wins before the form refresh.
      const saved = await current();
      assert.equal(saved.selected.recordHash, hash(own));
      await f.ok(commandId, { ...wire, expectedAssociationHash: hash(own), expectedManifestRevision: saved.manifestRevision });
      later = await current();
    }
    if (calls.length === 4) {
      // Preserve the actual APPLIED receipt but withhold proof of the revision.
      const partial = structuredClone(reply);
      delete partial.value.session;
      return partial;
    }
    return reply;
  } } });
  const publication = mountPublishedDossier({
    projectId: f.projectId, sceneId: a, entityId: anna, projection: await f.dossier(),
    api: { ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS, hashCanonicalValue: hash, buildAtlasDossierLayoutPresentation },
    bridges: { query: f.query, open: assert.fail },
  });
  const { view } = publication;
  view.window.__PRODUCT_PROFILE = 'WRITER_LOCAL_ATLAS_ASSOCIATIONS_V13';
  view.window.crypto = { randomUUID: () => associationId.slice('atlas-association:'.length) };
  const ui = mountRelationDossier(publication, f.query, {
    COMMAND_BUS_ROUTE, runCommandThroughBus,
    runCommand: createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } }),
    currentDocumentId: a, currentDocumentKind: 'scene', currentDocumentTitle: a,
    atlasCurrentSceneState: {}, ATLAS_CURRENT_SCENE_QUERY_ID: WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE,
    getSelectionOffsets: () => ({ start: 3, end: 7 }), composeDocumentContent: () => original,
    getPlainText: () => original, renderAtlasCurrentSceneState() {},
  });
  mountAssociationSourceReads(view, async (id, payload) => {
    const result = await f.query(id, payload);
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.atlasCurrentScene.sceneId, a);
    return result;
  });
  ui.begin({ leftEntityId: anna, rightEntityId: xenia });
  await ui.completion();
  const draft = view.atlasAssociationAuthorDrafts.get(f.projectId);
  const { source, record, retract } = draft.actions;
  async function set(key, value) {
    const field = draft.controls[key];
    assert.ok(field.isConnected && !field.disabled);
    field.value = value;
    await field.listeners.get(key === 'associationKind' ? 'input' : 'change')({ target: field });
  }
  await set('sourceEntityId', anna);
  await set('targetEntityId', xenia);
  await set('associationKind', 'знакомство');
  await source.click();
  assert.equal(draft.source?.quote, 'Anna', draft.notice.textContent);
  assert.equal(record.disabled, false, draft.notice.textContent);
  await record.click();
  assert.equal(calls.length, 1, draft.notice.textContent);
  assert.deepEqual([calls[0].wire.expectedAssociationHash, draft.selectedId, draft.dirty, draft.source, retract.disabled],
    ['', associationId, false, null, false]);
  assert.match(draft.notice.textContent, /Авторская связь сохранена/u);
  const first = await current();
  assert.equal(first.selected.recordHash, calls[0].recordHash);

  await set('associationKind', 'дружба');
  await source.click();
  await record.click();
  assert.equal(calls.length, 2, draft.notice.textContent);
  assert.deepEqual([calls[1].wire.expectedAssociationHash, calls[1].wire.expectedManifestRevision],
    [calls[0].recordHash, first.manifestRevision]);
  assert.equal(later.selected.revisionCount, 3);
  assert.notEqual(later.selected.recordHash, calls[1].recordHash);
  assert.equal(draft.selectedId, associationId);
  assert.equal(draft.controls.associationKind.value, later.selected.latest.associationKind);
  assert.ok(!draft.dirty && retract.disabled);
  assert.match(draft.notice.textContent, /заново/u);
  const select = () => ui.find(node => node.dataset.atlasAssociationSavedAction === 'select'
    && node.dataset.atlasAssociationId === associationId).click();
  await select();
  await retract.click();
  assert.equal(calls.length, 3);
  assert.deepEqual([calls[2].wire.operation, calls[2].wire.expectedAssociationHash, calls[2].wire.expectedManifestRevision],
    ['retract', later.selected.recordHash, later.manifestRevision]);
  const withdrawn = await current();
  assert.equal(withdrawn.selected.recordHash, calls[2].recordHash);
  assert.match(draft.notice.textContent, /Связь отозвана/u);
  await select();
  await source.click();
  assert.equal(record.textContent, 'Восстановить связь');
  await record.click();
  assert.equal(calls.length, 4);
  assert.deepEqual([calls[3].wire.expectedAssociationHash, calls[3].wire.expectedManifestRevision],
    [calls[2].recordHash, withdrawn.manifestRevision]);
  const restored = await current();
  assert.equal(restored.selected.latest.status, 'active');
  assert.equal(restored.selected.recordHash, calls[3].recordHash);
  assert.equal(draft.selectedId, associationId);
  assert.ok(!draft.dirty && retract.disabled);
  assert.match(draft.notice.textContent, /заново/u);
  await select();
  assert.equal(retract.disabled, false);
  assert.equal(calls.length, 4);
});

test('registered Relation Dossier retracts an ordinary author association and reads its history after reopen', { timeout: 30000 }, async t => {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { COMMAND_BUS_ROUTE, runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { hashCanonicalValue: hash } = await import('../../src/core/browser-safe-hash.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const command = 'atlas.association.record';
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const { f, a, b, anna, xenia, mira, oleg, initialA, initialB, associationId, shaRevision, read, evidence, expectedA, expectedB }
    = await openSavedRelationDossierBook(t, 'Ordinary association withdrawal', openId, hash);

  const first = await read({ leftEntityId: anna, rightEntityId: xenia });
  const primary = await read({ leftEntityId: mira, rightEntityId: oleg });
  const pairId = primary.selectedPairId;
  assert.ok(first.selectedPairId && pairId && first.selectedPairId !== pairId);
  assert.deepEqual([evidence(first), evidence(primary)], [expectedA, expectedB]);
  const paged = { pairId, authoredOffset: 1, selectedAssociationId: associationId };
  const roles = [f.manifestPath, ...['product-session.v2.json', 'command-receipt-authority-store.v2.json']
    .map(name => path.join(f.root, '.stage10-local', name))];
  const durable = () => {
    const bytes = roles.map(file => readFileSync(file));
    const [manifest, session, authority] = bytes.map(value => JSON.parse(value.toString('utf8')));
    return { bytes, manifestRevision: shaRevision(bytes[0]), associations: manifest.atlas.authoredAssociations,
      events: session.eventLog.events, receipts: authority.receipts };
  };
  const before = durable();
  const original = before.associations[associationId];
  const beforeRead = await read(paged);
  const beforeAuthored = beforeRead.authoredAssociations;
  assert.deepEqual([original.revisions.length, original.revisions[0].status, original.revisions[0].source.quote,
    beforeAuthored.manifestRevision, beforeAuthored.currentAssociationCount, beforeAuthored.rows,
    beforeAuthored.selected.associationId, beforeAuthored.selected.recordHash],
  [1, 'active', 'Mira', before.manifestRevision, 1, [], associationId, hash(original)]);

  const registry = createCommandRegistry();
  const dispatches = [];
  registerProjectCommands(registry, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
    assert.deepEqual([commandId, route], [command, COMMAND_BUS_ROUTE]);
    const wire = structuredClone(payload);
    const reply = await f.raw(commandId, wire);
    dispatches.push({ wire, reply });
    return reply;
  } } });
  const publication = mountPublishedDossier({
    projectId: f.projectId, entityId: anna, sceneId: a, projection: await f.dossier(),
    api: { ATLAS_DEEP_LINK_KIND, EXTRA_COMMAND_IDS, hashCanonicalValue: hash, buildAtlasDossierLayoutPresentation,
      positionForTextOffset, textOffsetForPosition },
    bridges: { query: f.query, open: () => assert.fail('Retract must not navigate') },
  });
  const ui = mountRelationDossier(publication, f.query, {
    COMMAND_BUS_ROUTE, runCommandThroughBus,
    runCommand: createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } }),
  });

  async function adoptOpen(id, params, beforeId) {
    const sends = [];
    const send = f.contents.send, frame = f.contents.mainFrame;
    f.contents.send = function(channel, message) {
      if (channel === 'editor:set-text') {
        assert.equal(this, f.contents);
        assert.equal(this.mainFrame, frame);
        sends.push(structuredClone(message));
      }
      return send.call(this, channel, message);
    };
    let reply;
    try { reply = await f.ok(id, params); } finally { f.contents.send = send; }
    assert.equal(sends.length, 1);
    const [sent] = sends;
    assert.deepEqual([sent.projectId, sent.documentId], [f.projectId, reply.documentId]);
    assert.match(sent.periodicBackupPublicationId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
    assert.notEqual(sent.periodicBackupPublicationId, beforeId);
    publication.receive(sent);
    const accepted = publication.snapshot();
    assert.deepEqual([accepted.projectId, accepted.documentId, accepted.periodicBackupPublicationId, accepted.content],
      [f.projectId, reply.documentId, sent.periodicBackupPublicationId, sent.content]);
    return { reply, accepted };
  }

  await adoptOpen(openId, { projectId: f.projectId, nodeId: b }, '');
  ui.begin({ pairId, leftEntityId: mira, rightEntityId: oleg });
  await ui.completion();
  const savedLink = ui.find(node => node.dataset.atlasAssociationSavedAction === 'select'
    && node.dataset.atlasAssociationId === associationId);
  assert.ok(savedLink);
  await savedLink.click();
  const withdraw = ui.find(node => node.dataset.atlasAssociationAction === 'retract');
  assert.equal(withdraw.textContent, 'Отозвать связь');
  assert.equal(withdraw.disabled, false);
  assert.deepEqual(durable().bytes, before.bytes);

  await withdraw.click();
  assert.equal(dispatches.length, 1);
  const [{ wire, reply }] = dispatches;
  assert.deepEqual(wire, { projectId: f.projectId, editorMode: 'tiptap', operation: 'retract', associationId,
    expectedManifestRevision: before.manifestRevision, expectedAssociationHash: hash(original) });
  assert.equal(reply.ok, true, JSON.stringify(reply));
  const receipt = reply.value.receipt;
  assert.deepEqual([receipt.commandId, receipt.status, receipt.capabilityRevalidated, receipt.storageWritten], [command, 'APPLIED', true, true]);
  assert.match(ui.find(node => node.id === 'atlas-association-author-status').textContent, /Связь отозвана/);
  assert.equal(withdraw.disabled, true);
  assert.ok(ui.find(node => node.textContent === 'Фрагмент · Отозвана · Версий: 2'));
  const applied = durable();
  const record = applied.associations[associationId];
  const event = applied.events.at(-1), revision = record.revisions.at(-1);
  assert.deepEqual(applied.events.slice(0, -1), before.events);
  assert.deepEqual(applied.receipts, [...before.receipts, receipt]);
  assert.deepEqual([event.commandId, event.opId, event.preStateHash, event.postStateHash, event.operationEnvelope.payload.associationId,
    event.operationEnvelope.payload.operation, event.operationEnvelopeDigest],
  [command, receipt.operationId, receipt.preStateHash, receipt.postStateHash, associationId, 'retract', hash(event.operationEnvelope)]);
  assert.deepEqual(applied.associations, { ...before.associations, [associationId]: record });
  assert.deepEqual(record, { ...original, revisions: [original.revisions[0],
    { ...original.revisions[0], revision: 2, commandSeq: revision.commandSeq, status: 'retracted' }] });
  assert.ok(revision.commandSeq > original.revisions[0].commandSeq);
  assert.notEqual(applied.manifestRevision, before.manifestRevision);

  async function verifyResult() {
    const result = await read(paged), authored = result.authoredAssociations;
    assert.deepEqual([result.state, result.selectedPairId, result.requestedPairId, evidence(result)],
      ['ready', pairId, pairId, expectedB]);
    assert.deepEqual([authored.state, authored.total, authored.offset, authored.rows, authored.currentAssociationCount,
      authored.selected.associationId, authored.selected.revisionCount, authored.selected.recordHash, authored.selected.latest, authored.selected.sourceState],
    ['ready', 1, 1, [], 0, associationId, 2, hash(record), revision, 'current']);
    const neighboring = await read({ pairId: first.selectedPairId });
    assert.deepEqual([neighboring.selectedPairId, evidence(neighboring)], [first.selectedPairId, expectedA]);
    const currentScenes = await Promise.all(f.ids.map(f.saved));
    for (const [current, saved] of [[currentScenes[0], initialA], [currentScenes[1], initialB]]) {
      assert.deepEqual([current.id, current.nodePath, current.bytes, current.markerSha, current.wp201.sceneDigest],
        [saved.id, saved.nodePath, saved.bytes, saved.markerSha, saved.wp201.sceneDigest]);
    }
    assert.deepEqual(durable().bytes, applied.bytes);
    return result;
  }

  const after = await verifyResult();
  const previousPublication = publication.snapshot().periodicBackupPublicationId;
  const { reply: reopened, accepted } = await adoptOpen('cmd.project.lifecycle.open', { projectId: f.projectId }, previousPublication);
  assert.deepEqual([reopened.opened, reopened.projectId, reopened.stage10Bootstrap?.productLifecycleReachable], [true, f.projectId, true]);
  assert.ok([a, b].includes(accepted.documentId));
  await ui.completion();
  assert.equal(ui.requests.at(-1).publicationId, accepted.periodicBackupPublicationId);
  assert.deepEqual(ui.requests.at(-1).request,
    { projectId: f.projectId, limit: 8, pairId, leftEntityId: mira, rightEntityId: oleg, selectedAssociationId: associationId, authoredOffset: 0 });
  assert.deepEqual(await verifyResult(), after);

  const errors = [];
  for (const [expected, expectedManifestRevision, expectedAssociationHash] of [
    ['E_ATLAS_ASSOCIATION_RECORD_STALE', applied.manifestRevision, hash(original)],
    ['E_ATLAS_ASSOCIATION_MANIFEST_STALE', before.manifestRevision, hash(record)],
  ]) {
    const refused = await f.raw(command, { ...wire, expectedManifestRevision, expectedAssociationHash });
    const outer = refused.value?.error || refused.error;
    const kernel = refused.value?.applyResult?.error;
    const reason = { outer, kernel, reason: refused.reason };
    assert.equal(refused.ok, false, JSON.stringify(reason));
    if (expected === 'E_ATLAS_ASSOCIATION_RECORD_STALE') {
      assert.deepEqual([outer?.code, outer?.details?.innerCode, kernel?.code],
        ['E_COLLAB_EVENTLOG_APPLY_COMMAND_FAILED', expected, expected], JSON.stringify(reason));
    } else {
      assert.equal(outer?.code, expected, JSON.stringify(reason));
      assert.equal(kernel, undefined);
    }
    assert.deepEqual(durable().bytes, applied.bytes);
    errors.push((kernel || outer).code);
  }
  await verifyResult();
  assert.equal(dispatches.length, 1);
  t.diagnostic('RELATION_RETRACT ' + JSON.stringify({
    projectId: f.projectId, associationId, pairId, opId: receipt.operationId, eventDigest: event.operationEnvelopeDigest,
    manifestRevisions: [before.manifestRevision, applied.manifestRevision], recordHashes: [hash(original), hash(record)],
    revisions: record.revisions.map(({ revision, commandSeq, status }) => ({ revision, commandSeq, status })),
    contributors: [beforeAuthored.currentAssociationCount, after.authoredAssociations.currentAssociationCount],
    rowsAtOffset: after.authoredAssociations.rows, evidenceA: expectedA, evidenceB: expectedB, errors,
    reopen: { documentId: accepted.documentId, before: previousPublication, adopted: accepted.periodicBackupPublicationId },
    sceneWP201: [initialA, initialB].map(saved => ({ id: saved.id, sceneDigest: saved.wp201.sceneDigest, marker: saved.markerSha })),
  }));
});

test('registered Dossier Locate selects the restored scene after retained Delete and Undo', { timeout: 30000 }, async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, buildAtlasDossierLayoutPresentation, hashCanonicalValue,
    positionForTextOffset, textOffsetForPosition };
  const openId = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
  const entityId = 'retained-undo-locate-anna';
  const text = '🧭 Anna crossed the bridge.';
  const f = await openSavedTopologyDossierBook(t, 'Dossier Locate after retained Undo',
    [{ blocks: [text] }, { name: 'Same quote B', blocks: [text] }], entityId, openId);
  const [a, b] = f.ids;
  await f.ok('atlas.entity.create', { projectId: f.projectId, editorMode: 'tiptap', entityId, name: 'Anna', entityKind: 'character' });

  const liveScenes = node => node.kind === 'scene' ? [node.nodeId] : (node.children || []).flatMap(liveScenes);
  const observation = (view, sceneId) => view.evidenceLedger.rows.find(row => row.sceneId === sceneId && row.rowKind === 'observation');
  const expectedEvidence = (view, sceneId) => {
    const row = observation(view, sceneId);
    assert.deepEqual([row?.sceneId, row?.evidenceAnchor?.sceneId, row?.quote, row?.startOffset, row?.endOffset],
      [sceneId, sceneId, 'Anna', 3, 7]);
    return row;
  };
  const baseline = await Promise.all([f.saved(a), f.saved(b)]);
  const initialTree = await f.tree();
  assert.deepEqual(liveScenes(initialTree.root), f.ids);
  const original = await f.dossier();
  const originalA = expectedEvidence(original, a), originalB = expectedEvidence(original, b);
  assert.notEqual(originalA.ledgerRowId, originalB.ledgerRowId);
  const retainedBytes = () => baseline.map(scene => [readFileSync(scene.nodePath), readFileSync(commitPathFor(scene.nodePath))]);
  const originalBytes = retainedBytes();
  const beforeManifest = readFileSync(f.manifestPath, 'utf8');

  function mount(target, projection, { initialRefreshGate, hold } = {}) {
    let run, requested, wire, sent, failure;
    registerProjectCommands({ registerCommand(spec, handler) {
      if (spec.id === openId) run = handler;
    } }, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
      assert.deepEqual([commandId, route, payload.projectId, payload.nodeId, payload.atlasDossierLocate],
        [openId, 'command.bus', f.projectId, target, true]);
      assert.equal(requested, undefined);
      requested = payload.nodeId;
      const send = f.contents.send, frame = f.contents.mainFrame;
      f.contents.send = function(channel, message) {
        if (channel === 'editor:set-text') {
          assert.equal(this, f.contents);
          assert.equal(this.mainFrame, frame);
          assert.equal(sent, undefined);
          sent = structuredClone(message);
        }
        return send.call(this, channel, message);
      };
      try {
        try { wire = await f.raw(commandId, payload); } finally { f.contents.send = send; }
        if (hold) await hold(wire);
        else if (wire.ok) ui.receive(sent);
        return wire;
      } catch (error) {
        failure = error;
        throw error;
      }
    } } });
    assert.equal(typeof run, 'function');
    const ui = mountPublishedDossier({
      projectId: f.projectId, entityId, sceneId: target, projection, api, initialRefreshGate,
      bridges: { query: f.query, open: (id, payload) => {
        assert.equal(id, openId);
        return run(payload);
      } },
    });
    return { ui, result() {
      assert.ifError(failure);
      assert.equal(requested, target);
      assert.ok(wire);
      return { wire, sent, accepted: ui.snapshot() };
    } };
  }

  function assertSuccessfulOpen(result, target) {
    const { wire, sent } = result;
    assert.equal(wire.ok, true, JSON.stringify(wire));
    assert.deepEqual([wire.value.documentId, sent?.documentId, sent?.projectId], [target, target, f.projectId]);
    assert.match(sent.periodicBackupPublicationId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
    assert.equal(wire.value.editorPublicationId, sent.periodicBackupPublicationId);
    assert.equal(sent.content, baseline[f.ids.indexOf(target)].bytes.toString('utf8'));
  }

  const entered = Promise.withResolvers(), returnReply = Promise.withResolvers();
  const delayed = mount(a, original, { hold(wire) { entered.resolve(wire); return returnReply.promise; } });
  delayed.ui.receive(await f.openScene(b));
  await delayed.ui.awaitRefresh();
  const waiting = delayed.ui.locate();
  let deletion, inverse, restored, oldPublication, deletedOutcome, delayedOutcome;
  try {
    const delayedWire = await Promise.race([
      entered.promise,
      waiting.then(() => assert.fail('The pre-Delete Locate finished before its registered response was retained')),
    ]);
    assert.equal(delayedWire.ok, true, JSON.stringify(delayedWire));
    const preDeleteOpen = delayed.result();
    assertSuccessfulOpen(preDeleteOpen, a);
    oldPublication = preDeleteOpen.sent.periodicBackupPublicationId;
    assert.equal(preDeleteOpen.accepted.documentId, b);

    const refreshedB = await f.openScene(b);
    delayed.ui.receive(refreshedB);
    await delayed.ui.awaitRefresh();
    const newer = delayed.ui.snapshot();
    assert.notEqual(newer.periodicBackupPublicationId, oldPublication);

    deletion = await f.ok('cmd.project.tree.deleteNode', { projectId: f.projectId, nodeId: a });
    assert.deepEqual([deletion.nodeId, deletion.removed, deletion.treeRevision, deletion.lastMutation?.canUndo],
      [a, true, initialTree.treeRevision + 1, true]);
    const removed = await f.tree();
    assert.deepEqual([liveScenes(removed.root), removed.treeRevision, removed.lastMutation.id],
      [[b], deletion.treeRevision, deletion.transactionId]);
    const removedNode = f.manifest().treeIdentity.nodes[a];
    assert.deepEqual([removedNode.present, removedNode.trashReservation.relativePath],
      [false, path.relative(f.root, baseline[0].nodePath).split(path.sep).join('/')]);
    assert.deepEqual(retainedBytes(), originalBytes, 'retained Delete preserves both physical bodies and markers');
    const missing = await f.dossier();
    assert.equal(observation(missing, a), undefined);
    assert.deepEqual(expectedEvidence(missing, b), originalB);

    const refresh = Promise.withResolvers();
    const deleted = mount(a, original, { initialRefreshGate: refresh.promise });
    deleted.ui.receive(refreshedB);
    const beforeRefusal = deleted.ui.snapshot();
    try { await deleted.ui.locate(); } finally { refresh.resolve(); await deleted.ui.awaitRefresh(); }
    const refused = deleted.result();
    assert.equal(refused.wire.ok, false, JSON.stringify(refused.wire));
    assert.ok([refused.wire.reason, refused.wire.code, refused.wire.value?.error].includes('E_TREE_NODE_NOT_FOUND'), JSON.stringify(refused.wire));
    assert.equal(refused.sent, undefined);
    assert.deepEqual(refused.accepted, beforeRefusal);
    assert.deepEqual(deleted.ui.effects, []);
    assert.match(deleted.ui.statuses.at(-1), /Источник Atlas недоступен/u);
    deletedOutcome = { retained: true, reason: 'E_TREE_NODE_NOT_FOUND', accepted: refused.accepted.documentId,
      publicationId: refused.accepted.periodicBackupPublicationId, effects: deleted.ui.effects, selection: refused.accepted.selectionRange };

    inverse = await f.ok('cmd.project.tree.undoLastMutation', { projectId: f.projectId,
      expectedTreeRevision: deletion.treeRevision, mutationId: removed.lastMutation.id });
    assert.equal(inverse.treeRevision, deletion.treeRevision + 1);
    const currentTree = await f.tree();
    assert.deepEqual([liveScenes(currentTree.root), currentTree.treeRevision, currentTree.lastMutation.id],
      [f.ids, inverse.treeRevision, inverse.transactionId]);
    const manifest = f.manifest();
    const retainedHead = manifest.retainedSceneHeadV1;
    delete manifest.retainedSceneHeadV1;
    assert.deepEqual(manifest, JSON.parse(beforeManifest));
    assert.deepEqual(retainedHead, { operationId: inverse.transactionId, phase: 'retained-scene-undo', treeRevision: inverse.treeRevision });
    const restoredPhysical = await Promise.all([f.saved(a), f.saved(b)]);
    for (const [index, saved] of restoredPhysical.entries()) {
      const expected = baseline[index];
      assert.deepEqual([saved.id, saved.nodePath, saved.bytes, saved.markerSha, saved.wp201.sceneDigest],
        [expected.id, expected.nodePath, expected.bytes, expected.markerSha, expected.wp201.sceneDigest]);
    }
    restored = await f.dossier();
    assert.deepEqual(expectedEvidence(restored, a), originalA);
    assert.deepEqual(expectedEvidence(restored, b), originalB);
    delayed.ui.receive(await f.openScene(b));
    await delayed.ui.awaitRefresh();
    const beforeDelivery = delayed.ui.snapshot();
    assert.notEqual(beforeDelivery.periodicBackupPublicationId, oldPublication);
    returnReply.resolve();
    await waiting;
    assert.deepEqual(delayed.ui.snapshot(), beforeDelivery);
    assert.deepEqual(delayed.ui.effects, []);
    delayedOutcome = { rawId: delayedWire.value.documentId, receipt: delayedWire.value.editorPublicationId,
      accepted: beforeDelivery.documentId, publicationId: beforeDelivery.periodicBackupPublicationId,
      effects: delayed.ui.effects, selection: beforeDelivery.selectionRange };
  } finally {
    returnReply.resolve();
    await waiting;
  }

  async function locateFresh(origin, target, row) {
    const { ui, result } = mount(target, restored);
    ui.receive(await f.openScene(origin));
    await ui.awaitRefresh();
    const before = ui.snapshot();
    await ui.locate();
    await ui.awaitRefresh();
    const observed = result();
    assertSuccessfulOpen(observed, target);
    assert.equal(ui.evidenceId, row.ledgerRowId);
    const uuid = observed.wire.value.editorPublicationId;
    assert.notEqual(uuid, oldPublication);
    assert.notEqual(uuid, before.periodicBackupPublicationId);
    assert.deepEqual([observed.accepted.documentId, observed.accepted.periodicBackupPublicationId], [target, uuid]);
    assert.deepEqual(observed.accepted.selectionRange, { start: 3, end: 7 });
    assert.deepEqual(ui.effects, [['focus', target], ['select', target, 3, 7, 'Anna']]);
    return { from: origin, rawId: observed.wire.value.documentId, sentId: observed.sent.documentId,
      accepted: observed.accepted.documentId, receipt: uuid, sent: observed.sent.periodicBackupPublicationId,
      publicationId: observed.accepted.periodicBackupPublicationId, selection: observed.accepted.selectionRange, effects: ui.effects };
  }
  const freshA = await locateFresh(b, a, originalA);
  const freshB = await locateFresh(a, b, originalB);
  assert.deepEqual(retainedBytes(), originalBytes);
  assert.equal((await f.tree()).lastMutation.id, inverse.transactionId);
  t.diagnostic('LOCATE_RETAINED_UNDO ' + JSON.stringify({
    projectId: f.projectId, a, b, treeRevisions: [initialTree.treeRevision, deletion.treeRevision, inverse.treeRevision],
    deleteId: deletion.transactionId, undoId: inverse.transactionId, oldPublication, deleted: deletedOutcome,
    delayed: delayedOutcome, restored: freshA, neighbor: freshB, range: [3, 7],
    physical: baseline.map(scene => ({ id: scene.id, body: scene.wp201.sceneDigest, marker: scene.markerSha })),
  }));
});

// The registered Main owns scheduling and computation. Hold individual awaits
// without synthesizing either a scheduler reply or an evidence ledger.
async function observeDossierMain(open, observed) {
  const Module = require('node:module');
  const main = require.resolve('../../src/main.js');
  const analytics = require('../../src/derived/atlas/atlasAnalyticsScheduler.cjs');
  const load = Module._load, compile = Module.prototype._compile;
  try {
    Module._load = function (id, parent, ...args) {
      const loaded = load.call(this, id, parent, ...args);
      if (parent?.filename !== main || loaded !== analytics) return loaded;
      return { ...loaded, createAtlasAnalyticsScheduler(options) {
        const stock = observed.scheduler = analytics.createAtlasAnalyticsScheduler(options);
        return { ...stock,
          synchronizeSource(input) {
            observed.syncs.push(input.sourceRevision);
            return stock.synchronizeSource(input);
          },
          schedule(input) {
            return observed.schedule ? observed.schedule(input, stock) : stock.schedule(input);
          },
        };
      } };
    };
    Module.prototype._compile = function (source, filename) {
      if (filename === main) source += `
module.exports.dossierBinding = () => resolveProjectBindingForFile(currentFilePath);
module.exports.tryImportedBook = async binding => {
  const read = fileManager.readFile;
  fileManager.readFile = async (file, ...args) => isPathInside(binding.projectRoot, file)
    ? { success: false } : read.call(fileManager, file, ...args);
  try {
    return await openImportedArchiveProject(binding, {
      window: mainWindow, contents: mainWindow.webContents, session: commentAuthoringSessionId,
      owner: activeStage10ApplicationBootstrap, projectName: currentProjectName, filePath: currentFilePath,
      generation: lastSignaledEditGeneration,
    });
  } finally { fileManager.readFile = read; }
};
module.exports.traceDossier = observed => {
  const load = loadAtlasEntityDossierModule;
  loadAtlasEntityDossierModule = async () => {
    const module = await load();
    return {
      ...module,
      createDossierIndexSession() {
        const begin = module.createDossierIndexSession();
        return () => {
          const work = begin();
          return { read: work.read, commit() { observed.commits++; return work.commit(); } };
        };
      },
      deriveAtlasEntityDossier(input, ...args) {
        const project = input.coreState.data.projects[input.params.projectId];
        observed.derived.push(project.sceneOrder.map(id => [id, project.scenes[id].sceneRevision]));
        if (observed.disabled) input.capabilitySnapshot.capabilities[observed.disabled] = false;
        observed.input = input;
        return module.deriveAtlasEntityDossier(input, ...args);
      },
    };
  };
};`;
      return compile.call(this, source, filename);
    };
    const f = await open();
    observed.commits = 0;
    f.host.main.traceDossier(observed);
    return f;
  } finally {
    Module.prototype._compile = compile;
    Module._load = load;
  }
}

function pauseDossier() {
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  return {
    stop(value) { reached.resolve(value); return release.promise; },
    resume: release.resolve,
    wait(pending) {
      return Promise.race([reached.promise, pending.then(reply =>
        assert.fail('Request ended before the expected boundary: ' + JSON.stringify(reply?.error)))]);
    },
  };
}

async function openDossierPair(t, chapterFile = false) {
  const { EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const entityId = 'dossier-anna';
  const observed = { syncs: [], derived: [] };
  const f = await observeDossierMain(() => openSavedTopologyDossierBook(t, 'Saved evidence',
    [{ chapterFile, blocks: ['🧭 Anna walks.'] }, { name: 'Other scene', blocks: ['Scene Anna.'] }],
    entityId, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN), observed);
  const { projectId } = f;
  for (const [id, name] of [[entityId, 'Anna'], ['dossier-mira', 'Mira'], ['dossier-scene', 'Scene']]) {
    await f.ok('atlas.entity.create', { projectId, entityId: id, name, entityKind: 'character', editorMode: 'tiptap' });
  }
  const paths = await Promise.all(f.ids.map(async id => (await f.saved(id)).nodePath));
  const read = (limit = 8, id = entityId) =>
    f.query(WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER, { projectId, entityId: id, limit });
  return { ...f, paths, read, entityId, observed };
}

function checkAnna(f, reply, mode, start = 3) {
  assert.equal(reply.ok, true, JSON.stringify(reply.error));
  const { atlasEntityDossier: dossier, analyticsScheduler } = reply;
  assert.equal(analyticsScheduler.mode, mode);
  assert.deepEqual([dossier.projectId, dossier.selectedEntityId, dossier.state], [f.projectId, f.entityId, 'ready']);
  const rows = dossier.evidenceLedger.rows.filter(row => row.rowKind === 'observation');
  assert.equal(rows.length, 2);
  for (const [sceneId, offset] of [[f.ids[0], start], [f.ids[1], 6]]) {
    const row = rows.find(item => item.sceneId === sceneId);
    assert.deepEqual([row.evidenceState, row.evidenceAnchor.sceneId, row.quote, row.startOffset, row.endOffset],
      ['CURRENT', sceneId, 'Anna', offset, offset + 4]);
  }
  return analyticsScheduler.jobId;
}

function checkDossierRefusal(reply, code = 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED') {
  assert.deepEqual([reply.ok, reply.error?.code, Object.hasOwn(reply, 'atlasEntityDossier')], [false, code, false]);
}

// Compare the actual shard entries with the independent call count. In particular,
// one redundant build of A cannot compensate for a missing build of B.
let nextShardObservationId = 0;

function deriveSceneShardSourceRange(source) {
  const declarations = [...source.matchAll(/^function deriveSceneShard\([^\r\n]*\) \{\r?$/gm)];
  assert.equal(declarations.length, 1, 'Expected one top-level deriveSceneShard declaration');
  const startOffset = declarations[0].index;
  const closingBrace = /^\}(?=\r?$)/m.exec(source.slice(startOffset));
  assert.ok(closingBrace, 'Missing the closing brace of deriveSceneShard');
  const endOffset = startOffset + closingBrace.index + closingBrace[0].length;
  // Validate the full declaration without evaluating it. String indices are UTF-16 offsets.
  new vm.Script(`(${source.slice(startOffset, endOffset)})`);
  return Object.freeze({ startOffset, endOffset });
}

function createShardBuildObservation(sessionId, breakpoint, metadata) {
  const interval = Object.freeze({ sessionId, intervalId: ++nextShardObservationId });
  const hits = [], requests = [], callbacks = [];
  let closed = false;

  function hit(frame, hitBreakpoints) {
    const location = frame?.location;
    const event = Object.freeze({
      ordinal: hits.length + 1, functionName: frame?.functionName,
      scriptId: location?.scriptId, lineNumber: location?.lineNumber, columnNumber: location?.columnNumber ?? 0,
      hitBreakpoints: Object.freeze([...hitBreakpoints]),
    });
    hits.push(event);
    if (event.functionName !== 'deriveSceneShard' || event.scriptId !== breakpoint.scriptId
      || event.lineNumber !== breakpoint.lineNumber || event.columnNumber !== breakpoint.columnNumber) return null;
    // The callback owns this request and interval even if it is delivered late.
    const request = Object.freeze({ interval, hit: event });
    requests.push(request);
    return (error, value) => {
      if (closed) return;
      const pair = value?.result?.value;
      callbacks.push(Object.freeze({
        request, error: !!error, pair: Array.isArray(pair) ? Object.freeze([...pair]) : null,
      }));
    };
  }

  return {
    hit,
    close(coverage) {
      closed = true;
      return Object.freeze({ interval, metadata, breakpoint, closed,
        hits: Object.freeze([...hits]), requests: Object.freeze([...requests]),
        callbacks: Object.freeze([...callbacks]), coverage: Object.freeze([...coverage]) });
    },
  };
}

function readShardBuildEntries(receipt, expectedEntries) {
  const { interval, breakpoint, hits, requests, callbacks, coverage } = receipt;
  const problems = new Set();
  const { sourceRange } = breakpoint;
  const hasSourceRange = Number.isSafeInteger(sourceRange?.startOffset) && Number.isSafeInteger(sourceRange?.endOffset)
    && Number.isSafeInteger(breakpoint.offset)
    && sourceRange.startOffset <= breakpoint.offset && breakpoint.offset < sourceRange.endOffset;
  if (!receipt.closed || !breakpoint.scriptId || !hasSourceRange) problems.add('unclosed or unbound observation');
  const hitSet = new Set(hits);
  const requestSet = new Set();
  const requestedHits = new Set();
  for (const request of requests) {
    if (request.interval !== interval || !hitSet.has(request.hit) || requestedHits.has(request.hit)
      || !request.hit.hitBreakpoints.includes(breakpoint.id) || request.hit.scriptId !== breakpoint.scriptId
      || request.hit.lineNumber !== breakpoint.lineNumber || request.hit.columnNumber !== breakpoint.columnNumber
      || request.hit.functionName !== 'deriveSceneShard') {
      problems.add('unbound or repeated request');
      continue;
    }
    requestSet.add(request);
    requestedHits.add(request.hit);
  }
  if (requestedHits.size !== hits.length) problems.add('hit without a bound request');
  const completed = new Set(), entries = [];
  for (const { request, error, pair } of callbacks) {
    if (!requestSet.has(request) || completed.has(request)) {
      problems.add('foreign or repeated callback');
      continue;
    }
    completed.add(request);
    if (error || pair?.length !== 3 || !pair.every(value => typeof value === 'string' && value.length > 0)) {
      problems.add('callback without a scene revision');
      continue;
    }
    entries.push(pair);
  }
  if (completed.size !== requestSet.size) problems.add('request without a completed callback');

  const shards = coverage.filter(row => row.functionName === 'deriveSceneShard');
  const observedCalls = shards.reduce((sum, row) => sum + row.ranges[0]?.count, 0);
  for (const { scriptId, url, ranges: [range] } of shards) {
    if (!range || !Number.isSafeInteger(range.count) || range.count < 0 || !hasSourceRange
      || range.startOffset !== sourceRange.startOffset || range.endOffset !== sourceRange.endOffset
      || scriptId !== breakpoint.scriptId || url !== breakpoint.url) {
      problems.add('unbound shard coverage');
    }
  }
  if (callbacks.length !== observedCalls || entries.length !== observedCalls) problems.add('shard counts differ');

  if (expectedEntries) {
    const remaining = expectedEntries.map(entry => JSON.stringify(entry));
    for (const entry of entries) {
      const match = remaining.indexOf(JSON.stringify(entry));
      if (match < 0) problems.add('unexpected scene or revision');
      else remaining.splice(match, 1);
    }
    if (remaining.length) problems.add('expected scene or revision missing');
  }
  if (problems.size) assert.fail(JSON.stringify({ observedCalls, problems: [...problems], expectedEntries, receipt }));
  return entries;
}

async function observeShardBuilds(call, { languageCode, mode, expectedEntries } = {}) {
  const { Session } = require('node:inspector');
  const session = new Session();
  const sessionId = ++nextShardObservationId;
  const post = require('node:util').promisify(session.post).bind(session);
  const file = require.resolve('../../src/derived/atlas/deriveAtlasMentionIndex.mjs');
  const url = require('node:url').pathToFileURL(file).href;
  const aggregateURL = new URL('deriveAtlasObservationAggregate.mjs', url).href;
  const source = readFileSync(file, 'utf8');
  const sourceRange = deriveSceneShardSourceRange(source);
  const lines = source.split('\n');
  const lineNumber = source.slice(0, sourceRange.startOffset).split('\n').length;
  await import(url);
  session.connect();
  try {
    await post('Debugger.enable');
    const { breakpointId, locations } = await post('Debugger.setBreakpointByUrl', { url, lineNumber });
    assert.equal(locations.length, 1);
    const location = locations[0];
    assert.equal(location.lineNumber, lineNumber);
    const columnNumber = location.columnNumber ?? 0;
    const offset = lines.slice(0, lineNumber).reduce((sum, line) => sum + line.length + 1, columnNumber);
    const breakpoint = Object.freeze({ id: breakpointId, url, scriptId: location.scriptId, lineNumber, columnNumber, offset, sourceRange });
    const observation = createShardBuildObservation(sessionId, breakpoint, Object.freeze({ languageCode, mode }));
    session.on('Debugger.paused', ({ params }) => {
      try {
        if (params.hitBreakpoints?.includes(breakpointId)) {
          const [frame] = params.callFrames;
          const complete = observation.hit(frame, params.hitBreakpoints);
          if (complete) session.post('Debugger.evaluateOnCallFrame', {
            callFrameId: frame.callFrameId, expression: '[projectId, sceneId, scene.sceneRevision]', returnByValue: true,
          }, complete);
        }
      } finally { session.post('Debugger.resume'); }
    });
    await post('Profiler.enable');
    await post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const output = await call();
    const { result } = await post('Profiler.takePreciseCoverage');
    const coverage = result.flatMap(({ scriptId, url: source, functions }) => functions.filter(({ functionName }) =>
      (source === url && ['deriveSceneShard', 'buildAtlasMentionIndex'].includes(functionName))
        || (source === aggregateURL && functionName === 'deriveAtlasObservationAggregate'))
      .map(({ functionName, ranges }) => Object.freeze({
        scriptId, url: source, functionName, ranges: Object.freeze(ranges.map(range => Object.freeze({ ...range }))),
      })));
    const receipt = observation.close(coverage);
    const entries = readShardBuildEntries(receipt, expectedEntries);
    const calls = name => coverage.filter(row => row.functionName === name)
      .reduce((n, row) => n + row.ranges[0].count, 0);
    return { output, entries, indexes: calls('buildAtlasMentionIndex'),
      aggregates: calls('deriveAtlasObservationAggregate') };
  } finally { session.disconnect(); }
}

async function saveDossierText(f, plainText) {
  const generation = f.host.editor.generation + 1;
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(plainText) });
  f.host.editor = { ...f.host.editor, generation, content, plainText };
  const signal = await f.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(signal.ok, true);
  await f.ok('cmd.project.save');
  assert.equal(f.acks.at(-1), generation);
}

async function checkFullDossier(f, reply) {
  // Compute the reference outside the instrumented interval, without any parts.
  const { deriveAtlasEntityDossier } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const full = deriveAtlasEntityDossier(f.observed.input);
  assert.ok(full.ok && reply.ok);
  assert.deepEqual(reply.atlasEntityDossier, full.value);
}

function expectedShards(f, ids = f.ids) {
  return [...ids].sort().map(id => [f.projectId, id, sceneRevision(readFileSync(f.paths[f.ids.indexOf(id)]))]);
}

test('Dossier rebuilds only the saved scene in the same open book', async t => {
  const f = await openDossierPair(t);
  await f.openScene(f.ids[0]);
  const first = await observeShardBuilds(f.read);
  assert.equal(first.indexes, 1);
  checkAnna(f, first.output, 'completed');
  assert.deepEqual(first.entries, expectedShards(f));
  await saveDossierText(f, '🧭 walks Anna.');
  const saved = await observeShardBuilds(f.read);
  checkAnna(f, saved.output, 'completed', 9);
  assert.deepEqual(saved.entries, expectedShards(f, [f.ids[0]]));
  assert.equal(f.observed.commits, 2);
  await checkFullDossier(f, saved.output);
});

test('Dossier cannot publish across a failed imported book switch that restores the same project', async t => {
  const f = await openDossierPair(t);
  const other = await f.ok('cmd.project.lifecycle.create', { projectName: 'Imported copy' });
  const binding = await f.host.main.dossierBinding();
  assert.equal(binding.projectId, other.projectId);
  await f.ok('cmd.project.lifecycle.open', { projectId: f.projectId });
  const old = checkAnna(f, await f.read(), 'completed');
  f.observed.schedule = async (input, stock) => {
    const proposed = await stock.schedule(input);
    assert.equal(proposed.scheduler.mode, 'completed');
    await assert.rejects(f.host.main.tryImportedBook(binding), { code: 'E_PROJECT_OPEN_READ_FAILED' });
    return proposed;
  };
  const late = await f.read(7);
  f.observed.schedule = null;
  checkDossierRefusal(late);
  assert.equal(f.observed.commits, 1);
  const fresh = await observeShardBuilds(f.read);
  assert.notEqual(checkAnna(f, fresh.output, 'completed'), old);
  assert.deepEqual(fresh.entries, expectedShards(f));
  assert.equal(f.observed.commits, 2);
});

test('Dossier commits only the confirmed owner when a late file replacement rejects a response', async t => {
  for (const join of [false, true]) {
    const f = await openDossierPair(t);
    const [a] = f.ids;
    await f.openScene(a);
    checkAnna(f, await f.read(), 'completed');
    await saveDossierText(f, '🧭 walks Anna.');
    const changed = expectedShards(f, [a]);
    const file = f.paths[0], before = fs.statSync(file);
    const replacement = path.join(f.host.root, 'same-bytes.txt');
    fs.copyFileSync(file, replacement);
    const held = pauseDossier();
    const delayed = await observeShardBuilds(async () => {
      let pending;
      try {
        if (join) {
          const { running, attach } = joinDossier(f, held);
          const owner = f.read();
          await running.wait(owner);
          pending = f.read();
          await attach(pending);
          const id = checkAnna(f, await owner, 'completed', 9);
          const joined = await held.wait(pending);
          assert.deepEqual([joined.mode, joined.jobId], ['coalesced', id]);
        } else {
          f.observed.schedule = async (input, stock) => {
            const result = await stock.schedule(input);
            await held.stop(result.scheduler);
            return result;
          };
          pending = f.read();
          assert.equal((await held.wait(pending)).mode, 'completed');
        }
        assert.equal(f.observed.commits, join ? 2 : 1);
        fs.renameSync(replacement, file);
        assert.notEqual(fs.statSync(file).ino, before.ino);
        assert.deepEqual(expectedShards(f, [a]), changed);
      } finally {
        f.observed.schedule = null;
        held.resume();
      }
      return pending;
    });
    checkDossierRefusal(delayed.output);
    assert.deepEqual(delayed.entries, changed);
    assert.equal(f.observed.commits, join ? 2 : 1);
    // A different limit forces a calculation even if the owner kept a ready answer.
    const next = await observeShardBuilds(() => f.read(7));
    checkAnna(f, next.output, 'completed', 9);
    assert.deepEqual(next.entries, join ? [] : changed);
    assert.equal(f.observed.commits, join ? 3 : 2);
    assert.deepEqual(f.observed.derived[1], f.observed.derived[2]);
    await checkFullDossier(f, next.output);
  }
});

test('Dossier retains unavailable replies without committing parts and accepts a valid empty result', async t => {
  for (const [capability, reason] of [
    ['atlasTemporalContinuity', 'ATLAS_TEMPORAL_CONTINUITY_DISABLED'],
    ['atlasEvidenceReattachmentInbox', 'ATLAS_EVIDENCE_REATTACHMENT_INBOX_DISABLED'],
  ]) {
    const f = await openDossierPair(t);
    const [a] = f.ids;
    await f.openScene(a);
    checkAnna(f, await f.read(), 'completed');
    await saveDossierText(f, '🧭 walks Anna.');
    f.observed.disabled = capability;
    const failed = await observeShardBuilds(f.read);
    const { atlasEntityDossier: value, analyticsScheduler: job } = failed.output;
    assert.deepEqual([failed.output.ok, job.mode, value.state, value.unavailableReason],
      [true, 'completed', 'unavailable', reason]);
    // Changing a capability changes the index basis too. This isolated
    // calculation must leave the original, fully enabled basis intact.
    assert.deepEqual(failed.entries, expectedShards(f));
    assert.equal(failed.indexes, 1);
    f.observed.disabled = null;
    const retained = await f.read();
    assert.deepEqual(retained.atlasEntityDossier, value);
    assert.deepEqual([retained.analyticsScheduler.mode, retained.analyticsScheduler.jobId], ['retained', job.jobId]);
    assert.deepEqual([f.observed.commits, f.observed.derived.length], [1, 2]);
    const next = await observeShardBuilds(() => f.read(7));
    checkAnna(f, next.output, 'completed', 9);
    assert.deepEqual(next.entries, expectedShards(f, [a]));
    assert.equal(f.observed.commits, 2);
    await checkFullDossier(f, next.output);
    const empty = await observeShardBuilds(() => f.read(7, 'dossier-mira'));
    assert.equal(empty.output.atlasEntityDossier.state, 'empty');
    assert.equal(empty.output.atlasEntityDossier.selectedEntityId, 'dossier-mira');
    assert.deepEqual(empty.entries, []);
    assert.equal(f.observed.commits, 3);
    await checkFullDossier(f, empty.output);
    if (capability === 'atlasTemporalContinuity') {
      // The outer fallback also resolves successfully, before any index work.
      f.observed.disabled = 'atlasEntityDossier';
      const fallback = await observeShardBuilds(() => f.read(6));
      assert.equal(fallback.output.atlasEntityDossier.unavailableReason, 'ATLAS_ENTITY_DOSSIER_DISABLED');
      assert.deepEqual([fallback.indexes, f.observed.commits], [0, 3]);
    }
  }
});

test('Dossier recomputes evidence decisions without rebuilding unchanged scene parts', async t => {
  const f = await openDossierPair(t);
  const [a] = f.ids;
  const { projectId, entityId } = f;
  await f.openScene(a);
  const mention = async () => {
    const reply = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId, nodeId: a });
    assert.equal(reply.ok, true);
    return reply.atlasCurrentScene.mentions.find(row => row.entityId === entityId);
  };
  const original = await mention();
  await f.ok('atlas.mention.confirm', { projectId, entityId, sceneId: a, mentionId: original.mentionId,
    evidenceAnchor: original.evidenceAnchor, editorMode: 'tiptap' });
  checkAnna(f, await f.read(), 'completed');
  await saveDossierText(f, '🧭 walks Anna.');
  const stale = await observeShardBuilds(f.read);
  assert.deepEqual(stale.entries, expectedShards(f, [a]));
  const before = stale.output.atlasEntityDossier;
  const decision = before.evidenceLedger.rows.find(row => row.sourceRecordKind === 'decision');
  assert.equal(decision.evidenceState, 'REVIEW_REQUIRED');
  assert.equal(decision.startOffset, 3);
  const current = await mention();
  await f.ok('atlas.evidence.reattach', { projectId, sourceRecordKind: 'decision',
    sourceRecordId: decision.sourceRecordId, expectedSourceRecordHash: decision.sourceRecordHash,
    staleEvidenceAnchor: decision.evidenceAnchor, newEvidenceAnchor: current.evidenceAnchor,
    reattachmentId: 'updated-evidence', reason: 'author-reviewed', editorMode: 'tiptap' });
  const result = await observeShardBuilds(f.read);
  assert.deepEqual(result.entries, []);
  checkAnna(f, result.output, 'completed', 9);
  await checkFullDossier(f, result.output);
  const after = result.output.atlasEntityDossier;
  const updated = after.evidenceLedger.rows.find(row => row.ledgerRowId === decision.ledgerRowId);
  assert.deepEqual([updated.sourceRecordHash, updated.evidenceState, updated.currentEvidenceAnchor],
    [decision.sourceRecordHash, 'REATTACHED', current.evidenceAnchor]);
  assert.notEqual(after.evidence.sourceHashes.inboxHash, before.evidence.sourceHashes.inboxHash);
  assert.notEqual(after.evidence.dossierHash, before.evidence.dossierHash);
});

test('Dossier keeps 255 unchanged scenes after Save and none across a new opening or dictionary', { timeout: 60000 }, async t => {
  const f = await openDossierPair(t);
  const { projectId, ids: [a, b] } = f;
  for (const [nodeId, name] of [[a, '01_First'], [b, '02_Second']]) {
    const { treeRevision } = await f.tree();
    await f.ok('cmd.project.tree.renameNode', { projectId, nodeId, name, expectedTreeRevision: treeRevision });
  }
  await f.openScene(b);
  await saveDossierText(f, '🧭 Anna walks.');
  const folder = path.dirname((await f.saved(b)).nodePath);
  const doc = text => Buffer.from(composeObservablePayload({ doc: buildParagraphDocumentFromText(text) }));
  const blank = doc('🧭 John walks.');
  for (let i = 1; i <= 256; i++) {
    // Rename preserves an existing numeric prefix. Put the padding on
    // either side of both saved files without changing their bindings.
    if (i === 128 || i === 129) continue;
    const prefix = i < 128 ? '00' : '999';
    fs.writeFileSync(path.join(folder, prefix + '_Leaf' + i + '.txt'), blank, { flag: 'wx' });
  }
  const initial = doc('🧭 Anna walks.'), changed = doc('🧭 walks Anna.');
  assert.deepEqual([initial.length, changed.length, blank.length], [208, 208, 208]);
  const check = async (after, all) => {
    const { entries, output, indexes } = await observeShardBuilds(f.read);
    assert.equal(indexes, 1);
    assert.equal(output.analyticsScheduler.mode, 'completed');
    const order = f.observed.derived.at(-1);
    assert.equal(order.length, 256);
    assert.equal(new Set(order.map(([id]) => id)).size, 256);
    assert.deepEqual(order.slice(127, 129).map(([id]) => id), [a, b],
      JSON.stringify([a, b].map(id => order.findIndex(([item]) => item === id))));
    const expected = order.map(([id]) => [projectId, id,
      sceneRevision(id === a || id === b ? (after && id === b ? changed : initial) : blank)]);
    assert.deepEqual(order, expected.map(([, id, rev]) => [id, rev]));
    const targets = all ? expected.sort((x, y) => x[1].localeCompare(y[1], 'en')) : [expected[128]];
    assert.deepEqual(entries, targets);
    const rows = output.atlasEntityDossier.evidenceLedger.rows;
    assert.equal(rows.length, 2);
    for (const [id, start] of [[a, 3], [b, after ? 9 : 3]]) {
      const row = rows.find(item => item.sceneId === id);
      assert.deepEqual([row.evidenceState, row.quote, row.startOffset, row.endOffset], ['CURRENT', 'Anna', start, start + 4]);
    }
    await checkFullDossier(f, output);
    t.diagnostic('DOSSIER_SCENE_PARTS ' + JSON.stringify({ projectId, job: output.analyticsScheduler.jobId,
      built: entries.length, a, b, revisions: order.slice(127, 129), digest: createHash('sha256').update(JSON.stringify(entries)).digest('hex') }));
    return output;
  };
  await check(false, true);
  await saveDossierText(f, '🧭 walks Anna.');
  const saved = await check(true, false);
  const hit = await f.read();
  assert.deepEqual([hit.analyticsScheduler.mode, hit.analyticsScheduler.jobId], ['retained', saved.analyticsScheduler.jobId]);
  assert.deepEqual(hit.atlasEntityDossier, saved.atlasEntityDossier);
  assert.deepEqual([f.observed.derived.length, f.observed.commits], [2, 2]);
  await f.ok('cmd.project.lifecycle.create', { projectName: 'Another book' });
  await f.ok('cmd.project.lifecycle.open', { projectId });
  const reopened = await check(true, true);
  assert.notEqual(reopened.analyticsScheduler.jobId, saved.analyticsScheduler.jobId);
  await f.ok('atlas.entity.create', { projectId, entityId: 'john', name: 'John', entityKind: 'character', editorMode: 'tiptap' });
  await check(true, true);
  assert.equal(f.observed.commits, 4);
});

test('Dossier shares index work across distinct language Aggregates without accepting payload work', async t => {
  const { deriveAtlasEntityDossier, createDossierIndexSession } = await import('../../src/derived/atlas/deriveAtlasEntityDossier.mjs');
  const f = await openDossierPair(t);
  checkAnna(f, await f.read(), 'completed');
  const input = structuredClone(f.observed.input);
  input.coreState.data.projects[f.projectId].languageCode = 'ru';
  for (const languageCode of ['ru', 'en']) {
    const params = { ...input.params, languageCode };
    const full = deriveAtlasEntityDossier({ ...input, params });
    assert.equal(full.value.state, 'ready');
    const read = () => assert.fail('Unexpected work from a query payload');
    const shards = expectedShards(f);
    const direct = await observeShardBuilds(() => deriveAtlasEntityDossier({ ...input, params, buildIndex: read }),
      { languageCode, mode: 'direct', expectedEntries: [...shards, ...shards] });
    assert.deepEqual(direct.output, full);
    assert.deepEqual([direct.aggregates, direct.indexes], [2, 2]);
    const work = createDossierIndexSession()();
    const shared = await observeShardBuilds(() => deriveAtlasEntityDossier({ ...input, params }, work.read),
      { languageCode, mode: 'shared', expectedEntries: shards });
    assert.deepEqual([shared.aggregates, shared.indexes], [2, 1]);
    assert.deepEqual(shared.entries, shards);
    assert.deepEqual(shared.output, full);
  }
});

test('Cancelling a computed Dossier leaves the prior parts for the new owner', async t => {
  const f = await openDossierPair(t);
  const [a] = f.ids;
  await f.openScene(a);
  checkAnna(f, await f.read(), 'completed');
  await saveDossierText(f, '🧭 walks Anna.');
  const held = pauseDossier();
  f.observed.schedule = (input, stock) => stock.schedule({ ...input, async run(job) {
    const result = await input.run(job);
    await held.stop(job.signal);
    return result;
  } });
  const pending = f.read();
  try {
    const signal = await held.wait(pending);
    assert.equal(f.observed.commits, 1);
    f.observed.schedule = null;
    const fresh = await observeShardBuilds(() => f.read(7));
    assert.equal(signal.aborted, true);
    checkAnna(f, fresh.output, 'completed', 9);
    assert.deepEqual(fresh.entries, expectedShards(f, [a]));
  } finally { held.resume(); }
  checkDossierRefusal(await pending);
  assert.equal(f.observed.commits, 2);
});

test('registered Dossier refuses a single lost directory entry before replacing a complete result', async t => {
  const f = await openDossierPair(t);
  const [file] = f.paths;
  const before = readFileSync(f.manifestPath);
  const job = checkAnna(f, await f.read(), 'completed');
  const list = fs.promises.readdir;
  let omitted = false;
  t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    const entries = await list(folder, options);
    if (folder !== path.dirname(file) || omitted) return entries;
    omitted = true;
    return entries.filter(entry => entry.name !== path.basename(file));
  });
  const reply = await f.read();
  assert.ok(omitted);
  assert.deepEqual(readFileSync(f.manifestPath), before);
  assert.equal(f.manifest().treeIdentity.nodes[f.ids[0]].present, true);
  checkDossierRefusal(reply, 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED');
  assert.equal(f.observed.syncs.length, 1);
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
  assert.equal(f.observed.derived.length, 1);
});

// Attach the second reader to the real, still active job. An early refusal
// must unblock the test even if it happens before the second schedule call.
function joinDossier(f, delayed) {
  const running = pauseDossier(), joined = Promise.withResolvers();
  let requests = 0;
  f.observed.schedule = async (input, stock) => {
    if (input.queryId !== WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER || requests >= 2) return stock.schedule(input);
    if (++requests === 1) return stock.schedule({ ...input, async run(job) {
      await running.stop(job.jobId);
      return input.run(job);
    } });
    const result = stock.schedule(input);
    joined.resolve();
    const reply = await result;
    if (delayed && reply.ok) await delayed.stop(reply.scheduler);
    return reply;
  };
  return {
    running,
    async attach(reader) {
      try {
        await Promise.race([joined.promise, reader.then(reply => assert.fail('Join refused: ' + JSON.stringify(reply.error)))]);
      } finally { running.resume(); }
    },
  };
}

// The gate holds the owner's run until the second source read has joined.
// From that point the owner checks its result before the reader checks it again.
async function joinedDossierReads(f, trace, limit = 8) {
  const { running, attach } = joinDossier(f);
  const schedule = f.observed.schedule;
  trace.failure = null;
  async function observe(phase, call) {
    trace.phase = phase;
    try {
      return await call();
    } catch (error) {
      trace.failure = [phase, error.code, error.message];
      if (error.details?.nodeId) trace.failure.push(error.details.nodeId);
      throw error;
    }
  }
  f.observed.schedule = async (input, stock) => {
    const result = await schedule({
      ...input,
      run: job => observe('core', () => input.run(job)),
      getCurrentRevision: () => observe('owner check', input.getCurrentRevision),
    }, stock);
    if (result.scheduler?.mode === 'coalesced') trace.phase = 'reader check';
    return result;
  };
  trace.phase = 'owner input';
  const owner = f.read(limit);
  await running.wait(owner);
  trace.phase = 'reader input';
  const reader = f.read(limit);
  try {
    await attach(reader);
    return await Promise.all([owner, reader]);
  } finally {
    f.observed.schedule = null;
  }
}

function traceDossierReads(t, f) {
  const trace = { phase: 'input', attempts: [], paths: new Map(f.paths.map((file, i) => [file, f.ids[i]])) };
  const read = fs.promises.readFile;
  t.mock.method(fs.promises, 'readFile', async (file, options) => {
    const id = trace.paths.get(file);
    if (!id) return read(file, options);
    const attempt = { phase: trace.phase, id, via: options === undefined ? 'direct' : options === 'utf8' ? 'Navigator' : 'unknown' };
    trace.attempts.push(attempt);
    try {
      const direct = () => read(file, options);
      const bytes = await (trace.override?.(attempt, direct) ?? direct());
      attempt.bytes = Buffer.byteLength(bytes);
      return bytes;
    } catch (error) {
      attempt.error = error.code;
      attempt.bytes = 0;
      throw error;
    }
  });
  return trace;
}

test('Dossier reads each document once per phase for an owner and a joined reader', async t => {
  const f = await openDossierPair(t, true);
  const nodes = f.manifest().treeIdentity.nodes;
  assert.deepEqual(f.ids.map(id => nodes[id].kind), ['chapter-file', 'scene']);
  const sections = Object.entries(nodes).filter(([, node]) => node.kind === 'roman-section' && node.present);
  assert.ok(sections.length > 1);
  const [present] = sections[0];
  const sectionPath = node => path.join(f.root, node.bindingKey.slice('file:'.length));
  const section = sectionPath(nodes[present]);
  fs.writeFileSync(section, 'Optional text.', { flag: 'wx' });
  const trace = traceDossierReads(t, f);
  for (const [id, node] of sections) trace.paths.set(sectionPath(node), id);
  // A second pass using synchronous file descriptors would escape readFile counts.
  const opened = [];
  const openSync = fs.openSync;
  const sync = t.mock.method(fs, 'openSync', (file, ...args) => {
    if (trace.paths.has(file)) opened.push([trace.phase, trace.paths.get(file)]);
    return openSync(file, ...args);
  });
  const [owner, reader] = await joinedDossierReads(f, trace);
  sync.mock.restore();
  assert.deepEqual(opened, []);
  const job = checkAnna(f, owner, 'completed');
  assert.equal(checkAnna(f, reader, 'coalesced'), job);
  assert.deepEqual(reader.atlasEntityDossier, owner.atlasEntityDossier);
  const files = [section, ...f.paths];
  const ids = [present, ...f.ids];
  assert.deepEqual(f.observed.derived, [files.map((file, i) => [ids[i], sceneRevision(readFileSync(file))])]);
  const phases = ['owner input', 'reader input', 'core', 'owner check', 'reader check'];
  const expected = new Map(files.map((file, i) => [ids[i], fs.statSync(file).size]));
  const attempts = id => trace.attempts.filter(row => row.id === id);
  assert.deepEqual(f.ids.map(id => attempts(id).length), [5, 5]);
  for (const id of trace.paths.values()) {
    assert.deepEqual(attempts(id), phases.map(phase => ({
      phase, id, via: 'direct', ...(expected.has(id) ? { bytes: expected.get(id) } : { error: 'ENOENT', bytes: 0 }),
    })));
  }
  t.diagnostic('DOSSIER_DOCUMENT_READS ' + JSON.stringify({
    phases, derived: f.observed.derived.length, syncOpens: opened.length,
    documents: ids.map(id => [nodes[id].kind, id, attempts(id).map(row => row.bytes)]),
    absent: sections.slice(1).map(([id]) => [id, attempts(id).length]),
  }));
  trace.phase = 'repeat';
  trace.attempts.length = 0;
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
  assert.equal(f.observed.derived.length, 1);
  for (const id of f.ids) {
    assert.deepEqual(attempts(id), [{ phase: 'repeat', id, via: 'direct', bytes: expected.get(id) }]);
  }
});

function damagedDossierDocument(file) {
  const bytes = readFileSync(file);
  const header = bytes.indexOf('[doc-v2 ');
  const brace = bytes.indexOf('{', header);
  assert.ok(header >= 0 && brace > header);
  bytes[brace] = 33;
  assert.equal(parseObservablePayload(bytes.toString()).issue.code, 'E_DOC_PAYLOAD_INVALID');
  return bytes;
}

test('Dossier cannot serve retained quotes after an unreadable or damaged input', async t => {
  const f = await openDossierPair(t, true);
  const job = checkAnna(f, await f.read(), 'completed');
  const { countNavigatorWords } = await import('../../src/derived/navigatorCounters.mjs');
  const trace = traceDossierReads(t, f);
  for (const [index, fault] of [[0, 'EIO'], [0, 'invalid'], [1, 'invalid']]) {
    const bytes = damagedDossierDocument(f.paths[index]);
    const io = Object.assign(new Error('Cannot read chapter'), { code: 'EIO' });
    let expected = io;
    if (fault === 'invalid') {
      assert.throws(() => countNavigatorWords(bytes.toString()), error => {
        expected = error;
        return error.code === 'E_DOC_PAYLOAD_INVALID';
      });
    }
    const before = f.observed.syncs.length;
    trace.attempts.length = 0;
    trace.override = ({ id }) => {
      if (id !== f.ids[index]) return;
      trace.override = null;
      if (fault === 'EIO') throw io;
      return bytes;
    };
    const refused = await f.read();
    checkDossierRefusal(refused, expected.code);
    assert.equal(refused.error.reason, expected.message);
    assert.deepEqual(trace.attempts.map(row => row.id), f.ids.slice(0, index + 1));
    assert.deepEqual(trace.attempts.at(-1), {
      phase: 'input', id: f.ids[index], via: 'direct',
      ...(fault === 'EIO' ? { error: 'EIO', bytes: 0 } : { bytes: bytes.length }),
    });
    assert.equal(f.observed.syncs.length, before);
    assert.equal(checkAnna(f, await f.read(), 'retained'), job);
    assert.equal(f.observed.derived.length, 1);
  }
});

test('Dossier rejects malformed Core or final bytes for both readers before retaining a result', async t => {
  const f = await openDossierPair(t, true);
  const trace = traceDossierReads(t, f);
  for (const phase of ['core', 'owner check']) {
    for (const [i, id] of f.ids.entries()) {
      const bad = damagedDossierDocument(f.paths[i]);
      const before = f.observed.derived.length;
      trace.attempts.length = 0;
      trace.override = row => {
        if (row.phase !== phase || row.id !== id) return;
        trace.override = null;
        return bad;
      };
      const replies = await joinedDossierReads(f, trace);
      for (const reply of replies) {
        checkDossierRefusal(reply, 'E_DOC_PAYLOAD_INVALID');
        assert.equal(reply.error.reason, 'E_DOC_PAYLOAD_INVALID');
      }
      assert.equal(trace.override, null);
      assert.deepEqual(trace.failure, [phase, 'E_DOC_PAYLOAD_INVALID', 'Navigator scene payload is invalid']);
      assert.deepEqual(trace.attempts.filter(row => row.phase === phase).map(row => row.id), f.ids.slice(0, i + 1));
      assert.equal(f.observed.derived.length - before, phase === 'core' ? 0 : 1);
      const state = f.observed.scheduler.inspect();
      assert.deepEqual([state.activeJobs, state.retainedJobs], [[], []]);
    }
  }
  // A filesystem failure in Core keeps the projection's public error boundary.
  trace.override = row => {
    if (row.phase !== 'core' || row.id !== f.ids[0]) return;
    trace.override = null;
    throw Object.assign(new Error('Private I/O detail'), { code: 'EIO' });
  };
  for (const reply of await joinedDossierReads(f, trace)) {
    checkDossierRefusal(reply, 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED');
    assert.equal(reply.error.reason, 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED');
    assert.doesNotMatch(JSON.stringify(reply), /Private I\/O detail/);
  }
  assert.equal(trace.override, null);
  assert.deepEqual(trace.failure, ['core', 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED',
    'ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED', f.ids[0]]);
  assert.deepEqual(f.observed.scheduler.inspect().retainedJobs, []);
  const job = checkAnna(f, await f.read(), 'completed');
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
});

test('Dossier refuses incomplete Core coverage and a valid change at the owner check', async t => {
  const f = await openDossierPair(t, true);
  const trace = traceDossierReads(t, f);
  const list = fs.promises.readdir;
  const [chapter] = f.paths;
  let omitted = false;
  const trap = t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    const entries = await list(folder, options);
    if (omitted || trace.phase !== 'core' || folder !== path.dirname(chapter)) return entries;
    omitted = true;
    return entries.filter(entry => entry.name !== path.basename(chapter));
  });
  for (const reply of await joinedDossierReads(f, trace)) checkDossierRefusal(reply);
  trap.mock.restore();
  assert.ok(omitted);
  assert.deepEqual(trace.attempts.filter(row => row.phase === 'core').map(row => row.id), [f.ids[1]]);
  assert.equal(f.observed.derived.length, 0);
  assert.deepEqual(f.observed.scheduler.inspect().retainedJobs, []);

  const changed = Buffer.from(composeObservablePayload({ doc: buildParagraphDocumentFromText('🧭 walks Anna.') }));
  assert.equal(changed.length, fs.statSync(chapter).size);
  assert.equal(parseObservablePayload(changed.toString()).issue, null);
  trace.override = row => {
    if (row.phase !== 'owner check' || row.id !== f.ids[0]) return;
    trace.override = null;
    return changed;
  };
  for (const reply of await joinedDossierReads(f, trace)) {
    checkDossierRefusal(reply);
    assert.equal(reply.error.reason, 'SOURCE_REVISION_CHANGED');
    assert.notEqual(reply.error.details.sourceRevision, reply.error.details.liveRevision);
  }
  assert.equal(trace.override, null);
  assert.equal(f.observed.derived.length, 1);
  assert.deepEqual(f.observed.scheduler.inspect().retainedJobs, []);
});

test('Dossier rechecks the chapter file identity while a joined reader awaits the next scene', async t => {
  const f = await openDossierPair(t, true);
  const trace = traceDossierReads(t, f);
  const [chapter] = f.paths;
  const original = fs.statSync(chapter);
  const replacement = path.join(f.host.root, 'same-chapter.txt');
  fs.copyFileSync(chapter, replacement);
  trace.override = (row, read) => {
    if (row.phase !== 'reader check' || row.id !== f.ids[1]) return;
    trace.override = null;
    const pending = read();
    fs.renameSync(replacement, chapter);
    return pending;
  };
  const [owner, reader] = await joinedDossierReads(f, trace);
  const job = checkAnna(f, owner, 'completed');
  assert.equal(trace.override, null);
  checkDossierRefusal(reader);
  assert.notEqual(fs.statSync(chapter).ino, original.ino);
  assert.equal(sceneRevision(readFileSync(chapter)), f.observed.derived[0][0][1]);
  assert.deepEqual(trace.attempts.filter(row => row.phase === 'reader check').map(row => row.id), f.ids);
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
  assert.equal(f.observed.derived.length, 1);
});

test('Dossier discards a damaged final source for the joiner alone', async t => {
  const f = await openDossierPair(t, true);
  const trace = traceDossierReads(t, f);
  for (const [i, id] of f.ids.entries()) {
    const bad = damagedDossierDocument(f.paths[i]);
    trace.override = row => {
      if (row.phase !== 'reader check' || row.id !== id) return;
      trace.override = null;
      return bad;
    };
    const limit = 7 + i;
    const [owner, reader] = await joinedDossierReads(f, trace, limit);
    const job = checkAnna(f, owner, 'completed');
    assert.equal(trace.override, null);
    checkDossierRefusal(reader);
    assert.equal(checkAnna(f, await f.read(limit), 'retained'), job);
    assert.equal(f.observed.derived.length, i + 1);
  }
});

test('Dossier owner and joiner both finish when the last directory read loses a scene', async t => {
  const f = await openDossierPair(t);
  const healthy = checkAnna(f, await f.read(7), 'completed');
  const { running, attach } = joinDossier(f);
  const list = fs.promises.readdir;
  let visits = 0;
  t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    const entries = await list(folder, options);
    if (folder === path.dirname(f.paths[0]) && ++visits === 4) {
      return entries.filter(entry => entry.name !== path.basename(f.paths[0]));
    }
    return entries;
  });
  const owner = f.read();
  await running.wait(owner);
  const reader = f.read();
  await attach(reader);
  for (const reply of await Promise.all([owner, reader])) checkDossierRefusal(reply);
  assert.equal(visits, 4);
  const state = f.observed.scheduler.inspect();
  assert.deepEqual(state.activeJobs, []);
  assert.deepEqual(state.retainedJobs.map(job => job.jobId), [healthy]);
  assert.equal(state.counters.coalesced, 1);
  assert.equal(checkAnna(f, await f.read(7), 'retained'), healthy);
  checkAnna(f, await f.read(), 'completed');
});

test('a late Dossier joiner cannot return an earlier quote or displace its replacement', async t => {
  const f = await openDossierPair(t);
  const delayed = pauseDossier();
  const { running, attach } = joinDossier(f, delayed);
  const owner = f.read();
  await running.wait(owner);
  const reader = f.read();
  let fresh;
  try {
    await attach(reader);
    const first = checkAnna(f, await owner, 'completed');
    const proposed = await delayed.wait(reader);
    assert.deepEqual([proposed.mode, proposed.jobId], ['coalesced', first]);
    fs.writeFileSync(f.paths[0], composeObservablePayload({ doc: buildParagraphDocumentFromText('🧭 walks Anna.') }));
    fresh = checkAnna(f, await f.read(), 'completed', 9);
    assert.notEqual(fresh, first);
  } finally { delayed.resume(); }
  checkDossierRefusal(await reader);
  assert.equal(checkAnna(f, await f.read(), 'retained', 9), fresh);
  assert.equal(f.observed.derived.length, 2);
});

test('a delayed retained Dossier refuses a different file even with identical bytes', async t => {
  const f = await openDossierPair(t);
  const job = checkAnna(f, await f.read(), 'completed');
  const file = f.paths[0];
  const before = fs.statSync(file);
  f.observed.schedule = async (input, stock) => {
    const result = await stock.schedule(input);
    assert.equal(result.scheduler.mode, 'retained');
    const next = path.join(f.host.root, 'replacement.txt');
    fs.copyFileSync(file, next);
    fs.renameSync(next, file);
    return result;
  };
  checkDossierRefusal(await f.read());
  assert.notEqual(fs.statSync(file).ino, before.ino);
  f.observed.schedule = null;
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
  assert.equal(f.observed.derived.length, 1);
});

test('returning to Anna does not revive either older Dossier choice before synchronization', async t => {
  const f = await openDossierPair(t);
  const earlier = [pauseDossier(), pauseDossier()], active = pauseDossier();
  const readFile = fs.promises.readFile;
  let held = 0;
  t.mock.method(fs.promises, 'readFile', async (file, options) => {
    const bytes = await readFile(file, options);
    if (file === f.paths[0] && held < 2) await earlier[held++].stop();
    return bytes;
  });
  f.observed.schedule = (input, stock) => stock.schedule({ ...input, async run(job) {
    await active.stop(job.jobId);
    return input.run(job);
  } });
  const first = f.read();
  await earlier[0].wait(first);
  const other = f.read(8, 'dossier-scene');
  await earlier[1].wait(other);
  const last = f.read();
  let job;
  try {
    job = await active.wait(last);
    for (const pause of earlier) pause.resume();
    for (const reply of await Promise.all([first, other])) checkDossierRefusal(reply);
    assert.equal(f.observed.syncs.length, 1);
    assert.equal(f.observed.scheduler.inspect().counters.cancelled, 0);
  } finally {
    for (const pause of earlier) pause.resume();
    active.resume();
  }
  assert.equal(checkAnna(f, await last, 'completed'), job);
  assert.equal(f.observed.derived.length, 1);
});

// Hold only the explicit Locate response, after the destination refresh that
// owns the shared job. Both consumers go through the registered Main bridge.
test('registered Locate rechecks ownership of a shared Anna quote before focusing the editor', async t => {
  const { EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { ATLAS_DEEP_LINK_KIND } = await import('../../src/core/atlas-dossier-layout-links-v1.mjs');
  const { buildAtlasDossierLayoutPresentation } = await import('../../src/renderer/atlasDossierLayoutPresentationModel.mjs');
  const { hashCanonicalValue } = await import('../../src/core/browser-safe-hash.mjs');
  const { positionForTextOffset, textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const api = { EXTRA_COMMAND_IDS, ATLAS_DEEP_LINK_KIND, buildAtlasDossierLayoutPresentation, hashCanonicalValue,
    positionForTextOffset, textOffsetForPosition };
  for (const reassign of [false, true]) {
    await t.test(reassign ? 'Reassign withdraws A and leaves B' : 'unchanged A remains selectable', async st => {
      const f = await openDossierPair(st);
      const { projectId, entityId, ids: [a, b], observed } = f;
      const origin = await f.openScene(b);
      const projection = await f.dossier();
      const quote = id => projection.evidenceLedger.rows.find(row => row.sceneId === id && row.rowKind === 'observation');
      const command = EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN;
      let open, moveMention, received, group, owner, reader;
      registerProjectCommands({ registerCommand(spec, run) {
        if (spec.id === command) open = run;
        if (spec.id === 'atlas.observation.reassign') moveMention = run;
      } }, { electronAPI: { async invokeUiCommandBridge({ commandId, payload, route }) {
        assert.equal(route, 'command.bus');
        if (commandId === 'atlas.observation.reassign') return f.raw(commandId, payload);
        assert.deepEqual([commandId, payload.nodeId, payload.atlasDossierLocate], [command, a, true]);
        const reply = await f.raw(commandId, payload);
        assert.equal(reply.ok, true, JSON.stringify(reply.error));
        assert.equal(reply.value.editorPublicationId, received.periodicBackupPublicationId);
        ui.receive(received);
        return reply;
      } } });
      const ui = mountPublishedDossier({ projectId, entityId, sceneId: a, projection, api, bridges: {
        open: (_, payload) => open(payload),
        async query(...args) {
          if (!group) return f.query(...args);
          if (!owner) return owner = f.query(...args);
          await group.running.wait(owner);
          reader = f.query(...args);
          await group.attach(reader);
          return reader;
        },
      } });
      ui.receive(origin);
      await ui.awaitRefresh();
      const send = f.contents.send;
      f.contents.send = function(channel, message) {
        if (channel === 'editor:set-text') received = structuredClone(message);
        return send.call(this, channel, message);
      };
      const count = observed.derived.length;
      const delayed = pauseDossier();
      group = joinDossier(f, delayed);
      const action = ui.locate();
      let job;
      try {
        const proposed = await delayed.wait(action);
        job = checkAnna(f, await owner, 'completed');
        assert.deepEqual([proposed.mode, proposed.jobId], ['coalesced', job]);
        await ui.awaitRefresh();
        assert.equal(ui.snapshot().documentId, a);
        assert.deepEqual(ui.effects, []);
        if (reassign) {
          const scene = await f.query(WORKSPACE_QUERY_IDS.ATLAS_CURRENT_SCENE, { projectId, nodeId: a });
          const [mention] = scene.atlasCurrentScene.mentions;
          assert.equal(mention.evidenceAnchor.projectId, projectId);
          for (const [key, value] of Object.entries(quote(a).evidenceAnchor)) {
            assert.equal(mention.evidenceAnchor[key], value, key);
          }
          const moved = await moveMention({
            projectId, sceneId: a, sourceEntityId: entityId, targetEntityId: 'dossier-mira',
            mentionId: mention.mentionId, evidenceAnchor: mention.evidenceAnchor,
            reassignmentId: 'atlas-reassign-22222222-2222-4222-8222-222222222222',
            reason: 'author-reviewed', editorMode: 'tiptap',
          });
          assert.equal(moved.ok, true, JSON.stringify(moved.error));
          assert.equal(moved.value.result.receipt.status, 'APPLIED');
        }
      } finally {
        group.running.resume();
        delayed.resume();
        f.contents.send = send;
        await action;
      }
      assert.equal(observed.derived.length, count + 1);
      if (reassign) {
        checkDossierRefusal(await reader);
        assert.deepEqual(ui.effects, []);
        const fresh = await f.dossier();
        assert.deepEqual(fresh.evidenceLedger.rows.filter(row => row.rowKind === 'observation'), [quote(b)]);
      } else {
        assert.equal(checkAnna(f, await reader, 'coalesced'), job);
        assert.deepEqual(ui.effects, [['focus', a], ['select', a, 3, 7, 'Anna']]);
        assert.equal(checkAnna(f, await f.read(), 'retained'), job);
        assert.equal(observed.derived.length, count + 1);
      }
    });
  }
});

// Preserve text, offsets and byte length while moving the bold mark.
function formattedAnna(word) {
  const text = '🧭 Anna walks home.';
  const i = text.indexOf(word);
  return Buffer.from(composeObservablePayload({ doc: { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text: text.slice(0, i) }, { type: 'text', text: word, marks: [{ type: 'bold' }] },
    { type: 'text', text: text.slice(i + word.length) },
  ] }] } }));
}

const sceneRevision = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

test('Dossier checks the ordered raw Core input even when both outside reads agree', async t => {
  const f = await openDossierPair(t);
  const [a, b] = f.paths;
  const before = formattedAnna('Anna'), after = formattedAnna('walks');
  assert.equal(before.length, after.length);
  assert.notEqual(sceneRevision(before), sceneRevision(after));
  assert.equal(parseObservablePayload(before.toString()).text, parseObservablePayload(after.toString()).text);
  fs.writeFileSync(a, before);
  const readFile = fs.promises.readFile;
  let substitutions = 0;
  const swap = t.mock.method(fs.promises, 'readFile', async (file, options) => {
    if (file === a && options === undefined && /buildProductCoreStateForCurrentProject/.test(new Error().stack)) {
      substitutions++;
      return after;
    }
    return readFile(file, options);
  });
  const reply = await f.read();
  swap.mock.restore();
  assert.equal(f.observed.commits, 0);
  assert.equal(substitutions, 1);
  checkDossierRefusal(reply);
  assert.deepEqual(f.observed.derived, []);
  assert.deepEqual(f.observed.scheduler.inspect().retainedJobs, []);
  checkAnna(f, await f.read(), 'completed');
  assert.deepEqual(f.observed.derived[0], [[f.ids[0], sceneRevision(before)], [f.ids[1], sceneRevision(readFileSync(b))]]);
  fs.writeFileSync(a, after);
  const changed = await observeShardBuilds(f.read);
  checkAnna(f, changed.output, 'completed');
  assert.deepEqual(changed.entries, [[f.projectId, f.ids[0], sceneRevision(after)]]);
  await checkFullDossier(f, changed.output);
});

test('late book reads cannot cancel active work or evict fresh quotes after a formatting change', async t => {
  const f = await openDossierPair(t);
  const [a, b] = f.paths;
  const { projectId, observed } = f;
  const dossier = () => f.read();
  const overview = () => f.query(WORKSPACE_QUERY_IDS.ATLAS_OVERVIEW, { projectId });
  const matrices = () => f.query(WORKSPACE_QUERY_IDS.ATLAS_MATRICES, { projectId });
  const before = formattedAnna('Anna'), after = formattedAnna('walks');
  const readFile = fs.promises.readFile;
  let hold;
  t.mock.method(fs.promises, 'readFile', async (file, options) => {
    const source = file === b && hold && options === undefined && /readAtlasAnalyticsSourceRecord/.test(new Error().stack);
    const bytes = await readFile(file, options);
    if (source) {
      const current = hold;
      hold = null;
      await current.stop();
    }
    return bytes;
  });
  fs.writeFileSync(a, before);
  for (const [old, current, active] of [
    [overview, dossier, true], [matrices, dossier, false], [dossier, overview, true], [dossier, dossier, false],
  ]) {
    const next = readFileSync(a).equals(before) ? after : before;
    const input = hold = pauseDossier(), running = pauseDossier();
    const late = old();
    let fresh, reply, job;
    try {
      await input.wait(late);
      fs.writeFileSync(a, next);
      if (active) observed.schedule = (request, stock) => stock.schedule({ ...request, async run(info) {
        await running.stop(info.jobId);
        return request.run(info);
      } });
      fresh = current();
      job = active ? await running.wait(fresh) : (await fresh).analyticsScheduler.jobId;
      const snapshot = observed.scheduler.inspect();
      const syncs = observed.syncs.length;
      input.resume();
      const stale = await late;
      assert.deepEqual([stale.ok, stale.error?.code], [false, 'E_ATLAS_ANALYTICS_STALE_RESULT_DISCARDED']);
      assert.equal(observed.syncs.length, syncs);
      assert.deepEqual(observed.scheduler.inspect(), snapshot);
    } finally {
      input.resume();
      running.resume();
      observed.schedule = null;
      reply = await fresh;
    }
    assert.equal(reply.analyticsScheduler.jobId, job);
    if (current === dossier) {
      checkAnna(f, reply, 'completed');
      assert.deepEqual(observed.derived.at(-1), [[f.ids[0], sceneRevision(next)], [f.ids[1], sceneRevision(readFileSync(b))]]);
      const count = observed.derived.length;
      assert.equal(checkAnna(f, await dossier(), 'retained'), job);
      assert.equal(observed.derived.length, count);
    } else {
      assert.equal(reply.atlasOverview.state, 'ready');
      const repeat = await overview();
      assert.deepEqual([repeat.analyticsScheduler.mode, repeat.analyticsScheduler.jobId], ['retained', job]);
    }
  }
  assert.equal((await matrices()).atlasMatrices.state, 'ready');
});

test('a late Dossier joiner rechecks the dependency generation after the final await', async t => {
  const f = await openDossierPair(t);
  const delayed = pauseDossier();
  const { running, attach } = joinDossier(f, delayed);
  const owner = f.read();
  await running.wait(owner);
  const reader = f.read();
  const finalRead = pauseDossier();
  let first, last;
  try {
    await attach(reader);
    first = checkAnna(f, await owner, 'completed');
    await delayed.wait(reader);
    const readFile = fs.promises.readFile;
    const trap = t.mock.method(fs.promises, 'readFile', async (file, options) => {
      const source = file === f.paths[1] && options === undefined && /readAtlasAnalyticsSourceRecord/.test(new Error().stack);
      const bytes = await readFile(file, options);
      if (source) await finalRead.stop();
      return bytes;
    });
    delayed.resume();
    await finalRead.wait(reader);
    trap.mock.restore();
    // Invalidate only the original job. The current book bytes remain unchanged.
    const { projectId } = f;
    f.observed.scheduler.invalidate({ projectId, dependencyKeys: ['project:' + projectId + ':scenes'] });
    last = checkAnna(f, await f.read(), 'completed');
    assert.notEqual(last, first);
  } finally { delayed.resume(); finalRead.resume(); }
  checkDossierRefusal(await reader);
  assert.equal(checkAnna(f, await f.read(), 'retained'), last);
  assert.equal(f.observed.derived.length, 2);
});

test('Dossier rejects a retained reply across a different book and reopening the same project ID', async t => {
  const f = await openDossierPair(t);
  const first = checkAnna(f, await f.read(), 'completed');
  const held = pauseDossier();
  f.observed.schedule = async (input, stock) => {
    const reply = await stock.schedule(input);
    if (input.queryId === WORKSPACE_QUERY_IDS.ATLAS_ENTITY_DOSSIER) await held.stop(reply.scheduler);
    return reply;
  };
  const pending = f.read();
  try {
    assert.equal((await held.wait(pending)).mode, 'retained');
    f.observed.schedule = null;
    const other = await f.ok('cmd.project.lifecycle.create', { projectName: 'Another authoring session' });
    assert.notEqual(other.projectId, f.projectId);
    checkDossierRefusal(await f.read(), 'E_ATLAS_ANALYTICS_PROJECT_MISMATCH');
    await f.ok('cmd.project.lifecycle.open', { projectId: f.projectId });
  } finally { held.resume(); }
  checkDossierRefusal(await pending);
  assert.notEqual(checkAnna(f, await f.read(), 'completed'), first);
});

test('Dossier uses reading order as well as the shared sorted revision for joins and retained results', async t => {
  const f = await openDossierPair(t);
  const dir = path.dirname(f.paths[0]);
  // Equal numeric prefixes and display names leave the discovery order significant.
  for (const name of ['099_Legacy.txt', '99_Legacy.txt']) {
    fs.writeFileSync(path.join(dir, name), name, { flag: 'wx' });
  }
  const list = fs.promises.readdir;
  let reversed = false;
  t.mock.method(fs.promises, 'readdir', async (folder, options) => {
    const entries = await list(folder, options);
    return folder === dir && reversed ? entries.reverse() : entries;
  });
  const first = await f.read();
  const job = checkAnna(f, first, 'completed');
  reversed = true;
  const { output: second, entries, indexes } = await observeShardBuilds(f.read);
  assert.equal(indexes, 1);
  assert.deepEqual(entries, []);
  await checkFullDossier(f, second);
  const other = checkAnna(f, second, 'completed');
  assert.equal(first.analyticsScheduler.sourceRevision, second.analyticsScheduler.sourceRevision);
  assert.notEqual(job, other);
  const [before, after] = f.observed.derived;
  assert.equal(before.length, 4);
  assert.deepEqual(after, [...before.slice(0, 2), ...before.slice(2).reverse()]);
  assert.equal(checkAnna(f, await f.read(), 'retained'), other);
  reversed = false;
  assert.equal(checkAnna(f, await f.read(), 'retained'), job);
  assert.equal(f.observed.derived.length, 2);

  const held = pauseDossier();
  f.observed.schedule = (input, stock) => stock.schedule({ ...input, async run(info) {
    await held.stop();
    return input.run(info);
  } });
  const pending = f.read(7);
  await held.wait(pending);
  try {
    reversed = true;
    f.observed.schedule = null;
    const fresh = await f.read(7);
    checkAnna(f, fresh, 'completed');
    assert.equal(f.observed.scheduler.inspect().counters.cancelled, 1);
    assert.deepEqual(f.observed.derived.at(-1), after);
  } finally { held.resume(); }
  checkDossierRefusal(await pending, 'E_ATLAS_ANALYTICS_JOB_CANCELLED');
  assert.equal(checkAnna(f, await f.read(), 'retained'), other);
});

test('refusing a Dossier proposal after the last revision check releases its waiting reader', async t => {
  const f = await openDossierPair(t);
  const { running, attach } = joinDossier(f);
  const schedule = f.observed.schedule;
  const confirmations = [];
  f.observed.schedule = async (input, stock) => {
    const result = await schedule(input, stock);
    if (result.scheduler?.mode !== 'completed') return result;
    fs.writeFileSync(f.paths[0], '🧭 walks Anna.');
    return { ...result, confirmPublication(accepted) {
      confirmations.push(accepted);
      return result.confirmPublication(accepted);
    } };
  };
  const first = f.read();
  await running.wait(first);
  const reader = f.read();
  await attach(reader);
  checkDossierRefusal(await first);
  assert.deepEqual(confirmations, [false]);
  checkDossierRefusal(await reader);
  const state = f.observed.scheduler.inspect();
  assert.deepEqual([state.activeJobs, state.retainedJobs], [[], []]);
  f.observed.schedule = null;
  checkAnna(f, await f.read(), 'completed', 9);
});
