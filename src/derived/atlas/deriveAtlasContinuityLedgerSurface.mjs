import { captureAtlasStoryEventSource, projectAtlasStoryEventCalendarChoices, projectAtlasStoryEvents, validateAtlasStoryEventFragment } from '../../core/atlas-story-events-v1.mjs';
import { buildAuthoredTimeKnowledgeInput, isContinuityId, isCurrentAuthoredContinuityFact, readAtlasAuthoredTimeKnowledgeOwnData, assertAtlasAuthoredTimeKnowledgeCoreState, assertAtlasAuthoredTimeKnowledgeDataCarrier } from '../../core/atlas-authored-time-knowledge-v1.mjs';
import { buildAtlasAuthoredCausalContext, readAtlasAuthoredAssociationRecords } from '../../core/atlas-authored-associations-v1.mjs';
import { assertAtlasAuthoredDecisionCoreState, buildAtlasAuthorDecisionProjection, ATLAS_AUTHORED_DECISION_ERROR } from '../../core/atlas-authored-decision-memory-v1.mjs';
import { assertReaderDisclosureCoreState, projectReaderState, projectReaderDisclosureAuthoring, READER_DISCLOSURE_ERROR } from '../../core/atlas-reader-disclosure-v1.mjs';
import { createDerivedError, deriveView, hashCanonicalValue } from '../deriveView.mjs';
import { deriveAtlasContinuityFactLedgers } from './deriveAtlasContinuityFactLedgers.mjs';
import { deriveAtlasContinuityFindings } from './deriveAtlasContinuityFindings.mjs';
import { deriveAtlasSeriesPackageManifest } from './deriveAtlasSeriesPackageManifest.mjs';
import { requireAtlasSceneOrder } from './atlasSceneOrder.mjs';
import { buildWseStateEvidence } from '../../core/wse-state-evidence-v1.mjs';
import { buildWseThreadsExplanation } from '../../core/wse-threads-explanation-v1.mjs';
import { buildWseRevisionTimeObject } from '../../core/wse-revision-time-object-v1.mjs';
import { buildWseSeriesMultiLayer } from '../../core/wse-series-multi-layer-v1.mjs';
import { buildWseClaims } from '../../core/wse-claims-v1.mjs';
import { assertAuthoredAlternativeCoreState, projectAuthoredAlternatives, AUTHORED_ALTERNATIVE_ERROR } from '../../core/atlas-authored-alternative-v1.mjs';
import { assertRevisionPassCoreState, projectRevisionPass, REVISION_PASS_ERROR } from '../../core/writer-revision-pass-v1.mjs';
import { isGraphemeBoundaryAligned } from '../../core/runtime.mjs';
import { compileAtlasTimeKnowledge } from '../../core/atlas-time-knowledge-v1.mjs';
import { compileAtlasThreadsCausality } from '../../core/atlas-threads-causality-v1.mjs';
import { compileAtlasSurfaceV2, verifyAtlasSurfaceV2 } from '../../core/atlas-surface-v2.mjs';
import { compileAtlasDossierLayoutLinks, createAtlasEvidenceSetIdentity } from '../../core/atlas-dossier-layout-links-v1.mjs';
import { askAtlas, compileAtlasRegister, createAtlasAuthoredRegisterIdentity } from '../../core/atlas-register-ask-v1.mjs';
import { readAuthoredAssociationSnapshot } from './deriveAtlasAuthoredAssociations.mjs';
import {
  ATLAS_CONTINUITY_LEDGER_CORRECTION_ROUTE_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_EVIDENCE_ROW_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_JUMP_INTENT_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_KEYBOARD_CONTRACT_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_LIST_PARITY_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_ROW_SCHEMA_VERSION,
  ATLAS_CONTINUITY_LEDGER_SURFACE_MANIFEST_VERSION,
  ATLAS_CONTINUITY_LEDGER_SURFACE_SCHEMA_VERSION,
  sortAtlasContinuityLedgerEvidenceRows,
  sortAtlasContinuityLedgerRows,
} from './atlasContinuityLedgerSurfaceTypes.mjs';

const VIEW_ID = 'derived.atlas.continuityLedgerSurface.v1';
const PROVIDER_ID = 'query.atlasContinuityLedgerSurface';
const SURFACE_ID = 'surface.atlas.continuityLedger';
const RIGHT_RAIL_SLOT_ID = 'rightRail.context.atlas.continuityLedger';
const CORRECTION_COMMAND_ID = 'atlas.continuityFact.record';

function compileAskEvidence(project, surface, associationRows, authoredTime) {
  const requiredIds = new Set(surface.rows.flatMap(row => row.evidenceIds));
  const evidence = new Map();
  const addRange = (evidenceId, anchor) => {
    if (!requiredIds.has(evidenceId)) return;
    const record = { evidenceId, kind: 'SCENE_RANGE', sourceId: anchor.sceneId,
      sourceRevisionDigest: project.scenes[anchor.sceneId].sceneRevision,
      sceneId: anchor.sceneId, startOffset: anchor.startOffset, endOffset: anchor.endOffset,
      quoteDigest: 'sha256:' + anchor.quoteHash, label: evidenceId };
    const prior = evidence.get(evidenceId);
    if (prior && hashCanonicalValue(prior) !== hashCanonicalValue(record)) {
      throw new Error('E_ATLAS_ASK_EVIDENCE_ID_CONFLICT');
    }
    evidence.set(evidenceId, record);
  };
  for (const source of surface.knowledgeSources) addRange(source.anchor.anchorId, source.anchor);
  for (const row of associationRows) {
    if (row.sourceState === 'current' && row.entityState === 'current' && row.latest.status === 'active') {
      addRange(row.latest.source.anchorId, row.latest.source);
    }
  }
  // WP502 refers to cells. Their evidence IDs retain that identity in WP504.
  const causalIds = new Set(surface.rows.filter(row => row.sheetId === 'THREADS' || row.sheetId === 'CAUSALITY')
    .flatMap(row => row.evidenceIds));
  for (const cellId of causalIds) {
    const fact = authoredTime.factsById.get(cellId);
    if (!fact) throw new Error('E_ATLAS_ASK_CAUSAL_EVIDENCE_MISSING');
    addRange(cellId, fact.evidenceAnchor);
  }
  return [...evidence.values()];
}

export function deriveAtlasSceneKnowledgeAsk({ project, sceneId, subjectEntityId, generation, rowLimit }) {
  const { snapshot, currentSnapshotIdentity, compiled, rows: associationRows } = readAuthoredAssociationSnapshot(project, project.id);
  const authoredTime = buildAuthoredTimeKnowledgeInput(project, project.id, isGraphemeBoundaryAligned);
  const timeKnowledgeProjection = authoredTime.input?.timeKnowledgeProjection
    ?? compileAtlasTimeKnowledge({ snapshot, currentSnapshotIdentity, evidenceAnchors: [], cells: [] });
  const causal = buildAtlasAuthoredCausalContext(project, authoredTime);
  const threadsCausalityProjection = causal?.threadsCausalityProjection
    ?? compileAtlasThreadsCausality({ snapshot, currentSnapshotIdentity, timeKnowledgeProjection, threads: [], causalEdges: [] });
  const input = {
    surfaceInput: { snapshot, currentSnapshotIdentity, generation, associationsProjection: compiled,
      timeKnowledgeProjection, threadsCausalityProjection },
    project, graphemeBoundary: isGraphemeBoundaryAligned,
  };
  const surfaceProjection = verifyAtlasSurfaceV2(compileAtlasSurfaceV2(input), input);
  const concernsSelection = source => source.sceneId === sceneId && source.subjectEntityId === subjectEntityId;
  if (surfaceProjection.unknownKnowledge.some(concernsSelection)) {
    return { state: 'unavailable', reason: 'UNKNOWN_STALE_SOURCE' };
  }
  const { snapshotId, projectRevisionId, sharedRowSetDigest } = surfaceProjection;
  const currentIdentity = { snapshotId, projectRevisionId, sharedRowSetDigest, generation };
  const evidenceRecords = compileAskEvidence(project, surfaceProjection, associationRows, authoredTime);
  const dossierProjection = compileAtlasDossierLayoutLinks({ surfaceProjection, currentIdentity, evidenceRecords,
    evidenceIdentity: createAtlasEvidenceSetIdentity(evidenceRecords, currentIdentity) });
  const authoredEntries = [];
  const registerProjection = compileAtlasRegister({ dossierProjection, currentIdentity, authoredEntries,
    authoredIdentity: createAtlasAuthoredRegisterIdentity(authoredEntries, currentIdentity) });
  const answer = askAtlas({ registerProjection, currentIdentity, query: {
    clauses: [
      { field: 'ENTITY_ID', operator: 'CONTAINS', value: subjectEntityId },
      { field: 'ORIGIN', operator: 'EQ', value: 'COMPUTED' },
      { field: 'SCENE_ID', operator: 'CONTAINS', value: sceneId },
      { field: 'TAG', operator: 'CONTAINS', value: 'TIME_KNOWLEDGE' },
    ],
    orderBy: { field: 'ENTRY_ID', direction: 'ASC' }, limit: rowLimit,
  } });
  const sources = new Map(surfaceProjection.knowledgeSources.filter(concernsSelection).map(source => [source.id, source]));
  const dossiers = new Map(dossierProjection.dossiers.map(dossier => [dossier.dossierId, dossier]));
  if (sources.size !== answer.totalMatched) throw new Error('E_ATLAS_ASK_KNOWLEDGE_DENOMINATOR_MISMATCH');
  const rows = answer.entries.map(entry => {
    const source = sources.get(entry.sourceId);
    const dossier = dossiers.get(entry.computedFromDossierId), evidence = dossier?.evidence[0];
    if (!source || entry.sourceRevisionDigest !== source.sourceDigest
      || entry.evidenceIds.length !== 1 || entry.evidenceIds[0] !== source.anchor.anchorId
      || dossier?.evidence.length !== 1 || evidence.evidenceId !== source.anchor.anchorId
      || evidence.sceneId !== source.sceneId || evidence.sourceRevisionDigest !== source.sceneRevision
      || evidence.startOffset !== source.anchor.startOffset || evidence.endOffset !== source.anchor.endOffset
      || evidence.quoteDigest !== 'sha256:' + source.anchor.quoteHash) {
      throw new Error('E_ATLAS_ASK_KNOWLEDGE_EVIDENCE_MISMATCH');
    }
    return { id: source.id, entryId: entry.entryId, label: source.label, claim: source.claim,
      sceneId, subjectEntityId, factSourceHash: source.factSourceHash, evidenceState: 'current',
      evidence: { ...source.anchor, factId: source.id, evidenceState: 'current' },
      ...(source.time ? { ...source.time, epistemicState: source.epistemicState, modality: source.modality } : {}) };
  });
  return { state: 'ready', projectId: project.id, sceneId, subjectEntityId, generation, rowLimit,
    snapshotId, projectRevisionId, manifestRevision: project.manifestRevision,
    sceneRevision: project.scenes[sceneId].sceneRevision, sceneTextHash: hashCanonicalValue(project.scenes[sceneId].text),
    queryDigest: answer.queryDigest, resultDigest: answer.resultDigest,
    totalMatched: answer.totalMatched, returned: answer.returned, truncated: answer.truncated, rows };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function uniqueSorted(values) {
  return [...new Set((Array.isArray(values) ? values : []).map(normalizeString).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'variant' }));
}

function getProject(coreState, projectId) {
  const projects = isPlainObject(coreState?.data?.projects) ? coreState.data.projects : {};
  return isPlainObject(projects[projectId]) ? projects[projectId] : null;
}

function buildSceneOrdinalIndex(project) {
  return new Map(requireAtlasSceneOrder(project, VIEW_ID)
    .map((scene) => [scene.sceneId, scene.sceneOrdinal]));
}

function sceneOrdinal(sceneOrdinalById, sceneId) {
  const ordinal = sceneOrdinalById.get(sceneId);
  return Number.isSafeInteger(ordinal) ? ordinal : 0;
}

function sceneIdsInNarrativeOrder(sceneOrdinalById, values) {
  return uniqueSorted(values).sort((left, right) => {
    const ordinal = sceneOrdinal(sceneOrdinalById, left) - sceneOrdinal(sceneOrdinalById, right);
    if (ordinal !== 0) return ordinal;
    return left.localeCompare(right, 'en', { sensitivity: 'variant' });
  });
}

function isCapabilityEnabled(snapshot) {
  if (!isPlainObject(snapshot)) return true;
  if (snapshot['atlas.continuityLedgerSurface'] === false) return false;
  const capabilities = isPlainObject(snapshot.capabilities) ? snapshot.capabilities : {};
  if (capabilities['atlas.continuityLedgerSurface'] === false) return false;
  if (capabilities.atlasContinuityLedgerSurface === false) return false;
  if (isPlainObject(capabilities.atlas) && capabilities.atlas.continuityLedgerSurface === false) return false;
  return true;
}

function buildSurfaceManifest() {
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_SURFACE_MANIFEST_VERSION,
    surfaceId: SURFACE_ID,
    providerId: PROVIDER_ID,
    host: 'rightRail',
    slotId: RIGHT_RAIL_SLOT_ID,
    contributionKind: 'readOnlyProjectionWithCommandRouteDisclosure',
    commandAuthority: 'CommandKernel',
    commandIds: [CORRECTION_COMMAND_ID],
    productMutation: false,
    manuscriptMutation: false,
    storageAuthority: false,
    heavySurface: true,
    explicitOpenRequired: true,
    fallback: {
      empty: 'ATLAS_CONTINUITY_LEDGER_EMPTY',
      degraded: 'ATLAS_CONTINUITY_LEDGER_DEGRADED',
      unavailable: 'ATLAS_CONTINUITY_LEDGER_UNAVAILABLE',
    },
  };
}

function buildAuthority() {
  return {
    sourceOfTruth: [
      'derived.atlas.continuityFindings.v1',
      'derived.atlas.continuityFactLedgers.v1',
    ],
    readModelOnly: true,
    commandAuthority: 'CommandKernel',
    commandIds: [CORRECTION_COMMAND_ID],
    correctionRouteOnly: true,
    projectTruthMutation: false,
    manuscriptMutation: false,
    storageMutation: false,
    networkMutation: false,
    rendererMutation: false,
    automaticCorrection: false,
    automaticApply: false,
    crossSceneApply: false,
    hiddenMutation: false,
    jumpToEvidenceIntentOnly: true,
  };
}

function severityRank(severity) {
  if (severity === 'error') return '0-error';
  if (severity === 'warning') return '1-warning';
  return '2-info';
}

function buildCorrectionRoute(row, factIds) {
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_CORRECTION_ROUTE_SCHEMA_VERSION,
    routeId: `atlas-continuity-correction-route:${hashCanonicalValue({ rowId: row.id, factIds })}`,
    rowId: row.id,
    label: 'Review continuity fact',
    commandId: CORRECTION_COMMAND_ID,
    commandAuthority: 'CommandKernel',
    intentOnly: true,
    automaticCorrection: false,
    automaticApply: false,
    manuscriptMutation: false,
    crossSceneApply: false,
    requiresEvidenceAnchor: true,
    factIds,
  };
}

function buildEvidenceRow({ rowId, fact, sceneOrdinalById }) {
  const anchor = isPlainObject(fact?.evidenceAnchor) ? fact.evidenceAnchor : {};
  const startOffset = Number.isSafeInteger(Number(anchor.startOffset)) ? Number(anchor.startOffset) : 0;
  const endOffset = Number.isSafeInteger(Number(anchor.endOffset)) ? Number(anchor.endOffset) : startOffset;
  const sceneId = normalizeString(anchor.sceneId || fact.sceneId);
  const quote = typeof anchor.quote === 'string' ? anchor.quote : '';
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_EVIDENCE_ROW_SCHEMA_VERSION,
    rowId,
    factId: normalizeString(fact.id),
    ledgerKind: normalizeString(fact.ledgerKind),
    anchorId: normalizeString(anchor.anchorId),
    sceneId,
    sceneOrdinal: sceneOrdinal(sceneOrdinalById, sceneId),
    subjectEntityId: normalizeString(fact.subjectEntityId),
    quote,
    startOffset,
    endOffset,
    evidenceState: normalizeString(fact.evidenceState) || 'unknown',
    jumpIntent: {
      schemaVersion: ATLAS_CONTINUITY_LEDGER_JUMP_INTENT_SCHEMA_VERSION,
      intentId: `atlas-continuity-jump:${hashCanonicalValue({ rowId, anchorId: anchor.anchorId, sceneId, startOffset, endOffset })}`,
      intentKind: 'jumpToEvidence',
      commandId: 'none',
      productMutation: false,
      manuscriptMutation: false,
      selectionOnly: true,
      currentSceneOnly: true,
      target: {
        sceneId,
        anchorId: normalizeString(anchor.anchorId),
        startOffset,
        endOffset,
        quoteHash: normalizeString(anchor.quoteHash),
        sceneTextHash: normalizeString(anchor.sceneTextHash),
      },
    },
  };
}

function makeRow({ source, rowKind, sceneOrdinalById, factsById }) {
  const factIds = uniqueSorted(rowKind === 'finding' ? source.factIds : [source.factId]);
  const evidenceRows = sortAtlasContinuityLedgerEvidenceRows(
    factIds
      .map((factId) => factsById.get(factId))
      .filter(isPlainObject)
      .map((fact) => buildEvidenceRow({ rowId: source.id, fact, sceneOrdinalById })),
  );
  const row = {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_ROW_SCHEMA_VERSION,
    id: normalizeString(source.id),
    rowKind,
    findingKind: rowKind === 'finding' ? normalizeString(source.findingKind) : '',
    outcomeKind: rowKind === 'outcome' ? normalizeString(source.outcomeKind) : '',
    severity: rowKind === 'finding' ? normalizeString(source.severity) || 'info' : 'info',
    severityRank: rowKind === 'finding' ? normalizeString(source.severityRank) || severityRank(source.severity) : '2-info',
    status: normalizeString(source.status),
    summary: normalizeString(source.summary),
    factIds,
    sceneIds: sceneIdsInNarrativeOrder(
      sceneOrdinalById,
      source.sceneIds || evidenceRows.map((rowItem) => rowItem.sceneId),
    ),
    firstSceneOrdinal: Math.min(...(Array.isArray(source.sceneOrdinals) && source.sceneOrdinals.length
      ? source.sceneOrdinals
      : evidenceRows.map((rowItem) => rowItem.sceneOrdinal)), 999999),
    subjectEntityIds: uniqueSorted(source.subjectEntityIds || evidenceRows.map((rowItem) => rowItem.subjectEntityId)),
    evidenceRows,
    evidenceAnchorCount: evidenceRows.length,
    correctionRoutes: [],
  };
  row.correctionRoutes = [buildCorrectionRoute(row, factIds)];
  return row;
}

function buildKeyboardContract() {
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_KEYBOARD_CONTRACT_SCHEMA_VERSION,
    rowFocusModel: 'native-list-buttons',
    evidenceFocusModel: 'native-evidence-buttons',
    correctionFocusModel: 'native-intent-buttons',
    supportedKeys: ['Tab', 'Enter', ' '],
    noPointerOnlyState: true,
    equivalentListParity: true,
  };
}

function buildListParity(rows, omittedRowCount = 0) {
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_LIST_PARITY_SCHEMA_VERSION,
    rows: rows.map((row) => ({
      rowId: row.id,
      rowKind: row.rowKind,
      label: row.findingKind || row.outcomeKind || row.id,
      severity: row.severity,
      summary: row.summary,
      evidenceAnchorCount: row.evidenceAnchorCount,
      correctionRouteCount: row.correctionRoutes.length,
    })),
    equivalentToFindingRows: true,
    omittedRowCount: Math.max(0, omittedRowCount),
  };
}

function buildEvidence({ surfaceHash, sourceHash }) {
  return {
    schemaVersion: 'derived.atlas.continuityLedgerSurface.evidence.v1',
    designAdvisory: {
      applied: true,
      source: 'design-receipts',
      runtimeMetadataIncluded: false,
      readinessToken: false,
      externalReportAvailable: false,
    },
    guarantees: {
      localOnly: true,
      evidenceFirst: true,
      jumpIntentOnly: true,
      correctionRouteOnly: true,
      commandAuthority: 'CommandKernel',
      commandId: CORRECTION_COMMAND_ID,
      automaticCorrection: false,
      automaticApply: false,
      manuscriptMutation: false,
      crossSceneApply: false,
      sourceRevisionBound: true,
      noNewDependency: true,
    },
    surfaceHash,
    sourceHash,
  };
}

function summarizeWseModule(moduleId, projection, identity, inputCount) {
  const views = isPlainObject(projection?.views) ? Object.values(projection.views) : [];
  const visibleCount = views.reduce((sum, view) => sum + (Number.isSafeInteger(view?.visibleCount) ? Math.max(0, view.visibleCount) : 0), 0);
  const maxViewVisibleCount = views.reduce((maximum, view) => Math.max(maximum, Number.isSafeInteger(view?.visibleCount) ? Math.max(0, view.visibleCount) : 0), 0);
  const omittedCount = views.reduce((sum, view) => sum + (Number.isSafeInteger(view?.omittedCount) ? Math.max(0, view.omittedCount) : 0), 0);
  const state = ['ready', 'degraded', 'empty', 'emptyOrUnknown', 'unavailable'].includes(projection?.state)
    ? projection.state
    : 'unavailable';
  return {
    moduleId,
    projectId: identity.projectId,
    sourceRevision: identity.sourceRevision,
    generation: identity.generation,
    projectionDigest: normalizeString(projection?.projectionDigest),
    state,
    inputCount: Number.isSafeInteger(inputCount) ? Math.max(0, inputCount) : 0,
    maxViewVisibleCount,
    visibleCount,
    omittedCount,
  };
}

function buildClaimsProjection({ identity, wseStateEvidence, wseThreadsExplanation, wseRevisionTimeObject, wseSeriesMultiLayer }) {
  return buildWseClaims({
    currentIdentity: identity,
    expectedIdentity: identity,
    modules: [
      summarizeWseModule('stateEvidence', wseStateEvidence, identity, wseStateEvidence.denominator.inputFacts),
      summarizeWseModule('threadsExplanation', wseThreadsExplanation, identity, wseThreadsExplanation.denominator.inputFacts),
      summarizeWseModule('revisionTimeObject', wseRevisionTimeObject, identity, wseRevisionTimeObject.denominator.currentFacts),
      summarizeWseModule('seriesMultiLayer', wseSeriesMultiLayer, identity, wseSeriesMultiLayer.denominator.evidenceRecords),
    ],
    rowLimit: 4,
  });
}

function emptyState(projectId, reason = '') {
  const wseStateEvidence = buildWseStateEvidence({
    projectId: projectId || 'unavailable-project',
    facts: [],
    continuityRows: [],
  });
  const wseThreadsExplanation = buildWseThreadsExplanation({
    projectId: projectId || 'unavailable-project',
    sourceRevision: reason || 'empty',
    currentSourceRevision: reason || 'empty',
    generation: 0,
    currentGeneration: 0,
    facts: [],
    causalContext: null,
    rowLimit: 32,
  });
  const wseRevisionTimeObject = buildWseRevisionTimeObject({
    projectId: projectId || 'unavailable-project',
    sourceRevision: reason || 'empty',
    currentSourceRevision: reason || 'empty',
    generation: 0,
    currentGeneration: 0,
    currentFacts: [],
    previousSnapshot: null,
    retconProposal: null,
    timeKnowledgeInput: null,
    objectCustodyEvents: null,
    rowLimit: 32,
  });
  const wseSeriesMultiLayer = buildWseSeriesMultiLayer({
    currentIdentity: { projectId: projectId || 'unavailable-project', entityId: `series:${projectId || 'unavailable-project'}`, sourceRevision: reason || 'empty', generation: 0 },
    expectedIdentity: { projectId: projectId || 'unavailable-project', entityId: `series:${projectId || 'unavailable-project'}`, sourceRevision: reason || 'empty', generation: 0 },
    seriesManifest: { projectId: projectId || 'unavailable-project', seriesId: `series:${projectId || 'unavailable-project'}`, bookRefs: [] },
    identityLinks: {},
    layers: [],
    rowLimit: 32,
  });
  const wseClaims = buildClaimsProjection({
    identity: { projectId: projectId || 'unavailable-project', sourceRevision: reason || 'empty', generation: 0 },
    wseStateEvidence,
    wseThreadsExplanation,
    wseRevisionTimeObject,
    wseSeriesMultiLayer,
  });
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_SURFACE_SCHEMA_VERSION,
    state: reason ? 'unavailable' : 'empty',
    unavailableReason: reason,
    surfaceManifest: buildSurfaceManifest(),
    authority: buildAuthority(),
    projectId,
    summary: {
      findingCount: 0,
      outcomeCount: 0,
      rowCount: 0,
      visibleRowCount: 0,
      omittedRowCount: 0,
      evidenceAnchorCount: 0,
      correctionRouteCount: 0,
      degradedRowCount: 0,
      surfaceHash: '',
      sourceHash: '',
      invalidationKey: '',
    },
    rows: [],
    wseStateEvidence,
    wseThreadsExplanation,
    wseRevisionTimeObject,
    wseSeriesMultiLayer,
    wseClaims,
    listParity: buildListParity([], 0),
    keyboardContract: buildKeyboardContract(),
    evidence: buildEvidence({ surfaceHash: '', sourceHash: '' }),
  };
}

function buildSelectedKnowledge(project, projectId, selection, rowLimit, meta, authoredTime) {
  const book = selection.knowledgeScope === 'BOOK';
  const scoped = Object.hasOwn(selection, 'knowledgeFragment');
  const sceneId = isContinuityId(selection.selectedSceneId) ? selection.selectedSceneId : '';
  const subjectEntityId = isContinuityId(selection.subjectEntityId) ? selection.subjectEntityId : '';
  const result = { projectId, sceneId, subjectEntityId, sourceRevision: meta.invalidationKey, generation: 0,
    state: 'unknown', reason: 'UNKNOWN_SELECTION', temporalState: 'UNKNOWN', totalCount: null, visibleCount: 0,
    omittedCount: 0, unknownCount: 0, rows: [], ...(scoped ? { scope: 'FRAGMENT', fragment: null } : book ? { scope: 'BOOK' } : {}) };
  const scene = Object.hasOwn(project.scenes || {}, sceneId) ? project.scenes[sceneId] : null;
  const subject = Object.hasOwn(project.atlas?.entities || {}, subjectEntityId) ? project.atlas.entities[subjectEntityId] : null;
  if (project.id !== projectId || !sceneId || !subjectEntityId || !isPlainObject(scene) || scene.id !== sceneId
    || !isPlainObject(subject) || subject.id !== subjectEntityId || subject.entityKind !== 'character') return result;
  if (scoped) {
    const fragment = selection.knowledgeFragment;
    if (book) return result;
    try {
      validateAtlasStoryEventFragment(fragment);
      if (fragment.sceneId !== sceneId) return result;
      captureAtlasStoryEventSource(project, fragment, isGraphemeBoundaryAligned);
    } catch { return result; }
    result.fragment = fragment;
  }
  const raw = project.atlas?.continuityFactLedgers?.knowledge;
  result.reason = 'UNKNOWN_NOT_RECORDED';
  if (typeof scene.text !== 'string' || (!scoped && !isPlainObject(raw))) return result;
  const sceneOrder = book ? buildSceneOrdinalIndex(project) : null;
  const accepted = [];
  for (const [id, fact] of Object.entries(raw || {})) {
    if (!isPlainObject(fact)) { if (!scoped) result.unknownCount += 1; continue; }
    if (fact.subjectEntityId !== subjectEntityId || (!book && fact.sceneId !== sceneId)) continue;
    const anchor = fact.evidenceAnchor;
    if (scoped && (!Number.isSafeInteger(anchor?.startOffset) || !Number.isSafeInteger(anchor?.endOffset)
      || anchor.startOffset < result.fragment.startOffset || anchor.endOffset > result.fragment.endOffset
      || anchor.startOffset >= anchor.endOffset)) continue;
    const valid = isCurrentAuthoredContinuityFact(project, projectId, id, fact, 'knowledge', isGraphemeBoundaryAligned);
    const factScene = project.scenes?.[fact.sceneId];
    if (!valid || (book && (!sceneOrder.has(fact.sceneId) || typeof factScene?.sceneRevision !== 'string'))) {
      result.unknownCount += 1;
      continue;
    }
    const cell = authoredTime.cellsById.get(id);
    accepted.push({ id, subjectEntityId, claim: fact.factValue, label: fact.factLabel, evidenceState: 'current',
      ...(cell ? { epistemicState: cell.epistemicState, modality: cell.modality, ...cell.tripleTime } : {}),
      ...(book ? { sceneTitle: factScene.title } : {}),
      ...(book || scoped ? { sceneRevision: factScene.sceneRevision,
        manifestRevision: project.manifestRevision, factSourceHash: fact.sourceHash } : {}),
      evidence: { ...anchor, factId: id, evidenceState: 'current' } });
  }
  accepted.sort((a, b) => (book ? sceneOrder.get(a.evidence.sceneId) - sceneOrder.get(b.evidence.sceneId) : 0)
    || (book || scoped ? a.evidence.startOffset - b.evidence.startOffset : 0)
    || a.id.localeCompare(b.id, 'en', { sensitivity: 'variant' }));
  const timed = accepted.filter(row => authoredTime.cellsById.has(row.id)).length;
  result.temporalState = timed ? timed === accepted.length && !result.unknownCount ? 'READY' : 'PARTIAL' : 'UNKNOWN';
  result.temporalUnknownCount = accepted.length - timed + result.unknownCount;
  result.totalCount = accepted.length;
  result.rows = accepted.slice(0, rowLimit);
  result.visibleCount = result.rows.length;
  result.omittedCount = accepted.length - result.visibleCount;
  result.state = accepted.length ? result.unknownCount ? 'partial' : 'ready' : 'unknown';
  result.reason = result.unknownCount ? 'UNKNOWN_INVALID_OR_STALE_EVIDENCE' : accepted.length ? '' : 'UNKNOWN_NOT_RECORDED';
  return result;
}

export function deriveAtlasBookKnowledgeSubset({ coreState, params }) {
  return deriveView({ viewId: VIEW_ID, coreState, params, capabilitySnapshot: {},
    derive: ({ coreState, params, meta }) => {
      const { projectId, rowLimit, registeredSceneCount } = params;
      const project = getProject(coreState, projectId);
      const verified = project.sceneOrder.length;
      const selectedKnowledge = buildSelectedKnowledge(project, projectId, params, rowLimit, meta, { cellsById: new Map() });
      selectedKnowledge.sceneCoverage = { registered: registeredSceneCount, verified, unavailable: registeredSceneCount - verified };
      if (selectedKnowledge.state !== 'unknown' || selectedKnowledge.reason !== 'UNKNOWN_SELECTION') {
        selectedKnowledge.state = selectedKnowledge.totalCount > 0 ? 'partial' : 'unknown';
        selectedKnowledge.reason = 'PARTIAL_SCENE_SOURCE_UNAVAILABLE';
      }
      return { projectId, state: 'degraded', summary: { invalidationKey: meta.invalidationKey }, selectedKnowledge };
    } });
}

function buildSelectedPromises(project, projectId, selection, rowLimit, meta) {
  const sceneId = isContinuityId(selection.selectedSceneId) ? selection.selectedSceneId : '';
  const subjectEntityId = selection.subjectEntityId ?? '';
  const scoped = Object.hasOwn(selection, 'promiseFragment');
  const result = {
    projectId, sceneId, subjectEntityId: isContinuityId(subjectEntityId) ? subjectEntityId : '',
    sourceRevision: meta.invalidationKey, generation: 0,
    state: 'unknown', reason: 'UNKNOWN_SELECTION', totalCount: null, visibleCount: 0,
    omittedCount: 0, unknownCount: 0, rows: [],
    ...(scoped ? { fragment: null } : {}),
  };
  if (selection.malformedPromiseSubject === true || project.id !== projectId
    || !sceneId || !Object.hasOwn(project.scenes || {}, sceneId)
    || project.scenes[sceneId]?.id !== sceneId || typeof project.scenes[sceneId].text !== 'string'
    || (subjectEntityId !== '' && (!isContinuityId(subjectEntityId)
      || !Object.hasOwn(project.atlas?.entities || {}, subjectEntityId)
      || project.atlas.entities[subjectEntityId]?.id !== subjectEntityId))) return result;

  if (scoped) {
    const fragment = selection.promiseFragment;
    try {
      validateAtlasStoryEventFragment(fragment);
      if (fragment.sceneId !== sceneId) return result;
      captureAtlasStoryEventSource(project, fragment, isGraphemeBoundaryAligned);
    } catch { return result; }
    result.fragment = fragment;
  }

  const ledger = project.atlas?.continuityFactLedgers?.promise;
  result.reason = 'UNKNOWN_NOT_RECORDED';
  if (!isPlainObject(ledger)) return result;

  const rows = [];
  for (const [factId, fact] of Object.entries(ledger)) {
    if (fact?.sceneId !== sceneId || (subjectEntityId && fact.subjectEntityId !== subjectEntityId)) continue;
    const anchor = fact.evidenceAnchor;
    if (scoped && (!Number.isSafeInteger(anchor?.startOffset) || !Number.isSafeInteger(anchor?.endOffset)
      || anchor.startOffset < result.fragment.startOffset || anchor.endOffset > result.fragment.endOffset
      || anchor.startOffset >= anchor.endOffset)) continue;
    if (!Object.hasOwn(fact, 'source') || !isContinuityId(fact.subjectEntityId)
      || !['open', 'fulfilled', 'broken'].includes(fact.promiseState)
      || !isCurrentAuthoredContinuityFact(project, projectId, factId, fact, 'promise', isGraphemeBoundaryAligned)) {
      result.unknownCount += 1;
      continue;
    }
    const { anchorId, quote, startOffset, endOffset, quoteHash, sceneTextHash } = anchor;
    rows.push({
      factId, sceneId, subjectEntityId: fact.subjectEntityId,
      factLabel: fact.factLabel, factValue: fact.factValue, promiseState: fact.promiseState,
      evidence: { anchorId, sceneId, quote, startOffset, endOffset, quoteHash, sceneTextHash, evidenceState: 'current' },
    });
  }
  rows.sort((a, b) => a.factId.localeCompare(b.factId, 'en', { sensitivity: 'variant' }));
  result.totalCount = rows.length;
  result.rows = rows.slice(0, rowLimit);
  result.visibleCount = result.rows.length;
  result.omittedCount = rows.length - result.visibleCount;
  result.state = rows.length ? result.unknownCount ? 'partial' : 'ready' : 'unknown';
  result.reason = result.unknownCount ? 'UNKNOWN_PROMISE_STATE_OR_EVIDENCE' : rows.length ? '' : 'UNKNOWN_NOT_RECORDED';
  return result;
}

function buildSelectedStoryClock(project, projectId, params, meta) {
  const fragment = params.timeFragment;
  const selected = {
    scope: 'FRAGMENT', projectId, sceneId: params.selectedSceneId, sourceRevision: meta.invalidationKey, generation: 0,
    projectRevisionId: project.projectRevisionId, state: 'unavailable', reason: 'UNKNOWN_SELECTION',
    fragment: null, rows: [], totalCount: null, visibleCount: 0, omittedCount: 0, unknownCount: null,
  };
  const surface = { projectId, state: 'unavailable', summary: { invalidationKey: meta.invalidationKey }, selectedStoryClock: selected };
  try {
    validateAtlasStoryEventFragment(fragment);
    if (fragment.sceneId !== params.selectedSceneId || project.revisionScope !== 'WHOLE_PROJECT') return surface;
    captureAtlasStoryEventSource(project, fragment, isGraphemeBoundaryAligned);
  } catch { return surface; }

  const authoredTime = buildAuthoredTimeKnowledgeInput(project, projectId, isGraphemeBoundaryAligned);
  if (!authoredTime.input && !['UNKNOWN_NOT_RECORDED', 'UNKNOWN_STALE_OR_INVALID_AUTHOR_TIME'].includes(authoredTime.reason)) {
    selected.reason = authoredTime.reason;
    return surface;
  }
  const rows = [];
  for (const cell of authoredTime.cellsById.values()) {
    const fact = authoredTime.factsById.get(cell.propositionId);
    const anchor = fact.evidenceAnchor;
    if (anchor.sceneId !== fragment.sceneId || anchor.startOffset < fragment.startOffset
      || anchor.endOffset > fragment.endOffset || cell.scope.sceneRevision !== fragment.sceneRevision
      || cell.tripleTime.storyTime.ordinal === null) continue;
    rows.push({ id: fact.id, label: fact.factLabel, claim: fact.factValue,
      subjectName: project.atlas.entities[fact.subjectEntityId].name, sceneName: project.scenes[fact.sceneId].title,
      factSourceHash: fact.sourceHash, sceneRevision: cell.scope.sceneRevision,
      epistemicState: cell.epistemicState, modality: cell.modality, ...cell.tripleTime,
      evidence: { ...anchor, factId: fact.id, evidenceState: 'current' } });
  }
  rows.sort((a, b) => a.storyTime.ordinal - b.storyTime.ordinal || a.id.localeCompare(b.id));
  const visible = rows.slice(0, params.rowLimit);
  Object.assign(selected, { fragment, rows: visible, totalCount: rows.length, visibleCount: visible.length,
    omittedCount: rows.length - visible.length, unknownCount: 0, state: visible.length ? 'ready' : 'unknown',
    reason: visible.length ? '' : 'UNKNOWN_NOT_RECORDED' });
  surface.state = rows.length ? 'ready' : 'empty';
  return surface;
}

function buildSelectedCausality(project, projectId, params, meta) {
  const fragment = params.causalFragment;
  const selected = {
    scope: 'FRAGMENT', projectId, sceneId: params.selectedSceneId, sourceRevision: meta.invalidationKey, generation: 0,
    projectRevisionId: project.projectRevisionId, state: 'unavailable', reason: 'UNKNOWN_SELECTION', fragment: null,
    rows: [], totalCount: null, visibleCount: 0, omittedCount: 0,
  };
  const surface = { projectId, state: 'unavailable', summary: { invalidationKey: meta.invalidationKey }, selectedCausality: selected };
  try {
    validateAtlasStoryEventFragment(fragment);
    if (fragment.sceneId !== params.selectedSceneId || project.revisionScope !== 'WHOLE_PROJECT') return surface;
    captureAtlasStoryEventSource(project, fragment, isGraphemeBoundaryAligned);
  } catch { return surface; }

  const empty = () => {
    Object.assign(selected, { fragment, state: 'unknown', reason: 'UNKNOWN_NOT_RECORDED', totalCount: 0 });
    surface.state = 'empty';
    return surface;
  };
  if (!project.atlas?.authoredAssociations) return empty();
  try {
    const records = readAtlasAuthoredAssociationRecords(project.atlas, projectId);
    const authoredTime = buildAuthoredTimeKnowledgeInput(project, projectId, isGraphemeBoundaryAligned);
    // Validate the entire current graph before considering containment. A scoped subset cannot clear a global rejection.
    const whole = buildAtlasAuthoredCausalContext(project, authoredTime, records);
    if (!whole) return empty();
    const contains = basis => basis.sceneId === fragment.sceneId && basis.sceneRevision === fragment.sceneRevision
      && basis.sceneTextHash === fragment.sceneTextHash
      && fragment.startOffset <= basis.startOffset && basis.endOffset <= fragment.endOffset;
    const matches = new Map(), scopedRecords = {};
    for (const edge of whole.threadsCausalityProjection.causalEdges) {
      const { source, target } = records[edge.edgeId].revisions.at(-1).causal;
      if (edge.sourcePropositionId !== source.propositionId || edge.targetPropositionId !== target.propositionId) return surface;
      const selectedEvidenceSide = contains(source) ? 'SOURCE' : contains(target) ? 'TARGET' : null;
      if (!selectedEvidenceSide) continue;
      const basis = selectedEvidenceSide === 'SOURCE' ? source : target;
      const fact = authoredTime.factsById.get(basis.propositionId);
      matches.set(edge.edgeId, {
        edgeId: edge.edgeId, edgeDigest: edge.edgeDigest, sourcePropositionId: source.propositionId,
        targetPropositionId: target.propositionId, selectedEvidenceSide,
        locateEvidence: { ...basis, projectId, factId: fact.id, quote: fact.evidenceAnchor.quote, evidenceState: 'current' },
      });
      scopedRecords[edge.edgeId] = records[edge.edgeId];
    }
    if (!matches.size) return empty();
    const causalContext = buildAtlasAuthoredCausalContext(project, authoredTime, scopedRecords);
    const edges = causalContext.threadsCausalityProjection.causalEdges;
    if (edges.length !== matches.size || edges.some(edge => matches.get(edge.edgeId)?.edgeDigest !== edge.edgeDigest)) return surface;
    const wse = buildWseThreadsExplanation({ projectId, sourceRevision: meta.invalidationKey, currentSourceRevision: meta.invalidationKey,
      generation: 0, currentGeneration: 0, facts: [], causalContext, rowLimit: params.rowLimit });
    const { dependencyDag, whyWhyNot } = wse.views;
    const rows = dependencyDag.rows.map(row => matches.get(row.id));
    if (rows.some(row => !row) || whyWhyNot.rows.length !== rows.length
      || whyWhyNot.rows.some((row, i) => row.id !== 'why:' + rows[i].edgeId)) return surface;
    Object.assign(selected, {
      state: 'ready', reason: '', fragment, rows, totalCount: dependencyDag.totalCount, visibleCount: rows.length,
      omittedCount: dependencyDag.omittedCount, views: { dependencyDag, whyWhyNot },
      snapshotId: whole.snapshot.snapshotId, manifestRevision: whole.snapshot.manifestRevision,
      graphDigest: whole.threadsCausalityProjection.projectionDigest, wseProjectionDigest: wse.projectionDigest,
    });
    surface.state = 'ready';
  } catch (error) {
    if (!error?.code?.startsWith('E_ATLAS_') && !error?.code?.startsWith('E_WSE_')) throw error;
    selected.reason = 'UNKNOWN_CAUSAL_PROJECTION';
  }
  return surface;
}

function buildState({ coreState, project, projectId, findingsResult, factLedgersResult, seriesPackageResult, rowLimit, selection, previousSnapshot = null, meta }) {
  const authoredTime = buildAuthoredTimeKnowledgeInput(project, projectId, isGraphemeBoundaryAligned);
  let causalContext = null;
  if (selection.suppressAuthoredCausality !== true && project.atlas?.authoredAssociations) {
    try {
      causalContext = buildAtlasAuthoredCausalContext(project, authoredTime, undefined, normalizeString(selection.selectedSceneId));
    } catch (error) {
      if (!error?.code?.startsWith('E_ATLAS_')) throw error;
    }
  }
  const selectedKnowledge = buildSelectedKnowledge(project, projectId, selection, rowLimit, meta, authoredTime);
  const selectedPromises = buildSelectedPromises(project, projectId, selection, rowLimit, meta);
  const sceneOrdinalById = buildSceneOrdinalIndex(project);
  const factsById = new Map((Array.isArray(factLedgersResult.value?.facts) ? factLedgersResult.value.facts : [])
    .map((fact) => [normalizeString(fact.id), fact]));
  const findingRows = (Array.isArray(findingsResult.value?.findings) ? findingsResult.value.findings : [])
    .map((item) => makeRow({ source: item, rowKind: 'finding', sceneOrdinalById, factsById }));
  const outcomeRows = (Array.isArray(findingsResult.value?.outcomes) ? findingsResult.value.outcomes : [])
    .map((item) => makeRow({ source: item, rowKind: 'outcome', sceneOrdinalById, factsById }));
  const allRows = sortAtlasContinuityLedgerRows([...findingRows, ...outcomeRows]);
  const allFacts = Array.isArray(factLedgersResult.value?.facts) ? factLedgersResult.value.facts : [];
  const wseStateEvidence = buildWseStateEvidence({
    projectId,
    facts: allFacts,
    continuityRows: allRows,
    rowLimit: Math.min(128, Math.max(rowLimit, 32)),
  });
  const visibleRows = allRows.slice(0, rowLimit);
  const omittedRowCount = Math.max(0, allRows.length - visibleRows.length);
  const evidenceAnchorCount = visibleRows.reduce((sum, row) => sum + row.evidenceAnchorCount, 0);
  const correctionRouteCount = visibleRows.reduce((sum, row) => sum + row.correctionRoutes.length, 0);
  const sourceHash = hashCanonicalValue({
    findingsHash: normalizeString(findingsResult.value?.summary?.findingsHash),
    findingsOutputHash: normalizeString(findingsResult.meta?.outputHash),
    ledgerHash: normalizeString(factLedgersResult.value?.summary?.ledgerHash),
    ledgerOutputHash: normalizeString(factLedgersResult.meta?.outputHash),
    coreStateHash: normalizeString(meta.coreStateHash),
  });
  const wseThreadsExplanation = buildWseThreadsExplanation({
    projectId,
    sourceRevision: meta.invalidationKey,
    currentSourceRevision: meta.invalidationKey,
    generation: 0,
    currentGeneration: 0,
    // The threads contract accepts only open, fulfilled and broken promises.
    // BOOK and selected-scene evidence still read the complete ledger.
    facts: allFacts.filter(fact => fact.ledgerKind !== 'promise' || fact.promiseState !== 'unknown'),
    causalContext,
    rowLimit: Math.min(128, Math.max(rowLimit, 32)),
  });
  const wseRevisionTimeObject = buildWseRevisionTimeObject({
    projectId,
    sourceRevision: meta.invalidationKey,
    currentSourceRevision: meta.invalidationKey,
    generation: 0,
    currentGeneration: 0,
    currentFacts: allFacts,
    previousSnapshot,
    retconProposal: null,
    timeKnowledgeInput: authoredTime.input,
    objectCustodyEvents: null,
    rowLimit: Math.min(128, Math.max(rowLimit, 32)),
  });
  const authoredTimeKnowledge = {
    schemaVersion: 'derived.atlas.authoredTimeKnowledge.v1', projectId,
    sceneId: normalizeString(selection.selectedSceneId), subjectEntityId: normalizeString(selection.subjectEntityId),
    sourceRevision: meta.invalidationKey, generation: 0, wseProjectionDigest: wseRevisionTimeObject.projectionDigest,
    state: authoredTime.state, reason: authoredTime.reason, totalCount: authoredTime.totalCount, unknownCount: authoredTime.unknownCount,
    rows: wseRevisionTimeObject.views.storyClock.rows.map(row => {
      const fact = authoredTime.factsById.get(row.id);
      return { id: row.id, factId: fact.id, label: fact.factLabel, claim: fact.factValue,
        subjectName: project.atlas.entities[fact.subjectEntityId].name, sceneName: project.scenes[fact.sceneId].title,
        evidence: { ...fact.evidenceAnchor, factId: fact.id, evidenceState: 'current' } };
    }),
  };
  const seriesId = normalizeString(seriesPackageResult.value?.seriesId) || `series:${projectId}`;
  const wseSeriesMultiLayer = buildWseSeriesMultiLayer({
    currentIdentity: { projectId, entityId: seriesId, sourceRevision: meta.invalidationKey, generation: 0 },
    expectedIdentity: { projectId, entityId: seriesId, sourceRevision: meta.invalidationKey, generation: 0 },
    seriesManifest: seriesPackageResult.value,
    identityLinks: isPlainObject(project.atlas?.seriesIdentityLinks) ? project.atlas.seriesIdentityLinks : {},
    layers: [
      { layerId: 'atlas-facts', label: 'Continuity facts', state: 'ready', projectionDigest: normalizeString(factLedgersResult.value?.summary?.ledgerHash), recordCount: allFacts.length },
      { layerId: 'atlas-findings', label: 'Continuity findings', state: 'ready', projectionDigest: normalizeString(findingsResult.value?.summary?.findingsHash), recordCount: allRows.length },
      { layerId: 'wse-state-evidence', label: 'State evidence', state: wseStateEvidence.state, projectionDigest: wseStateEvidence.projectionDigest, recordCount: wseStateEvidence.denominator.inputFacts },
      { layerId: 'wse-threads-explanation', label: 'Threads and explanation', state: wseThreadsExplanation.state, projectionDigest: wseThreadsExplanation.projectionDigest, recordCount: wseThreadsExplanation.denominator.inputFacts },
      { layerId: 'wse-revision-time-object', label: 'Revision, time and objects', state: wseRevisionTimeObject.state, projectionDigest: wseRevisionTimeObject.projectionDigest, recordCount: wseRevisionTimeObject.denominator.currentFacts },
    ],
    rowLimit: Math.min(128, Math.max(rowLimit, 32)),
  });
  const wseClaims = buildClaimsProjection({
    identity: { projectId, sourceRevision: meta.invalidationKey, generation: 0 },
    wseStateEvidence,
    wseThreadsExplanation,
    wseRevisionTimeObject,
    wseSeriesMultiLayer,
  });
  const authorDecisionMemory = buildAtlasAuthorDecisionProjection(coreState, projectId, isGraphemeBoundaryAligned, rowLimit);
  const selectedSceneId = normalizeString(selection.selectedSceneId);
  const authoredAlternatives = projectAuthoredAlternatives(project, projectId, coreState.data.lastCommandId, authorDecisionMemory, rowLimit, isGraphemeBoundaryAligned, selection.alternativeOffset, selection.alternativeFactOffset);
  const revisionPass = projectRevisionPass(project, selectedSceneId, coreState.data.lastCommandId, rowLimit, projectId);
  const readerState = projectReaderState(project, selectedSceneId, isGraphemeBoundaryAligned, rowLimit);
  const readerDisclosureAuthoring = projectReaderDisclosureAuthoring(project, selectedSceneId, authorDecisionMemory, rowLimit);
  // The registered Event read supplies the intersection of saved and replayed definitions.
  const eventProject = Object.hasOwn(selection, 'storyEventCalendarDefinitions')
    ? { ...project, atlas: { ...project.atlas, calendarDefinitions: selection.storyEventCalendarDefinitions } }
    : project;
  const eventRows = selection.storyEventFragment
    ? projectAtlasStoryEvents(eventProject, selection.storyEventFragment, rowLimit, isGraphemeBoundaryAligned) : null;
  const storyEvents = eventRows?.fragment
    ? { ...eventRows, calendarOptions: projectAtlasStoryEventCalendarChoices(eventProject.atlas) } : eventRows;
  const surfaceHash = hashCanonicalValue({
    ...(storyEvents ? { storyEvents } : {}),
    readerState,
    revisionPass,
    authoredAlternatives,
    readerDisclosureAuthoring,
    authoredTimeKnowledge,
    selectedKnowledge,
    ...(selectedPromises.sceneId ? { selectedPromises } : {}),
    authorDecisionMemory,
    rows: visibleRows,
    sourceHash,
    rowLimit,
    wseProjectionDigest: wseStateEvidence.projectionDigest,
    wseThreadsExplanationDigest: wseThreadsExplanation.projectionDigest,
    wseRevisionTimeObjectDigest: wseRevisionTimeObject.projectionDigest,
    wseSeriesMultiLayerDigest: wseSeriesMultiLayer.projectionDigest,
    wseClaimsDigest: wseClaims.projectionDigest,
  });
  const degradedRowCount = visibleRows.filter((row) => row.evidenceRows.some((evidenceRow) => evidenceRow.evidenceState !== 'current')).length;
  return {
    schemaVersion: ATLAS_CONTINUITY_LEDGER_SURFACE_SCHEMA_VERSION,
    state: allRows.length === 0 && wseStateEvidence.denominator.inputFacts === 0
      ? 'empty'
      : degradedRowCount > 0 || wseStateEvidence.state === 'degraded' ? 'degraded' : 'ready',
    unavailableReason: '',
    surfaceManifest: buildSurfaceManifest(),
    authority: buildAuthority(),
    projectId,
    summary: {
      findingCount: findingRows.length,
      outcomeCount: outcomeRows.length,
      rowCount: allRows.length,
      visibleRowCount: visibleRows.length,
      omittedRowCount,
      evidenceAnchorCount,
      correctionRouteCount,
      degradedRowCount,
      surfaceHash,
      sourceHash,
      invalidationKey: meta.invalidationKey,
    },
    rows: visibleRows,
    ...(storyEvents ? { storyEvents } : {}),
    selectedKnowledge,
    selectedPromises,
    authoredTimeKnowledge,
    readerState,
    revisionPass,
    authoredAlternatives,
    readerDisclosureAuthoring,
    authorDecisionMemory,
    wseStateEvidence,
    wseThreadsExplanation,
    wseRevisionTimeObject,
    wseSeriesMultiLayer,
    wseClaims,
    listParity: buildListParity(visibleRows, omittedRowCount),
    keyboardContract: buildKeyboardContract(),
    evidence: buildEvidence({ surfaceHash, sourceHash }),
  };
}

function rawAuthoredTimeUnknownCount(state, projectId) {
  if (!isPlainObject(state)) return null;
  try {
    const own = readAtlasAuthoredTimeKnowledgeOwnData;
    const atlas = own(own(own(own(state, 'data'), 'projects'), projectId), 'atlas');
    if (!isPlainObject(atlas)) return null;
    const ledger = own(own(atlas, 'continuityFactLedgers'), 'knowledge');
    const raw = own(own(atlas, 'authoredTimeKnowledge'), 'recordsByFactId');
    const ids = new Set();
    for (const map of [ledger, raw]) {
      if (map === undefined) continue;
      if (!isPlainObject(map)) return null;
      const keys = Reflect.ownKeys(map);
      if (keys.length > 10000 || keys.some(id => typeof id !== 'string' || !id || id.length > 256 || id !== id.trim() || id !== id.normalize('NFC'))) return null;
      for (const id of keys) ids.add(id);
    }
    return ids.size;
  } catch { return null; } // An uncountable carrier stays explicitly unknown.
}

export function deriveAtlasContinuityLedgerSurface(input = {}) {
  let params, capabilitySnapshot, suppressAuthoredCausality;
  try {
    suppressAuthoredCausality = readAtlasAuthoredTimeKnowledgeOwnData(input, 'suppressAuthoredCausality') === true;
    params = readAtlasAuthoredTimeKnowledgeOwnData(input, 'params') ?? {};
    capabilitySnapshot = readAtlasAuthoredTimeKnowledgeOwnData(input, 'capabilitySnapshot') ?? {};
    assertAtlasAuthoredTimeKnowledgeDataCarrier(params);
    assertAtlasAuthoredTimeKnowledgeDataCarrier(capabilitySnapshot);
  } catch (error) {
    if (error?.code !== 'E_ATLAS_AUTHORED_TIME_KNOWLEDGE_INVALID') throw error;
    return { ok: false, error: { code: error.code, op: VIEW_ID, reason: error.message } };
  }
  const projectId = normalizeString(params.projectId);
  const rowLimit = Number.isSafeInteger(Number(params.rowLimit))
    ? Math.max(1, Math.min(40, Number(params.rowLimit)))
    : 16;
  if (!projectId) {
    return {
      ok: false,
      error: {
        code: 'E_ATLAS_PROJECT_ID_REQUIRED',
        op: VIEW_ID,
        reason: 'PROJECT_ID_REQUIRED',
      },
    };
  }
  // Refuse capability before inspecting private state, including its carrier.
  if (!isCapabilityEnabled(capabilitySnapshot)) return { ok: false, error: {
    code: 'E_CAPABILITY_DISABLED_FOR_COMMAND', op: VIEW_ID, reason: 'ATLAS_CONTINUITY_LEDGER_SURFACE_DISABLED',
    details: { capabilityId: 'atlas.continuityLedgerSurface' },
  } };
  let rawCoreState;
  try {
    rawCoreState = readAtlasAuthoredTimeKnowledgeOwnData(input, 'coreState');
    assertAtlasAuthoredTimeKnowledgeCoreState(rawCoreState);
    assertAtlasAuthoredDecisionCoreState(rawCoreState);
    assertReaderDisclosureCoreState(rawCoreState);
    assertRevisionPassCoreState(rawCoreState);
    assertAuthoredAlternativeCoreState(rawCoreState);
  } catch (error) {
    if (!['E_ATLAS_AUTHORED_TIME_KNOWLEDGE_INVALID', ATLAS_AUTHORED_DECISION_ERROR, READER_DISCLOSURE_ERROR, REVISION_PASS_ERROR, AUTHORED_ALTERNATIVE_ERROR].includes(error?.code)) throw error;
    const value = emptyState(projectId, error.code), unknownCount = rawAuthoredTimeUnknownCount(rawCoreState, projectId);
    value.revisionPass = { state: 'unavailable', reason: error.code, context: null, active: null, selected: null, history: [] };
    value.readerState = { state: 'unavailable', sceneId: normalizeString(params.selectedSceneId), rows: [], totalCount: null, unknownCount: null, omittedCount: 0 };
    value.authorDecisionMemory = { schemaVersion: 'derived.atlas.authorDecisionMemory.v1', projectId,
      state: 'unavailable', reason: error.code, context: null, rows: [], history: [], totalCount: null, historyCount: null };
    value.selectedKnowledge = { projectId, sceneId: normalizeString(params.selectedSceneId),
      subjectEntityId: normalizeString(params.subjectEntityId), sourceRevision: '', generation: 0,
      state: 'unavailable', temporalState: 'UNKNOWN', reason: error.code, totalCount: null, visibleCount: 0,
      omittedCount: 0, unknownCount, rows: [] };
    value.authoredTimeKnowledge = { schemaVersion: 'derived.atlas.authoredTimeKnowledge.v1', projectId,
      sceneId: value.selectedKnowledge.sceneId, subjectEntityId: value.selectedKnowledge.subjectEntityId,
      sourceRevision: '', generation: 0, state: 'unknown', reason: error.code, totalCount: null, unknownCount,
      wseProjectionDigest: value.wseRevisionTimeObject.projectionDigest, rows: [] };
    return { ok: true, value, meta: { viewId: VIEW_ID, coreStateHash: '', invalidationKey: '' } };
  }
  return deriveView({
    viewId: VIEW_ID,
    coreState: rawCoreState,
    params: {
      ...params,
      projectId,
      rowLimit,
    },
    capabilitySnapshot: capabilitySnapshot,
    derive: ({ coreState, params, capabilitySnapshot, meta }) => {
      if (!isCapabilityEnabled(capabilitySnapshot)) {
        throw createDerivedError('E_CAPABILITY_DISABLED_FOR_COMMAND', VIEW_ID, 'ATLAS_CONTINUITY_LEDGER_SURFACE_DISABLED', {
          capabilityId: 'atlas.continuityLedgerSurface',
        });
      }
      const project = getProject(coreState, params.projectId);
      if (!project) throw createDerivedError('E_ATLAS_PROJECT_NOT_FOUND', VIEW_ID, 'PROJECT_NOT_FOUND', { projectId: params.projectId });
      if (Object.hasOwn(params, 'causalFragment')) return buildSelectedCausality(project, params.projectId, params, meta);
      if (Object.hasOwn(params, 'timeFragment')) return buildSelectedStoryClock(project, params.projectId, params, meta);
      const factLedgers = deriveAtlasContinuityFactLedgers({ coreState, params: { projectId: params.projectId }, capabilitySnapshot });
      if (!factLedgers.ok) throw createDerivedError(factLedgers.error?.code, VIEW_ID, factLedgers.error?.reason, factLedgers.error?.details);
      const findings = deriveAtlasContinuityFindings({ coreState, params: { projectId: params.projectId }, capabilitySnapshot });
      if (!findings.ok) throw createDerivedError(findings.error?.code, VIEW_ID, findings.error?.reason, findings.error?.details);
      const seriesPackage = deriveAtlasSeriesPackageManifest({ coreState, params: { projectId: params.projectId }, capabilitySnapshot });
      if (!seriesPackage.ok) throw createDerivedError(seriesPackage.error?.code, VIEW_ID, seriesPackage.error?.reason, seriesPackage.error?.details);
      return buildState({
        coreState,
        project,
        projectId: params.projectId,
        findingsResult: findings,
        factLedgersResult: factLedgers,
        seriesPackageResult: seriesPackage,
        rowLimit: params.rowLimit,
        selection: { ...params, suppressAuthoredCausality },
        previousSnapshot: params.previousSnapshot ?? null,
        meta,
      });
    },
  });
}

export { VIEW_ID as ATLAS_CONTINUITY_LEDGER_SURFACE_VIEW_ID };
