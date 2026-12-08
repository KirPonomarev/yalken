import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { createAtlasBookSnapshot } from './atlas-book-snapshot-v1.mjs';
import { compileAtlasTimeKnowledge, ATLAS_KNOWLEDGE_STATE, ATLAS_KNOWLEDGE_MODALITY, ATLAS_TIME_CERTAINTY, ATLAS_TIME_KNOWLEDGE_MAX_ORDINAL, ATLAS_TIME_KNOWLEDGE_MAX_CELLS } from './atlas-time-knowledge-v1.mjs';
// Explicit author records in the existing Atlas project domain. No I/O or inference.
export const ATLAS_AUTHORED_TIME_KNOWLEDGE_SCHEMA = 'atlas.authoredTimeKnowledge.v1';
const ERROR = 'E_ATLAS_AUTHORED_TIME_KNOWLEDGE_INVALID';
const STATES = Object.values(ATLAS_KNOWLEDGE_STATE);
const MODALITIES = Object.values(ATLAS_KNOWLEDGE_MODALITY);
const CONTENT_KEYS = ['epistemicState', 'modality', 'storyTime', 'knowledgeTime'];
function fail(reason) { throw Object.assign(new Error(reason), { code: ERROR }); }
// A standard intrinsic prototype can belong to another JS realm. Check its
// native constructor and prototype back-reference without executing that code.
function intrinsicPrototype(prototype, constructor) {
  if (!prototype) return false;
  const serialization = Object.getOwnPropertyDescriptor(prototype, 'toJSON');
  if (serialization && (!Object.hasOwn(serialization, 'value') || typeof serialization.value === 'function')) return false;
  // The host intrinsics are the trusted runtime baseline. A foreign intrinsic
  // must also retain its standard descriptor structure, not only its identity.
  if (prototype === constructor.prototype) return true;
  const ownConstructor = Object.getOwnPropertyDescriptor(prototype, 'constructor');
  const actual = ownConstructor && Object.hasOwn(ownConstructor, 'value') ? ownConstructor.value : null;
  const sameFunction = (left, right) => left === right || typeof left === 'function' && typeof right === 'function'
    && Function.prototype.toString.call(left) === Function.prototype.toString.call(right);
  if (typeof actual !== 'function' || Object.getOwnPropertyDescriptor(actual, 'prototype')?.value !== prototype
    || !sameFunction(actual, constructor)) return false;
  const keys = Reflect.ownKeys(prototype), baseline = Object.getOwnPropertyDescriptors(constructor.prototype);
  if (keys.length !== Reflect.ownKeys(baseline).length) return false;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key), expected = baseline[key];
    if (!expected || Object.hasOwn(descriptor, 'value') !== Object.hasOwn(expected, 'value')) return false;
    if (Object.hasOwn(expected, 'value')) {
      if (typeof descriptor.value !== typeof expected.value
        || typeof expected.value === 'function' && !sameFunction(descriptor.value, expected.value)) return false;
    } else if (!sameFunction(descriptor.get, expected.get) || !sameFunction(descriptor.set, expected.set)) return false;
  }
  return true;
}
function plainPrototype(prototype) {
  return prototype === null || Object.getPrototypeOf(prototype) === null && intrinsicPrototype(prototype, Object);
}
function dataPrototype(value) {
  const prototype = Object.getPrototypeOf(value);
  return Array.isArray(value)
    ? intrinsicPrototype(prototype, Array) && plainPrototype(Object.getPrototypeOf(prototype))
    : plainPrototype(prototype);
}
// This feature's data-only boundary is validation, not a serializer. No string
// analysis, normalization, I/O, caching or borrowed interchange size policy.
// Shared acyclic references are legal; only ancestor cycles are rejected.
export function assertAtlasAuthoredTimeKnowledgeDataCarrier(value) {
  if (value === undefined) return; // Absent optional carrier, not an authored value.
  const ancestors = new Set(), completed = new WeakSet(), pending = [{ value, exit: false }];
  while (pending.length) {
    const item = pending.pop(), current = item.value;
    if (item.exit) { ancestors.delete(current); completed.add(current); continue; }
    if (current === null || typeof current === 'string' || typeof current === 'boolean') continue;
    if (typeof current === 'number' && Number.isFinite(current)) continue;
    if (!current || typeof current !== 'object' || !dataPrototype(current)) fail('AUTHOR_TIME_CARRIER_DATA_REQUIRED');
    if (ancestors.has(current)) fail('AUTHOR_TIME_CARRIER_CYCLE');
    if (completed.has(current)) continue;
    const descriptors = Object.getOwnPropertyDescriptors(current), keys = Reflect.ownKeys(descriptors), array = Array.isArray(current);
    if (keys.some(key => typeof key !== 'string')) fail('AUTHOR_TIME_CARRIER_SYMBOL');
    const length = array ? descriptors.length?.value : null;
    if (array && (!Number.isSafeInteger(length) || keys.length !== length + 1)) fail('AUTHOR_TIME_CARRIER_ARRAY');
    ancestors.add(current); pending.push({ value: current, exit: true });
    for (const key of keys) {
      const descriptor = descriptors[key];
      if (array && key === 'length') continue;
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
        || array && (!/^(0|[1-9][0-9]*)$/u.test(key) || Number(key) >= length)) fail('AUTHOR_TIME_CARRIER_ACCESSOR_OR_HIDDEN');
      pending.push({ value: descriptor.value, exit: false });
    }
  }
}
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !dataPrototype(value)) fail('PLAIN_AUTHOR_TIME_DATA_REQUIRED');
  const names = Reflect.ownKeys(value);
  if (names.length !== keys.length || names.some(key => typeof key !== 'string' || !keys.includes(key))) fail('AUTHOR_TIME_KEYS_INVALID');
  for (const name of names) {
    const d = Object.getOwnPropertyDescriptor(value, name);
    if (!d?.enumerable || !Object.hasOwn(d, 'value')) fail('AUTHOR_TIME_ACCESSOR_OR_HIDDEN_DATA');
  }
}
function coordinate(value) {
  exact(value, ['certainty', 'ordinal']);
  if (!Object.values(ATLAS_TIME_CERTAINTY).includes(value.certainty)) fail('AUTHOR_TIME_CERTAINTY_INVALID');
  if (value.certainty === 'UNKNOWN' ? value.ordinal !== null
    : !Number.isSafeInteger(value.ordinal) || value.ordinal < 0 || value.ordinal > ATLAS_TIME_KNOWLEDGE_MAX_ORDINAL) fail('AUTHOR_TIME_ORDINAL_INVALID');
  return { certainty: value.certainty, ordinal: value.ordinal };
}
function content(value) {
  if (!STATES.includes(value.epistemicState) || !MODALITIES.includes(value.modality)) fail('AUTHOR_KNOWLEDGE_DECISION_INVALID');
  return { epistemicState: value.epistemicState, modality: value.modality,
    storyTime: coordinate(value.storyTime), knowledgeTime: coordinate(value.knowledgeTime) };
}
export function readAtlasAuthoredTimeKnowledgeIntent(payload) {
  if (payload === null || typeof payload !== 'object') return null;
  assertAtlasAuthoredTimeKnowledgeDataCarrier(payload);
  const value = readAtlasAuthoredTimeKnowledgeOwnData(payload, 'timeKnowledge');
  const descriptor = Object.getOwnPropertyDescriptor(payload, 'timeKnowledge');
  if (!descriptor) {
    if (payload && 'timeKnowledge' in payload) fail('AUTHOR_TIME_INHERITED_INTENT');
    return null;
  }
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('AUTHOR_TIME_INTENT_ACCESSOR');
  exact(value, ['schemaVersion', ...CONTENT_KEYS]);
  if (value.schemaVersion !== 'atlas.authoredTimeKnowledgeIntent.v1') fail('AUTHOR_TIME_INTENT_VERSION');
  return content(value);
}
export function readAtlasAuthoredTimeKnowledgeRecords(atlas) {
  const wrapper = readAtlasAuthoredTimeKnowledgeOwnData(atlas, 'authoredTimeKnowledge');
  if (!atlas || !Object.hasOwn(atlas, 'authoredTimeKnowledge')) return {};
  exact(wrapper, ['schemaVersion', 'recordsByFactId']);
  if (wrapper.schemaVersion !== ATLAS_AUTHORED_TIME_KNOWLEDGE_SCHEMA) fail('AUTHOR_TIME_RECORDS_VERSION');
  const raw = wrapper.recordsByFactId;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
    || !dataPrototype(raw)) fail('AUTHOR_TIME_RECORD_MAP_INVALID');
  const ids = Reflect.ownKeys(raw);
  if (ids.length > ATLAS_TIME_KNOWLEDGE_MAX_CELLS) fail('AUTHOR_TIME_RECORD_LIMIT');
  const records = Object.create(null);
  for (const id of ids) {
    if (typeof id !== 'string' || !id || id.length > 256 || id !== id.trim() || id !== id.normalize('NFC')
      || /[\u0000-\u001f\u007f]/u.test(id)) fail('AUTHOR_TIME_FACT_ID_INVALID');
    const d = Object.getOwnPropertyDescriptor(raw, id);
    if (!d.enumerable || !Object.hasOwn(d, 'value')) fail('AUTHOR_TIME_RECORD_ACCESSOR');
    const record = d.value;
    exact(record, ['factSourceHash', ...CONTENT_KEYS]);
    if (typeof record.factSourceHash !== 'string' || !/^[a-f0-9]{64}$/u.test(record.factSourceHash)) fail('AUTHOR_TIME_FACT_HASH_INVALID');
    records[id] = { factSourceHash: record.factSourceHash, ...content(record) };
  }
  return records;
}
export function appendAtlasAuthoredTimeKnowledgeRecord(records, factId, factSourceHash, context) {
  const result = { schemaVersion: ATLAS_AUTHORED_TIME_KNOWLEDGE_SCHEMA,
    recordsByFactId: { ...records, [factId]: { factSourceHash, ...context } } };
  readAtlasAuthoredTimeKnowledgeRecords({ authoredTimeKnowledge: result });
  return result;
}

// Inspect only the feature's raw carrier path; never evaluate an accessor or
// serializer to discover authored truth. Missing legacy data remains absent.
export function readAtlasAuthoredTimeKnowledgeOwnData(value, key) {
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value) || !dataPrototype(value)) fail('AUTHOR_TIME_CARRIER_INVALID');
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) {
    if (key in value) fail('AUTHOR_TIME_INHERITED_CARRIER');
    return undefined;
  }
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) fail('AUTHOR_TIME_CARRIER_ACCESSOR_OR_HIDDEN');
  return descriptor.value;
}
export function assertAtlasAuthoredTimeKnowledgeCoreState(state) {
  assertAtlasAuthoredTimeKnowledgeDataCarrier(state);
  const data = readAtlasAuthoredTimeKnowledgeOwnData(state, 'data');
  const projects = readAtlasAuthoredTimeKnowledgeOwnData(data, 'projects');
  if (projects === null || typeof projects !== 'object') return;
  // normalizeState copies every held project, so validation has that same scope.
  for (const id of Reflect.ownKeys(projects)) {
    if (typeof id !== 'string') fail('AUTHOR_TIME_PROJECT_CARRIER_INVALID');
    const project = readAtlasAuthoredTimeKnowledgeOwnData(projects, id);
    const atlas = readAtlasAuthoredTimeKnowledgeOwnData(project, 'atlas');
    readAtlasAuthoredTimeKnowledgeRecords(atlas);
  }
}

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function isContinuityId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

export function isCurrentAuthoredContinuityFact(project, projectId, id, fact, ledgerKind, graphemeBoundary) {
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
    && graphemeBoundary(text, anchor.startOffset, anchor.endOffset) === true;
}

export function buildAuthoredTimeKnowledgeInput(project, projectId, graphemeBoundary) {
  const ledger = isPlainObject(project.atlas?.continuityFactLedgers?.knowledge) ? project.atlas.continuityFactLedgers.knowledge : {};
  const rawRecords = project.atlas?.authoredTimeKnowledge?.recordsByFactId;
  const totalRecords = new Set([...Object.keys(ledger), ...Object.keys(isPlainObject(rawRecords) ? rawRecords : {})]).size;
  const unknown = reason => ({ input: null, cellsById: new Map(), factsById: new Map(), recordsById: new Map(), totalCount: 0,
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
      if (!isCurrentAuthoredContinuityFact(project, projectId, id, fact, 'knowledge', graphemeBoundary) || record.factSourceHash !== fact.sourceHash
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
      recordsById: new Map([...factsById.keys()].map(id => [id, records[id]])),
      totalCount: timeKnowledgeProjection.cellCount, unknownCount, state: unknownCount ? 'partial' : 'ready',
      reason: unknownCount ? 'UNKNOWN_STALE_INVALID_OR_UNRECORDED_AUTHOR_TIME' : '' };
  } catch (error) { return unknown(error.code || 'UNKNOWN_AUTHOR_TIME_INPUT_INVALID'); }
}
