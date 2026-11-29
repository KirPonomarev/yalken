import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { assertAtlasAuthoredTimeKnowledgeDataCarrier as assertData,
  readAtlasAuthoredTimeKnowledgeOwnData as own } from './atlas-authored-time-knowledge-v1.mjs';
import { createAtlasBookSnapshotFromRevisionBridge } from './atlas-book-snapshot-v1.mjs';
import { createAtlasProjectorJob, runAtlasProjectorJob, createAtlasProjectorPublicationCell } from './atlas-projector-kernel-v1.mjs';
import { createAtlasDecisionMemory, verifyAtlasDecisionMemory, buildAtlasDecisionCandidateQueue,
  buildAtlasReviewCenter, recordAtlasDecision, computeAtlasEvidenceDelta } from './atlas-decision-substrate-v1.mjs';

export const ATLAS_AUTHORED_DECISION_MEMORY_SCHEMA = 'atlas.authoredDecisionMemory.v1';
export const ATLAS_AUTHOR_DECISION_COMMAND = 'atlas.authorDecision.record';
export const ATLAS_AUTHORED_DECISION_ERROR = 'E_ATLAS_AUTHORED_DECISION_MEMORY_INVALID';
const PROJECTOR = 'atlas.authorFactReview.v1';
const KINDS = ['location', 'knowledge', 'object', 'promise'];
const INTENT_KEYS = ['projectId', 'ledgerKind', 'factId', 'candidateId', 'projectRevisionId', 'snapshotId',
  'generation', 'memoryDigest', 'disposition', 'reason'];
const MAX_BYTES = 16 * 1024 * 1024;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const sourceDigestPattern = /^[a-f0-9]{64}$/u;
const digest = value => `sha256:${hashCanonicalValue(value)}`;
function fail(reason) { throw Object.assign(new Error(reason), { code: ATLAS_AUTHORED_DECISION_ERROR }); }
function isId(value, limit = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit && value === value.trim()
    && value === value.normalize('NFC') && !/[\u0000-\u001f\u007f]/u.test(value);
}
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('OBJECT_REQUIRED');
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || actual.some(key => typeof key !== 'string' || !keys.includes(key))) fail('EXACT_KEYS_REQUIRED');
  for (const key of actual) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) fail('OWN_DATA_REQUIRED');
  }
}
function data(value) {
  try { assertData(value); } catch { fail('PURE_DATA_REQUIRED'); }
}
function freeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}
function byteBound(value) {
  const text = JSON.stringify(value);
  if (new TextEncoder().encode(text).length > MAX_BYTES) fail('MEMORY_BYTE_BOUND');
  return text;
}

export function validateAtlasAuthorDecisionIntent(payload) {
  data(payload); exact(payload, INTENT_KEYS);
  for (const key of ['projectId', 'factId']) if (!isId(payload[key], key === 'projectId' ? 200 : 256)) fail('INTENT_ID_INVALID');
  if (!KINDS.includes(payload.ledgerKind)) fail('LEDGER_KIND_INVALID');
  for (const key of ['candidateId', 'projectRevisionId', 'snapshotId', 'memoryDigest']) {
    if (typeof payload[key] !== 'string' || !digestPattern.test(payload[key])) fail('INTENT_DIGEST_INVALID');
  }
  if (!Number.isSafeInteger(payload.generation) || payload.generation < 1) fail('GENERATION_INVALID');
  if (!['ACCEPT', 'DEFER', 'REJECT'].includes(payload.disposition)) fail('DISPOSITION_INVALID');
  if (!isId(payload.reason, 2000)) fail('REASON_REQUIRED_OR_INVALID');
  return payload;
}

// Validation precedes any serialization. After a strict own-data check the JSON
// copy only bridges JS realms; it cannot invoke author code or normalize NaN.
export function readAtlasAuthoredDecisionMemory(atlas, projectId) {
  if (!isId(projectId, 200)) fail('PROJECT_ID_INVALID');
  let raw;
  try { raw = own(atlas, 'authoredDecisionMemory'); } catch { fail('MEMORY_CARRIER_INVALID'); }
  if (raw === undefined) return freeze({ schemaVersion: ATLAS_AUTHORED_DECISION_MEMORY_SCHEMA, projectId,
    memory: createAtlasDecisionMemory({ projectId }), inheritedMemories: [] });
  data(raw); exact(raw, ['schemaVersion', 'projectId', 'memory', 'inheritedMemories']);
  if (raw.schemaVersion !== ATLAS_AUTHORED_DECISION_MEMORY_SCHEMA) fail('MEMORY_SCHEMA_INVALID');
  if (raw.projectId !== projectId || raw.memory?.projectId !== projectId) fail('MEMORY_PROJECT_MISMATCH');
  if (!Array.isArray(raw.inheritedMemories) || raw.inheritedMemories.length > 16) fail('INHERITED_MEMORY_BOUND');
  if (!Array.isArray(raw.memory?.entries) || raw.memory.entries.length > 4096) fail('MEMORY_ENTRY_BOUND');
  let inheritedCount = 0;
  const projects = new Set([projectId]);
  for (const memory of raw.inheritedMemories) {
    if (!memory || !isId(memory.projectId, 200) || projects.has(memory.projectId)) fail('INHERITED_PROJECT_COLLISION');
    if (!Array.isArray(memory.entries)) fail('INHERITED_ENTRIES_REQUIRED');
    inheritedCount += memory.entries.length; projects.add(memory.projectId);
  }
  if (inheritedCount > 4096) fail('INHERITED_ENTRY_BOUND');
  const result = JSON.parse(byteBound(raw));
  try {
    for (const memory of [result.memory, ...result.inheritedMemories]) {
      verifyAtlasDecisionMemory(memory);
      for (const entry of memory.entries) {
        const candidate = entry.candidate, summary = candidate.summary;
        if (candidate.projectorId !== PROJECTOR || candidate.candidateKind !== 'AUTHOR_FACT_REVIEW') fail('MEMORY_SOURCE_KIND_INVALID');
        exact(summary, ['factId', 'ledgerKind', 'sceneId', 'label', 'claim']);
        if (!isId(summary.factId) || !KINDS.includes(summary.ledgerKind) || !isId(summary.sceneId)
          || typeof summary.label !== 'string' || !summary.label.trim() || typeof summary.claim !== 'string' || !summary.claim.trim()
          || candidate.candidateKey !== `${summary.ledgerKind}:${summary.factId}`) fail('MEMORY_FACT_IDENTITY_INVALID');
      }
    }
  } catch (error) { fail(error?.code === ATLAS_AUTHORED_DECISION_ERROR ? error.message : 'MEMORY_CHAIN_INVALID'); }
  return freeze(result);
}

export function assertAtlasAuthoredDecisionCoreState(state) {
  data(state);
  try {
    const projects = own(own(state, 'data'), 'projects');
    if (!projects || typeof projects !== 'object') return;
    for (const id of Reflect.ownKeys(projects)) {
      const project = own(projects, id), atlas = own(project, 'atlas');
      if (own(atlas, 'authoredDecisionMemory') !== undefined) {
        if (own(project, 'id') !== id) fail('MEMORY_OWNER_INVALID');
        readAtlasAuthoredDecisionMemory(atlas, id);
      }
    }
  } catch (error) {
    if (error?.code === ATLAS_AUTHORED_DECISION_ERROR) throw error;
    fail('CORE_MEMORY_CARRIER_INVALID');
  }
}

export function preserveAtlasDecisionMemoryForProjectCopy(atlas, sourceProjectId, projectId) {
  data(atlas);
  if (own(atlas, 'authoredDecisionMemory') === undefined) return undefined;
  const previous = readAtlasAuthoredDecisionMemory(atlas, sourceProjectId);
  const next = { schemaVersion: ATLAS_AUTHORED_DECISION_MEMORY_SCHEMA, projectId,
    memory: createAtlasDecisionMemory({ projectId }),
    inheritedMemories: [...previous.inheritedMemories, ...(previous.memory.entries.length ? [previous.memory] : [])] };
  // No digest, source snapshot or candidate is rebound to the COPY project.
  return readAtlasAuthoredDecisionMemory({ authoredDecisionMemory: next }, projectId);
}

export function isCurrentAtlasAuthorFact(project, projectId, kind, id, fact, graphemeAligned) {
  if (!fact || typeof fact !== 'object' || Array.isArray(fact) || !isId(id) || fact.id !== id
    || fact.schemaVersion !== 'atlas.continuityFact.v1' || fact.projectId !== projectId
    || fact.ledgerKind !== kind || fact.source !== 'author' || typeof fact.factLabel !== 'string'
    || !fact.factLabel.trim() || typeof fact.factValue !== 'string' || !fact.factValue.trim()) return false;
  const scene = Object.hasOwn(project.scenes || {}, fact.sceneId) ? project.scenes[fact.sceneId] : null;
  const entity = Object.hasOwn(project.atlas?.entities || {}, fact.subjectEntityId) ? project.atlas.entities[fact.subjectEntityId] : null;
  if (!scene || scene.id !== fact.sceneId || typeof scene.text !== 'string' || !entity
    || entity.id !== fact.subjectEntityId || entity.mergeState === 'MERGED' || !isId(entity.id)) return false;
  if (!Array.isArray(fact.relatedEntityIds) || fact.relatedEntityIds.some(id => !Object.hasOwn(project.atlas.entities, id)
    || project.atlas.entities[id].id !== id || project.atlas.entities[id].mergeState === 'MERGED')) return false;
  if (kind === 'promise' && !['open', 'fulfilled', 'broken', 'unknown'].includes(fact.promiseState)) return false;
  const { sourceHash, ...body } = fact, anchor = fact.evidenceAnchor;
  if (typeof sourceHash !== 'string' || !sourceDigestPattern.test(sourceHash) || hashCanonicalValue(body) !== sourceHash) return false;
  return anchor && anchor.schemaVersion === 'atlas.evidenceAnchor.v1' && isId(anchor.anchorId)
    && anchor.projectId === projectId && anchor.sceneId === fact.sceneId && anchor.entityId === fact.subjectEntityId
    && Number.isSafeInteger(anchor.startOffset) && Number.isSafeInteger(anchor.endOffset)
    && anchor.startOffset >= 0 && anchor.endOffset > anchor.startOffset && anchor.endOffset <= scene.text.length
    && typeof anchor.quote === 'string' && anchor.quote.length > 0 && anchor.quote.length <= 4096
    && scene.text.slice(anchor.startOffset, anchor.endOffset) === anchor.quote
    && anchor.quoteHash === hashCanonicalValue(anchor.quote) && anchor.sceneTextHash === hashCanonicalValue(scene.text)
    && typeof graphemeAligned === 'function' && graphemeAligned(scene.text, anchor.startOffset, anchor.endOffset) === true;
}

export function readAtlasAuthorBookSnapshot(project, projectId) {
  if (project.revisionScope !== 'WHOLE_PROJECT') fail('CURRENT_WHOLE_PROJECT_REQUIRED');
  const sceneOrder = project.sceneOrder;
  if (!Array.isArray(sceneOrder) || !project.scenes || Object.keys(project.scenes).length !== sceneOrder.length) fail('SCENE_ORDER_COVERAGE_INVALID');
  return createAtlasBookSnapshotFromRevisionBridge({ schemaVersion: project.revisionBridgeSchemaVersion,
    revisionScope: project.revisionScope, projectId, projectRevisionId: project.projectRevisionId,
    manifestRevision: project.manifestRevision, sceneOrder,
    scenesById: Object.fromEntries(sceneOrder.map(id => [id, { sceneId: project.scenes[id]?.id,
      title: project.scenes[id]?.title, text: project.scenes[id]?.text, sceneRevision: project.scenes[id]?.sceneRevision }])) },
  Object.fromEntries(sceneOrder.map(id => [id, [project.scenes[id]?.sceneRevision]])));
}

// Only trusted Core state and an existing Core grapheme predicate enter here.
// Caller payloads cannot supply snapshots, publications, queues or memory.
export function buildAtlasAuthorDecisionContext(coreState, projectId, graphemeAligned) {
  assertAtlasAuthoredDecisionCoreState(coreState);
  const project = coreState?.data?.projects?.[projectId];
  if (!project || project.id !== projectId) fail('PROJECT_NOT_FOUND');
  const authored = readAtlasAuthoredDecisionMemory(project.atlas, projectId);
  const snapshot = readAtlasAuthorBookSnapshot(project, projectId);
  const generation = coreState.data.lastCommandId;
  if (!Number.isSafeInteger(generation) || generation < 1 || generation >= Number.MAX_SAFE_INTEGER) fail('CURRENT_GENERATION_INVALID');
  const eligible = [], anchors = new Map(), conflicts = new Set(); let totalFactCount = 0;
  for (const kind of KINDS) {
    const ledger = project.atlas?.continuityFactLedgers?.[kind];
    if (ledger === undefined) continue;
    if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)) fail('FACT_LEDGER_INVALID');
    for (const [id, fact] of Object.entries(ledger)) {
      totalFactCount++;
      if (!isCurrentAtlasAuthorFact(project, projectId, kind, id, fact, graphemeAligned)) continue;
      const anchor = fact.evidenceAnchor, hash = hashCanonicalValue(anchor);
      if (anchors.has(anchor.anchorId) && anchors.get(anchor.anchorId) !== hash) conflicts.add(anchor.anchorId);
      anchors.set(anchor.anchorId, hash); eligible.push(fact);
    }
  }
  const facts = eligible.filter(fact => !conflicts.has(fact.evidenceAnchor.anchorId));
  if (facts.length > 256) fail('CANDIDATE_BOUND_EXCEEDED');
  const candidates = facts.map(fact => ({ candidateKey: `${fact.ledgerKind}:${fact.id}`, candidateKind: 'AUTHOR_FACT_REVIEW',
    entityId: fact.subjectEntityId, evidence: [
      { evidenceId: `fact:${fact.ledgerKind}:${fact.id}`, evidenceDigest: `sha256:${fact.sourceHash}` },
      { evidenceId: `anchor:${fact.evidenceAnchor.anchorId}`, evidenceDigest: digest(fact.evidenceAnchor) },
      { evidenceId: `scene:${fact.sceneId}`, evidenceDigest: project.scenes[fact.sceneId].sceneRevision },
    ], summary: { factId: fact.id, ledgerKind: fact.ledgerKind, sceneId: fact.sceneId, label: fact.factLabel, claim: fact.factValue } }));
  const job = createAtlasProjectorJob({ snapshot, projectorId: PROJECTOR, generation });
  const result = runAtlasProjectorJob(job, () => ({ decisionCandidates: candidates }));
  const published = createAtlasProjectorPublicationCell().publish({ activeJob: job, currentGeneration: generation, currentSnapshot: snapshot, result });
  if (!published.published) fail('CURRENT_PUBLICATION_REFUSED');
  const queue = buildAtlasDecisionCandidateQueue([published.current]);
  if (queue.discardedCount !== 0 || queue.candidates.length !== facts.length) fail('INCOMPLETE_CANDIDATE_QUEUE');
  const review = buildAtlasReviewCenter({ candidateQueue: queue, currentGeneration: generation, currentSnapshot: snapshot, decisionMemory: authored.memory });
  return freeze({ authored, snapshot, generation, queue, review, facts, totalFactCount, unavailableFactCount: totalFactCount - facts.length });
}

export function recordAtlasAuthoredDecision(coreState, payload, graphemeAligned) {
  validateAtlasAuthorDecisionIntent(payload);
  const current = buildAtlasAuthorDecisionContext(coreState, payload.projectId, graphemeAligned);
  if (payload.projectRevisionId !== current.snapshot.projectRevisionId || payload.snapshotId !== current.snapshot.snapshotId
    || payload.generation !== current.generation || payload.memoryDigest !== current.authored.memory.memoryDigest) fail('CURRENT_CONTEXT_CHANGED');
  const candidate = current.queue.candidates.find(row => row.candidateId === payload.candidateId);
  if (!candidate || candidate.summary.factId !== payload.factId || candidate.summary.ledgerKind !== payload.ledgerKind) fail('CURRENT_FACT_CANDIDATE_REQUIRED');
  const result = recordAtlasDecision({ candidateId: payload.candidateId, candidateQueue: current.queue,
    currentGeneration: current.generation, currentSnapshot: current.snapshot, decisionMemory: current.authored.memory,
    decision: { disposition: payload.disposition, reason: payload.reason } });
  if (!result.accepted) fail(result.reason);
  const next = { ...current.authored, memory: result.memory };
  readAtlasAuthoredDecisionMemory({ authoredDecisionMemory: next }, payload.projectId);
  return freeze({ authored: next, decision: result.decision, code: result.code });
}

export function buildAtlasAuthorDecisionProjection(coreState, projectId, graphemeAligned, rowLimit = 16) {
  const project = coreState?.data?.projects?.[projectId];
  const authored = readAtlasAuthoredDecisionMemory(project?.atlas, projectId);
  const limit = Number.isSafeInteger(rowLimit) ? Math.max(1, Math.min(40, rowLimit)) : 16;
  const history = authored.memory.entries.slice(-32).reverse();
  const inherited = authored.inheritedMemories.flatMap(memory => memory.entries.map(entry => ({ projectId: memory.projectId, entry })));
  const base = { schemaVersion: 'derived.atlas.authorDecisionMemory.v1', projectId, state: 'unavailable', reason: '', context: null,
    totalCount: null, unavailableFactCount: null, visibleCount: 0, omittedCount: 0, rows: [],
    historyCount: authored.memory.entries.length, historyOmittedCount: Math.max(0, authored.memory.entries.length - history.length),
    history: history.map(entry => ({ ...entry, sourceComparison: 'UNAVAILABLE', recordedSnapshotCurrent: false })),
    inheritedHistoryCount: inherited.length, inheritedHistoryOmittedCount: Math.max(0, inherited.length - 32),
    inheritedHistory: inherited.slice(-32).reverse() };
  try {
    const current = buildAtlasAuthorDecisionContext(coreState, projectId, graphemeAligned);
    const factByKey = new Map(current.facts.map(fact => [`${fact.ledgerKind}:${fact.id}`, fact]));
    const candidateByKey = new Map(current.queue.candidates.map(candidate => [candidate.candidateKey, candidate]));
    const latest = new Map(authored.memory.entries.map(entry => [entry.candidate.candidateKey, entry]));
    const comparison = entry => {
      const candidate = candidateByKey.get(entry.candidate.candidateKey);
      return !candidate ? 'UNAVAILABLE' : computeAtlasEvidenceDelta({ beforeEvidence: entry.candidate.evidence,
        afterEvidence: candidate.evidence }).summary.hasDelta ? 'CHANGED' : 'UNCHANGED';
    };
    const rows = current.review.items.map(item => {
      const fact = factByKey.get(item.candidate.candidateKey), lastDecision = latest.get(item.candidate.candidateKey) || null;
      return { factId: fact.id, ledgerKind: fact.ledgerKind, sceneId: fact.sceneId, entityId: fact.subjectEntityId,
        label: fact.factLabel, claim: fact.factValue, evidence: fact.evidenceAnchor, candidateId: item.candidate.candidateId,
        reviewStatus: item.reviewStatus, decisionEligible: item.decisionEligible, lastDecision,
        sourceComparison: lastDecision ? comparison(lastDecision) : 'NOT_RECORDED',
        recordedSnapshotCurrent: lastDecision?.candidate.candidateId === item.candidate.candidateId };
    });
    return freeze({ ...base, state: rows.length ? 'ready' : 'empty',
      context: { projectRevisionId: current.snapshot.projectRevisionId, snapshotId: current.snapshot.snapshotId,
        generation: current.generation, memoryDigest: authored.memory.memoryDigest, queueDigest: current.queue.queueDigest },
      totalCount: rows.length, unavailableFactCount: current.unavailableFactCount, visibleCount: Math.min(rows.length, limit),
      omittedCount: Math.max(0, rows.length - limit), rows: rows.slice(0, limit),
      history: history.map(entry => ({ ...entry, sourceComparison: comparison(entry),
        recordedSnapshotCurrent: candidateByKey.get(entry.candidate.candidateKey)?.candidateId === entry.candidate.candidateId })) });
  } catch (error) {
    if (typeof error?.code !== 'string' || !error.code.startsWith('E_ATLAS_')) throw error;
    return freeze({ ...base, reason: error.code === ATLAS_AUTHORED_DECISION_ERROR ? error.message : error.code });
  }
}
