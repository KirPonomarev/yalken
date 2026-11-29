'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');

const editor = readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');

function editorSection(start, end) {
  const first = editor.indexOf(start);
  const last = editor.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first, 'Missing editor section: ' + start);
  assert.equal(editor.indexOf(start, first + start.length), -1, 'Ambiguous editor section: ' + start);
  return editor.slice(first, last);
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

async function dossier(kind, { changedText = false, holdQuery = false, adoptDestination = true } = {}) {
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
    currentAtlasSurface: kind.toLowerCase(), currentTreeContentPublicationId: 'publication-b', atlasPublicationEpoch: 1,
    localEditGeneration: 0, lastAckedGeneration: 0, localDirty: false, flowModeState: { active: false, dirty: false },
    metadataUpdatePending: false, metadataUpdateInFlight: false, manualMapDraftOwnership: null,
    atlasJourneyDraftRevision: 0, manualMapDraftRevision: 0,
    isNavigatorContextCommandAvailable: command => command === EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN,
    isProjectTreeDocumentId: id => Object.hasOwn(manuscript, id),
    async dispatchUiCommand(command, payload, options) {
      assert.equal(command, EXTRA_COMMAND_IDS.PROJECT_DOCUMENT_OPEN);
      assert.equal(payload.projectId, projectId);
      assert.ok(options.isCurrentPresentation());
      events.push(['open', payload.nodeId]);
      if (adoptDestination) {
        editorText = manuscript[payload.nodeId];
        sandbox.currentDocumentId = payload.nodeId;
        sandbox.currentTreeContentPublicationId = 'publication-a';
        sandbox.atlasPublicationEpoch += 1;
        vm.runInContext('atlasDossierEvidenceRequest.onDestinationRefresh(Promise.resolve())', sandbox);
      }
      return { ok: true, value: { opened: true, projectId, documentId: payload.nodeId } };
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
    focusEditorSurface: () => events.push(['focus', sandbox.currentDocumentId]),
    setSelectionRange(start, end) {
      selection = [start, end];
      events.push(['select', sandbox.currentDocumentId, start, end, sceneText().slice(start, end)]);
    },
    updateStatusText: text => events.push(['status', text]),
    console: { error(message, error) { throw new Error(message, { cause: error }); } },
  };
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
