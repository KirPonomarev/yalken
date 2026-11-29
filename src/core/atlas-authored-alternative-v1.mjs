import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { assertAtlasAuthoredTimeKnowledgeDataCarrier, readAtlasAuthoredTimeKnowledgeOwnData as own } from './atlas-authored-time-knowledge-v1.mjs';
import { isCurrentAtlasAuthorFact, readAtlasAuthorBookSnapshot } from './atlas-authored-decision-memory-v1.mjs';

export const AUTHORED_ALTERNATIVE_COMMAND = 'atlas.authoredAlternative.record';
export const AUTHORED_ALTERNATIVE_ERROR = 'E_ATLAS_AUTHORED_ALTERNATIVE_INVALID';
const schemaVersion = 'atlas.authoredAlternatives.v1';
const kinds = ['knowledge', 'location', 'object', 'promise'];
const limits = { perProject: 256, total: 1024, copies: 16, bytes: 4 * 1024 * 1024 };
const sourceFields = ['factSourceHash', 'factLabel', 'factValue', 'sceneId', 'sceneRevision', 'entityId',
  'anchorId', 'startOffset', 'endOffset', 'quote', 'sceneTextHash'];
const recordFields = ['alternativeId', 'ledgerKind', 'factId', 'original', 'text', 'reason',
  'commandSeq', 'projectRevisionId', 'createdDigest', 'withdrawal'];
const revision = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const integer = (value, min) => Number.isSafeInteger(value) && value >= min;
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && value === value.normalize('NFC') && !/[\u0000-\u001f\u007f]/u.test(value);
const prose = (value, max) => typeof value === 'string' && value.length <= max && !!value.trim() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);

function refuse(reason) {
  throw Object.assign(new Error(reason), { code: AUTHORED_ALTERNATIVE_ERROR });
}
function data(value) {
  try { assertAtlasAuthoredTimeKnowledgeDataCarrier(value); } catch { refuse('PLAIN_DATA_REQUIRED'); }
}
function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Reflect.ownKeys(value).length !== names.length ||
      !names.every(name => Object.hasOwn(value, name))) refuse('INVALID_FIELDS');
}

export function validateAuthoredAlternativeIntent(intent) {
  data(intent);
  const creating = intent?.operation === 'CREATE';
  const common = ['operation', 'projectId', 'projectRevisionId', 'generation', 'expectedRevision'];
  fields(intent, creating ? [...common, 'ledgerKind', 'factId', 'factSourceHash', 'text', 'reason'] : [...common, 'alternativeId']);
  if (!id(intent.projectId) || !revision(intent.projectRevisionId) || !integer(intent.generation, 0)) refuse('INVALID_CONTEXT');
  if (creating) {
    if (intent.expectedRevision !== 0 || !kinds.includes(intent.ledgerKind) || !id(intent.factId) ||
        !hash(intent.factSourceHash) || !prose(intent.text, 4096) || !prose(intent.reason, 2000)) refuse('INVALID_CREATE');
  } else if (intent.operation !== 'WITHDRAW' || !hash(intent.alternativeId) || intent.expectedRevision !== 1) {
    refuse('INVALID_WITHDRAWAL');
  }
  return intent;
}

function checkOriginal(source) {
  fields(source, sourceFields);
  if (!hash(source.factSourceHash) || !prose(source.factLabel, 4096) || !prose(source.factValue, 16384) ||
      !id(source.sceneId) || !revision(source.sceneRevision) || !id(source.entityId) || !id(source.anchorId) ||
      !integer(source.startOffset, 0) || !integer(source.endOffset, source.startOffset + 1) ||
      typeof source.quote !== 'string' || source.quote.length !== source.endOffset - source.startOffset ||
      source.quote.length > 4096 || !hash(source.sceneTextHash)) refuse('INVALID_SAVED_SOURCE');
}
const alternativeIdFor = (owner, seq) => hashCanonicalValue([schemaVersion, owner, seq]);
function createdDigest(owner, record) {
  const { withdrawal, createdDigest: stored, ...created } = record;
  return hashCanonicalValue([owner, created]);
}
function withdrawalDigest(record, seq, projectRevisionId) {
  return hashCanonicalValue([record.createdDigest, 'WITHDRAW', seq, projectRevisionId]);
}

function verifyRecords(records, owner) {
  if (!Array.isArray(records) || records.length > limits.perProject) refuse('PROJECT_LIMIT');
  const used = new Set();
  let previous = 0;
  for (const record of records) {
    fields(record, recordFields);
    const seq = record.commandSeq;
    if (!integer(seq, previous + 1) || used.has(seq) || record.alternativeId !== alternativeIdFor(owner, seq) ||
        !kinds.includes(record.ledgerKind) || !id(record.factId) || !revision(record.projectRevisionId) ||
        !prose(record.text, 4096) || !prose(record.reason, 2000)) refuse('INVALID_RECORD');
    checkOriginal(record.original);
    if (record.createdDigest !== createdDigest(owner, record)) refuse('ALTERED_RECORD');
    used.add(seq); previous = seq;
    if (record.withdrawal !== null) {
      const w = record.withdrawal;
      fields(w, ['commandSeq', 'projectRevisionId', 'digest']);
      if (!integer(w.commandSeq, seq + 1) || used.has(w.commandSeq) || !revision(w.projectRevisionId) ||
          w.digest !== withdrawalDigest(record, w.commandSeq, w.projectRevisionId)) refuse('ALTERED_WITHDRAWAL');
      used.add(w.commandSeq);
    }
  }
}

export function readAuthoredAlternatives(atlas, projectId) {
  if (!id(projectId)) refuse('INVALID_OWNER');
  const domain = own(atlas, 'authoredAlternatives');
  if (domain === undefined) return { schemaVersion, projectId, records: [], inherited: [] };
  data(domain); fields(domain, ['schemaVersion', 'projectId', 'records', 'inherited']);
  if (domain.schemaVersion !== schemaVersion || domain.projectId !== projectId ||
      !Array.isArray(domain.inherited) || domain.inherited.length > limits.copies) refuse('INVALID_DOMAIN');
  verifyRecords(domain.records, projectId);
  const owners = new Set([projectId]);
  let total = domain.records.length;
  for (const ancestor of domain.inherited) {
    fields(ancestor, ['projectId', 'records']);
    if (!id(ancestor.projectId) || owners.has(ancestor.projectId)) refuse('INVALID_COPY_LINEAGE');
    owners.add(ancestor.projectId);
    verifyRecords(ancestor.records, ancestor.projectId);
    total += ancestor.records.length;
    if (total > limits.total) refuse('TOTAL_RECORD_LIMIT');
  }
  // Reserve the maximum size of one future withdrawal for each live local record.
  const reserved = domain.records.filter(record => !record.withdrawal).length * 256;
  if (new TextEncoder().encode(JSON.stringify(domain)).length + reserved > limits.bytes) refuse('BYTE_LIMIT');
  return domain;
}

export function assertAuthoredAlternativeCoreState(state) {
  const dataState = own(state, 'data'), projects = own(dataState, 'projects');
  if (!projects) return;
  for (const key of Reflect.ownKeys(projects)) {
    const project = own(projects, key), atlas = own(project, 'atlas');
    if (own(atlas, 'authoredAlternatives') === undefined) continue;
    if (own(project, 'id') !== key) refuse('INVALID_OWNER');
    const domain = readAuthoredAlternatives(atlas, key), generation = own(dataState, 'lastCommandId');
    if (domain.records.some(record => !integer(generation, record.withdrawal?.commandSeq ?? record.commandSeq))) refuse('FUTURE_RECORD');
  }
}

export function copyAuthoredAlternatives(atlas, previousId, projectId) {
  if (own(atlas, 'authoredAlternatives') === undefined) return undefined;
  const previous = readAuthoredAlternatives(atlas, previousId);
  const inherited = [...previous.inherited];
  if (previous.records.length) inherited.push({ projectId: previousId, records: previous.records });
  return readAuthoredAlternatives({ authoredAlternatives: { schemaVersion, projectId, records: [], inherited } }, projectId);
}

function currentFact(project, ledgerKind, factId) {
  const ledger = project.atlas?.continuityFactLedgers?.[ledgerKind];
  return ledger && Object.hasOwn(ledger, factId) ? ledger[factId] : null;
}
function capture(fact, project) {
  const { anchorId, startOffset, endOffset, quote, sceneTextHash } = fact.evidenceAnchor;
  const source = { factSourceHash: fact.sourceHash, factLabel: fact.factLabel, factValue: fact.factValue,
    entityId: fact.subjectEntityId, sceneId: fact.sceneId, sceneRevision: project.scenes[fact.sceneId].sceneRevision,
    anchorId, startOffset, endOffset, quote, sceneTextHash };
  checkOriginal(source);
  return source;
}

export function recordAuthoredAlternative(state, intent, aligned) {
  validateAuthoredAlternativeIntent(intent);
  const { projectId, projectRevisionId } = intent;
  const project = Object.hasOwn(state.data.projects, projectId) ? state.data.projects[projectId] : null;
  if (!project || project.id !== projectId) refuse('PROJECT_UNAVAILABLE');
  let snapshot;
  try { snapshot = readAtlasAuthorBookSnapshot(project, projectId); } catch { refuse('WHOLE_BOOK_REQUIRED'); }
  const seq = state.data.lastCommandId + 1;
  if (!integer(seq, 1) || intent.generation !== state.data.lastCommandId || snapshot.projectRevisionId !== projectRevisionId) refuse('STALE_BOOK');
  const domain = readAuthoredAlternatives(project.atlas, projectId);
  let records;
  if (intent.operation === 'CREATE') {
    const fact = currentFact(project, intent.ledgerKind, intent.factId);
    if (!fact || fact.sourceHash !== intent.factSourceHash ||
        !isCurrentAtlasAuthorFact(project, projectId, intent.ledgerKind, intent.factId, fact, aligned)) refuse('STALE_FACT');
    const record = { alternativeId: alternativeIdFor(projectId, seq), ledgerKind: intent.ledgerKind, factId: intent.factId,
      commandSeq: seq, projectRevisionId, original: capture(fact, project), text: intent.text, reason: intent.reason, withdrawal: null };
    record.createdDigest = createdDigest(projectId, record);
    records = [...domain.records, record];
  } else {
    const pos = domain.records.findIndex(record => record.alternativeId === intent.alternativeId);
    if (pos < 0 || domain.records[pos].withdrawal) refuse('ALTERNATIVE_UNAVAILABLE');
    const record = domain.records[pos];
    records = domain.records.slice();
    records[pos] = { ...record, withdrawal: { commandSeq: seq, projectRevisionId, digest: withdrawalDigest(record, seq, projectRevisionId) } };
  }
  return readAuthoredAlternatives({ authoredAlternatives: { ...domain, records } }, projectId);
}

// Page the canonical source ledgers independently of the decision-review queue.
// Resolve eligibility only inside the requested window, then revalidate again on CREATE.
function alternativeSourcePage(project, projectId, limit, requestedOffset, aligned) {
  const groups = kinds.map(ledgerKind => ({
    ledgerKind, ids: Object.keys(project.atlas?.continuityFactLedgers?.[ledgerKind] ?? {}).sort(),
  }));
  const factCount = groups.reduce((count, group) => count + group.ids.length, 0);
  const last = Math.max(0, Math.floor((factCount - 1) / limit) * limit);
  const factOffset = integer(requestedOffset, 0) ? Math.floor(Math.min(requestedOffset, last) / limit) * limit : 0;
  const facts = [];
  let start = 0;
  for (const { ledgerKind, ids } of groups) {
    const from = Math.max(0, factOffset - start), to = Math.min(ids.length, factOffset + limit - start);
    for (let index = from; index < to; index++) {
      const factId = ids[index], fact = currentFact(project, ledgerKind, factId);
      if (isCurrentAtlasAuthorFact(project, projectId, ledgerKind, factId, fact, aligned)) {
        facts.push({ ledgerKind, factId, label: fact.factLabel, claim: fact.factValue, factSourceHash: fact.sourceHash });
      }
    }
    start += ids.length;
  }
  return { facts, factCount, factOffset };
}

export function projectAuthoredAlternatives(project, projectId, generation, factReview, rowLimit, aligned, requestedOffset = 0, requestedFactOffset = 0) {
  const domain = readAuthoredAlternatives(project.atlas, projectId);
  let projectRevisionId = factReview.context?.projectRevisionId;
  if (!projectRevisionId && factReview.reason === 'CANDIDATE_BOUND_EXCEEDED' && project.id === projectId) {
    // The review queue has its own 256-candidate limit. Alternative writes use the whole-book snapshot.
    projectRevisionId = readAtlasAuthorBookSnapshot(project, projectId).projectRevisionId;
  }
  const context = projectRevisionId && project.id === projectId ? { projectId, projectRevisionId, generation } : null;
  const limit = Number.isSafeInteger(rowLimit) ? Math.min(40, Math.max(1, rowLimit)) : 16;
  const { facts, factCount, factOffset } = context
    ? alternativeSourcePage(project, projectId, limit, requestedFactOffset, aligned)
    : { facts: [], factCount: 0, factOffset: 0 };
  const entries = domain.records.slice().reverse().map(record => ({ record, owner: projectId }));
  for (const ancestor of domain.inherited) {
    for (const record of [...ancestor.records].reverse()) entries.push({ record, owner: ancestor.projectId });
  }
  const lastPage = Math.max(0, Math.floor((entries.length - 1) / limit) * limit);
  const offset = integer(requestedOffset, 0) ? Math.min(requestedOffset, lastPage) : 0;
  const rows = entries.slice(offset, offset + limit).map(({ record, owner }) => {
    const inherited = owner !== projectId;
    const fact = inherited ? null : currentFact(project, record.ledgerKind, record.factId);
    let sourceStatus = inherited ? 'INHERITED' : 'MISSING';
    if (fact) sourceStatus = fact.sourceHash === record.original.factSourceHash &&
      isCurrentAtlasAuthorFact(project, projectId, record.ledgerKind, record.factId, fact, aligned) ? 'CURRENT' : 'CHANGED';
    return { projectId: owner, alternativeId: record.alternativeId, ledgerKind: record.ledgerKind, factId: record.factId,
      original: { ...record.original }, text: record.text, reason: record.reason, revision: record.withdrawal ? 2 : 1,
      status: record.withdrawal ? 'WITHDRAWN' : 'ACTIVE', sourceStatus, currentClaim: fact?.factValue ?? null,
      createdAtCommand: record.commandSeq, withdrawnAtCommand: record.withdrawal?.commandSeq ?? null };
  });
  return { context, facts, rows, offset, pageSize: limit, totalCount: entries.length, omittedCount: entries.length - rows.length,
    factOffset, factCount, omittedFactCount: Math.max(0, factCount - Math.min(factCount - factOffset, limit)), canCreate: !!context && domain.records.length < limits.perProject && entries.length < limits.total };
}
