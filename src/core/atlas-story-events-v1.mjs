import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { ATLAS_TIME_KNOWLEDGE_MAX_ORDINAL } from './atlas-time-knowledge-v1.mjs';
import { readAtlasAuthoredTimeKnowledgeOwnData } from './atlas-authored-time-knowledge-v1.mjs';

export const ATLAS_STORY_EVENT_COMMAND = 'atlas.storyEvent.record';
export const ATLAS_STORY_EVENT_ERROR = 'E_ATLAS_STORY_EVENT_INVALID';
export const ATLAS_STORY_EVENT_SOURCE_STALE = 'E_ATLAS_STORY_EVENT_SOURCE_STALE';
export const ATLAS_STORY_EVENT_RECOVERY_REQUIRED = 'E_ATLAS_STORY_EVENT_RECOVERY_REQUIRED';
const schema = 'atlas.storyEvents.v1';
export const ATLAS_STORY_EVENT_INTENT_V2 = 'atlas.storyEventIntent.v2';
const versionSchema = 'atlas.storyEventVersion.v2';
const intentKeys = ['projectId', 'operation', 'eventId', 'expectedManifestRevision', 'expectedRecordHash', 'source'];
const versionKeys = ['operation', 'label', 'projectId', 'actorId', 'opId', 'commandSeq', 'previousHash'];
const calendarChoiceKeys = ['calendarId', 'ruleId', 'date'];
const calendarBasisKeys = ['definitionHash', 'definitionSourceHash', 'definitionSequence', 'ruleHash'];
const calendarChoiceLimit = 64;
const GREGORIAN_MONTH_STARTS = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];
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

export function gregorianDayIndex(value) {
  if (typeof value !== 'string' || value.length !== 10) return null;
  const date = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/u.exec(value);
  if (!date) return null;
  const [, yearText, monthText, dayText] = date;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthLength = GREGORIAN_MONTH_STARTS[month] - GREGORIAN_MONTH_STARTS[month - 1] + (leap && month === 2 ? 1 : 0);
  if (day > monthLength) return null;
  const previousYears = year - 1;
  return 365 * previousYears + Math.floor(previousYears / 4) - Math.floor(previousYears / 100) + Math.floor(previousYears / 400)
    + GREGORIAN_MONTH_STARTS[month - 1] + (leap && month > 2 ? 1 : 0) + day - 1;
}

function validStoryTime(time) {
  return exact(time, ['certainty']) && time.certainty === 'UNKNOWN'
    || exact(time, ['certainty', 'ordinal']) && time.certainty === 'EXACT'
      && Number.isSafeInteger(time.ordinal) && time.ordinal >= 0 && time.ordinal <= ATLAS_TIME_KNOWLEDGE_MAX_ORDINAL;
}

function validCalendarDate(choice) {
  return id(choice.calendarId) && id(choice.ruleId) && gregorianDayIndex(choice.date) !== null;
}

function projectCalendarBasis(atlas, calendarId) {
  const definitions = readAtlasAuthoredTimeKnowledgeOwnData(atlas, 'calendarDefinitions');
  const field = definitions && Object.getOwnPropertyDescriptor(definitions, calendarId);
  const definition = field?.enumerable && field.value;
  if (!dataObject(definition) || definition.id !== calendarId
    || definition.schemaVersion !== 'atlas.calendarDefinition.v1' || definition.localePolicy !== 'project-local'
    || definition.calendarKind !== 'real' || definition.calendarSystem !== 'gregorian-proleptic-local'
    || typeof definition.name !== 'string' || !definition.name.trim()
    || !Number.isSafeInteger(definition.updatedByCommandSeq) || definition.updatedByCommandSeq < 1
    || !Array.isArray(definition.conversionRules)) return null;
  const { sourceHash, ...authored } = definition;
  if (sourceHash !== hashCanonicalValue(authored)) return null;
  const rules = definition.conversionRules.filter(rule => dataObject(rule)
    && rule.sourceScale === 'iso-date' && rule.targetScale === 'iso-date');
  if (rules.length !== 1) return null;
  const [rule] = rules;
  if (!dataObject(rule) || rule.schemaVersion !== 'atlas.calendarConversionRule.v1' || !id(rule.id)
    || rule.ruleKind !== 'identity' || rule.precision !== 'exact' || rule.canConvert !== true || rule.offsetDays !== 0) return null;
  return { calendarId, ruleId: rule.id, name: definition.name,
    definitionHash: hashCanonicalValue(definition), definitionSourceHash: sourceHash,
    definitionSequence: definition.updatedByCommandSeq, ruleHash: hashCanonicalValue(rule) };
}

function captureEventCalendar(atlas, choice) {
  const basis = projectCalendarBasis(atlas, choice.calendarId);
  if (!basis || basis.ruleId !== choice.ruleId) return null;
  const { name, ...coordinate } = basis;
  return { ...coordinate, date: choice.date };
}

export function projectAtlasStoryEventCalendarChoices(atlas) {
  const calendars = Object.keys(atlas?.calendarDefinitions ?? {});
  if (calendars.length > calendarChoiceLimit) return { state: 'unavailable', choices: [] };
  const choices = calendars.sort().filter(id).flatMap(calendarId => {
    const basis = projectCalendarBasis(atlas, calendarId);
    return basis ? [{ calendarId, ruleId: basis.ruleId, label: basis.name || calendarId }] : [];
  });
  return { state: 'ready', choices };
}

export function validateAtlasStoryEventIntent(input) {
  if (!dataObject(input) || !id(input.projectId) || !id(input.eventId)
    || !revision(input.expectedManifestRevision) || !['CONFIRM', 'CORRECT'].includes(input.operation)
    || (input.operation === 'CONFIRM' ? input.expectedRecordHash !== 'NONE' : !digest(input.expectedRecordHash))
    || !exact(input.source, rangeKeys) || !validRange(input.source)) refuse('STORY_EVENT_INTENT_INVALID');

  if (!Object.hasOwn(input, 'schemaVersion')) {
    if (!exact(input, [...intentKeys, 'label']) || !label(input.label)) refuse('STORY_EVENT_INTENT_INVALID');
    return;
  }
  const { patch } = input;
  if (!exact(input, [...intentKeys, 'schemaVersion', 'patch']) || input.schemaVersion !== ATLAS_STORY_EVENT_INTENT_V2
    || !dataObject(patch) || !Object.keys(patch).length
    || Object.keys(patch).some(key => !['label', 'storyTime', 'calendar'].includes(key))
    || (input.operation === 'CONFIRM' || Object.hasOwn(patch, 'label')) && !label(patch.label)
    || Object.hasOwn(patch, 'storyTime') && !validStoryTime(patch.storyTime)
    || Object.hasOwn(patch, 'calendar') && patch.calendar !== null
      && (!exact(patch.calendar, calendarChoiceKeys) || !validCalendarDate(patch.calendar))) {
    refuse('STORY_EVENT_INTENT_INVALID');
  }
}

function validVersionedTime(version, previous, origin) {
  if (version.schemaVersion !== versionSchema || version.projectId !== origin.projectId
    || version.storyTime !== null && !validStoryTime(version.storyTime)
    || !Number.isSafeInteger(version.timeVersion) || version.timeVersion < 0
    || (version.timeVersion === 0) !== (version.storyTime === null)
    || version.timeVersion !== version.commandSeq
      && (version.timeVersion !== (previous?.timeVersion ?? 0)
        || hashCanonicalValue(version.storyTime) !== hashCanonicalValue(previous?.storyTime ?? null))) return false;
  const calendar = version.calendar;
  return calendar === null || version.storyTime?.certainty === 'EXACT'
    && exact(calendar, [...calendarChoiceKeys, ...calendarBasisKeys]) && validCalendarDate(calendar)
    && digest(calendar.definitionHash) && digest(calendar.definitionSourceHash) && digest(calendar.ruleHash)
    && Number.isSafeInteger(calendar.definitionSequence) && calendar.definitionSequence > 0
    && calendar.definitionSequence < version.commandSeq;
}

function lastVersionedTime(versions) {
  return versions?.findLast(version => version.schemaVersion === versionSchema);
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
    let previousHash = 'NONE', sequence = 0, previousTime = null;
    for (let i = 0; i < versions.length; i++) {
      const field = Object.getOwnPropertyDescriptor(versions, String(i));
      const version = field?.enumerable && field.value;
      const legacy = exact(version, versionKeys);
      const versioned = !legacy && exact(version, [...versionKeys, 'schemaVersion', 'storyTime', 'timeVersion', 'calendar']);
      if (!(legacy || versioned && validVersionedTime(version, previousTime, origin))
        || version.operation !== (i === 0 ? 'CONFIRM' : 'CORRECT') || !label(version.label)
        || !id(version.projectId) || i === 0 && version.projectId !== origin.projectId
        || !id(version.actorId) || !id(version.opId) || operations.has(version.projectId + '/' + version.opId)
        || !Number.isSafeInteger(version.commandSeq) || version.commandSeq <= sequence
        || version.previousHash !== previousHash) refuse('STORY_EVENT_VERSION_INVALID');
      if (versioned) previousTime = version;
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
  const patch = intent.schemaVersion === ATLAS_STORY_EVENT_INTENT_V2 ? intent.patch : null;
  if (patch && old && old.origin.projectId !== project.id) refuse('STORY_EVENT_TIME_OWNER_INVALID');
  const version = { operation: intent.operation, label: patch ? (patch.label ?? old?.versions.at(-1).label) : intent.label,
    projectId: authority.projectId, actorId: authority.actorId, opId: authority.opId, commandSeq: state.data.lastCommandId + 1,
    previousHash: old ? hashCanonicalValue(old.versions.at(-1)) : 'NONE' };
  if (patch) {
    const prior = lastVersionedTime(old?.versions);
    const authoredTime = Object.hasOwn(patch, 'storyTime');
    const storyTime = authoredTime ? patch.storyTime : prior?.storyTime ?? null;
    const timeVersion = authoredTime ? version.commandSeq : prior?.timeVersion ?? 0;
    const calendar = Object.hasOwn(patch, 'calendar')
      ? (patch.calendar && storyTime?.certainty === 'EXACT' ? captureEventCalendar(project.atlas, patch.calendar) : null)
      : authoredTime ? null : prior?.calendar ?? null;
    Object.assign(version, { schemaVersion: versionSchema, storyTime, timeVersion, calendar });
  }
  const record = old ? { ...old, versions: [...old.versions, version] } : {
    eventId: intent.eventId, projectId: project.id, origin: { ...current, anchorId: originAnchorId(current, intent.eventId) },
    source: { ...intent.source }, versions: [version],
  };
  return readAtlasStoryEvents({ storyEvents: { ...store, records: { ...store.records, [record.eventId]: record } } }, project.id);
}

function projectEventTime(record, project) {
  const version = record.origin.projectId === project.id ? lastVersionedTime(record.versions) : null;
  const unknownCalendar = { state: 'UNKNOWN', reason: 'UNKNOWN_EVENT_CALENDAR_NOT_RECORDED' };
  if (!version?.storyTime) return {
    storyTime: { certainty: 'UNKNOWN', reason: 'UNKNOWN_EVENT_TIME_NOT_RECORDED' }, timeVersion: null, calendar: unknownCalendar,
  };
  if (version.storyTime.certainty === 'UNKNOWN') return {
    storyTime: { certainty: 'UNKNOWN', reason: 'UNKNOWN_EVENT_TIME_AUTHORED' }, timeVersion: version.timeVersion, calendar: unknownCalendar,
  };
  const { calendar } = version;
  const current = calendar && captureEventCalendar(project.atlas, calendar);
  const projection = calendar
    ? current && hashCanonicalValue(current) === hashCanonicalValue(calendar)
      ? { state: 'EXACT', ...current }
      : { state: 'UNKNOWN', reason: 'UNKNOWN_EVENT_CALENDAR_RULE' }
    : unknownCalendar;
  return { storyTime: { ...version.storyTime }, timeVersion: version.timeVersion, calendar: projection };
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
        timeEditable: origin.projectId === project.id, ...projectEventTime(record, project),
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
