import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { assertAtlasAuthoredTimeKnowledgeDataCarrier as data, readAtlasAuthoredTimeKnowledgeOwnData as own } from './atlas-authored-time-knowledge-v1.mjs';
import { isCurrentAtlasAuthorFact, readAtlasAuthorBookSnapshot } from './atlas-authored-decision-memory-v1.mjs';

export const OBJECT_CUSTODY_ERROR = 'E_ATLAS_OBJECT_CUSTODY_INVALID';
const schema = 'atlas.objectCustody.v1';
const maxEvents = 10_000;
const maxBytes = 16 * 1024 * 1024;
const hashPattern = /^[a-f0-9]{64}$/u;
const roles = ['fromEntityId', 'toEntityId', 'storyOrdinal'];
const anchorFields = ['anchorId', 'startOffset', 'endOffset', 'quote', 'quoteHash', 'sceneTextHash'];

function refuse(reason) {
  throw Object.assign(new Error(reason), { code: OBJECT_CUSTODY_ERROR });
}
function validId(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(value) && !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
}
function exact(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length ||
      !fields.every(key => Object.hasOwn(value, key))) refuse('INVALID_CUSTODY_FIELDS');
}
function checkRoles(record) {
  if (!validId(record.toEntityId) || (record.fromEntityId !== '' && !validId(record.fromEntityId)) ||
      record.toEntityId === record.fromEntityId) refuse('INVALID_CUSTODY_PARTICIPANTS');
  if (!Number.isSafeInteger(record.storyOrdinal) || record.storyOrdinal < 0 || record.storyOrdinal > 10_000_000) refuse('INVALID_CUSTODY_ORDER');
}
function isHash(value) {
  return typeof value === 'string' && hashPattern.test(value);
}
function checkAnchor(anchor) {
  exact(anchor, anchorFields);
  if (!validId(anchor.anchorId) || !Number.isSafeInteger(anchor.startOffset) || anchor.startOffset < 0 ||
      !Number.isSafeInteger(anchor.endOffset) || anchor.endOffset <= anchor.startOffset || typeof anchor.quote !== 'string' ||
      anchor.quote.length !== anchor.endOffset - anchor.startOffset || anchor.quote.length > 4096 ||
      !isHash(anchor.sceneTextHash) || anchor.quoteHash !== hashCanonicalValue(anchor.quote)) refuse('INVALID_CUSTODY_SOURCE');
}
export function readObjectCustodyIntent(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const intent = own(payload, 'objectCustody');
  if (intent === undefined && !Object.hasOwn(payload, 'objectCustody')) return null;
  data(intent);
  exact(intent, ['schemaVersion', 'expectedBookRevision', ...roles]);
  if (intent.schemaVersion !== 'atlas.objectCustodyIntent.v1') refuse('UNKNOWN_CUSTODY_INTENT_VERSION');
  if (typeof intent.expectedBookRevision !== 'string' || !/^sha256:[a-f0-9]{64}$/u.test(intent.expectedBookRevision)) refuse('CUSTODY_BOOK_REVISION_REQUIRED');
  checkRoles(intent);
  return { expectedBookRevision: intent.expectedBookRevision, fromEntityId: intent.fromEntityId, toEntityId: intent.toEntityId, storyOrdinal: intent.storyOrdinal };
}

function recordDigest(projectId, factId, content) {
  return hashCanonicalValue([schema, projectId, factId, content]);
}
export function readObjectCustody(atlas, projectId) {
  const domain = own(atlas, 'objectCustody');
  if (domain === undefined && (!atlas || !Object.hasOwn(atlas, 'objectCustody'))) return null;
  data(domain);
  exact(domain, ['schemaVersion', 'projectId', 'recordsByFactId']);
  if (domain.schemaVersion !== schema || domain.projectId !== projectId || !validId(projectId)) refuse('INVALID_CUSTODY_BOOK');
  const records = domain.recordsByFactId;
  if (!records || typeof records !== 'object' || Array.isArray(records) || Object.keys(records).length > maxEvents) refuse('INVALID_CUSTODY_HISTORY');
  for (const [factId, record] of Object.entries(records)) {
    exact(record, ['sourceProjectId', 'objectId', 'sceneId', 'factSourceHash', 'anchor', ...roles, 'recordHash']);
    const { recordHash, ...content } = record;
    if (!validId(factId) || !validId(record.sourceProjectId) || !validId(record.objectId) || !validId(record.sceneId) || !isHash(record.factSourceHash) ||
        !isHash(recordHash)) refuse('INVALID_CUSTODY_RECORD');
    checkRoles(record);
    checkAnchor(record.anchor);
    if (recordHash !== recordDigest(projectId, factId, content)) refuse('INVALID_CUSTODY_RECORD');
  }
  if (new TextEncoder().encode(JSON.stringify(domain)).byteLength > maxBytes) refuse('CUSTODY_STORAGE_BUDGET');
  return domain;
}
export function assertObjectCustodyState(state) {
  const projects = own(own(state, 'data'), 'projects');
  if (!projects) return;
  for (const key of Object.keys(projects)) {
    const project = own(projects, key), atlas = own(project, 'atlas');
    if (atlas && Object.hasOwn(atlas, 'objectCustody')) {
      if (own(project, 'id') !== key) refuse('INVALID_CUSTODY_BOOK');
      readObjectCustody(atlas, key);
    }
  }
}
function availableEntity(project, id, kind) {
  const entity = own(project.atlas?.entities, id);
  return entity?.id === id && entity.entityKind === kind && entity.mergeState !== 'MERGED' ? entity : null;
}

export function saveObjectCustody(project, projectId, fact, intent, expectedFactHash, aligned) {
  const domain = readObjectCustody(project.atlas, projectId);
  const existing = domain && Object.hasOwn(domain.recordsByFactId, fact.id) ? domain.recordsByFactId[fact.id] : null;
  if (!intent) {
    if (fact.ledgerKind === 'object' && existing) refuse('EXPLICIT_CUSTODY_REQUIRED_TO_UPDATE_THIS_FACT');
    return null;
  }
  let snapshot;
  try { snapshot = readAtlasAuthorBookSnapshot(project, projectId); } catch { refuse('CUSTODY_WHOLE_BOOK_REQUIRED'); }
  if (snapshot.projectRevisionId !== intent.expectedBookRevision) refuse('CUSTODY_BOOK_REVISION_CHANGED');
  if (!validId(fact.id) || fact.ledgerKind !== 'object' || !availableEntity(project, fact.subjectEntityId, 'object') ||
      !availableEntity(project, intent.toEntityId, 'character') ||
      (intent.fromEntityId && !availableEntity(project, intent.fromEntityId, 'character')) ||
      !isCurrentAtlasAuthorFact(project, projectId, 'object', fact.id, fact, aligned)) refuse('CUSTODY_REQUIRES_CURRENT_OBJECT_AND_CHARACTERS');
  if (Object.hasOwn(project.atlas.continuityFactLedgers?.object || {}, fact.id) && !expectedFactHash) refuse('CUSTODY_UPDATE_REQUIRES_FACT_REVISION');
  if (fact.factLabel.length > 4096 || fact.factValue.length > 16384 || typeof fact.note !== 'string' || fact.note.length > 4096) refuse('CUSTODY_FACT_TEXT_BUDGET');
  if (existing && (existing.objectId !== fact.subjectEntityId || existing.sceneId !== fact.sceneId)) refuse('CUSTODY_EVENT_IDENTITY_CHANGED');
  const anchor = Object.fromEntries(anchorFields.map(key => [key, fact.evidenceAnchor[key]]));
  const content = { sourceProjectId: projectId, objectId: fact.subjectEntityId, sceneId: fact.sceneId, factSourceHash: fact.sourceHash, anchor,
    fromEntityId: intent.fromEntityId, toEntityId: intent.toEntityId, storyOrdinal: intent.storyOrdinal };
  const record = { ...content, recordHash: recordDigest(projectId, fact.id, content) };
  const updated = { schemaVersion: schema, projectId, recordsByFactId: { ...domain?.recordsByFactId, [fact.id]: record } };
  return readObjectCustody({ objectCustody: updated }, projectId);
}
export function copyObjectCustody(atlas, copy, originalId, projectId) {
  const domain = readObjectCustody(atlas, originalId);
  if (!domain) return undefined;
  const recordsByFactId = {};
  for (const [factId, record] of Object.entries(domain.recordsByFactId)) {
    const original = atlas.continuityFactLedgers?.object?.[factId], copied = copy.continuityFactLedgers?.object?.[factId];
    const { recordHash, ...content } = record;
    // Rebind only a witnessed fact. An older app may have replaced or removed it.
    // Preserve its original source identity and quote through every later copy.
    if (record.sourceProjectId === originalId && original && copied && original.sourceHash === record.factSourceHash &&
        record.objectId === original.subjectEntityId && record.sceneId === original.sceneId) {
      content.sourceProjectId = projectId;
      content.factSourceHash = copied.sourceHash;
    }
    recordsByFactId[factId] = { ...content, recordHash: recordDigest(projectId, factId, content) };
  }
  return readObjectCustody({ objectCustody: { schemaVersion: schema, projectId, recordsByFactId } }, projectId);
}
export function projectObjectCustody(project, projectId, aligned) {
  const domain = readObjectCustody(project.atlas, projectId);
  if (!domain) return null;
  let complete = true;
  try { readAtlasAuthorBookSnapshot(project, projectId); } catch { complete = false; }
  return Object.entries(domain.recordsByFactId).map(([eventId, record]) => {
    const { objectId, sceneId, toEntityId, fromEntityId, storyOrdinal } = record;
    const fact = own(project.atlas.continuityFactLedgers?.object, eventId);
    const object = availableEntity(project, objectId, 'object');
    const from = fromEntityId && availableEntity(project, fromEntityId, 'character');
    const to = availableEntity(project, toEntityId, 'character');
    const current = complete && record.sourceProjectId === projectId && object && to && (!fromEntityId || from) && fact?.sourceHash === record.factSourceHash &&
      fact?.subjectEntityId === objectId && fact.sceneId === sceneId &&
      anchorFields.every(key => fact.evidenceAnchor?.[key] === record.anchor[key]) && isCurrentAtlasAuthorFact(project, projectId, 'object', eventId, fact, aligned);
    return { eventId, projectId, objectId, fromEntityId, toEntityId, sceneId, storyOrdinal,
      expectedFactHash: current ? hashCanonicalValue(fact) : '', factLabel: current ? fact.factLabel : '', factValue: current ? fact.factValue : '',
      relatedEntityIds: current ? fact.relatedEntityIds : [], note: current ? fact.note : '',
      objectName: object?.name || '', fromName: from?.name || '', toName: to?.name || '', sceneName: project.scenes?.[sceneId]?.title || '',
      evidenceAnchor: { ...record.anchor, sceneId, evidenceState: current ? 'current' : 'stale' } };
  });
}
