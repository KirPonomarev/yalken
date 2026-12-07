import { readAtlasAuthoredTimeKnowledgeRecords, readAtlasAuthoredTimeKnowledgeOwnData, assertAtlasAuthoredTimeKnowledgeCoreState, assertAtlasAuthoredTimeKnowledgeDataCarrier } from '../../core/atlas-authored-time-knowledge-v1.mjs';
import { createAtlasBookSnapshot } from '../../core/atlas-book-snapshot-v1.mjs';
import { assertAtlasAuthoredDecisionCoreState, buildAtlasAuthorDecisionProjection, ATLAS_AUTHORED_DECISION_ERROR } from '../../core/atlas-authored-decision-memory-v1.mjs';
import { assertReaderDisclosureCoreState, projectReaderState, projectReaderDisclosureAuthoring, READER_DISCLOSURE_ERROR } from '../../core/atlas-reader-disclosure-v1.mjs';
import { compileAtlasTimeKnowledge } from '../../core/atlas-time-knowledge-v1.mjs';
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

function isContinuityId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function isCurrentAuthoredContinuityFact(project, projectId, id, fact, ledgerKind) {
  if (!isPlainObject(fact) || project.id !== projectId) return false;
  const sceneId = fact.sceneId, subjectEntityId = fact.subjectEntityId;
  const scene = Object.hasOwn(project.scenes || {}, sceneId) ? project.scenes[sceneId] : null;
  const subject = Object.hasOwn(project.atlas?.entities || {}, subjectEntityId) ? project.atlas.entities[subjectEntityId] : null;
  if (!isPlainObject(scene) || scene.id !== sceneId || typeof scene.text !== 'string'
    || !isPlainObject(subject) || subject.id !== subjectEntityId
    || (ledgerKind === 'knowledge' && subject.entityKind !== 'character')) return false;
  const text = scene.text, textHash = hashCanonicalValue(text), { sourceHash, ...base } = fact, anchor = fact.evidenceAnchor;
  return fact.schemaVersion === 'atlas.continuityFact.v1' && isContinuityId(id) && fact.id === id
    && fact.projectId === projectId && fact.ledgerKind === ledgerKind && fact.source === 'author'
    && typeof fact.factLabel === 'string' && fact.factLabel.trim().length > 0
    && typeof fact.factValue === 'string' && fact.factValue.trim().length > 0
    && typeof sourceHash === 'string' && /^[a-f0-9]{64}$/u.test(sourceHash) && sourceHash === hashCanonicalValue(base)
    && isPlainObject(anchor) && anchor.schemaVersion === 'atlas.evidenceAnchor.v1' && isContinuityId(anchor.anchorId)
    && anchor.projectId === projectId && anchor.sceneId === sceneId && anchor.entityId === subjectEntityId
    && Number.isSafeInteger(anchor.startOffset) && Number.isSafeInteger(anchor.endOffset)
    && anchor.startOffset >= 0 && anchor.endOffset > anchor.startOffset && anchor.endOffset <= text.length
    && typeof anchor.quote === 'string' && anchor.quote.length > 0 && anchor.quote.length <= 4096
    && text.slice(anchor.startOffset, anchor.endOffset) === anchor.quote
    && anchor.quoteHash === hashCanonicalValue(anchor.quote) && anchor.sceneTextHash === textHash
    && isGraphemeBoundaryAligned(text, anchor.startOffset, anchor.endOffset) === true;
}

function buildAuthoredTimeKnowledgeInput(project, projectId) {
  const ledger = isPlainObject(project.atlas?.continuityFactLedgers?.knowledge) ? project.atlas.continuityFactLedgers.knowledge : {};
  const rawRecords = project.atlas?.authoredTimeKnowledge?.recordsByFactId;
  const totalRecords = new Set([...Object.keys(ledger), ...Object.keys(isPlainObject(rawRecords) ? rawRecords : {})]).size;
  const unknown = reason => ({ input: null, cellsById: new Map(), factsById: new Map(), totalCount: 0,
    unknownCount: totalRecords, state: 'unknown', reason });
  try {
    const records = readAtlasAuthoredTimeKnowledgeRecords(project.atlas);
    if (!Object.keys(records).length) return unknown('UNKNOWN_NOT_RECORDED');
    if (project.id !== projectId || project.revisionScope !== 'WHOLE_PROJECT') return unknown('UNKNOWN_CURRENT_BOOK_SNAPSHOT');
    const sceneOrder = project.sceneOrder;
    const snapshot = createAtlasBookSnapshot({ projectId, projectRevisionId: project.projectRevisionId, manifestRevision: project.manifestRevision,
      sceneOrder, sceneRevisionsById: Object.fromEntries(sceneOrder.map(id => [id, project.scenes[id]?.sceneRevision])),
      dependenciesBySceneId: Object.fromEntries(sceneOrder.map(id => [id, [project.scenes[id]?.sceneRevision]])) });
    const currentSnapshotIdentity = { projectId, projectRevisionId: snapshot.projectRevisionId, manifestRevision: snapshot.manifestRevision,
      orderDigest: snapshot.orderDigest, dependencyDigest: snapshot.dependencyDigest };
    const eligible = [], evidenceHashes = new Map(), conflicts = new Set();
    for (const [id, record] of Object.entries(records)) {
      const fact = Object.hasOwn(ledger, id) ? ledger[id] : null;
      if (!isCurrentAuthoredContinuityFact(project, projectId, id, fact, 'knowledge') || record.factSourceHash !== fact.sourceHash
        || project.atlas.entities[fact.subjectEntityId].mergeState === 'MERGED') continue;
      const anchor = fact.evidenceAnchor, anchorHash = hashCanonicalValue(anchor);
      if (evidenceHashes.has(anchor.anchorId) && evidenceHashes.get(anchor.anchorId) !== anchorHash) conflicts.add(anchor.anchorId);
      evidenceHashes.set(anchor.anchorId, anchorHash); eligible.push({ id, record, fact });
    }
    const cells = [], anchors = new Map(), factsById = new Map();
    for (const { id, record, fact } of eligible) {
      const anchor = fact.evidenceAnchor;
      if (conflicts.has(anchor.anchorId)) continue;
      const sceneRevision = project.scenes[fact.sceneId].sceneRevision;
      anchors.set(anchor.anchorId, { anchorId: anchor.anchorId, anchorLineageId: anchor.anchorId,
        sceneId: fact.sceneId, sceneRevision, startOffset: anchor.startOffset, endOffset: anchor.endOffset });
      cells.push({ cellId: id, propositionId: id, perspectiveEntityId: fact.subjectEntityId,
        epistemicState: record.epistemicState, modality: record.modality, evidenceAnchorIds: [anchor.anchorId],
        tripleTime: { storyTime: record.storyTime, knowledgeTime: record.knowledgeTime,
          narrativeTime: { certainty: 'EXACT', ordinal: snapshot.sceneOrder.indexOf(fact.sceneId) } },
        scope: { kind: 'FRAGMENT', projectId, projectRevisionId: snapshot.projectRevisionId, sceneId: fact.sceneId, sceneRevision,
          anchorLineageId: anchor.anchorId, startOffset: anchor.startOffset, endOffset: anchor.endOffset } });
      factsById.set(id, fact);
    }
    if (!cells.length) return unknown(conflicts.size ? 'UNKNOWN_CONFLICTING_EVIDENCE_ID' : 'UNKNOWN_STALE_OR_INVALID_AUTHOR_TIME');
    const timeKnowledgeProjection = compileAtlasTimeKnowledge({ snapshot, currentSnapshotIdentity, evidenceAnchors: [...anchors.values()], cells });
    const unknownCount = totalRecords - timeKnowledgeProjection.cellCount;
    return { input: { snapshot, currentSnapshotIdentity, timeKnowledgeProjection },
      cellsById: new Map(timeKnowledgeProjection.cells.map(cell => [cell.cellId, cell])), factsById,
      totalCount: timeKnowledgeProjection.cellCount, unknownCount, state: unknownCount ? 'partial' : 'ready',
      reason: unknownCount ? 'UNKNOWN_STALE_INVALID_OR_UNRECORDED_AUTHOR_TIME' : '' };
  } catch (error) { return unknown(error.code || 'UNKNOWN_AUTHOR_TIME_INPUT_INVALID'); }
}

function buildSelectedKnowledge(project, projectId, selection, rowLimit, meta, authoredTime) {
  const sceneId = isContinuityId(selection.selectedSceneId) ? selection.selectedSceneId : '';
  const subjectEntityId = isContinuityId(selection.subjectEntityId) ? selection.subjectEntityId : '';
  const result = { projectId, sceneId, subjectEntityId, sourceRevision: meta.invalidationKey, generation: 0,
    state: 'unknown', reason: 'UNKNOWN_SELECTION', temporalState: 'UNKNOWN', totalCount: null, visibleCount: 0,
    omittedCount: 0, unknownCount: 0, rows: [] };
  const scene = Object.hasOwn(project.scenes || {}, sceneId) ? project.scenes[sceneId] : null;
  const subject = Object.hasOwn(project.atlas?.entities || {}, subjectEntityId) ? project.atlas.entities[subjectEntityId] : null;
  if (project.id !== projectId || !sceneId || !subjectEntityId || !isPlainObject(scene) || scene.id !== sceneId
    || !isPlainObject(subject) || subject.id !== subjectEntityId || subject.entityKind !== 'character') return result;
  const raw = project.atlas?.continuityFactLedgers?.knowledge;
  result.reason = 'UNKNOWN_NOT_RECORDED';
  if (!isPlainObject(raw) || typeof scene.text !== 'string') return result;
  const accepted = [];
  for (const [id, fact] of Object.entries(raw)) {
    if (!isPlainObject(fact)) { result.unknownCount += 1; continue; }
    if (fact.sceneId !== sceneId || fact.subjectEntityId !== subjectEntityId) continue;
    const anchor = fact.evidenceAnchor;
    const valid = isCurrentAuthoredContinuityFact(project, projectId, id, fact, 'knowledge');
    if (!valid) { result.unknownCount += 1; continue; }
    const cell = authoredTime.cellsById.get(id);
    accepted.push({ id, subjectEntityId, claim: fact.factValue, label: fact.factLabel, evidenceState: 'current',
      ...(cell ? { epistemicState: cell.epistemicState, modality: cell.modality, ...cell.tripleTime } : {}),
      evidence: { ...anchor, factId: id, evidenceState: 'current' } });
  }
  accepted.sort((a, b) => a.id.localeCompare(b.id, 'en', { sensitivity: 'variant' }));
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

function buildSelectedPromises(project, projectId, selection, rowLimit, meta) {
  const sceneId = isContinuityId(selection.selectedSceneId) ? selection.selectedSceneId : '';
  const subjectEntityId = selection.subjectEntityId ?? '';
  const result = {
    projectId, sceneId, subjectEntityId: isContinuityId(subjectEntityId) ? subjectEntityId : '',
    sourceRevision: meta.invalidationKey, generation: 0,
    state: 'unknown', reason: 'UNKNOWN_SELECTION', totalCount: null, visibleCount: 0,
    omittedCount: 0, unknownCount: 0, rows: [],
  };
  if (selection.malformedPromiseSubject === true || project.id !== projectId
    || !sceneId || !Object.hasOwn(project.scenes || {}, sceneId)
    || project.scenes[sceneId]?.id !== sceneId || typeof project.scenes[sceneId].text !== 'string'
    || (subjectEntityId !== '' && (!isContinuityId(subjectEntityId)
      || !Object.hasOwn(project.atlas?.entities || {}, subjectEntityId)
      || project.atlas.entities[subjectEntityId]?.id !== subjectEntityId))) return result;

  const ledger = project.atlas?.continuityFactLedgers?.promise;
  result.reason = 'UNKNOWN_NOT_RECORDED';
  if (!isPlainObject(ledger)) return result;

  const rows = [];
  for (const [factId, fact] of Object.entries(ledger)) {
    if (fact?.sceneId !== sceneId || (subjectEntityId && fact.subjectEntityId !== subjectEntityId)) continue;
    if (!Object.hasOwn(fact, 'source') || !isContinuityId(fact.subjectEntityId)
      || !['open', 'fulfilled', 'broken'].includes(fact.promiseState)
      || !isCurrentAuthoredContinuityFact(project, projectId, factId, fact, 'promise')) {
      result.unknownCount += 1;
      continue;
    }
    const { anchorId, quote, startOffset, endOffset, quoteHash, sceneTextHash } = fact.evidenceAnchor;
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

function buildState({ coreState, project, projectId, findingsResult, factLedgersResult, seriesPackageResult, rowLimit, selection, previousSnapshot = null, meta }) {
  const authoredTime = buildAuthoredTimeKnowledgeInput(project, projectId);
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
    causalContext: null,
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
  const surfaceHash = hashCanonicalValue({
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
  let params, capabilitySnapshot;
  try {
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
        selection: params,
        previousSnapshot: params.previousSnapshot ?? null,
        meta,
      });
    },
  });
}

export { VIEW_ID as ATLAS_CONTINUITY_LEDGER_SURFACE_VIEW_ID };
