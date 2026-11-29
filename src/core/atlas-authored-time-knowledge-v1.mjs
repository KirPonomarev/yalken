import { ATLAS_KNOWLEDGE_STATE, ATLAS_KNOWLEDGE_MODALITY, ATLAS_TIME_CERTAINTY, ATLAS_TIME_KNOWLEDGE_MAX_ORDINAL, ATLAS_TIME_KNOWLEDGE_MAX_CELLS } from './atlas-time-knowledge-v1.mjs';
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
