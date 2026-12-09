import { hasAtlasCausalAssociationIntent, validateAtlasAssociationPayload } from './atlas-authored-associations-v1.mjs';
import { ATLAS_STORY_EVENT_COMMAND, ATLAS_STORY_EVENT_SOURCE_STALE, assertAtlasStoryEventCoreState, validateAtlasStoryEventIntent } from './atlas-story-events-v1.mjs';
import { assertObjectCustodyState } from './atlas-object-custody-v1.mjs';
import { assertAuthoredAlternativeCoreState, AUTHORED_ALTERNATIVE_COMMAND, AUTHORED_ALTERNATIVE_ERROR, validateAuthoredAlternativeIntent } from './atlas-authored-alternative-v1.mjs';
import { assertRevisionPassCoreState, REVISION_PASS_COMMAND, REVISION_PASS_ERROR, validateRevisionPassIntent } from './writer-revision-pass-v1.mjs';
import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { assertAtlasAuthoredTimeKnowledgeDataCarrier as assertData,
  readAtlasAuthoredTimeKnowledgeOwnData as own } from './atlas-authored-time-knowledge-v1.mjs';
import { ATLAS_AUTHOR_DECISION_COMMAND, ATLAS_AUTHORED_DECISION_ERROR, validateAtlasAuthorDecisionIntent,
  isCurrentAtlasAuthorFact, readAtlasAuthorBookSnapshot } from './atlas-authored-decision-memory-v1.mjs';

export const READER_DISCLOSURE_COMMAND = 'atlas.readerDisclosure.record';
export const READER_DISCLOSURE_ERROR = 'E_ATLAS_READER_DISCLOSURE_INVALID';
const SCHEMA = 'atlas.readerDisclosures.v1';
const LEDGERS = ['location', 'knowledge', 'object', 'promise'];
const CUES = ['EXPECTATION', 'REVEAL'];
const identity = ['projectId', 'ledgerKind', 'factId', 'cue'];
const intentFields = [...identity, 'operation', 'expectedRevision', 'projectRevisionId', 'generation'];
const fragmentFields = ['sceneId', 'sceneRevision', 'startOffset', 'endOffset'];
const versionFields = ['revision', 'commandSeq', 'operation', 'projectRevisionId', 'factSourceHash', 'source', 'digest'];
const bound = { markers: 1024, versions: 64, entries: 4096, bytes: 8 * 1024 * 1024, quote: 4096, copies: 16 };

function fail(reason) {
  throw Object.assign(new Error(reason), { code: READER_DISCLOSURE_ERROR });
}

function data(value) {
  try { assertData(value); } catch { fail('PLAIN_DATA_REQUIRED'); }
}

function fields(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('OBJECT_REQUIRED');
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail('FIELD_SET_INVALID');
}

function id(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && value === value.trim() && value === value.normalize('NFC') && !/[\u0000-\u001f\u007f]/u.test(value);
}

const digest = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
const contentHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const whole = (value, min) => Number.isSafeInteger(value) && value >= min;
const markerKey = ({ ledgerKind, factId, cue }) => hashCanonicalValue([ledgerKind, factId, cue]);
const versionDigest = (marker, value) => hashCanonicalValue([marker.projectId, marker.ledgerKind, marker.factId, marker.cue, value]);

function markerIdentity(value) {
  if (!id(value.projectId) || !LEDGERS.includes(value.ledgerKind) || !id(value.factId) || !CUES.includes(value.cue)) {
    fail('INVALID_MARKER_IDENTITY');
  }
}

function fragment(value, stored) {
  fields(value, stored ? [...fragmentFields, 'quote', 'sceneTextHash'] : fragmentFields);
  if (!id(value.sceneId) || !digest(value.sceneRevision) || !whole(value.startOffset, 0)
    || !whole(value.endOffset, value.startOffset + 1) || value.endOffset - value.startOffset > bound.quote) fail('INVALID_RANGE');
  if (stored && (typeof value.quote !== 'string' || value.quote.length !== value.endOffset - value.startOffset
    || !contentHash(value.sceneTextHash))) fail('INVALID_SOURCE');
}

export function validateReaderDisclosureIntent(intent) {
  data(intent);
  const setting = intent?.operation === 'SET';
  fields(intent, setting ? [...intentFields, 'factSourceHash', 'source'] : intentFields);
  markerIdentity(intent);
  if (!['SET', 'RETRACT'].includes(intent.operation) || !whole(intent.expectedRevision, 0)
    || !whole(intent.generation, 1) || !digest(intent.projectRevisionId)) fail('INVALID_INTENT');
  if (setting) {
    if (!contentHash(intent.factSourceHash)) fail('INVALID_FACT_HASH');
    fragment(intent.source, false);
  }
  return intent;
}

// Both author intents depend on the same whole-book source vector. The caller
// must supply the trusted Main check while the project write lease is held.
const decisionPolicy = Object.freeze({ validate: validateAtlasAuthorDecisionIntent, errorCode: ATLAS_AUTHORED_DECISION_ERROR });
const disclosurePolicy = Object.freeze({ validate: validateReaderDisclosureIntent, errorCode: READER_DISCLOSURE_ERROR });
const revisionPassPolicy = Object.freeze({ validate: validateRevisionPassIntent, errorCode: REVISION_PASS_ERROR });
const alternativePolicy = Object.freeze({ validate: validateAuthoredAlternativeIntent, errorCode: AUTHORED_ALTERNATIVE_ERROR });
export const ATLAS_CAUSAL_SOURCE_STALE = 'E_ATLAS_ASSOCIATION_CAUSAL_SOURCE_STALE';
export const ATLAS_CAUSAL_RECOVERY_REQUIRED = 'E_ATLAS_ASSOCIATION_CAUSAL_RECOVERY_REQUIRED';
const causalAssociationPolicy = Object.freeze({ validate: validateAtlasAssociationPayload,
  errorCode: ATLAS_CAUSAL_SOURCE_STALE, causalAssociation: true });
const storyEventPolicy = Object.freeze({ validate: validateAtlasStoryEventIntent,
  errorCode: ATLAS_STORY_EVENT_SOURCE_STALE, storyEvent: true });
export function atlasBookCommandPolicy(commandId, payload) {
  if (commandId === ATLAS_STORY_EVENT_COMMAND) return storyEventPolicy;
  if (commandId === 'atlas.association.record' && hasAtlasCausalAssociationIntent(payload)) return causalAssociationPolicy;
  if (commandId === AUTHORED_ALTERNATIVE_COMMAND) return alternativePolicy;
  if (commandId === REVISION_PASS_COMMAND) return revisionPassPolicy;
  if (commandId === READER_DISCLOSURE_COMMAND) return disclosurePolicy;
  if (commandId === ATLAS_AUTHOR_DECISION_COMMAND) return decisionPolicy;
  return null;
}

function verifyHistory(history, projectId) {
  if (!history || typeof history !== 'object' || Array.isArray(history)) fail('INVALID_HISTORY');
  const markers = Object.entries(history);
  if (markers.length > bound.markers) fail('MARKER_LIMIT');
  let count = 0;
  const seenCommands = new Set();
  for (const [key, marker] of markers) {
    fields(marker, [...identity, 'versions']);
    markerIdentity(marker);
    if (marker.projectId !== projectId || key !== markerKey(marker) || !Array.isArray(marker.versions)
      || !marker.versions.length || marker.versions.length > bound.versions) fail('INVALID_HISTORY_OWNER_OR_LENGTH');
    let previous;
    for (const [index, version] of marker.versions.entries()) {
      fields(version, versionFields);
      const { digest: recordedDigest, ...body } = version;
      if (version.revision !== index + 1 || !whole(version.commandSeq, (previous?.commandSeq ?? 0) + 1)
        || seenCommands.has(version.commandSeq) || !digest(version.projectRevisionId)
        || !['SET', 'RETRACT'].includes(version.operation) || !contentHash(version.factSourceHash)) fail('INVALID_VERSION');
      fragment(version.source, true);
      if (recordedDigest !== versionDigest(marker, body)) fail('VERSION_DIGEST_MISMATCH');
      if (version.operation === 'RETRACT' && (previous?.operation !== 'SET'
        || version.factSourceHash !== previous.factSourceHash || hashCanonicalValue(version.source) !== hashCanonicalValue(previous.source))) {
        fail('INVALID_RETRACTION');
      }
      seenCommands.add(version.commandSeq);
      previous = version;
    }
    count += marker.versions.length;
    if (count > bound.entries) fail('HISTORY_LIMIT');
  }
  return count;
}

export function readReaderDisclosures(atlas, projectId) {
  let raw;
  try { raw = own(atlas, 'readerDisclosures'); } catch { fail('INVALID_ATLAS_CARRIER'); }
  if (raw === undefined) return { schemaVersion: SCHEMA, projectId, markers: {}, inherited: [] };
  data(raw);
  fields(raw, ['schemaVersion', 'projectId', 'markers', 'inherited']);
  if (!id(projectId) || raw.schemaVersion !== SCHEMA || raw.projectId !== projectId
    || !Array.isArray(raw.inherited) || raw.inherited.length > bound.copies) fail('INVALID_READER_DOMAIN');
  const owners = new Set([projectId]);
  let total = verifyHistory(raw.markers, projectId);
  for (const inherited of raw.inherited) {
    fields(inherited, ['projectId', 'markers']);
    if (!id(inherited.projectId) || owners.has(inherited.projectId)) fail('INVALID_COPY_LINEAGE');
    total += verifyHistory(inherited.markers, inherited.projectId);
    if (total > bound.entries) fail('HISTORY_LIMIT');
    owners.add(inherited.projectId);
  }
  if (new TextEncoder().encode(JSON.stringify(raw)).length > bound.bytes) fail('DOMAIN_BYTE_LIMIT');
  return raw;
}

export function assertReaderDisclosureCoreState(state) {
  const projects = own(own(state, 'data'), 'projects');
  if (!projects) return;
  for (const key of Reflect.ownKeys(projects)) {
    const project = own(projects, key), atlas = own(project, 'atlas');
    if (own(atlas, 'readerDisclosures') !== undefined) {
      if (own(project, 'id') !== key) fail('INVALID_DOMAIN_OWNER');
      readReaderDisclosures(atlas, key);
    }
  }
}

export function assertAtlasBookAuthoringCoreState(state) {
  assertReaderDisclosureCoreState(state);
  assertRevisionPassCoreState(state);
  assertAuthoredAlternativeCoreState(state);
  assertObjectCustodyState(state);
  assertAtlasStoryEventCoreState(state);
}

export function preserveReaderDisclosuresForCopy(atlas, sourceProjectId, projectId) {
  if (own(atlas, 'readerDisclosures') === undefined) return undefined;
  const original = readReaderDisclosures(atlas, sourceProjectId);
  const inherited = [...original.inherited];
  if (Object.keys(original.markers).length) inherited.push({ projectId: sourceProjectId, markers: original.markers });
  return readReaderDisclosures({ readerDisclosures: { schemaVersion: SCHEMA, projectId, markers: {}, inherited } }, projectId);
}

function projectSnapshot(project, projectId) {
  if (!project || project.id !== projectId) fail('PROJECT_UNAVAILABLE');
  try { return readAtlasAuthorBookSnapshot(project, projectId); } catch { fail('WHOLE_PROJECT_SNAPSHOT_REQUIRED'); }
}

function currentFact(project, marker, expectedHash, aligned) {
  const ledger = project.atlas?.continuityFactLedgers?.[marker.ledgerKind];
  const fact = ledger && Object.hasOwn(ledger, marker.factId) ? ledger[marker.factId] : null;
  return fact && fact.sourceHash === expectedHash && isCurrentAtlasAuthorFact(project, project.id, marker.ledgerKind,
    marker.factId, fact, aligned) ? fact : null;
}

function captureSource(project, source, aligned) {
  const scene = Object.hasOwn(project.scenes, source.sceneId) ? project.scenes[source.sceneId] : null;
  if (!scene || scene.id !== source.sceneId || scene.sceneRevision !== source.sceneRevision
    || typeof scene.text !== 'string' || source.endOffset > scene.text.length
    || !aligned(scene.text, source.startOffset, source.endOffset)) return null;
  return { ...source, quote: scene.text.slice(source.startOffset, source.endOffset), sceneTextHash: hashCanonicalValue(scene.text) };
}

export function recordReaderDisclosure(state, intent, aligned) {
  validateReaderDisclosureIntent(intent);
  const project = Object.hasOwn(state.data.projects, intent.projectId) ? state.data.projects[intent.projectId] : null;
  const snapshot = projectSnapshot(project, intent.projectId);
  const generation = state.data.lastCommandId;
  if (snapshot.projectRevisionId !== intent.projectRevisionId || generation !== intent.generation
    || !Number.isSafeInteger(generation + 1)) fail('CURRENT_CONTEXT_CHANGED');
  const domain = readReaderDisclosures(project.atlas, project.id), key = markerKey(intent);
  const marker = domain.markers[key] ?? { projectId: project.id, ledgerKind: intent.ledgerKind, factId: intent.factId, cue: intent.cue, versions: [] };
  const last = marker.versions.at(-1);
  if (marker.versions.length !== intent.expectedRevision) fail('MARKER_REVISION_CHANGED');
  let source, factSourceHash;
  if (intent.operation === 'SET') {
    if (!currentFact(project, intent, intent.factSourceHash, aligned)) fail('FACT_CHANGED');
    source = captureSource(project, intent.source, aligned);
    if (!source) fail('SOURCE_CHANGED_OR_INVALID');
    factSourceHash = intent.factSourceHash;
  } else {
    if (last?.operation !== 'SET') fail('ACTIVE_MARKER_REQUIRED');
    source = last.source;
    factSourceHash = last.factSourceHash;
  }
  const body = { revision: marker.versions.length + 1, commandSeq: generation + 1, operation: intent.operation,
    projectRevisionId: snapshot.projectRevisionId, factSourceHash, source };
  const version = { ...body, digest: versionDigest(marker, body) };
  const next = { ...domain, markers: { ...domain.markers, [key]: { ...marker, versions: [...marker.versions, version] } } };
  readReaderDisclosures({ readerDisclosures: next }, project.id);
  return next;
}

// Only markers reached in the chosen narrative order enter the reader-facing view.
// Author controls and future provenance are supplied separately by the Ledger.
export function projectReaderState(project, sceneId, aligned, limit) {
  const empty = { state: 'unknown', sceneId, rows: [], unknownCount: 0, totalCount: 0, omittedCount: 0 };
  if (!project || !id(sceneId) || !Array.isArray(project.sceneOrder) || !project.sceneOrder.includes(sceneId)) return empty;
  const domain = readReaderDisclosures(project.atlas, project.id);
  const markers = Object.values(domain.markers);
  if (!markers.length) return empty;
  let snapshot;
  try { snapshot = projectSnapshot(project, project.id); }
  catch { return { ...empty, state: 'unavailable', totalCount: null, unknownCount: null }; }
  const ordinals = new Map(snapshot.sceneOrder.map((id, index) => [id, index]));
  const cutoff = ordinals.get(sceneId), best = new Map(), stale = new Set();
  for (const marker of markers) {
    const last = marker.versions.at(-1);
    if (last.operation === 'RETRACT') continue;
    const position = ordinals.get(last.source.sceneId);
    if (position === undefined) return { ...empty, state: 'unavailable', totalCount: null, unknownCount: null };
    if (position > cutoff) continue;
    const key = hashCanonicalValue([marker.ledgerKind, marker.factId]);
    const fact = currentFact(project, marker, last.factSourceHash, aligned);
    const source = captureSource(project, last.source, aligned);
    if (!fact || !source || source.quote !== last.source.quote || source.sceneTextHash !== last.source.sceneTextHash) {
      stale.add(key);
      continue;
    }
    if (best.get(key)?.status === 'KNOWN') continue;
    const row = { factId: marker.factId, ledgerKind: marker.ledgerKind, source: { ...source },
      status: marker.cue === 'REVEAL' ? 'KNOWN' : 'EXPECTED' };
    if (marker.cue === 'REVEAL') row.claim = fact.factValue;
    best.set(key, row);
  }
  // An independently valid reveal establishes knowledge even if an earlier hint went stale.
  for (const key of stale) {
    if (best.get(key)?.status === 'KNOWN') stale.delete(key);
    else best.delete(key);
  }
  const rows = [...best.values()].sort((a, b) => ordinals.get(a.source.sceneId) - ordinals.get(b.source.sceneId)
    || a.source.startOffset - b.source.startOffset || a.ledgerKind.localeCompare(b.ledgerKind, 'en') || a.factId.localeCompare(b.factId, 'en'));
  return { ...empty, state: stale.size ? 'partial' : rows.length ? 'ready' : 'unknown', rows: rows.slice(0, limit),
    unknownCount: stale.size, totalCount: rows.length, omittedCount: Math.max(0, rows.length - limit) };
}

export function projectReaderDisclosureAuthoring(project, sceneId, factReview, limit) {
  const domain = readReaderDisclosures(project.atlas, project.id);
  const context = factReview.context;
  const scene = Object.hasOwn(project.scenes ?? {}, sceneId) ? project.scenes[sceneId] : null;
  const facts = factReview.rows.map(({ factId, ledgerKind, label, claim }) => {
    const fact = project.atlas.continuityFactLedgers[ledgerKind][factId];
    const revisions = Object.fromEntries(CUES.map(cue => {
      const last = domain.markers[markerKey({ factId, ledgerKind, cue })]?.versions.at(-1);
      return [cue, { revision: last?.revision ?? 0, active: last?.operation === 'SET' }];
    }));
    return { factId, ledgerKind, label, claim, factSourceHash: fact.sourceHash, revisions };
  });
  // Copies retain the original owner's history independently of local reading order.
  const eligibleKeys = new Set(facts.map(fact => hashCanonicalValue([fact.ledgerKind, fact.factId])));
  const withdrawals = Object.values(domain.markers).flatMap(marker => {
    const version = marker.versions.at(-1);
    if (version.operation !== 'SET' || eligibleKeys.has(hashCanonicalValue([marker.ledgerKind, marker.factId]))) return [];
    return [{ ledgerKind: marker.ledgerKind, factId: marker.factId, cue: marker.cue, revision: version.revision,
      quote: version.source.quote, commandSeq: version.commandSeq }];
  }).sort((a, b) => b.commandSeq - a.commandSeq);
  const history = [];
  for (const owner of [{ projectId: project.id, markers: domain.markers }, ...domain.inherited]) {
    for (const marker of Object.values(owner.markers)) {
      for (const v of marker.versions) history.push({ projectId: owner.projectId, inherited: owner.projectId !== project.id,
        factId: marker.factId, ledgerKind: marker.ledgerKind, cue: marker.cue, revision: v.revision, commandSeq: v.commandSeq,
        operation: v.operation, source: { ...v.source }, factSourceHash: v.factSourceHash, projectRevisionId: v.projectRevisionId });
    }
  }
  history.sort((a, b) => Number(a.inherited) - Number(b.inherited) || a.projectId.localeCompare(b.projectId, 'en') || b.commandSeq - a.commandSeq);
  return { context: context && scene && digest(scene.sceneRevision) ? { projectId: project.id, sceneId,
    sceneRevision: scene.sceneRevision, projectRevisionId: context.projectRevisionId, generation: context.generation } : null,
    facts, omittedFactCount: factReview.omittedCount, withdrawals: withdrawals.slice(0, limit),
    omittedWithdrawals: Math.max(0, withdrawals.length - limit), history: history.slice(0, limit),
    totalVersions: history.length, omittedVersions: Math.max(0, history.length - limit) };
}
