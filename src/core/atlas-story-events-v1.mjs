import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { readAtlasAuthoredTimeKnowledgeOwnData } from './atlas-authored-time-knowledge-v1.mjs';

export const ATLAS_STORY_EVENT_COMMAND = 'atlas.storyEvent.record';
export const ATLAS_STORY_EVENT_ERROR = 'E_ATLAS_STORY_EVENT_INVALID';
export const ATLAS_STORY_EVENT_SOURCE_STALE = 'E_ATLAS_STORY_EVENT_SOURCE_STALE';
export const ATLAS_STORY_EVENT_RECOVERY_REQUIRED = 'E_ATLAS_STORY_EVENT_RECOVERY_REQUIRED';
const schema = 'atlas.storyEvents.v1';
const rangeKeys = ['sceneId', 'sceneRevision', 'sceneTextHash', 'startOffset', 'endOffset', 'quoteHash'];
const limits = Object.freeze({ records: 256, revisions: 128, bytes: 4 * 1024 * 1024, quote: 4096 });

function refuse(reason, code = ATLAS_STORY_EVENT_ERROR) {
  throw Object.assign(new Error(reason), { code });
}

function dataObject(value) {
  return value !== null && typeof value === 'object'
    && [null, Object.prototype].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).every(key => {
      const field = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === 'string' && !['__proto__', 'prototype', 'constructor'].includes(key)
        && field.enumerable && Object.hasOwn(field, 'value');
    });
}

function exact(value, keys) {
  return dataObject(value) && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key));
}

const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,255}$/u.test(value)
  && !['prototype', 'constructor'].includes(value);
const sceneId = value => typeof value === 'string' && /^tree-node-[a-f0-9]{32}$/u.test(value);
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const revision = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
const label = value => typeof value === 'string' && value.length > 0 && value.length <= 200
  && value.trim() === value && !/[\u0000-\u001f\u007f\p{Surrogate}]/u.test(value);

function validRange(source) {
  return sceneId(source.sceneId) && revision(source.sceneRevision) && digest(source.sceneTextHash)
    && Number.isSafeInteger(source.startOffset) && Number.isSafeInteger(source.endOffset)
    && source.startOffset >= 0 && source.endOffset > source.startOffset
    && source.endOffset - source.startOffset <= limits.quote && digest(source.quoteHash);
}

export function validateAtlasStoryEventIntent(input) {
  if (!exact(input, ['projectId', 'operation', 'eventId', 'expectedManifestRevision', 'expectedRecordHash', 'label', 'source'])
    || !id(input.projectId) || !id(input.eventId) || !label(input.label)
    || !revision(input.expectedManifestRevision) || !['CONFIRM', 'CORRECT'].includes(input.operation)
    || (input.operation === 'CONFIRM' ? input.expectedRecordHash !== 'NONE' : !digest(input.expectedRecordHash))
    || !exact(input.source, rangeKeys) || !validRange(input.source)) refuse('STORY_EVENT_INTENT_INVALID');
}

export function validateAtlasStoryEventFragment(input) {
  if (!exact(input, ['manifestRevision', ...rangeKeys]) || !revision(input.manifestRevision) || !validRange(input)) {
    refuse('STORY_EVENT_FRAGMENT_INVALID');
  }
}

function quoteFromScene(scene, source, aligned) {
  if (!scene || scene.id !== source.sceneId || scene.sceneRevision !== source.sceneRevision || typeof scene.text !== 'string'
    || source.endOffset > scene.text.length || !aligned(scene.text, source.startOffset, source.endOffset)) return null;
  const quote = scene.text.slice(source.startOffset, source.endOffset);
  return hashCanonicalValue(scene.text) === source.sceneTextHash && hashCanonicalValue(quote) === source.quoteHash ? quote : null;
}

export function captureAtlasStoryEventSource(project, scope, aligned) {
  if (!project || project.manifestRevision !== scope.manifestRevision) {
    refuse('STORY_EVENT_MANIFEST_STALE', ATLAS_STORY_EVENT_SOURCE_STALE);
  }
  const { manifestRevision, ...source } = scope;
  const quote = quoteFromScene(project.scenes?.[source.sceneId], source, aligned);
  if (quote === null) refuse('STORY_EVENT_FRAGMENT_STALE', ATLAS_STORY_EVENT_SOURCE_STALE);
  return { projectId: project.id, manifestRevision, ...source, quote };
}

export function readAtlasStoryEvents(atlas, projectId) {
  const store = readAtlasAuthoredTimeKnowledgeOwnData(atlas, 'storyEvents');
  if (store === undefined && !Object.hasOwn(atlas ?? {}, 'storyEvents')) return { schemaVersion: schema, records: {} };
  if (!exact(store, ['schemaVersion', 'records']) || store.schemaVersion !== schema || !dataObject(store.records)
    || Object.keys(store.records).length > limits.records) refuse('STORY_EVENT_STORE_INVALID');
  const operations = new Set();
  for (const [eventId, record] of Object.entries(store.records)) {
    if (!id(eventId) || !exact(record, ['eventId', 'projectId', 'origin', 'source', 'versions'])
      || record.eventId !== eventId || record.projectId !== projectId) refuse('STORY_EVENT_OWNER_INVALID');
    const { origin, source, versions } = record;
    if (!exact(origin, ['projectId', 'manifestRevision', 'anchorId', 'quote', ...rangeKeys]) || !id(origin.projectId)
      || !revision(origin.manifestRevision) || !validRange(origin)
      || typeof origin.quote !== 'string' || origin.quote.length !== origin.endOffset - origin.startOffset
      || hashCanonicalValue(origin.quote) !== origin.quoteHash
      || origin.anchorId !== originAnchorId(origin, eventId)) refuse('STORY_EVENT_ORIGIN_INVALID');
    if (source !== null && (!exact(source, rangeKeys) || !validRange(source)
      || rangeKeys.some(key => key !== 'sceneId' && source[key] !== origin[key])
      || (projectId === origin.projectId && source.sceneId !== origin.sceneId))) refuse('STORY_EVENT_SOURCE_INVALID');
    if (projectId === origin.projectId && source === null) refuse('STORY_EVENT_SOURCE_MISSING');
    if (!Array.isArray(versions) || Object.getPrototypeOf(versions) !== Array.prototype || !versions.length
      || versions.length > limits.revisions || Reflect.ownKeys(versions).length !== versions.length + 1) refuse('STORY_EVENT_HISTORY_INVALID');
    let previousHash = 'NONE', sequence = 0;
    for (let i = 0; i < versions.length; i++) {
      const field = Object.getOwnPropertyDescriptor(versions, String(i));
      const version = field?.enumerable && field.value;
      if (!exact(version, ['operation', 'label', 'projectId', 'actorId', 'opId', 'commandSeq', 'previousHash'])
        || version.operation !== (i === 0 ? 'CONFIRM' : 'CORRECT') || !label(version.label)
        || !id(version.projectId) || i === 0 && version.projectId !== origin.projectId
        || !id(version.actorId) || !id(version.opId) || operations.has(version.projectId + '/' + version.opId)
        || !Number.isSafeInteger(version.commandSeq) || version.commandSeq <= sequence
        || version.previousHash !== previousHash) refuse('STORY_EVENT_VERSION_INVALID');
      operations.add(version.projectId + '/' + version.opId);
      sequence = version.commandSeq;
      previousHash = hashCanonicalValue(version);
    }
  }
  if (new TextEncoder().encode(JSON.stringify(store)).length > limits.bytes) refuse('STORY_EVENT_STORE_BUDGET');
  return store;
}

export function assertAtlasStoryEventCoreState(state) {
  const projects = readAtlasAuthoredTimeKnowledgeOwnData(readAtlasAuthoredTimeKnowledgeOwnData(state, 'data'), 'projects');
  for (const key of Reflect.ownKeys(projects ?? {})) {
    const project = readAtlasAuthoredTimeKnowledgeOwnData(projects, key);
    const atlas = readAtlasAuthoredTimeKnowledgeOwnData(project, 'atlas');
    if (!Object.hasOwn(atlas ?? {}, 'storyEvents')) continue;
    if (readAtlasAuthoredTimeKnowledgeOwnData(project, 'id') !== key) refuse('STORY_EVENT_OWNER_INVALID');
    readAtlasStoryEvents(atlas, key);
  }
}

function originAnchorId(origin, eventId) {
  return 'story-event-anchor:' + hashCanonicalValue([origin.projectId, eventId, origin.sceneId, origin.sceneRevision,
    origin.startOffset, origin.endOffset, origin.quoteHash]);
}

export function recordAtlasStoryEvent(state, intent, authority, aligned) {
  validateAtlasStoryEventIntent(intent);
  if (!exact(authority, ['projectId', 'actorId', 'opId']) || authority.projectId !== intent.projectId
    || !id(authority.actorId) || !id(authority.opId)) refuse('STORY_EVENT_TRUSTED_OPERATION_REQUIRED');
  const project = state.data.projects[intent.projectId];
  if (project?.atlas?.schemaVersion !== 'atlas.author.v1') refuse('STORY_EVENT_PROJECT_REQUIRED');
  const current = captureAtlasStoryEventSource(project, { manifestRevision: intent.expectedManifestRevision, ...intent.source }, aligned);
  const store = readAtlasStoryEvents(project.atlas, project.id);
  const old = Object.hasOwn(store.records, intent.eventId) ? store.records[intent.eventId] : null;
  if (intent.operation === 'CONFIRM' ? old !== null : !old || hashCanonicalValue(old) !== intent.expectedRecordHash
    || !old.source || hashCanonicalValue(old.source) !== hashCanonicalValue(intent.source)) refuse('STORY_EVENT_RECORD_STALE');
  const version = { operation: intent.operation, label: intent.label, projectId: authority.projectId, actorId: authority.actorId,
    opId: authority.opId, commandSeq: state.data.lastCommandId + 1,
    previousHash: old ? hashCanonicalValue(old.versions.at(-1)) : 'NONE' };
  const record = old ? { ...old, versions: [...old.versions, version] } : {
    eventId: intent.eventId, projectId: project.id, origin: { ...current, anchorId: originAnchorId(current, intent.eventId) },
    source: { ...intent.source }, versions: [version],
  };
  return readAtlasStoryEvents({ storyEvents: { ...store, records: { ...store.records, [record.eventId]: record } } }, project.id);
}

export function projectAtlasStoryEvents(project, fragment, rowLimit, aligned) {
  const empty = { state: 'unavailable', projectId: project.id, fragment: null, rows: [], totalCount: null };
  try {
    validateAtlasStoryEventFragment(fragment);
    const current = captureAtlasStoryEventSource(project, fragment, aligned);
    const store = readAtlasStoryEvents(project.atlas, project.id);
    const rows = [];
    let unavailable = 0;
    for (const record of Object.values(store.records)) {
      const { source, origin, versions } = record;
      if (!source) {
        unavailable++;
        continue;
      }
      if (source.sceneId !== fragment.sceneId || source.startOffset < fragment.startOffset || source.endOffset > fragment.endOffset) continue;
      if (quoteFromScene(project.scenes[source.sceneId], source, aligned) !== origin.quote) {
        unavailable++;
        continue;
      }
      rows.push({ eventId: record.eventId, label: versions.at(-1).label, recordHash: hashCanonicalValue(record),
        origin: { ...origin, actorId: versions[0].actorId, opId: versions[0].opId },
        evidence: { ...source, quote: origin.quote, anchorId: origin.anchorId, evidenceState: 'current' } });
    }
    rows.sort((a, b) => a.evidence.startOffset - b.evidence.startOffset || a.eventId.localeCompare(b.eventId, 'en'));
    return { projectId: project.id, fragment, quote: current.quote,
      state: unavailable ? 'partial' : 'ready', rows: rows.slice(0, rowLimit), totalCount: rows.length, unavailable };
  } catch (error) {
    if (![ATLAS_STORY_EVENT_ERROR, ATLAS_STORY_EVENT_SOURCE_STALE].includes(error.code)) throw error;
    return { ...empty, reason: error.code };
  }
}

export function copyAtlasStoryEvents(atlas, sourceProjectId, projectId, verifiedScenes, aligned) {
  if (!Object.hasOwn(atlas ?? {}, 'storyEvents')) return undefined;
  const original = readAtlasStoryEvents(atlas, sourceProjectId);
  const records = {};
  for (const [eventId, record] of Object.entries(original.records)) {
    const scene = record.source && verifiedScenes?.get(record.source.sceneId);
    const source = scene ? { ...record.source, sceneId: scene.id } : null;
    records[eventId] = { ...record, projectId,
      source: source && quoteFromScene(scene, source, aligned) === record.origin.quote ? source : null };
  }
  return readAtlasStoryEvents({ storyEvents: { ...original, records } }, projectId);
}
