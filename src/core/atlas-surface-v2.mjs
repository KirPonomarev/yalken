import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { createAtlasBookSnapshot } from './atlas-book-snapshot-v1.mjs';
import { isCurrentAuthoredContinuityFact, readAtlasAuthoredTimeKnowledgeRecords } from './atlas-authored-time-knowledge-v1.mjs';
import { ATLAS_SURFACE_MAX_ROWS, ATLAS_SURFACE_SHEET, compileAtlasSurface } from './atlas-surface-v1.mjs';

export const ATLAS_SURFACE_V2_SCHEMA_VERSION = 'yalken.r24.atlasSurface.v2';

const digest = value => 'sha256:' + hashCanonicalValue(value);
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

/**
 * Rebuild WP503 from its verified v1 inputs and the same complete saved book.
 * Author knowledge with no temporal record has its own source facts here. It
 * does not acquire a time cell, modality, or epistemic state.
 */
export function compileAtlasSurfaceV2({ surfaceInput, project, graphemeBoundary }) {
  const base = compileAtlasSurface(surfaceInput);
  const { snapshot, timeKnowledgeProjection } = surfaceInput;
  if (project?.id !== base.projectId || project.revisionScope !== 'WHOLE_PROJECT') {
    fail('E_ATLAS_SURFACE_V2_PROJECT_MISMATCH');
  }
  const sceneRevisionsById = Object.fromEntries(project.sceneOrder.map(id => [id, project.scenes[id]?.sceneRevision]));
  const savedSnapshot = createAtlasBookSnapshot({ projectId: project.id, projectRevisionId: project.projectRevisionId,
    manifestRevision: project.manifestRevision, sceneOrder: project.sceneOrder, sceneRevisionsById,
    dependenciesBySceneId: Object.fromEntries(project.sceneOrder.map(id => [id, [sceneRevisionsById[id]]])) });
  if (savedSnapshot.snapshotId !== snapshot.snapshotId || Object.keys(project.scenes).length !== project.sceneOrder.length) {
    fail('E_ATLAS_SURFACE_V2_SNAPSHOT_MISMATCH');
  }

  const ledgers = project.atlas.continuityFactLedgers;
  const ledger = ledgers && Object.hasOwn(ledgers, 'knowledge') ? ledgers.knowledge : {};
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) fail('E_ATLAS_SURFACE_V2_KNOWLEDGE_INVALID');
  const records = readAtlasAuthoredTimeKnowledgeRecords(project.atlas);
  const timed = new Map(timeKnowledgeProjection.cells.map(cell => [cell.cellId, cell]));
  const rows = [...base.rows], knowledgeSources = [], unknownKnowledge = [];
  if (Object.keys(records).some(id => !Object.hasOwn(ledger, id))) fail('E_ATLAS_SURFACE_V2_ORPHAN_TIME_RECORD');
  for (const [id, fact] of Object.entries(ledger).sort(([a], [b]) => compare(a, b))) {
    const cell = timed.get(id), record = Object.hasOwn(records, id) ? records[id] : null;
    const current = isCurrentAuthoredContinuityFact(project, project.id, id, fact, 'knowledge', graphemeBoundary)
      && project.atlas.entities[fact.subjectEntityId].mergeState !== 'MERGED';
    if (!current || Boolean(record) !== Boolean(cell)) {
      if (cell || typeof fact?.sceneId !== 'string' || typeof fact?.subjectEntityId !== 'string') {
        fail('E_ATLAS_SURFACE_V2_KNOWLEDGE_MISMATCH');
      }
      unknownKnowledge.push(Object.freeze({ id, sceneId: fact.sceneId, subjectEntityId: fact.subjectEntityId }));
      continue;
    }

    const anchor = Object.freeze({ ...fact.evidenceAnchor });
    const sceneRevision = sceneRevisionsById[fact.sceneId];
    if (cell && (cell.cellId !== id || cell.propositionId !== id || record.factSourceHash !== fact.sourceHash
      || cell.perspectiveEntityId !== fact.subjectEntityId || cell.scope.kind !== 'FRAGMENT'
      || cell.scope.sceneId !== fact.sceneId || cell.scope.sceneRevision !== sceneRevision
      || cell.scope.startOffset !== anchor.startOffset || cell.scope.endOffset !== anchor.endOffset
      || cell.scope.anchorLineageId !== anchor.anchorId || cell.evidenceAnchorIds.length !== 1
      || cell.evidenceAnchorIds[0] !== anchor.anchorId || cell.epistemicState !== record.epistemicState
      || cell.modality !== record.modality || hashCanonicalValue(cell.tripleTime.storyTime) !== hashCanonicalValue(record.storyTime)
      || hashCanonicalValue(cell.tripleTime.knowledgeTime) !== hashCanonicalValue(record.knowledgeTime))) {
      fail('E_ATLAS_SURFACE_V2_KNOWLEDGE_MISMATCH');
    }
    const sourceDigest = cell?.cellDigest ?? 'sha256:' + fact.sourceHash;
    if (!cell) rows.push(Object.freeze({ rowId: 'time:' + id, sheetId: ATLAS_SURFACE_SHEET.TIME_KNOWLEDGE,
      sourceId: id, sourceDigest, label: id, status: 'TIME_NOT_RECORDED', sceneIds: Object.freeze([fact.sceneId]),
      entityIds: Object.freeze([fact.subjectEntityId]), evidenceIds: Object.freeze([anchor.anchorId]) }));
    knowledgeSources.push(Object.freeze({ id, label: fact.factLabel, claim: fact.factValue,
      sceneId: fact.sceneId, subjectEntityId: fact.subjectEntityId, factSourceHash: fact.sourceHash, sourceDigest,
      sceneRevision, anchor, ...(cell ? { time: cell.tripleTime, epistemicState: cell.epistemicState, modality: cell.modality } : {}) }));
  }
  if (timed.size !== knowledgeSources.filter(source => source.time).length) fail('E_ATLAS_SURFACE_V2_KNOWLEDGE_MISMATCH');
  rows.sort((a, b) => compare(a.rowId, b.rowId));
  if (rows.length > ATLAS_SURFACE_MAX_ROWS) fail('E_ATLAS_SURFACE_V2_ROW_BOUND');
  const projection = {
    schemaVersion: ATLAS_SURFACE_V2_SCHEMA_VERSION, stageId: base.stageId, profileId: base.profileId,
    projectId: base.projectId, projectRevisionId: base.projectRevisionId, snapshotId: base.snapshotId,
    generation: base.generation, manifestRevision: project.manifestRevision, baseProjectionDigest: base.projectionDigest,
    sharedRowSetDigest: digest(rows), rows: Object.freeze(rows),
    knowledgeSources: Object.freeze(knowledgeSources), unknownKnowledge: Object.freeze(unknownKnowledge),
    authority: base.authority,
  };
  return Object.freeze({ ...projection, projectionDigest: digest(projection) });
}

export function verifyAtlasSurfaceV2(projection, input) {
  const rebuilt = compileAtlasSurfaceV2(input);
  if (hashCanonicalValue(projection) !== hashCanonicalValue(rebuilt)) fail('E_ATLAS_SURFACE_V2_PROJECTION_MISMATCH');
  return rebuilt;
}
