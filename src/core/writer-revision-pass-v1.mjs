import { hashCanonicalValue } from './browser-safe-hash.mjs';
import { assertAtlasAuthoredTimeKnowledgeDataCarrier, readAtlasAuthoredTimeKnowledgeOwnData as own } from './atlas-authored-time-knowledge-v1.mjs';
import { readAtlasAuthorBookSnapshot } from './atlas-authored-decision-memory-v1.mjs';

export const REVISION_PASS_COMMAND = 'atlas.revisionPass.record';
export const REVISION_PASS_ERROR = 'E_WRITER_REVISION_PASS_INVALID';
const schemaVersion = 'writer.revisionPasses.v1';
const limits = { passes: 64, scenes: 1024, entries: 8192, copies: 16, bytes: 4 * 1024 * 1024 };
const contextFields = ['projectId', 'projectRevisionId', 'generation', 'passId', 'expectedRevision'];
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value === value.trim() && value === value.normalize('NFC') && !/[\u0000-\u001f\u007f]/u.test(value);
const digest = value => typeof value === 'string' && /^sha256:[0-9a-f]{64}$/u.test(value);
const counter = value => Number.isSafeInteger(value) && value >= 0;
const goalText = value => typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 1024 &&
  Array.from(value).length <= 512 && !/[\u0000-\u001f\u007f]/u.test(value);
const passKey = (projectId, seq) => hashCanonicalValue([schemaVersion, projectId, seq]);

function refuse(reason) {
  throw Object.assign(new Error(reason), { code: REVISION_PASS_ERROR });
}

function checkData(value) {
  try { assertAtlasAuthoredTimeKnowledgeDataCarrier(value); } catch { refuse('PLAIN_DATA_REQUIRED'); }
}

function fields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== names.length || !names.every(key => Object.hasOwn(value, key))) refuse('INVALID_FIELDS');
}

export function validateRevisionPassIntent(intent) {
  checkData(intent);
  const keys = [...contextFields, 'operation'];
  if (intent?.operation === 'START') keys.push('goal');
  if (intent?.operation === 'CHECK') keys.push('sceneId', 'sceneRevision');
  fields(intent, keys);
  if (!identifier(intent.projectId) || !digest(intent.projectRevisionId) || !counter(intent.generation) ||
      !counter(intent.expectedRevision)) refuse('INVALID_COMMAND_IDENTITY');
  if (intent.operation === 'START') {
    if (intent.passId !== null || intent.expectedRevision !== 0 || !goalText(intent.goal)) refuse('INVALID_START');
  } else {
    if (!['CHECK', 'COMPLETE', 'ARCHIVE'].includes(intent.operation) || typeof intent.passId !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(intent.passId) || intent.expectedRevision < 1) refuse('INVALID_OPERATION');
    if (intent.operation === 'CHECK' && (!identifier(intent.sceneId) || !digest(intent.sceneRevision))) refuse('INVALID_SCENE_SOURCE');
  }
  return intent;
}

function validatePasses(passes, owner) {
  if (!Array.isArray(passes) || passes.length > limits.passes) refuse('PASS_LIMIT');
  let previousSeq = 0, count = 0;
  for (const [index, pass] of passes.entries()) {
    fields(pass, ['passId', 'goal', 'openedAt', 'projectRevisionId', 'sceneIds', 'events']);
    if (!counter(pass.openedAt) || pass.openedAt <= previousSeq || pass.passId !== passKey(owner, pass.openedAt) ||
        !digest(pass.projectRevisionId) || !goalText(pass.goal)) refuse('INVALID_PASS');
    if (!Array.isArray(pass.sceneIds) || !pass.sceneIds.length || pass.sceneIds.length > limits.scenes ||
        !pass.sceneIds.every(identifier) || !Array.isArray(pass.events)) refuse('INVALID_ROSTER');
    const roster = new Set(pass.sceneIds), checked = new Map();
    if (roster.size !== pass.sceneIds.length) refuse('DUPLICATE_SCENE');
    count += 1 + pass.events.length;
    if (count > limits.entries) refuse('HISTORY_LIMIT');
    previousSeq = pass.openedAt;
    let closed = false;
    for (const event of pass.events) {
      const check = event?.operation === 'CHECK';
      fields(event, check ? ['operation', 'seq', 'projectRevisionId', 'sceneId', 'sceneRevision'] :
        ['operation', 'seq', 'projectRevisionId']);
      if (closed || !counter(event.seq) || event.seq <= previousSeq || !digest(event.projectRevisionId)) refuse('INVALID_EVENT_ORDER');
      if (check) {
        if (!roster.has(event.sceneId) || !digest(event.sceneRevision) ||
            checked.get(event.sceneId) === event.sceneRevision) refuse('INVALID_CHECK');
        checked.set(event.sceneId, event.sceneRevision);
      } else {
        if (!['COMPLETE', 'ARCHIVE'].includes(event.operation) ||
            (event.operation === 'COMPLETE' && checked.size !== roster.size)) refuse('INVALID_CLOSURE');
        closed = true;
      }
      previousSeq = event.seq;
    }
    if (!closed && index !== passes.length - 1) refuse('MULTIPLE_OPEN_PASSES');
  }
  return count;
}

export function readRevisionPasses(atlas, projectId) {
  let raw;
  try { raw = own(atlas, 'revisionPasses'); } catch { refuse('INVALID_ATLAS_CARRIER'); }
  if (!identifier(projectId)) refuse('INVALID_PROJECT');
  if (raw === undefined) return { schemaVersion, projectId, passes: [], inherited: [] };
  checkData(raw);
  fields(raw, ['schemaVersion', 'projectId', 'passes', 'inherited']);
  if (raw.schemaVersion !== schemaVersion || raw.projectId !== projectId ||
      !Array.isArray(raw.inherited) || raw.inherited.length > limits.copies) refuse('INVALID_DOMAIN');
  const owners = new Set([projectId]);
  let count = validatePasses(raw.passes, projectId);
  for (const inherited of raw.inherited) {
    fields(inherited, ['projectId', 'passes']);
    if (!identifier(inherited.projectId) || owners.has(inherited.projectId)) refuse('INVALID_LINEAGE');
    owners.add(inherited.projectId);
    count += validatePasses(inherited.passes, inherited.projectId);
    if (count > limits.entries) refuse('HISTORY_LIMIT');
  }
  if (new TextEncoder().encode(JSON.stringify(raw)).length > limits.bytes) refuse('DOMAIN_BYTE_LIMIT');
  return raw;
}

export function assertRevisionPassCoreState(state) {
  const data = own(state, 'data');
  const projects = own(data, 'projects');
  if (!projects) return;
  const generation = own(data, 'lastCommandId');
  for (const key of Reflect.ownKeys(projects)) {
    const project = own(projects, key), atlas = own(project, 'atlas');
    if (own(atlas, 'revisionPasses') === undefined) continue;
    if (own(project, 'id') !== key) refuse('INVALID_DOMAIN_OWNER');
    const latest = readRevisionPasses(atlas, key).passes.at(-1);
    const lastSequence = latest?.events.at(-1)?.seq ?? latest?.openedAt;
    if (latest && (!counter(generation) || lastSequence > generation)) refuse('FUTURE_PASS_REVISION');
  }
}

export function copyRevisionPasses(atlas, sourceProjectId, projectId) {
  if (own(atlas, 'revisionPasses') === undefined) return undefined;
  const source = readRevisionPasses(atlas, sourceProjectId);
  const inherited = [...source.inherited];
  if (source.passes.length) inherited.push({ projectId: sourceProjectId, passes: source.passes });
  return readRevisionPasses({ revisionPasses: { schemaVersion, projectId, passes: [], inherited } }, projectId);
}

function domainEntryCount(domain) {
  return [domain, ...domain.inherited].reduce((total, owner) =>
    total + owner.passes.reduce((count, pass) => count + 1 + pass.events.length, 0), 0);
}

function blockedStartReason(domain, sceneCount) {
  if (!sceneCount || sceneCount > limits.scenes) return 'SCENE_LIMIT';
  if (domain.passes.length >= limits.passes || domainEntryCount(domain) + 2 > limits.entries) return 'HISTORY_LIMIT';
  return null;
}

function outcome(pass) {
  const last = pass.events.at(-1)?.operation;
  return last === 'COMPLETE' || last === 'ARCHIVE' ? last : 'OPEN';
}

function activePass(domain) {
  const pass = domain.passes.at(-1);
  return pass && outcome(pass) === 'OPEN' ? pass : null;
}

function progress(pass, snapshot) {
  const checks = new Map();
  for (const event of pass.events) {
    if (event.operation === 'CHECK') checks.set(event.sceneId, event.sceneRevision);
  }
  const statuses = new Map();
  let checked = 0, missing = 0;
  for (const sceneId of pass.sceneIds) {
    const current = Object.hasOwn(snapshot.sceneRevisionsById, sceneId) ? snapshot.sceneRevisionsById[sceneId] : null;
    let status = 'PENDING';
    if (!current) { status = 'MISSING'; missing++; }
    else if (checks.get(sceneId) === current) { status = 'CHECKED'; checked++; }
    else if (checks.has(sceneId)) status = 'CHANGED';
    statuses.set(sceneId, status);
  }
  return { statuses, checked, missing };
}

export function recordRevisionPass(state, intent) {
  validateRevisionPassIntent(intent);
  const project = Object.hasOwn(state.data.projects, intent.projectId) ? state.data.projects[intent.projectId] : null;
  if (!project || project.id !== intent.projectId) refuse('PROJECT_UNAVAILABLE');
  let snapshot;
  try { snapshot = readAtlasAuthorBookSnapshot(project, project.id); } catch { refuse('WHOLE_PROJECT_REQUIRED'); }
  const seq = state.data.lastCommandId + 1;
  if (!Number.isSafeInteger(seq) || state.data.lastCommandId !== intent.generation ||
      snapshot.projectRevisionId !== intent.projectRevisionId) refuse('BOOK_CHANGED');
  const domain = readRevisionPasses(project.atlas, project.id);
  const pass = activePass(domain);
  const passes = [...domain.passes];
  if (intent.operation === 'START') {
    if (pass) refuse('PASS_ALREADY_OPEN');
    const reason = blockedStartReason(domain, snapshot.sceneOrder.length);
    if (reason) refuse(reason);
    passes.push({ passId: passKey(project.id, seq), goal: intent.goal, openedAt: seq,
      projectRevisionId: snapshot.projectRevisionId, sceneIds: [...snapshot.sceneOrder], events: [] });
  } else {
    if (!pass || pass.passId !== intent.passId || pass.events.length + 1 !== intent.expectedRevision) refuse('PASS_CHANGED');
    const event = { operation: intent.operation, seq, projectRevisionId: snapshot.projectRevisionId };
    const observed = progress(pass, snapshot);
    if (intent.operation === 'CHECK') {
      const status = observed.statuses.get(intent.sceneId);
      if (!['PENDING', 'CHANGED'].includes(status) || snapshot.sceneRevisionsById[intent.sceneId] !== intent.sceneRevision) {
        refuse('SCENE_CHANGED_OR_ALREADY_CHECKED');
      }
      event.sceneId = intent.sceneId;
      event.sceneRevision = snapshot.sceneRevisionsById[intent.sceneId];
    } else if (intent.operation === 'COMPLETE' && observed.checked !== pass.sceneIds.length) refuse('PASS_INCOMPLETE');
    passes[passes.length - 1] = { ...pass, events: [...pass.events, event] };
  }
  const next = readRevisionPasses({ revisionPasses: { ...domain, passes } }, project.id);
  // Keep room to stop the pass even when the next edit reaches a storage limit.
  if (intent.operation === 'START' || intent.operation === 'CHECK') {
    if (domainEntryCount(next) >= limits.entries) refuse('HISTORY_LIMIT');
    const closure = { operation: 'ARCHIVE', seq: Number.MAX_SAFE_INTEGER, projectRevisionId: snapshot.projectRevisionId };
    const domainBytes = new TextEncoder().encode(JSON.stringify(next)).length;
    if (domainBytes + JSON.stringify(closure).length + 1 > limits.bytes) refuse('DOMAIN_BYTE_LIMIT');
  }
  return next;
}

export function projectRevisionPass(project, sceneId, generation, rowLimit, expectedProjectId = project.id) {
  const unavailable = { state: 'unavailable', reason: 'WHOLE_PROJECT_REQUIRED', context: null, active: null, selected: null, history: [] };
  if (!identifier(project.id) || project.id !== expectedProjectId) return unavailable;
  const domain = readRevisionPasses(project.atlas, project.id);
  let snapshot;
  try { snapshot = readAtlasAuthorBookSnapshot(project, project.id); } catch {
    return unavailable;
  }
  const pass = activePass(domain);
  const closedPasses = domain.passes.filter(item => item !== pass);
  const visibleCount = Number.isSafeInteger(rowLimit) ? Math.max(0, Math.min(rowLimit, closedPasses.length)) : closedPasses.length;
  const history = closedPasses.slice(closedPasses.length - visibleCount).reverse()
    .map(item => ({ passId: item.passId, goal: item.goal, outcome: outcome(item), total: item.sceneIds.length }));
  const context = { projectId: project.id, projectRevisionId: snapshot.projectRevisionId, generation,
    expectedRevision: pass ? pass.events.length + 1 : 0, passId: pass?.passId ?? null };
  if (!pass) return { state: 'ready', reason: blockedStartReason(domain, snapshot.sceneOrder.length),
    context, active: null, selected: null, history };
  const observed = progress(pass, snapshot);
  const active = { passId: pass.passId, goal: pass.goal, total: pass.sceneIds.length, checked: observed.checked, missing: observed.missing };
  const nextId = snapshot.sceneOrder.find(id => ['PENDING', 'CHANGED'].includes(observed.statuses.get(id)));
  active.nextScene = nextId ? { sceneId: nextId, title: project.scenes[nextId]?.title || nextId } : null;
  const selected = sceneId ? { sceneId, sceneRevision: Object.hasOwn(snapshot.sceneRevisionsById, sceneId) ? snapshot.sceneRevisionsById[sceneId] : null,
    status: observed.statuses.get(sceneId) ?? 'OUTSIDE_PASS' } : null;
  return { state: 'ready', reason: null, context, active, selected, history };
}
