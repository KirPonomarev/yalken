'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const projectId = 'promise-grouping-proof';
const subjectEntityId = 'anna';
const quote = 'Anna';
const [opening, returning] = ['a', 'b'].map(letter => 'tree-node-' + letter.repeat(32));
const sourceScenes = [
  { sceneId: opening, title: 'The gate', text: 'Anna secures the gate.', startOffset: 0 },
  { sceneId: returning, title: 'The return', text: '🧭 Anna returns at dawn.', startOffset: 3 },
];
const sha = value => createHash('sha256').update(value).digest('hex');
const hashJson = value => sha(JSON.stringify(value));

function extractFunction(source, signature) {
  const start = source.indexOf('\n' + signature + '(');
  const end = source.indexOf('\n}\n', start + 1);
  assert.ok(start >= 0 && end > start, signature);
  return source.slice(start + 1, end + 2);
}

function formPayload(currentScene, sceneId, factLabel, factValue, promiseState) {
  const renderer = readFileSync(join(__dirname, '../../src/renderer/editor.js'), 'utf8');
  const helpers = ['getAtlasJourneyEntities', 'getAtlasJourneyMentions', 'findAtlasJourneyMention',
    'isAtlasContinuityFactEvidenceCurrent', 'getAtlasContinuityFactPayload']
    .map(name => extractFunction(renderer, 'function ' + name));
  const mentions = currentScene.mentions.filter(mention => mention.entityId === subjectEntityId);
  assert.equal(mentions.length, 1);
  const payload = vm.runInNewContext(helpers.join('\n') + '\ngetAtlasContinuityFactPayload()', {
    window: { __PRODUCT_PROFILE: 'WRITER_LOCAL_ATLAS_AUTHORED_ALTERNATIVE_V20' },
    currentProjectId: projectId, currentDocumentId: sceneId, currentDocumentKind: 'scene',
    localDirty: false, localEditGeneration: 0, lastAckedGeneration: 0,
    atlasCurrentSceneState: currentScene, atlasEntityDossierState: null, atlasSelectedEntityId: subjectEntityId,
    atlasContinuityAuthorDraft: { ledgerKind: 'promise', entityId: subjectEntityId, mentionId: mentions[0].mentionId,
      factLabel, factValue, promiseState },
    updateStatusText: message => assert.fail(message),
  });
  return { ...structuredClone(payload), projectId };
}

function expectedEvidence({ sceneId, text, startOffset }, factLabel) {
  const endOffset = startOffset + quote.length;
  const quoteHash = hashJson(quote);
  const sceneTextHash = hashJson(text);
  const factId = 'atlas-continuity-fact:' + hashJson({ factLabel, ledgerKind: 'promise', projectId, sceneId, subjectEntityId });
  // Keys are in canonical order, with the expected name term and UTF-16 offsets fixed by the fixture.
  const anchorId = 'atlas-anchor:' + hashJson({ endOffset, entityId: subjectEntityId, projectId, quoteHash, sceneId,
    sceneTextHash, startOffset, termId: 'entity-name:anna' });
  return { factId, anchorId, sceneId, quote, startOffset, endOffset, quoteHash, sceneTextHash, evidenceState: 'current' };
}

async function projectPromises(t, inputs) {
  const { createInitialCoreState, reduceCoreState } = await import('../../src/core/runtime.mjs');
  const { buildAtlasProductRevisionBridge } = await import('../../src/product/atlasProductRevisionBridge.mjs');
  const { deriveAtlasCurrentSceneDossier } = await import('../../src/derived/atlas/deriveAtlasCurrentSceneDossier.mjs');
  const { deriveAtlasContinuityLedgerSurface } = await import('../../src/derived/atlas/deriveAtlasContinuityLedgerSurface.mjs');
  let state = createInitialCoreState();
  function apply(type, payload) {
    const result = reduceCoreState(state, { type, payload: { projectId, ...payload } });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    state = result.state;
  }
  apply('project.create', { sceneId: opening, title: 'Two promises' });
  // The second scene is seeded in the offline Core fixture. Both texts and all facts then enter through Core.
  state.data.projects[projectId].scenes[returning] = { id: returning, text: '' };
  for (const { sceneId, text } of sourceScenes) apply('project.applyTextEdit', { sceneId, text });
  apply('atlas.entity.create', { entityId: subjectEntityId, name: quote, entityKind: 'character' });

  function snapshot() {
    const next = structuredClone(state);
    const book = next.data.projects[projectId];
    const sceneOrder = sourceScenes.map(({ sceneId }) => sceneId);
    const scenesById = Object.fromEntries(sourceScenes.map(({ sceneId, title }) => {
      const { text } = book.scenes[sceneId];
      const sceneRevision = 'sha256:' + sha(text);
      Object.assign(book.scenes[sceneId], { title, sceneRevision });
      return [sceneId, { sceneId, title, text, sceneRevision }];
    }));
    const bound = buildAtlasProductRevisionBridge({ projectId, revisionScope: 'WHOLE_PROJECT',
      manifestRevision: 'sha256:' + hashJson([book.atlas, sceneOrder, next.data.lastCommandId]), sceneOrder, scenesById });
    assert.equal(bound.ok, true, JSON.stringify(bound.error));
    const { schemaVersion, revisionScope, projectRevisionId, manifestRevision } = bound.value;
    Object.assign(book, { sceneOrder, revisionBridgeSchemaVersion: schemaVersion, revisionScope, projectRevisionId, manifestRevision });
    return next;
  }

  const capabilitySnapshot = { platformId: 'node', capabilities: { atlasContinuityLedgerSurface: true,
    atlasContinuityFindings: true, atlasContinuityFactLedgers: true, atlasMentionIndex: true } };
  const evidence = [];
  for (const [index, [factLabel, factValue, promiseState]] of inputs.entries()) {
    const scene = sourceScenes[index];
    const current = deriveAtlasCurrentSceneDossier({ coreState: snapshot(),
      params: { projectId, sceneId: scene.sceneId, sceneTitle: scene.title }, capabilitySnapshot });
    assert.equal(current.ok, true, JSON.stringify(current.error));
    const payload = formPayload(current.value, scene.sceneId, factLabel, factValue, promiseState);
    const expected = expectedEvidence(scene, factLabel);
    assert.deepEqual([payload.factLabel, payload.factValue, payload.promiseState, payload.evidenceAnchor.anchorId],
      [factLabel, factValue, promiseState, expected.anchorId]);
    assert.equal(Object.hasOwn(payload, 'factId'), false);
    apply('atlas.continuityFact.record', payload);
    evidence.push(expected);
  }

  const bound = snapshot(), before = structuredClone(bound);
  const result = deriveAtlasContinuityLedgerSurface({ coreState: bound, params: { projectId, rowLimit: 16 }, capabilitySnapshot });
  const authored = Object.values(state.data.projects[projectId].atlas.continuityFactLedgers.promise);
  const rows = result.value?.rows.map(row => ({ finding: row.findingKind, factIds: row.factIds.slice().sort(),
    evidence: row.evidenceRows.map(({ factId, anchorId, sceneId, quote, startOffset, endOffset, evidenceState, jumpIntent }) => ({
      factId, anchorId, sceneId, quote, startOffset, endOffset, evidenceState,
      quoteHash: jumpIntent.target.quoteHash, sceneTextHash: jumpIntent.target.sceneTextHash,
    })).sort((left, right) => left.sceneId.localeCompare(right.sceneId)) })).sort((left, right) => left.finding.localeCompare(right.finding));
  t.diagnostic(JSON.stringify({ authored, rows, projectionError: result.error ?? null }));
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.value.projectId, projectId);
  assert.deepEqual(authored.map(fact => [fact.id, fact.source, fact.factLabel, fact.factValue, fact.promiseState, fact.evidenceAnchor.anchorId]),
    inputs.map(([label, value, promiseState], index) => [evidence[index].factId, 'author', label, value, promiseState, evidence[index].anchorId]));
  assert.deepEqual(bound, before);
  return { rows, evidence };
}

test('Promise punctuation keeps different authored label and value pairs separate', async t => {
  const { rows, evidence: [left, right] } = await projectPromises(t, [['A:B', 'C:D', 'fulfilled'], ['A', 'B:C:D', 'broken']]);
  assert.deepEqual(rows, [
    { finding: 'PROMISE_BROKEN', factIds: [right.factId], evidence: [right] },
    { finding: 'PROMISE_FULFILLED', factIds: [left.factId], evidence: [left] },
  ]);
});

test('the same authored Promise fulfilled and broken in two scenes is a conflict with both sources', async t => {
  const { rows, evidence } = await projectPromises(t, [['Return', 'Bring the key', 'fulfilled'], ['Return', 'Bring the key', 'broken']]);
  assert.deepEqual(rows, [{ finding: 'PROMISE_CONTRADICTION', factIds: evidence.map(item => item.factId).sort(), evidence }]);
});


test('Continuity requires registered scene coverage only for explicit whole-book reads', async () => {
  const main = readFileSync(join(__dirname, '../../src/main.js'), 'utf8');
  const helpers = ['function isPlainObjectValue', 'function normalizeAtlasContinuityLedgerSurfacePayload',
    'function makePulseClaimFallback', 'function makeAtlasContinuityLedgerSurfaceFallback',
    'async function handleWorkspaceAtlasContinuityLedgerSurfaceQuery'].map(signature => extractFunction(main, signature));
  const readScopes = [];
  const projectedSelections = [];
  const missingPath = 'roman/Imported/held-scene.txt';
  const readCode = 'E_ATLAS_PRODUCT_SCENE_DOCUMENT_READ_FAILED';
  let sceneIsMissing = false;
  function readSnapshot({ requireRegisteredSceneCoverage = false } = {}) {
    readScopes.push(requireRegisteredSceneCoverage);
    if (sceneIsMissing && requireRegisteredSceneCoverage) {
      throw Object.assign(new Error(missingPath), { code: readCode, details: { nodeId: returning } });
    }
    return { projectId, coreState: {} };
  }
  const project = vm.runInNewContext(helpers.join('\n')
    + '\npayload => handleWorkspaceAtlasContinuityLedgerSurfaceQuery(JSON.parse(payload), { state: \'empty\' })', {
    ATLAS_CONTINUITY_LEDGER_SURFACE_QUERY_ID: 'query.atlasContinuityLedgerSurface',
    activeStage10ApplicationBootstrap: null,
    buildAtlasOverviewCoreState: readSnapshot,
    buildProductCoreStateForCurrentProject: readSnapshot,
    loadAtlasContinuityLedgerSurfaceModule() {
      return { deriveAtlasContinuityLedgerSurface({ params }) {
        projectedSelections.push([params.selectedSceneId, params.subjectEntityId]);
        return { ok: true, value: { projectId, state: 'ready' } };
      } };
    },
    logDevError(queryId, error) {
      assert.equal(queryId, 'query.atlasContinuityLedgerSurface');
      assert.equal(error.code, readCode);
    },
  });
  const read = async payload => structuredClone(await project(JSON.stringify({ projectId, ...payload })));
  const closed = await read({ explicitOpen: false });
  assert.equal(closed.atlasContinuityLedgerSurface.unavailableReason, 'ATLAS_CONTINUITY_LEDGER_EXPLICIT_OPEN_REQUIRED');
  assert.deepEqual(readScopes, []);

  const healthy = await read({ explicitOpen: true });
  assert.equal(healthy.atlasContinuityLedgerSurface.state, 'ready');
  sceneIsMissing = true;
  const missing = await read({ explicitOpen: true, selectedSceneId: ' ', subjectEntityId: ' anna' });
  const fallback = missing.atlasContinuityLedgerSurface;
  assert.deepEqual(Object.keys(missing).sort(), ['atlasContinuityLedgerSurface', 'ok']);
  assert.deepEqual([missing.ok, fallback.projectId, fallback.state, fallback.unavailableReason],
    [true, projectId, 'unavailable', readCode]);
  assert.deepEqual([fallback.rows, fallback.listParity.rows, fallback.summary.rowCount], [[], [], 0]);
  assert.equal(Object.hasOwn(fallback, 'wseStateEvidence'), false);
  assert.equal(Object.hasOwn(fallback, 'error'), false);
  assert.ok(!JSON.stringify(missing).includes(returning) && !JSON.stringify(missing).includes(missingPath));

  for (const selection of [{ selectedSceneId: opening }, { subjectEntityId }]) {
    const reply = await read({ explicitOpen: true, ...selection });
    assert.equal(reply.atlasContinuityLedgerSurface.state, 'ready');
  }
  assert.deepEqual(readScopes, [true, true, false, false]);
  assert.deepEqual(projectedSelections, [['', ''], [opening, ''], ['', subjectEntityId]]);
});
