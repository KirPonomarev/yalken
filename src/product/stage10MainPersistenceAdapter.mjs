import { ATLAS_STORY_EVENT_SOURCE_STALE, ATLAS_STORY_EVENT_RECOVERY_REQUIRED } from '../core/atlas-story-events-v1.mjs';
import { assertAtlasBookAuthoringCoreState, atlasBookCommandPolicy, ATLAS_CAUSAL_SOURCE_STALE, ATLAS_CAUSAL_RECOVERY_REQUIRED } from '../core/atlas-reader-disclosure-v1.mjs';
import { assertAtlasAuthoredDecisionCoreState } from '../core/atlas-authored-decision-memory-v1.mjs';
import { readAtlasAuthoredTimeKnowledgeOwnData, assertAtlasAuthoredTimeKnowledgeCoreState, assertAtlasAuthoredTimeKnowledgeDataCarrier } from '../core/atlas-authored-time-knowledge-v1.mjs';
import fs from 'node:fs/promises';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

import { hashCanonicalValue } from '../core/browser-safe-hash.mjs';
import { createStage10IntegrityAnchor, validateStage10IntegrityAnchor, stage10SessionDigest, stage10AuthorityStoreDigest } from './stage10IntegrityAnchor.mjs';
import { STAGE10_ATLAS_SESSION_SIZE_LIMIT_ERROR, validatePersistedBundle, validateStage10MissingAnchorRecoveryPair } from './stage10ProductWiring.mjs';
import { STAGE10_NOTES_PUBLICATION_COMMAND, verifyNotesPublicationAuthority } from './stage10CommandReceiptAuthorityHead.mjs';
import projectTransactions from '../core/project-transaction-v1.cjs';
import { createMainProjectManifestAuthority } from './mainProjectManifestAuthority.mjs';
import { stage10ProjectPathIdentity } from './stage10ProjectIdentityKey.mjs';
import { validateStage10RecoverySnapshot } from './stage10RecoverySnapshot.mjs';

export const STAGE10_MAIN_PERSISTENCE_PORT_SCHEMA = 'yalken.stage10.mainPersistencePort.v1';
export const STAGE10_MAIN_TRANSACTION_SCHEMA = 'yalken.stage10.mainPersistenceTransaction.v5';
export const STAGE10_PROJECT_TRUTH_MUTATION_SCHEMA = 'yalken.stage10.projectTruthMutation.v1';
export const STAGE10_EXTERNAL_ARTIFACT_MUTATION_SCHEMA = 'yalken.stage10.externalArtifactMutation.v1';
export const STAGE10_EXTERNAL_ARTIFACT_RESERVATION_SCHEMA = 'yalken.stage10.externalArtifactReservation.v1';
const STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA = 'yalken.stage10.mainPersistenceTransaction.v1';
const STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V2 = 'yalken.stage10.mainPersistenceTransaction.v2';
const STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V3 = 'yalken.stage10.mainPersistenceTransaction.v3';
const STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V4 = 'yalken.stage10.mainPersistenceTransaction.v4';

const SESSION_FILENAME = 'product-session.v2.json';
const AUTHORITY_FILENAME = 'command-receipt-authority-store.v2.json';
const STAGE10_HISTORY_FILE_MAX_BYTES = 32 * 1024 * 1024;
const RECOVERY_DIRNAME = 'recovery';
const PROJECT_TRUTH_RECOVERY_FILENAME = 'project-truth.latest.v1.json';
const PROJECT_SERIALIZATION_QUEUES = new Map();
const CLEAN_REOPEN_READERS = new WeakMap();
const CLEAN_REOPEN_RESULTS = new WeakMap();

export async function readStage10VerifiedCleanReopen(port, projectId) {
  const read = CLEAN_REOPEN_READERS.get(port);
  return read ? read(projectId) : null;
}

export function takeStage10VerifiedCleanReopen(port, projectId, handle) {
  const result = CLEAN_REOPEN_RESULTS.get(handle);
  if (!result || result.port !== port || result.projectId !== projectId) {
    throw typedError('E_STAGE10_PERSISTED_BUNDLE_INVALID', 'VERIFIED_REOPEN_HANDLE_REQUIRED');
  }
  CLEAN_REOPEN_RESULTS.delete(handle);
  result.assertCurrent();
  return result.verified;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function typedError(code, reason, details) {
  const error = { code, op: 'stage10.mainPersistencePort', reason };
  if (isPlainObject(details)) error.details = cloneJson(details);
  return error;
}

function projectIdentity(projectId) {
  const identity = stage10ProjectPathIdentity(projectId);
  if (!identity.ok) {
    throw typedError('E_STAGE10_PERSISTENCE_PROJECT_ID_INVALID', 'PROJECT_ID_INVALID');
  }
  return identity;
}

function projectStorageKey(projectId) {
  return projectIdentity(projectId).canonicalKey;
}

function safeSnapshotKey(snapshotId) {
  const normalized = normalizeString(snapshotId);
  if (!normalized || !/^[a-zA-Z0-9._:-]{1,180}$/u.test(normalized)) {
    throw typedError('E_STAGE10_RECOVERY_SNAPSHOT_ID_INVALID', 'RECOVERY_SNAPSHOT_ID_INVALID');
  }
  return normalized.replace(/[^a-zA-Z0-9._-]/gu, '_');
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export function prepareStage10AtlasSessionText(session) {
  const text = jsonText(session);
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > STAGE10_HISTORY_FILE_MAX_BYTES) {
    return {
      ok: false,
      storageWritten: false,
      error: typedError(STAGE10_ATLAS_SESSION_SIZE_LIMIT_ERROR, 'ATLAS_SESSION_SIZE_LIMIT', {
        bytes,
        maxBytes: STAGE10_HISTORY_FILE_MAX_BYTES,
        storageWritten: false,
      }),
    };
  }
  return { ok: true, text };
}

async function defaultAtomicWrite(targetPath, content) {
  const temporaryPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporaryPath, content, 'utf8');
  await fs.rename(temporaryPath, targetPath);
  return { success: true };
}

async function readJsonIfPresent(targetPath, label) {
  let raw;
  try {
    raw = await fs.readFile(targetPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw typedError('E_STAGE10_PERSISTENCE_READ_FAILED', 'PERSISTENCE_READ_FAILED', { label, code: error?.code || '' });
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw typedError('E_STAGE10_PERSISTENCE_JSON_INVALID', 'PERSISTENCE_JSON_INVALID', { label });
  }
}

function assertRawAuthoredTimeSession(session) {
  assertAtlasAuthoredTimeKnowledgeDataCarrier(session);
  assertAtlasAuthoredTimeKnowledgeCoreState(readAtlasAuthoredTimeKnowledgeOwnData(session, 'coreState'));
  assertAtlasAuthoredDecisionCoreState(readAtlasAuthoredTimeKnowledgeOwnData(session, 'coreState'));
  assertAtlasBookAuthoringCoreState(readAtlasAuthoredTimeKnowledgeOwnData(session, 'coreState'));
}
function assertRawAuthoredTimeBundle(bundle) {
  assertAtlasAuthoredTimeKnowledgeDataCarrier(bundle);
  assertRawAuthoredTimeSession(readAtlasAuthoredTimeKnowledgeOwnData(bundle, 'session'));
}
function bundleDigest(bundle) {
  assertRawAuthoredTimeBundle(bundle);
  if (!isPlainObject(bundle)) return '';
  return hashCanonicalValue({
    session: bundle.session,
    authorityStore: bundle.authorityStore,
    integrityAnchor: bundle.integrityAnchor,
  });
}

function bundleRevision(bundle) {
  const events = bundle?.session?.eventLog?.events;
  return Array.isArray(events) ? events.length : 0;
}

function bundleAuthorityHeadDigest(bundle) {
  return normalizeString(bundle?.authorityStore?.currentHead?.authorityHeadDigest);
}

function transactionFencingBindingDigest(transaction) {
  const binding = {
    schemaVersion: transaction?.schemaVersion,
    projectId: transaction?.projectId,
    fencingGeneration: transaction?.fencingGeneration,
    leaseOwnerTokenDigest: transaction?.leaseOwnerTokenDigest,
    previousBundleDigest: transaction?.previousBundleDigest,
    nextBundleDigest: transaction?.nextBundleDigest,
    projectTruthMutationDigest: transaction?.projectTruthMutationDigest,
    expectedPreviousRevision: transaction?.expectedPreviousRevision,
    expectedPreviousAuthorityHeadDigest: transaction?.expectedPreviousAuthorityHeadDigest,
  };
  if (transaction?.schemaVersion === STAGE10_MAIN_TRANSACTION_SCHEMA) {
    binding.externalArtifactReservationDigest = transaction?.externalArtifactReservationDigest;
  }
  return hashCanonicalValue(binding);
}

function sameValue(left, right) {
  return hashCanonicalValue(left) === hashCanonicalValue(right);
}

function hashText(value) {
  return createHash('sha256').update(Buffer.from(typeof value === 'string' ? value : '', 'utf8')).digest('hex');
}

const PDF_ARTIFACT_SCHEMA = 'yalken.stage10.externalArtifactMutation.v2';
const PDF_ARTIFACT_MAX_BYTES = 8 * 1024 * 1024;

function normalizePdfArtifact(input) {
  const keys = ['schemaVersion', 'targetPath', 'format', 'mediaType', 'nextBase64', 'nextByteLength', 'nextHash',
    'previousExists', 'previousBase64', 'previousByteLength', 'previousHash'];
  const invalid = () => { throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_MUTATION_INVALID', 'EXTERNAL_ARTIFACT_MUTATION_INVALID'); };
  if (Object.keys(input).length !== keys.length || keys.some(key => !Object.hasOwn(input, key))
    || typeof input.targetPath !== 'string' || input.targetPath.includes('\0') || !path.isAbsolute(input.targetPath) || input.targetPath !== input.targetPath.trim()
    || input.targetPath === path.parse(input.targetPath).root || input.format !== 'pdf' || input.mediaType !== 'application/pdf'
    || typeof input.previousExists !== 'boolean') invalid();
  for (const side of ['next', 'previous']) {
    const encoded = input[side + 'Base64'], length = input[side + 'ByteLength'], hash = input[side + 'Hash'];
    if (typeof encoded !== 'string' || !Number.isSafeInteger(length) || length < (side === 'next' ? 1 : 0)
      || length > PDF_ARTIFACT_MAX_BYTES || encoded.length > 4 * Math.ceil(PDF_ARTIFACT_MAX_BYTES / 3)
      || encoded.length !== 4 * Math.ceil(length / 3) || /[^A-Za-z0-9+/=]/u.test(encoded)) invalid();
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.length !== length || bytes.toString('base64') !== encoded) invalid();
    if (side === 'previous' && !input.previousExists) {
      if (length !== 0 || encoded !== '' || hash !== '') invalid();
    } else if (!/^[a-f0-9]{64}$/u.test(hash) || createHash('sha256').update(bytes).digest('hex') !== hash) invalid();
    if (side === 'next' && (!/^%PDF-[12]\.\d[\r\n]/u.test(bytes.subarray(0, 9).toString('latin1'))
      || !/%%EOF[\t\r\n ]*$/u.test(bytes.subarray(-1024).toString('latin1')))) invalid();
  }
  return Object.fromEntries(keys.map(key => [key, input[key]]));
}

function artifactText(mutation, side) {
  return mutation.schemaVersion === PDF_ARTIFACT_SCHEMA ? mutation[side + 'Base64'] : mutation[side + 'Text'];
}

function artifactHash(text, mutation) {
  return mutation.schemaVersion === PDF_ARTIFACT_SCHEMA
    ? createHash('sha256').update(Buffer.from(text || '', 'base64')).digest('hex') : hashText(text);
}

function normalizeExternalArtifactMutation(input) {
  if (!isPlainObject(input)) return null;
  if (input.schemaVersion === PDF_ARTIFACT_SCHEMA) return normalizePdfArtifact(input);
  const mutation = {
    schemaVersion: input.schemaVersion,
    targetPath: normalizeString(input.targetPath),
    format: normalizeString(input.format),
    mediaType: normalizeString(input.mediaType),
    nextText: typeof input.nextText === 'string' ? input.nextText : null,
    nextHash: normalizeString(input.nextHash),
    previousExists: input.previousExists === true,
    previousText: typeof input.previousText === 'string' ? input.previousText : null,
    previousHash: normalizeString(input.previousHash),
  };
  if (
    mutation.schemaVersion !== STAGE10_EXTERNAL_ARTIFACT_MUTATION_SCHEMA
    || !path.isAbsolute(mutation.targetPath)
    || mutation.targetPath === path.parse(mutation.targetPath).root
    || !['json', 'svg', 'markdown'].includes(mutation.format)
    || (mutation.format === 'markdown' && (input.format !== 'markdown' || input.mediaType !== 'text/markdown'
      || typeof input.previousExists !== 'boolean' || input.nextHash !== mutation.nextHash || input.previousHash !== mutation.previousHash
      || Buffer.byteLength(mutation.previousText || '', 'utf8') > 8 * 1024 * 1024))
    || !mutation.mediaType
    || mutation.nextText === null
    || mutation.nextText.length === 0
    || Buffer.byteLength(mutation.nextText, 'utf8') > 8 * 1024 * 1024
    || mutation.nextHash !== hashText(mutation.nextText)
    || mutation.previousText === null
    || (mutation.previousExists && mutation.previousHash !== hashText(mutation.previousText))
    || (!mutation.previousExists && (mutation.previousText !== '' || mutation.previousHash !== ''))
  ) {
    throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_MUTATION_INVALID', 'EXTERNAL_ARTIFACT_MUTATION_INVALID');
  }
  return mutation;
}

function createExternalArtifactReservation(projectId, mutation, lease) {
  if (!mutation) return null;
  const reservationId = randomUUID();
  const prefix = `${mutation.targetPath}.stage10-cas.${reservationId}`;
  return {
    schemaVersion: STAGE10_EXTERNAL_ARTIFACT_RESERVATION_SCHEMA,
    projectId: normalizeString(projectId),
    reservationId,
    targetPath: mutation.targetPath,
    candidatePath: `${prefix}.next`,
    backupPath: `${prefix}.previous`,
    conflictPath: `${mutation.targetPath}.stage10-aborted.${mutation.nextHash.slice(0, 12)}.${reservationId}`,
    previousExists: mutation.previousExists,
    previousHash: mutation.previousHash,
    nextHash: mutation.nextHash,
    fencingGeneration: Number(lease?.fencingGeneration),
    leaseOwnerTokenDigest: normalizeString(lease?.ownerTokenDigest),
  };
}

function normalizeExternalArtifactReservation(projectId, mutation, input) {
  if (!mutation && input === null) return null;
  if (!mutation || !isPlainObject(input)) {
    throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_INVALID', 'EXTERNAL_ARTIFACT_RESERVATION_INVALID');
  }
  const reservation = {
    schemaVersion: input.schemaVersion,
    projectId: normalizeString(input.projectId),
    reservationId: normalizeString(input.reservationId),
    targetPath: normalizeString(input.targetPath),
    candidatePath: normalizeString(input.candidatePath),
    backupPath: normalizeString(input.backupPath),
    conflictPath: normalizeString(input.conflictPath),
    previousExists: input.previousExists === true,
    previousHash: normalizeString(input.previousHash),
    nextHash: normalizeString(input.nextHash),
    fencingGeneration: Number(input.fencingGeneration),
    leaseOwnerTokenDigest: normalizeString(input.leaseOwnerTokenDigest),
  };
  const parent = path.dirname(mutation.targetPath);
  const prefix = `${mutation.targetPath}.stage10-cas.${reservation.reservationId}`;
  if (
    reservation.schemaVersion !== STAGE10_EXTERNAL_ARTIFACT_RESERVATION_SCHEMA
    || reservation.projectId !== normalizeString(projectId)
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(reservation.reservationId)
    || reservation.targetPath !== mutation.targetPath
    || reservation.candidatePath !== `${prefix}.next`
    || reservation.backupPath !== `${prefix}.previous`
    || reservation.conflictPath !== `${mutation.targetPath}.stage10-aborted.${mutation.nextHash.slice(0, 12)}.${reservation.reservationId}`
    || [reservation.candidatePath, reservation.backupPath, reservation.conflictPath]
      .some((candidate) => path.dirname(candidate) !== parent)
    || reservation.previousExists !== mutation.previousExists
    || reservation.previousHash !== mutation.previousHash
    || reservation.nextHash !== mutation.nextHash
    || !Number.isSafeInteger(reservation.fencingGeneration)
    || reservation.fencingGeneration <= 0
    || !/^[a-f0-9]{64}$/u.test(reservation.leaseOwnerTokenDigest)
  ) {
    throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_INVALID', 'EXTERNAL_ARTIFACT_RESERVATION_INVALID');
  }
  return reservation;
}

function normalizeProjectTruthMutation(projectId, input) {
  if (!isPlainObject(input)) return null;
  const normalized = {
    schemaVersion: input.schemaVersion,
    projectId: normalizeString(input.projectId),
    relativePath: normalizeString(input.relativePath),
    previousText: typeof input.previousText === 'string' ? input.previousText : null,
    nextText: typeof input.nextText === 'string' ? input.nextText : null,
    previousHash: normalizeString(input.previousHash),
    nextHash: normalizeString(input.nextHash),
    externalArtifactMutation: normalizeExternalArtifactMutation(input.externalArtifactMutation),
  };
  if (
    normalized.schemaVersion !== STAGE10_PROJECT_TRUTH_MUTATION_SCHEMA
    || normalized.projectId !== normalizeString(projectId)
    || normalized.relativePath !== 'project.craftsman.json'
    || normalized.previousText === null
    || normalized.nextText === null
    || normalized.previousHash !== hashText(normalized.previousText)
    || normalized.nextHash !== hashText(normalized.nextText)
  ) {
    throw typedError('E_STAGE10_PROJECT_TRUTH_MUTATION_INVALID', 'PROJECT_TRUTH_MUTATION_INVALID');
  }
  try {
    const previousManifest = JSON.parse(normalized.previousText);
    const nextManifest = JSON.parse(normalized.nextText);
    if (
      !isPlainObject(previousManifest)
      || !isPlainObject(nextManifest)
      || normalizeString(previousManifest.projectId) !== normalizeString(projectId)
      || normalizeString(nextManifest.projectId) !== normalizeString(projectId)
    ) {
      throw new Error('PROJECT_TRUTH_PROJECT_MISMATCH');
    }
  } catch {
    throw typedError('E_STAGE10_PROJECT_TRUTH_MUTATION_JSON_INVALID', 'PROJECT_TRUTH_MUTATION_JSON_INVALID');
  }
  return normalized;
}

function validateBundleIntegrity(projectId, bundle, previousAnchor) {
  assertRawAuthoredTimeBundle(bundle);
  if (!isPlainObject(bundle)) {
    throw typedError('E_STAGE10_PERSISTENCE_BUNDLE_INVALID', 'PERSISTENCE_BUNDLE_REQUIRED');
  }
  const verified = validateStage10IntegrityAnchor(bundle.integrityAnchor, {
    projectId,
    session: bundle.session,
    authorityStore: bundle.authorityStore,
    previousAnchor,
  });
  if (!verified.ok) {
    throw typedError(
      'E_STAGE10_PERSISTENCE_BUNDLE_INTEGRITY_INVALID',
      'PERSISTENCE_BUNDLE_INTEGRITY_INVALID',
      { anchorReason: verified.error?.reason || '' },
    );
  }
  return verifyNotesPublicationAuthority(bundle.authorityStore, bundle.session.eventLog);
}

// These snapshots contain only trusted profile files. Archive history is a
// candidate for comparison and never supplies or modifies an anchor.
export function inspectStage10ArchiveRestoreAdmission({ projectId, anchorRoot, sessionBytes, authorityBytes }) {
  const maxAnchorBytes = 256 * 1024;
  const statIfPresent = file => {
    try { return lstatSync(file, { bigint: true }); }
    catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
  };
  const identity = stat => `${stat.dev}:${stat.ino}:${stat.mode}`;
  const revision = stat => `${identity(stat)}:${stat.nlink}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  const directoryIdentity = directory => {
    const stat = lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid local trust directory');
    return identity(stat);
  };
  const readAnchor = file => {
    const named = statIfPresent(file);
    if (!named) return null;
    if (!named.isFile() || named.nlink !== 1n || named.size > BigInt(maxAnchorBytes)) throw new Error('Invalid local trust file');
    const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const before = fstatSync(fd, { bigint: true });
      if (revision(before) !== revision(named)) throw new Error('Local trust file changed');
      const buffer = Buffer.alloc(Number(named.size) + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const bytes = readSync(fd, buffer, offset, buffer.length - offset, offset);
        if (bytes === 0) break;
        offset += bytes;
      }
      if (offset !== Number(named.size) || revision(fstatSync(fd, { bigint: true })) !== revision(named)
        || revision(lstatSync(file, { bigint: true })) !== revision(named)) throw new Error('Local trust file changed');
      return { revision: revision(named), bytes: buffer.subarray(0, offset) };
    } finally { closeSync(fd); }
  };
  const sameFile = (a, b) => a === null || b === null ? a === b : a.revision === b.revision && a.bytes.equals(b.bytes);

  try {
    const { canonicalKey, legacyKey } = projectIdentity(projectId);
    const capture = () => {
      const userData = realpathSync(path.dirname(anchorRoot));
      const root = path.join(userData, path.basename(anchorRoot));
      const pathIdentities = [userData, directoryIdentity(userData), directoryIdentity(root)];
      // A legacy-only root cannot be carried through this path's canonical lease
      // allocation. Ordinary Stage-10 migration still owns any legacy recovery.
      if (statIfPresent(path.join(root, legacyKey))) throw new Error('Ambiguous local trust root');
      let projectRoot = root;
      for (const component of canonicalKey.split('/')) {
        projectRoot = path.join(projectRoot, component);
        pathIdentities.push(directoryIdentity(projectRoot));
      }
      if (statIfPresent(path.join(projectRoot, 'pending-transaction.v1.json'))) throw new Error('Pending local trust transaction');
      return { pathIdentities, current: readAnchor(path.join(projectRoot, 'integrity-anchor.v1.json')),
        previous: readAnchor(path.join(projectRoot, 'integrity-anchor.recovery.v1.json')) };
    };
    const bound = capture();
    if (!bound.current || sessionBytes.length > STAGE10_HISTORY_FILE_MAX_BYTES
        || authorityBytes.length > STAGE10_HISTORY_FILE_MAX_BYTES) return null;
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const decode = bytes => JSON.parse(utf8.decode(bytes));
    const session = decode(sessionBytes), authorityStore = decode(authorityBytes);
    validateStage10MissingAnchorRecoveryPair(session, authorityStore, projectId);
    validateBundleIntegrity(projectId, { session, authorityStore, integrityAnchor: decode(bound.current.bytes) },
      bound.previous ? decode(bound.previous.bytes) : null);
    const isCurrent = () => {
      try {
        const current = capture();
        return current.pathIdentities.every((identity, index) => identity === bound.pathIdentities[index])
          && sameFile(bound.current, current.current) && sameFile(bound.previous, current.previous);
      } catch { return false; }
    };
    return isCurrent() ? isCurrent : null;
  } catch { return null; }
}

function serializeProjectOperation(projectId, operation) {
  const key = projectStorageKey(projectId);
  const previous = PROJECT_SERIALIZATION_QUEUES.get(key) || Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  PROJECT_SERIALIZATION_QUEUES.set(key, current);
  return current.finally(() => {
    if (PROJECT_SERIALIZATION_QUEUES.get(key) === current) {
      PROJECT_SERIALIZATION_QUEUES.delete(key);
    }
  });
}

export function createStage10MainPersistenceAdapter(input = {}) {
  const requestedProjectRoot = normalizeString(input.projectRoot);
  const requestedAnchorRoot = normalizeString(input.anchorRoot);
  if (!requestedProjectRoot || !requestedAnchorRoot) {
    throw typedError('E_STAGE10_PERSISTENCE_ROOT_INVALID', 'PERSISTENCE_ROOT_INVALID');
  }
  const projectRoot = path.resolve(requestedProjectRoot);
  const anchorRoot = path.resolve(requestedAnchorRoot);
  if (projectRoot === path.parse(projectRoot).root || anchorRoot === path.parse(anchorRoot).root) {
    throw typedError('E_STAGE10_PERSISTENCE_ROOT_INVALID', 'PERSISTENCE_ROOT_INVALID');
  }
  const writeFileAtomic = typeof input.writeFileAtomic === 'function' ? input.writeFileAtomic : defaultAtomicWrite;
  const onKillpoint = typeof input.onKillpoint === 'function' ? input.onKillpoint : null;
  const recoveryConsumedProjects = new Set();
  let importedCopyCompleted = false;
  let importCopyPublication = null;
  const leaseClock = typeof input.leaseNowMs === 'function' ? input.leaseNowMs : () => Date.now();
  const leaseMonotonicClock = typeof input.leaseNowMonotonicMs === 'function'
    ? input.leaseNowMonotonicMs
    : (typeof input.leaseNowMs === 'function'
      ? input.leaseNowMs
      : () => Number(process.hrtime.bigint() / 1_000_000n));
  const transactionAuthority = isPlainObject(input.transactionAuthority)
    && typeof input.transactionAuthority.withProjectLease === 'function'
    && typeof input.transactionAuthority.commitManifestText === 'function'
    ? input.transactionAuthority
    : createMainProjectManifestAuthority({
      anchorRoot,
      writeFileAtomic,
      leaseTtlMs: input.leaseTtlMs,
      leaseNowMs: leaseClock,
      leaseNowMonotonicMs: leaseMonotonicClock,
      useLeaseHeartbeatWorker: input.useLeaseHeartbeatWorker,
    });
  const leaseManager = transactionAuthority.leaseManager;
  const notesCommits = new WeakMap();

  async function readMigrationRecord(targetPath, label) {
    let raw;
    try {
      raw = await fs.readFile(targetPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_READ_FAILED', 'PROJECT_KEY_MIGRATION_READ_FAILED', {
        label,
        code: error?.code || '',
      });
    }
    try {
      const value = JSON.parse(raw);
      if (!isPlainObject(value)) throw new Error('NOT_OBJECT');
      return value;
    } catch {
      throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_RECORD_INVALID', 'PROJECT_KEY_MIGRATION_RECORD_INVALID', {
        label,
      });
    }
  }

  async function inspectAnchorRootIdentity(root) {
    let entries;
    try {
      entries = await fs.readdir(root);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { exists: false, projectId: '', entries: [], leaseMetadata: null };
      }
      throw error;
    }
    const candidates = [
      ['anchor', path.join(root, 'integrity-anchor.v1.json')],
      ['anchorRecovery', path.join(root, 'integrity-anchor.recovery.v1.json')],
      ['transaction', path.join(root, 'pending-transaction.v1.json')],
      ['leaseV3', path.join(root, 'project-transaction.lease', 'owner.v3.json')],
      ['leaseV2', path.join(root, 'project-transaction.lease', 'owner.v2.json')],
      ['leaseV1', path.join(root, 'project-transaction.lease', 'owner.v1.json')],
      ['fence', path.join(root, 'fencing-generation.v1.json')],
    ];
    const evidence = [];
    let leaseMetadata = null;
    for (const [label, targetPath] of candidates) {
      const record = await readMigrationRecord(targetPath, label);
      if (!record) continue;
      const evidenceProjectId = normalizeString(record.projectId);
      if (!evidenceProjectId) {
        throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_IDENTITY_MISSING', 'PROJECT_KEY_MIGRATION_IDENTITY_MISSING', {
          label,
        });
      }
      evidence.push({ label, projectId: evidenceProjectId });
      if (label === 'leaseV3' || label === 'leaseV2' || label === 'leaseV1') leaseMetadata = record;
    }
    const projectIds = [...new Set(evidence.map((item) => item.projectId))];
    if (projectIds.length > 1) {
      throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_IDENTITY_CONFLICT', 'PROJECT_KEY_MIGRATION_IDENTITY_CONFLICT', {
        projectIds,
      });
    }
    return {
      exists: true,
      projectId: projectIds[0] || '',
      entries,
      leaseMetadata,
    };
  }

  async function legacyLeaseIsActive(root, evidence) {
    const leaseDirectory = path.join(root, 'project-transaction.lease');
    let stat;
    try {
      stat = await fs.stat(leaseDirectory);
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      throw error;
    }
    const ownerTokenDigest = normalizeString(evidence.leaseMetadata?.ownerTokenDigest);
    const maxTtlMs = Number(leaseManager.ttlMs) || 60_000;
    if (evidence.leaseMetadata?.schemaVersion === 'yalken.mainProjectLease.v3' && /^[a-f0-9]{64}$/u.test(ownerTokenDigest)) {
      const heartbeatPath = path.join(root, `lease-heartbeat.${ownerTokenDigest}.v2.json`);
      const heartbeat = await readMigrationRecord(heartbeatPath, 'leaseHeartbeatV2');
      const monotonicRenewedAtMs = Number(heartbeat?.monotonicRenewedAtMs);
      const monotonicExpiresAtMs = Number(heartbeat?.monotonicExpiresAtMs);
      const monotonicNowMs = leaseMonotonicClock();
      if (
        heartbeat?.projectId === evidence.projectId
        && heartbeat?.processInstanceId === evidence.leaseMetadata?.processInstanceId
        && heartbeat?.ownerTokenDigest === ownerTokenDigest
        && Number(heartbeat?.fencingGeneration) === Number(evidence.leaseMetadata?.fencingGeneration)
        && Number.isFinite(monotonicRenewedAtMs)
        && Number.isFinite(monotonicExpiresAtMs)
        && monotonicExpiresAtMs > monotonicRenewedAtMs
        && monotonicExpiresAtMs - monotonicRenewedAtMs <= maxTtlMs
        && monotonicRenewedAtMs <= monotonicNowMs + Number(leaseManager.heartbeatIntervalMs || 5_000)
      ) {
        return monotonicNowMs < monotonicExpiresAtMs;
      }
      return false;
    }
    if (/^[a-f0-9]{64}$/u.test(ownerTokenDigest)) {
      const heartbeatPath = path.join(root, `lease-heartbeat.${ownerTokenDigest}.v1.json`);
      const heartbeat = await readMigrationRecord(heartbeatPath, 'leaseHeartbeatV1');
      if (
        heartbeat?.projectId === evidence.projectId
        && heartbeat?.ownerTokenDigest === ownerTokenDigest
        && Number(heartbeat?.fencingGeneration) === Number(evidence.leaseMetadata?.fencingGeneration)
      ) {
        let heartbeatMtimeMs = 0;
        try {
          heartbeatMtimeMs = (await fs.stat(heartbeatPath)).mtimeMs;
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        const expiresAtMs = Number(heartbeat.expiresAtMs);
        const boundedExpiryMs = heartbeatMtimeMs + maxTtlMs;
        if (heartbeatMtimeMs > 0) {
          return leaseClock() < (Number.isFinite(expiresAtMs)
            ? Math.min(expiresAtMs, boundedExpiryMs)
            : boundedExpiryMs);
        }
      }
    }
    const expiresAtMs = Number(evidence.leaseMetadata?.expiresAtMs);
    const boundedExpiryMs = stat.mtimeMs + maxTtlMs;
    return leaseClock() < (Number.isFinite(expiresAtMs)
      ? Math.min(expiresAtMs, boundedExpiryMs)
      : boundedExpiryMs);
  }

  async function ensureProjectAnchorRootBinding(projectId, { allowLegacyMigration = true } = {}) {
    const identity = projectIdentity(projectId);
    const canonicalRoot = path.join(anchorRoot, identity.canonicalKey);
    const legacyRoot = path.join(anchorRoot, identity.legacyKey);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const [canonical, legacy] = await Promise.all([
        inspectAnchorRootIdentity(canonicalRoot),
        inspectAnchorRootIdentity(legacyRoot),
      ]);
      if (canonical.exists) {
        if (canonical.projectId && canonical.projectId !== identity.projectId) {
          throw typedError('E_STAGE10_PROJECT_KEY_CANONICAL_COLLISION', 'PROJECT_KEY_CANONICAL_COLLISION', {
            projectId: identity.projectId,
            boundProjectId: canonical.projectId,
          });
        }
        if (!canonical.projectId && canonical.entries.length > 0) {
          throw typedError('E_STAGE10_PROJECT_KEY_CANONICAL_AMBIGUOUS', 'PROJECT_KEY_CANONICAL_AMBIGUOUS');
        }
        if (legacy.exists && legacy.projectId === identity.projectId) {
          throw typedError('E_STAGE10_PROJECT_KEY_DUPLICATE_ROOT', 'PROJECT_KEY_DUPLICATE_ROOT');
        }
        if (legacy.exists && legacy.projectId && legacy.projectId !== identity.projectId) {
          throw typedError('E_STAGE10_PROJECT_KEY_LEGACY_COLLISION', 'PROJECT_KEY_LEGACY_COLLISION', {
            projectId: identity.projectId,
            boundProjectId: legacy.projectId,
          });
        }
        return { identity, migrated: false };
      }
      if (!allowLegacyMigration) return null;
      if (!legacy.exists) return { identity, migrated: false };
      if (!legacy.projectId) {
        if (legacy.entries.length === 0) return { identity, migrated: false };
        throw typedError('E_STAGE10_PROJECT_KEY_LEGACY_AMBIGUOUS', 'PROJECT_KEY_LEGACY_AMBIGUOUS');
      }
      if (legacy.projectId !== identity.projectId) {
        throw typedError('E_STAGE10_PROJECT_KEY_LEGACY_COLLISION', 'PROJECT_KEY_LEGACY_COLLISION', {
          projectId: identity.projectId,
          boundProjectId: legacy.projectId,
        });
      }
      if (await legacyLeaseIsActive(legacyRoot, legacy)) {
        throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_LEASE_HELD', 'PROJECT_KEY_MIGRATION_LEASE_HELD', {
          projectId: identity.projectId,
          ownerPid: Number(legacy.leaseMetadata?.ownerPid) || 0,
        });
      }
      try {
        await fs.mkdir(path.dirname(canonicalRoot), { recursive: true });
        await fs.rename(legacyRoot, canonicalRoot);
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'EEXIST' || error?.code === 'ENOTEMPTY') continue;
        throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_FAILED', 'PROJECT_KEY_MIGRATION_FAILED', {
          code: error?.code || '',
        });
      }
      const migrated = await inspectAnchorRootIdentity(canonicalRoot);
      if (!migrated.exists || migrated.projectId !== identity.projectId) {
        throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_READBACK_INVALID', 'PROJECT_KEY_MIGRATION_READBACK_INVALID');
      }
      return { identity, migrated: true };
    }
    throw typedError('E_STAGE10_PROJECT_KEY_MIGRATION_RACE', 'PROJECT_KEY_MIGRATION_RACE');
  }

  function pathsFor(projectId) {
    const identity = projectIdentity(projectId);
    const projectKey = identity.canonicalKey;
    const stateRoot = path.join(projectRoot, '.stage10-local');
    const projectAnchorRoot = path.join(anchorRoot, projectKey);
    return {
      projectId: identity.projectId,
      projectKey,
      legacyProjectKey: identity.legacyKey,
      stateRoot,
      session: path.join(stateRoot, SESSION_FILENAME),
      authority: path.join(stateRoot, AUTHORITY_FILENAME),
      recoveryRoot: path.join(stateRoot, RECOVERY_DIRNAME),
      projectTruthRecovery: path.join(stateRoot, RECOVERY_DIRNAME, PROJECT_TRUTH_RECOVERY_FILENAME),
      anchorRoot: projectAnchorRoot,
      anchor: path.join(projectAnchorRoot, 'integrity-anchor.v1.json'),
      anchorRecovery: path.join(projectAnchorRoot, 'integrity-anchor.recovery.v1.json'),
      transaction: path.join(projectAnchorRoot, 'pending-transaction.v1.json'),
    };
  }

  async function writeJson(targetPath, value, label, lease = null, preparedText = null) {
    const publication = async () => {
      if (importCopyPublication && !importedCopyCompleted) await importCopyPublication.validate();
      await fs.mkdir(path.dirname(targetPath), { recursive: true });
      const result = await writeFileAtomic(targetPath, preparedText ?? jsonText(value));
      if (result?.success === false || result?.ok === false) {
        throw typedError('E_STAGE10_PERSISTENCE_WRITE_REJECTED', 'PERSISTENCE_WRITE_REJECTED', { label });
      }
      const readback = await readJsonIfPresent(targetPath, label);
      if (!sameValue(readback, value)) {
        throw typedError('E_STAGE10_PERSISTENCE_READBACK_MISMATCH', 'PERSISTENCE_READBACK_MISMATCH', { label });
      }
      return readback;
    };
    return lease ? lease.publish(publication) : publication();
  }

  async function killpoint(name) {
    if (onKillpoint) await onKillpoint(name);
  }

  async function readProjectTruthText(mutation) {
    try {
      return await fs.readFile(path.join(projectRoot, mutation.relativePath), 'utf8');
    } catch (error) {
      throw typedError('E_STAGE10_PROJECT_TRUTH_READ_FAILED', 'PROJECT_TRUTH_READ_FAILED', {
        code: error?.code || '',
      });
    }
  }

  async function assertProjectTruthText(mutation, expectedText, expectedHash, reason) {
    const actualText = await readProjectTruthText(mutation);
    if (actualText !== expectedText || hashText(actualText) !== expectedHash) {
      throw typedError('E_STAGE10_PROJECT_TRUTH_STALE', reason, {
        expectedHash,
        actualHash: hashText(actualText),
      });
    }
    return actualText;
  }

  async function writeProjectTruthText(mutation, target, lease = null) {
    const next = target === 'next'
      ? { text: mutation.nextText, hash: mutation.nextHash }
      : { text: mutation.previousText, hash: mutation.previousHash };
    const current = await readProjectTruthText(mutation);
    if (current === next.text && hashText(current) === next.hash) {
      if (lease) await lease.assertOwned();
      return { ok: true, unchanged: true };
    }
    const expectedText = target === 'next' ? mutation.previousText : mutation.nextText;
    const expectedHash = target === 'next' ? mutation.previousHash : mutation.nextHash;
    if (current !== expectedText || hashText(current) !== expectedHash) {
      throw typedError('E_STAGE10_PROJECT_TRUTH_STALE', 'PROJECT_TRUTH_REVISION_CONFLICT', {
        expectedHash,
        actualHash: hashText(current),
      });
    }
    try {
      return await transactionAuthority.commitManifestText({
        projectId: mutation.projectId,
        targetPath: path.join(projectRoot, mutation.relativePath),
        expectedText,
        nextText: next.text,
        lease,
        label: `stage10ProjectTruth:${target}`,
      });
    } catch (error) {
      if (error?.code === 'E_MAIN_PROJECT_MANIFEST_WRITE_REJECTED') {
        throw typedError('E_STAGE10_PROJECT_TRUTH_WRITE_REJECTED', 'PROJECT_TRUTH_WRITE_REJECTED', { target });
      }
      if (error?.code === 'E_MAIN_PROJECT_MANIFEST_CAS_FAILED') {
        throw typedError('E_STAGE10_PROJECT_TRUTH_STALE', 'PROJECT_TRUTH_REVISION_CONFLICT');
      }
      if (error?.code === 'E_MAIN_PROJECT_MANIFEST_READBACK_MISMATCH') {
        throw typedError('E_STAGE10_PROJECT_TRUTH_STALE', 'PROJECT_TRUTH_READBACK_MISMATCH');
      }
      throw error;
    }
  }

  async function readPdfArtifactBytes(targetPath) {
    let handle;
    const invalid = () => { throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_READ_FAILED', 'PDF_ARTIFACT_INPUT_INVALID'); };
    const stable = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'nlink'].every(key => a[key] === b[key]);
    try {
      handle = await fs.open(targetPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.size < 0n || before.size > BigInt(PDF_ARTIFACT_MAX_BYTES)) invalid();
      const buffer = Buffer.alloc(Number(before.size) + 1); let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      const after = await handle.stat({ bigint: true }), named = await fs.lstat(targetPath, { bigint: true });
      if (offset !== Number(before.size) || !named.isFile() || !stable(before, after) || !stable(after, named)) invalid();
      return buffer.subarray(0, offset);
    } finally { if (handle) await handle.close(); }
  }

  async function readMarkdownArtifactText(targetPath) {
    const bytes = await readPdfArtifactBytes(targetPath);
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  }

  async function readExternalArtifactText(mutation) {
    try {
      if (mutation.schemaVersion === PDF_ARTIFACT_SCHEMA) return (await readPdfArtifactBytes(mutation.targetPath)).toString('base64');
      if (mutation.format === 'markdown') return await readMarkdownArtifactText(mutation.targetPath);
      return await fs.readFile(mutation.targetPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_READ_FAILED', 'EXTERNAL_ARTIFACT_READ_FAILED', {
        code: error?.code || '',
      });
    }
  }

  async function assertExternalArtifactBefore(mutation) {
    const current = await readExternalArtifactText(mutation);
    if (mutation.previousExists) {
      if (current !== artifactText(mutation, 'previous') || artifactHash(current, mutation) !== mutation.previousHash) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_REVISION_CONFLICT');
      }
    } else if (current !== null) {
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_UNEXPECTEDLY_EXISTS');
    }
  }

  async function syncParentDirectory(targetPath) {
    let directoryHandle;
    try {
      directoryHandle = await fs.open(path.dirname(targetPath), 'r');
      await directoryHandle.sync();
    } catch (error) {
      if (!['EINVAL', 'EPERM', 'EISDIR'].includes(error?.code)) throw error;
    } finally {
      await directoryHandle?.close().catch(() => undefined);
    }
  }

  async function syncFileAndParent(targetPath, flags = 'r') {
    const fileHandle = await fs.open(targetPath, flags);
    try {
      await fileHandle.sync();
    } finally {
      await fileHandle.close();
    }
    await syncParentDirectory(targetPath);
  }

  async function readArtifactPath(targetPath, mutation) {
    try {
      if (mutation?.schemaVersion === PDF_ARTIFACT_SCHEMA) {
        const bytes = await readPdfArtifactBytes(targetPath);
        return { exists: true, text: bytes.toString('base64'), hash: createHash('sha256').update(bytes).digest('hex') };
      }
      const text = mutation?.format === 'markdown' ? await readMarkdownArtifactText(targetPath) : await fs.readFile(targetPath, 'utf8');
      return { exists: true, text, hash: hashText(text) };
    } catch (error) {
      if (error?.code === 'ENOENT') return { exists: false, text: '', hash: '' };
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_READ_FAILED', 'EXTERNAL_ARTIFACT_READ_FAILED', {
        code: error?.code || '',
      });
    }
  }

  async function writeArtifactCandidate(reservation, mutation) {
    const current = await readArtifactPath(reservation.candidatePath, mutation);
    if (current.exists) {
      if (current.text !== artifactText(mutation, 'next') || current.hash !== mutation.nextHash) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_FORKED', 'EXTERNAL_ARTIFACT_CANDIDATE_FORKED');
      }
      return;
    }
    await fs.mkdir(path.dirname(reservation.candidatePath), { recursive: true });
    let handle;
    try {
      handle = await fs.open(reservation.candidatePath, 'wx', 0o600);
      await handle.writeFile(mutation.schemaVersion === PDF_ARTIFACT_SCHEMA
        ? Buffer.from(mutation.nextBase64, 'base64') : mutation.nextText, 'utf8');
      await handle.sync();
    } catch (error) {
      if (error?.code === 'EEXIST') {
        const raced = await readArtifactPath(reservation.candidatePath, mutation);
        if (raced.text === artifactText(mutation, 'next') && raced.hash === mutation.nextHash) return;
      }
      throw error;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async function linkArtifactExclusive(sourcePath, targetPath, conflictReason, proof) {
    try {
      // The separate legacy integrity-anchor call has no artifact proof.
      if (proof && typeof input.publishFileExclusive === 'function') {
        await input.publishFileExclusive({ sourcePath, targetPath, assertCurrent: () => proof.assertOwned() });
      } else {
        await fs.link(sourcePath, targetPath);
      }
      await syncFileAndParent(targetPath);
      return true;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', conflictReason);
      }
      throw error;
    }
  }

  async function assertArtifactPublicationAvailable(mutation, lease) {
    if (!mutation || typeof input.publishFileExclusive !== 'function') return;
    if (typeof input.publishFileExclusive.assertAvailable !== 'function') {
      throw typedError('E_STAGE10_FILE_PRIMITIVE_UNAVAILABLE', 'FILE_PUBLICATION_CAPABILITY_REQUIRED');
    }
    await lease.publish(async proof => {
      const result = await input.publishFileExclusive.assertAvailable({ targetPath: mutation.targetPath, assertCurrent: () => proof.assertOwned() });
      if (result?.available !== true || result.readOnly !== true) throw typedError('E_STAGE10_FILE_PRIMITIVE_UNAVAILABLE', 'FILE_PUBLICATION_CAPABILITY_UNAVAILABLE');
      await proof.assertOwned();
    });
  }

  async function preserveTargetAtConflictPath(reservation, mutation) {
    const target = await readArtifactPath(reservation.targetPath, mutation);
    if (!target.exists) return;
    const conflict = await readArtifactPath(reservation.conflictPath, mutation);
    if (conflict.exists) {
      if (conflict.hash === target.hash && conflict.text === target.text) {
        await fs.unlink(reservation.targetPath);
        await syncParentDirectory(reservation.targetPath);
        return;
      }
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_FORKED', 'EXTERNAL_ARTIFACT_CONFLICT_PATH_OCCUPIED');
    }
    await fs.rename(reservation.targetPath, reservation.conflictPath);
    await syncFileAndParent(reservation.conflictPath);
  }

  async function restoreReservedPrevious(mutation, reservation, proof) {
    if (!mutation.previousExists) return;
    const target = await readArtifactPath(reservation.targetPath, mutation);
    if (target.exists) return;
    const backup = await readArtifactPath(reservation.backupPath, mutation);
    if (!backup.exists) {
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_FORKED', 'EXTERNAL_ARTIFACT_PREVIOUS_BYTES_MISSING');
    }
    await linkArtifactExclusive(
      reservation.backupPath,
      reservation.targetPath,
      'EXTERNAL_ARTIFACT_RECOVERY_TARGET_OCCUPIED',
      proof,
    );
  }

  async function publishExternalArtifactReserved(mutation, reservation, lease) {
    await assertArtifactPublicationAvailable(mutation, lease);
    return lease.publish(async (proof) => {
      await writeArtifactCandidate(reservation, mutation);
      await killpoint('after-external-artifact-candidate');
      await proof.assertOwned();
      if (mutation.previousExists) {
        let backup = await readArtifactPath(reservation.backupPath, mutation);
        if (!backup.exists) {
          const before = await readArtifactPath(reservation.targetPath, mutation);
          if (!before.exists) {
            throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_UNEXPECTEDLY_MISSING');
          }
          await proof.assertOwned();
          await fs.rename(reservation.targetPath, reservation.backupPath);
          await syncFileAndParent(reservation.backupPath);
          await killpoint('after-external-artifact-reserve');
          backup = await readArtifactPath(reservation.backupPath, mutation);
        }
        if (backup.text !== artifactText(mutation, 'previous') || backup.hash !== mutation.previousHash) {
          await restoreReservedPrevious(mutation, reservation, proof);
          throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_REVISION_CONFLICT');
        }
      }
      const target = await readArtifactPath(reservation.targetPath, mutation);
      if (!target.exists) {
        await proof.assertOwned();
        await linkArtifactExclusive(
          reservation.candidatePath,
          reservation.targetPath,
          mutation.previousExists
            ? 'EXTERNAL_ARTIFACT_CONCURRENT_CREATE'
            : 'EXTERNAL_ARTIFACT_UNEXPECTEDLY_EXISTS',
          proof,
        );
      } else if (target.text !== artifactText(mutation, 'next') || target.hash !== mutation.nextHash) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_CONCURRENT_CREATE');
      }
      const readback = await readArtifactPath(reservation.targetPath, mutation);
      if (readback.text !== artifactText(mutation, 'next') || readback.hash !== mutation.nextHash) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_READBACK_MISMATCH', 'EXTERNAL_ARTIFACT_READBACK_MISMATCH');
      }
      if (mutation.previousExists) {
        const stableBackup = await readArtifactPath(reservation.backupPath, mutation);
        if (stableBackup.text !== artifactText(mutation, 'previous') || stableBackup.hash !== mutation.previousHash) {
          await preserveTargetAtConflictPath(reservation, mutation);
          await restoreReservedPrevious(mutation, reservation, proof);
          throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_CAS_FAILED', 'EXTERNAL_ARTIFACT_IN_PLACE_REVISION_CONFLICT');
        }
      }
      await proof.assertOwned();
    });
  }

  async function reconcileExternalArtifact(mutation, reservation, target, lease) {
    if (!mutation) return;
    if (!reservation) {
      if (mutation.schemaVersion === PDF_ARTIFACT_SCHEMA) throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_INVALID', 'PDF_RESERVATION_REQUIRED');
      const current = await readExternalArtifactText(mutation);
      if (target === 'next') {
        if (current !== mutation.nextText || hashText(current) !== mutation.nextHash) {
          throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_FORKED', 'EXTERNAL_ARTIFACT_LEGACY_RECOVERY_FORKED');
        }
        return;
      }
      if (mutation.previousExists) {
        if (current === mutation.previousText && hashText(current) === mutation.previousHash) return;
        if (current !== mutation.nextText || hashText(current) !== mutation.nextHash) {
          throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_FORKED', 'EXTERNAL_ARTIFACT_LEGACY_RECOVERY_FORKED');
        }
        const result = await writeFileAtomic(mutation.targetPath, mutation.previousText);
        if (result?.success === false || result?.ok === false) {
          throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_WRITE_REJECTED', 'EXTERNAL_ARTIFACT_RECOVERY_WRITE_REJECTED');
        }
        return;
      }
      if (current !== null) {
        const preservedPath = `${mutation.targetPath}.stage10-aborted.${mutation.nextHash.slice(0, 12)}`;
        await fs.rename(mutation.targetPath, preservedPath);
      }
      return;
    }
    await lease.assertOwned();
    const current = await readArtifactPath(reservation.targetPath, mutation);
    if (target === 'next') {
      if (current.exists && current.text === artifactText(mutation, 'next') && current.hash === mutation.nextHash) return;
      if (current.exists && (current.text !== artifactText(mutation, 'previous') || current.hash !== mutation.previousHash)) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RECOVERY_FORKED', 'EXTERNAL_ARTIFACT_RECOVERY_FORKED');
      }
      await publishExternalArtifactReserved(mutation, reservation, lease);
      return;
    }
    if (current.exists && current.text === artifactText(mutation, 'previous') && current.hash === mutation.previousHash) return;
    if (current.exists && current.text === artifactText(mutation, 'next') && current.hash === mutation.nextHash) {
      await lease.publish(async (proof) => {
        await proof.assertOwned();
        await preserveTargetAtConflictPath(reservation, mutation);
        await restoreReservedPrevious(mutation, reservation, proof);
      });
      return;
    }
    if (!current.exists) {
      if (mutation.previousExists) {
        await lease.publish(proof => restoreReservedPrevious(mutation, reservation, proof));
      }
      return;
    }
    // Foreign bytes are the concurrent writer's accepted outcome. They are never overwritten.
    // The canonical Stage-10 bundle rolls back while the external target remains untouched.
  }

  async function cleanupExternalArtifactReservation(mutation, reservation, lease) {
    if (!mutation || !reservation) return;
    await lease.publish(async (proof) => {
      await proof.assertOwned();
      const candidate = await readArtifactPath(reservation.candidatePath, mutation);
      if (candidate.exists && (candidate.text !== artifactText(mutation, 'next') || candidate.hash !== mutation.nextHash)) {
        throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_FORKED', 'EXTERNAL_ARTIFACT_CANDIDATE_FORKED');
      }
      await fs.unlink(reservation.candidatePath).catch((error) => {
        if (error?.code !== 'ENOENT') throw error;
      });
      await fs.unlink(reservation.backupPath).catch((error) => {
        if (error?.code !== 'ENOENT') throw error;
      });
      await syncParentDirectory(reservation.targetPath);
    });
  }

  async function writeProjectTruthRecovery(mutation, reason, previousIntegrityAnchorDigest, lease = null) {
    const paths = pathsFor(mutation.projectId);
    const recovery = {
      schemaVersion: 'yalken.stage10.projectTruthRecovery.v1',
      projectId: mutation.projectId,
      reason: normalizeString(reason),
      previousIntegrityAnchorDigest: normalizeString(previousIntegrityAnchorDigest),
      previousHash: mutation.previousHash,
      intendedNextHash: mutation.nextHash,
      previousText: mutation.previousText,
    };
    await writeJson(paths.projectTruthRecovery, recovery, 'projectTruthRecovery', lease);
    return recovery;
  }

  async function readRawBundle(projectId) {
    const paths = pathsFor(projectId);
    const [session, authorityStore, integrityAnchor, previousIntegrityAnchor] = await Promise.all([
      readJsonIfPresent(paths.session, 'session'),
      readJsonIfPresent(paths.authority, 'authority'),
      readJsonIfPresent(paths.anchor, 'anchor'),
      readJsonIfPresent(paths.anchorRecovery, 'anchorRecovery'),
    ]);
    assertRawAuthoredTimeSession(session);
    const presence = [session, authorityStore, integrityAnchor].map(Boolean);
    if (presence.every((value) => value === false)) return null;
    if (!presence.every((value) => value === true)) {
      throw typedError('E_STAGE10_PERSISTENCE_SPLIT_STATE', 'PERSISTENCE_SPLIT_STATE_DETECTED', {
        session: Boolean(session),
        authority: Boolean(authorityStore),
        anchor: Boolean(integrityAnchor),
      });
    }
    return { session, authorityStore, integrityAnchor, previousIntegrityAnchor };
  }

  async function physicallyPresent(target) {
    try { await fs.lstat(target); return true; }
    catch(error) { if(error?.code==='ENOENT')return false;throw error; }
  }

  async function readMissingAnchorRecoveryPair(projectId) {
    const paths=pathsFor(projectId);
    let ancestor=path.parse(paths.anchorRoot).root;
    for(const part of path.relative(ancestor,paths.anchorRoot).split(path.sep)) {
      ancestor=path.join(ancestor,part);
      let stat;try {stat=await fs.lstat(ancestor);}catch(error){if(error?.code==='ENOENT')continue;throw error;}
      if(!stat.isDirectory() || stat.isSymbolicLink())throw typedError('E_STAGE10_RECOVERY_ROOT_BOUNDARY','RECOVERY_TRUST_ROOT_BOUNDARY');
    }
    if(await physicallyPresent(paths.anchor))return null;
    const sessionPresent=await physicallyPresent(paths.session),authorityPresent=await physicallyPresent(paths.authority);
    if(!sessionPresent && !authorityPresent)return null;
    if(!sessionPresent || !authorityPresent)throw typedError('E_STAGE10_RECOVERY_PAIR_INVALID','RECOVERY_RAW_PAIR_REQUIRED');
    for(const target of [paths.anchorRecovery,paths.transaction,path.join(anchorRoot,paths.legacyProjectKey)]) {
      if(await physicallyPresent(target))throw typedError('E_STAGE10_RECOVERY_TRUST_PRESENT','RECOVERY_EXISTING_TRUST_OR_TRANSACTION');
    }
    const identity=await inspectAnchorRootIdentity(paths.anchorRoot);
    if(identity.projectId && identity.projectId!==projectId)throw typedError('E_STAGE10_RECOVERY_PROJECT_MISMATCH','RECOVERY_FOREIGN_TRUST_ROOT');
    if(identity.entries.some(name=>!['fencing-generation.v1.json','project-transaction.lease'].includes(name)
      && !/^lease-heartbeat\.[a-f0-9]{64}\.v[123]\.json$/u.test(name)
      && !/^\.recovery-[a-f0-9-]{36}\.tmp$/u.test(name))) {
      throw typedError('E_STAGE10_RECOVERY_ROOT_BOUNDARY','RECOVERY_UNKNOWN_TRUST_EVIDENCE');
    }
    async function rawFile(target) {
      const parent=await fs.lstat(path.dirname(target)),stat=await fs.lstat(target);
      if(!parent.isDirectory() || parent.isSymbolicLink() || !stat.isFile() || stat.isSymbolicLink() || stat.nlink!==1
        || stat.size>32*1024*1024)throw typedError('E_STAGE10_RECOVERY_PAIR_INVALID','RECOVERY_RAW_PAIR_BOUNDARY');
      const raw=await fs.readFile(target);
      if(raw.length!==stat.size)throw typedError('E_STAGE10_RECOVERY_STALE','RECOVERY_RAW_PAIR_STALE');
      let value;try {value=JSON.parse(raw.toString('utf8'));}catch {throw typedError('E_STAGE10_RECOVERY_PAIR_INVALID','RECOVERY_RAW_PAIR_JSON');}
      if(target===paths.session)assertRawAuthoredTimeSession(value);
      if(raw.toString('utf8')!==jsonText(value))throw typedError('E_STAGE10_RECOVERY_PAIR_INVALID','RECOVERY_RAW_PAIR_WIRE_INVALID');
      return {value,digest:createHash('sha256').update(raw).digest('hex')};
    }
    const session=await rawFile(paths.session),authority=await rawFile(paths.authority);
    validateStage10MissingAnchorRecoveryPair(session.value,authority.value,projectId);
    if (authority.value.receipts.some(receipt => receipt.commandId === STAGE10_NOTES_PUBLICATION_COMMAND)) {
      throw typedError('E_NOTES_PUBLICATION_ANCHOR_REQUIRED', 'NOTES_PUBLICATION_ANCHOR_REQUIRED');
    }
    return {session:session.value,authorityStore:authority.value,rawSessionDigest:session.digest,rawAuthorityStoreDigest:authority.digest,
      assertFresh:async()=>{
        if((await rawFile(paths.session)).digest!==session.digest || (await rawFile(paths.authority)).digest!==authority.digest
          || await physicallyPresent(paths.anchor) || await physicallyPresent(paths.anchorRecovery) || await physicallyPresent(paths.transaction)) {
          throw typedError('E_STAGE10_RECOVERY_STALE','RECOVERY_INPUT_CHANGED');
        }
      }};
  }

  async function missingAnchorRecoveryState(projectId) {
    const pair=await readMissingAnchorRecoveryPair(projectId);if(!pair)return null;
    const snapshot=await projectTransactions.readVerifiedProjectRecoverySnapshot({
      manifestPath:path.join(projectRoot,'project.craftsman.json'),projectId,
      verifyManifestContinuation:proof=>transactionAuthority.verifyManifestContinuation(proof),
    });
    await pair.assertFresh();
    return {session:pair.session,authorityStore:pair.authorityStore,candidate:Object.freeze({
      schemaVersion:'yalken.stage10.missingAnchorRecovery.v1',projectId,
      rawSessionDigest:pair.rawSessionDigest,rawAuthorityStoreDigest:pair.rawAuthorityStoreDigest,...snapshot})};
  }

  async function writeBundlePair(projectId, bundle, lease = null, sessionText = null) {
    const paths = pathsFor(projectId);
    await writeJson(paths.authority, bundle.authorityStore, 'authority', lease);
    await killpoint('after-authority-write');
    await writeJson(paths.session, bundle.session, 'session', lease, sessionText);
    await killpoint('after-session-write');
  }

  async function writeAnchor(projectId, anchor, previousAnchor, lease = null) {
    const paths = pathsFor(projectId);
    if (isPlainObject(previousAnchor)) {
      await writeJson(paths.anchorRecovery, previousAnchor, 'anchorRecovery', lease);
    }
    await writeJson(paths.anchor, anchor, 'anchor', lease);
    await killpoint('after-anchor-write');
  }

  async function verifyBundleReadback(projectId, expected, lease = null) {
    if (lease) await lease.assertOwned();
    const actual = await readRawBundle(projectId);
    if (!actual || bundleDigest(actual) !== bundleDigest(expected)) {
      throw typedError('E_STAGE10_PERSISTENCE_BUNDLE_READBACK_MISMATCH', 'PERSISTENCE_BUNDLE_READBACK_MISMATCH');
    }
    if (lease) await lease.assertOwned();
    return actual;
  }

  async function recoverPendingTransaction(projectId, lease) {
    if (lease) await lease.assertOwned();
    const paths = pathsFor(projectId);
    const transaction = await readJsonIfPresent(paths.transaction, 'transaction');
    if (!transaction) {
      if (lease) await lease.assertOwned();
      return false;
    }
    assertRawAuthoredTimeBundle(transaction.previousBundle);
    assertRawAuthoredTimeBundle(transaction.nextBundle);
    if (lease) await lease.assertOwned();
    const legacyV1 = transaction.schemaVersion === STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA;
    const legacyV2 = transaction.schemaVersion === STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V2;
    const legacyV3 = transaction.schemaVersion === STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V3;
    const legacyV4 = transaction.schemaVersion === STAGE10_LEGACY_MAIN_TRANSACTION_SCHEMA_V4;
    const legacyTransaction = legacyV1 || legacyV2 || legacyV3 || legacyV4;
    if (
      (!legacyTransaction && transaction.schemaVersion !== STAGE10_MAIN_TRANSACTION_SCHEMA)
      || normalizeString(transaction.projectId) !== normalizeString(projectId)
      || !isPlainObject(transaction.nextBundle)
      || (legacyV1 && (
        Object.prototype.hasOwnProperty.call(transaction, 'projectTruthMutation')
        || Object.prototype.hasOwnProperty.call(transaction, 'projectTruthMutationDigest')
      ))
    ) {
      throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_INVALID', 'PERSISTENCE_RECOVERY_INVALID');
    }
    const currentAnchor = await readJsonIfPresent(paths.anchor, 'anchor');
    const previousBundle = isPlainObject(transaction.previousBundle) ? transaction.previousBundle : null;
    const nextBundle = transaction.nextBundle;
    const projectTruthMutation = normalizeProjectTruthMutation(projectId, transaction.projectTruthMutation);
    const projectTruthMutationDigest = normalizeString(transaction.projectTruthMutationDigest);
    const externalArtifactMutation = projectTruthMutation?.externalArtifactMutation || null;
    const externalArtifactReservation = legacyTransaction
      ? null
      : normalizeExternalArtifactReservation(
        projectId,
        externalArtifactMutation,
        transaction.externalArtifactReservation,
      );
    if (externalArtifactMutation?.schemaVersion === PDF_ARTIFACT_SCHEMA && !externalArtifactReservation) {
      throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_RESERVATION_INVALID', 'PDF_RESERVATION_REQUIRED');
    }
    const externalArtifactReservationDigest = normalizeString(transaction.externalArtifactReservationDigest);
    const projectTruthDigestValid = legacyV1
      ? projectTruthMutation === null
      : projectTruthMutation
        ? projectTruthMutationDigest === hashCanonicalValue(projectTruthMutation)
        : projectTruthMutationDigest === hashCanonicalValue(null);
    if (
      normalizeString(transaction.nextBundleDigest) !== bundleDigest(nextBundle)
      || normalizeString(transaction.previousBundleDigest) !== bundleDigest(previousBundle)
      || !projectTruthDigestValid
      || (!legacyTransaction && (
        externalArtifactReservationDigest !== hashCanonicalValue(externalArtifactReservation)
        || Boolean(externalArtifactMutation) !== Boolean(externalArtifactReservation)
      ))
    ) {
      throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_DIGEST_INVALID', 'PERSISTENCE_RECOVERY_TRANSACTION_DIGEST_INVALID');
    }
    if (!legacyV1 && !legacyV2) {
      const previousRevision = bundleRevision(previousBundle);
      const previousAuthorityHeadDigest = bundleAuthorityHeadDigest(previousBundle);
      if (
        Number(transaction.expectedPreviousRevision) !== previousRevision
        || normalizeString(transaction.expectedPreviousAuthorityHeadDigest) !== previousAuthorityHeadDigest
      ) {
        throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_CAS_INVALID', 'PERSISTENCE_RECOVERY_CAS_BINDING_INVALID');
      }
    }
    if (!legacyV1 && !legacyV2 && !legacyV3) {
      const transactionGeneration = Number(transaction.fencingGeneration);
      const transactionOwnerTokenDigest = normalizeString(transaction.leaseOwnerTokenDigest);
      if (
        !lease
        || !Number.isSafeInteger(transactionGeneration)
        || transactionGeneration <= 0
        || transactionGeneration > Number(lease.fencingGeneration)
        || !/^[a-f0-9]{64}$/u.test(transactionOwnerTokenDigest)
        || normalizeString(transaction.fencingBindingDigest) !== transactionFencingBindingDigest(transaction)
        || (externalArtifactReservation && (
          externalArtifactReservation.fencingGeneration !== transactionGeneration
          || externalArtifactReservation.leaseOwnerTokenDigest !== transactionOwnerTokenDigest
        ))
        || (
          transactionGeneration === Number(lease.fencingGeneration)
          && transactionOwnerTokenDigest !== normalizeString(lease.ownerTokenDigest)
        )
      ) {
        throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_FENCE_INVALID', 'PERSISTENCE_RECOVERY_FENCE_BINDING_INVALID');
      }
    }
    const currentDigest = normalizeString(currentAnchor?.integrityAnchorDigest);
    const previousDigest = normalizeString(previousBundle?.integrityAnchor?.integrityAnchorDigest);
    const nextDigest = normalizeString(nextBundle?.integrityAnchor?.integrityAnchorDigest);
    let target;
    if (currentDigest && currentDigest === nextDigest) {
      target = nextBundle;
    } else if (previousBundle && currentDigest === previousDigest) {
      target = previousBundle;
    } else if (!currentDigest && !previousBundle) {
      target = nextBundle;
    } else {
      throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_FORKED', 'PERSISTENCE_RECOVERY_ANCHOR_FORKED');
    }
    const diskPredecessor = await readJsonIfPresent(paths.anchorRecovery, 'anchorRecovery');
    const rollingBack = target === previousBundle;
    const interruptedPair = rollingBack && sameValue(currentAnchor, target.integrityAnchor)
      && sameValue(diskPredecessor, currentAnchor);
    let targetPreviousAnchor = previousBundle?.integrityAnchor || null;
    if (rollingBack) targetPreviousAnchor = interruptedPair ? target.previousIntegrityAnchor : diskPredecessor;
    if ((currentAnchor !== null && !sameValue(currentAnchor, target.integrityAnchor))
      || (!rollingBack && !sameValue(diskPredecessor, targetPreviousAnchor))
      || (!target.integrityAnchor?.previousIntegrityAnchorDigest && targetPreviousAnchor !== null)
      || (diskPredecessor === null && await physicallyPresent(paths.anchorRecovery))) {
      throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_FORKED', 'PERSISTENCE_RECOVERY_ANCHOR_FORKED');
    }
    const notes = validateBundleIntegrity(projectId, target, targetPreviousAnchor);
    if (notes.pending) {
      const { intent } = notes.pending.receipt.details;
      const raw = await copyRaw(projectRoot, path.join(projectRoot, 'notes.craftsman.json'));
      const digest = createHash('sha256').update(raw).digest('hex');
      if (await notesPublicationRootDigest() !== intent.rootDigest
        || ![intent.beforeNotesDigest, intent.afterNotesDigest].includes(digest)) {
        throw typedError('E_NOTES_PUBLICATION_STALE', 'NOTES_PUBLICATION_STALE');
      }
    } else if (!rollingBack && target.authorityStore.receipts.at(-1)?.commandId === STAGE10_NOTES_PUBLICATION_COMMAND) {
      const { intent } = notes.committed.receipt.details;
      await assertNotesIntentImage(intent, intent.afterNotesDigest);
    }
    if (interruptedPair) {
      if (targetPreviousAnchor !== null) {
        // The stock digest projects version-specific fields. Authenticate every
        // field we would publish, including the exact representation of digests.
        const { integrityAnchorDigest, ...body } = targetPreviousAnchor;
        if (hashCanonicalValue(body) !== integrityAnchorDigest
          || integrityAnchorDigest !== currentAnchor.previousIntegrityAnchorDigest) {
          throw typedError('E_STAGE10_PERSISTENCE_BUNDLE_INTEGRITY_INVALID', 'PERSISTENCE_PREDECESSOR_BODY_UNBOUND');
        }
      }
      validateBundleIntegrity(projectId, nextBundle, target.integrityAnchor);
    }
    if (projectTruthMutation) {
      await assertArtifactPublicationAvailable(projectTruthMutation.externalArtifactMutation, lease);
      if (lease) await lease.renew();
      const currentProjectTruth = await readProjectTruthText(projectTruthMutation);
      const currentProjectTruthHash = hashText(currentProjectTruth);
      if (
        currentProjectTruthHash !== projectTruthMutation.previousHash
        && currentProjectTruthHash !== projectTruthMutation.nextHash
      ) {
        throw typedError('E_STAGE10_PROJECT_TRUTH_RECOVERY_FORKED', 'PROJECT_TRUTH_RECOVERY_FORKED');
      }
      await writeProjectTruthText(projectTruthMutation, target === nextBundle ? 'next' : 'previous', lease);
      if (projectTruthMutation.externalArtifactMutation) {
        if (lease) await lease.renew();
        await reconcileExternalArtifact(
          projectTruthMutation.externalArtifactMutation,
          externalArtifactReservation,
          target === nextBundle ? 'next' : 'previous',
          lease,
        );
      }
    }
    if (lease) await lease.renew();
    await writeJson(paths.authority, target.authorityStore, 'recoveryAuthority', lease);
    if (lease) await lease.renew();
    await writeJson(paths.session, target.session, 'recoverySession', lease);
    if (!currentDigest || currentDigest !== normalizeString(target.integrityAnchor.integrityAnchorDigest)) {
      if (lease) await lease.renew();
      await writeAnchor(projectId, target.integrityAnchor, previousBundle?.integrityAnchor || null, lease);
    }
    if (interruptedPair) {
      // The active anchor, still the old one, authenticates the predecessor carried
      // by the transaction. The overwritten backup alone cannot establish this.
      await lease.publish(async () => {
        if (!sameValue(await readJsonIfPresent(paths.anchor, 'anchor'), currentAnchor)
          || !sameValue(await readJsonIfPresent(paths.anchorRecovery, 'anchorRecovery'), diskPredecessor)) {
          throw typedError('E_STAGE10_PERSISTENCE_RECOVERY_FORKED', 'PERSISTENCE_RECOVERY_ANCHOR_FORKED');
        }
        if (targetPreviousAnchor === null) {
          await fs.unlink(paths.anchorRecovery);
        } else {
          await writeJson(paths.anchorRecovery, targetPreviousAnchor, 'recoveryPredecessor');
        }
      });
    }
    // A retry can already see the restored predecessor after a crash. Make the
    // physical pair durable and verify both members before retiring the journal.
    const syncFlags = process.platform === 'win32' ? 'r+' : 'r';
    await syncFileAndParent(paths.anchor, syncFlags);
    if (targetPreviousAnchor !== null) await syncFileAndParent(paths.anchorRecovery, syncFlags);
    const reread = await verifyBundleReadback(projectId, target, lease);
    if (!sameValue(reread.previousIntegrityAnchor, targetPreviousAnchor)
      || (targetPreviousAnchor === null && await physicallyPresent(paths.anchorRecovery))) {
      throw typedError('E_STAGE10_PERSISTENCE_BUNDLE_READBACK_MISMATCH', 'PERSISTENCE_PREDECESSOR_READBACK_MISMATCH');
    }
    validateBundleIntegrity(projectId, reread, reread.previousIntegrityAnchor);
    if (projectTruthMutation?.externalArtifactMutation && externalArtifactReservation) {
      await cleanupExternalArtifactReservation(
        projectTruthMutation.externalArtifactMutation,
        externalArtifactReservation,
        lease,
      );
    }
    if (lease) await lease.renew();
    const removeTransaction = () => fs.unlink(paths.transaction).catch((error) => {
      if (error?.code !== 'ENOENT') throw error;
    });
    if (lease) await lease.publish(removeTransaction);
    else await removeTransaction();
    recoveryConsumedProjects.add(projectStorageKey(projectId));
    return true;
  }

  // This intent lives outside the imported project, in Main's existing trust
  // root. Imported manifests and historical carriers cannot create it. It is
  // retained until ordinary initialization has a fully replayable first event.
  const copyNames = [SESSION_FILENAME, AUTHORITY_FILENAME, PROJECT_TRUTH_RECOVERY_FILENAME];
  const copyRelative = name => name === PROJECT_TRUTH_RECOVERY_FILENAME
    ? `.stage10-local/recovery/${name}` : `.stage10-local/${name}`;
  const copyReject = reason => { throw typedError('E_STAGE10_IMPORT_COPY_INVALID', reason); };
  const copySha = raw => createHash('sha256').update(raw).digest('hex');
  const copyJson = raw => { try { const value = JSON.parse(raw); if (isPlainObject(value)) return value; } catch {} copyReject('COPY_JSON_INVALID'); };
  const copyIdentity = stat => ({ dev: String(stat.dev), ino: String(stat.ino), uid: stat.uid });
  async function copyEffect(publication, label, effect) {
    if (!publication) copyReject('COPY_PUBLICATION_AUTHORITY_REQUIRED');
    await killpoint(`before-${label}`);
    return publication.lease.publish(async () => { await publication.validate(); return effect(); });
  }
  function copyAssertDirectoryCohort(base, target, expected) {
    const relative = path.relative(base, target);
    if (relative.startsWith('..') || path.isAbsolute(relative)) copyReject('COPY_PATH_BOUNDARY');
    for (const item of [base, ...relative.split(path.sep).filter(Boolean).map((_, i, parts) => path.join(base, ...parts.slice(0, i + 1)))]) {
      const current = lstatSync(item, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink()) copyReject('COPY_DIRECTORY_BOUNDARY');
      if (item === target && (current.dev !== expected.dev || current.ino !== expected.ino || current.uid !== expected.uid)) copyReject('COPY_DIRECTORY_COHORT_CHANGED');
    }
  }
  function copyAssertRawCohort(base, target, cohort) {
    copyAssertDirectoryCohort(base, path.dirname(target), cohort.parentStat);
    const current = lstatSync(target, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1n
      || ['dev', 'ino', 'uid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].some(key => current[key] !== cohort.stat[key])) copyReject('COPY_RAW_COHORT_CHANGED');
  }
  async function copyCreateDirectory(base, target, publication, label) {
    const parent = path.dirname(target), expected = await fs.lstat(parent, { bigint: true });
    await copyEffect(publication, label, () => {
      copyAssertDirectoryCohort(base, parent, expected);
      return fs.mkdir(target, { mode: 0o700 });
    });
  }
  async function copyDirectory(base, target, create = false, publication = null) {
    const relative = path.relative(base, target);
    if (relative.startsWith('..') || path.isAbsolute(relative) || await fs.realpath(base) !== base) copyReject('COPY_PATH_BOUNDARY');
    for (const item of [base, ...relative.split(path.sep).filter(Boolean).map((_, i, parts) => path.join(base, ...parts.slice(0, i + 1)))]) {
      if (create && !await physicallyPresent(item)) await copyCreateDirectory(base, item, publication, 'import-copy-directory-publish');
      const stat = await fs.lstat(item);
      if (!stat.isDirectory() || stat.isSymbolicLink()) copyReject('COPY_DIRECTORY_BOUNDARY');
    }
  }
  async function copyRaw(base, target, optional = false, consume = null, links = 1n, sizeLimit = 32n * 1024n * 1024n) {
    let parent, handle;
    try {
      await copyDirectory(base, path.dirname(target));
      parent = await fs.open(path.dirname(target), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const parentBefore = await parent.stat({ bigint: true });
      const before = await fs.lstat(target, { bigint: true });
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== links || (sizeLimit !== null && before.size > sizeLimit)) copyReject('COPY_RAW_FILE_BOUNDARY');
      handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
      const opened = await handle.stat({ bigint: true });
      if (opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== links || !opened.isFile()) copyReject('COPY_RAW_OPEN_CHANGED');
      const raw = Buffer.alloc(Number(before.size));
      let position = 0;
      while (position < raw.length) {
        const { bytesRead } = await handle.read(raw, position, raw.length - position, position);
        if (!bytesRead) copyReject('COPY_RAW_FILE_SHORT');
        position += bytesRead;
      }
      if ((await handle.read(Buffer.alloc(1), 0, 1, raw.length)).bytesRead) copyReject('COPY_RAW_FILE_GREW');
      const after = await handle.stat({ bigint: true }), current = await fs.lstat(target, { bigint: true });
      const parentAfter = await fs.lstat(path.dirname(target), { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || current.dev !== before.dev || current.ino !== before.ino
        || current.isSymbolicLink() || current.nlink !== links || parentBefore.dev !== parentAfter.dev || parentBefore.ino !== parentAfter.ino
        || parentAfter.isSymbolicLink()) copyReject('COPY_RAW_FILE_CHANGED');
      if (consume) await consume({ raw, handle, parent, parentStat: parentBefore, stat: after });
      return raw;
    } catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
    finally { await handle?.close(); await parent?.close(); }
  }
  async function copySyncDirectory(target) {
    const before = await fs.lstat(target, { bigint: true });
    const handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isDirectory() || before.dev !== opened.dev || before.ino !== opened.ino) copyReject('COPY_SYNC_DIRECTORY_CHANGED');
      await handle.sync();
    } finally { await handle.close(); }
  }
  async function copyExclusive(base, target, raw, retry, publication, label) {
    await copyDirectory(base, path.dirname(target));
    const parent = await fs.open(path.dirname(target), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const parentStat = await parent.stat({ bigint: true });
      const historical = label === 'import-copy-source-publish';
      const useNative = !historical && typeof input.publishFileExclusive === 'function';
      if (historical && !copyNames.includes(path.basename(target))) copyReject('COPY_HISTORICAL_FILENAME');
      // Only fixed historical payloads use a digest-bound temporary name and
      // the existing exclusive same-parent link. Native trust publication keeps
      // its separate bound and primitive; there is no error-based fallback.
      const staged = path.join(path.dirname(target), historical
        ? `.import-copy-source-${copySha(raw)}.tmp` : `.import-copy-${randomUUID()}.tmp`);
      const retireStaged = async cohort => {
        await publication.validate();
        copyAssertDirectoryCohort(base, path.dirname(target), parentStat);
        const source = lstatSync(staged, { bigint: true }), final = lstatSync(target, { bigint: true });
        if (!source.isFile() || source.dev !== cohort.stat.dev || source.ino !== cohort.stat.ino
          || source.uid !== cohort.stat.uid || source.mode !== cohort.stat.mode
          || source.size !== cohort.stat.size || source.mtimeNs !== cohort.stat.mtimeNs
          || source.nlink !== (useNative ? 1n : 2n)
          || !final.isFile() || final.isSymbolicLink()
          || !useNative && (source.dev !== final.dev || source.ino !== final.ino || final.nlink !== 2n)) copyReject('COPY_LINK_IDENTITY');
        await fs.unlink(staged);
      };
      const targetStat = await fs.lstat(target, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      if (historical && targetStat?.nlink === 2n) {
        if (!retry) copyReject('COPY_EXCLUSIVE_CONFLICT');
        // The durable intent binds these exact two names and bytes. A third
        // link, another inode or any unknown staged file never grants recovery.
        await copyRaw(base, target, false, finalCohort => copyEffect(publication, label, () => copyRaw(base, staged, false, async cohort => {
          if (!cohort.raw.equals(raw) || !finalCohort.raw.equals(raw)
            || cohort.stat.dev !== finalCohort.stat.dev || cohort.stat.ino !== finalCohort.stat.ino) copyReject('COPY_STAGED_FILE_CHANGED');
          await retireStaged(cohort);
        }, 2n)), 2n);
        await copySyncDirectory(path.dirname(target));
        if (!(await copyRaw(base, target)).equals(raw)) copyReject('COPY_EXCLUSIVE_READBACK');
        return;
      }
      const existing = await copyRaw(base, target, true);
      if (existing) {
        if (!retry || !existing.equals(raw) || historical && await physicallyPresent(staged)) copyReject('COPY_EXCLUSIVE_CONFLICT');
        return;
      }
      // A fully written, synced file precedes exclusive final-name publication.
      // Unknown interrupted staging remains readable; it never becomes an intent.
      const previousStage = historical ? await copyRaw(base, staged, true) : null;
      if (previousStage && (!retry || !previousStage.equals(raw))) copyReject('COPY_STAGED_FILE_CHANGED');
      if (!previousStage) {
        let handle;
        try {
          handle = await copyEffect(publication, `${label}-stage`, () => {
            copyAssertDirectoryCohort(base, path.dirname(target), parentStat);
            return fs.open(staged, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600);
          });
          await handle.writeFile(raw); await handle.sync();
        } finally { await handle?.close(); }
      }
      await copyEffect(publication, label, () => copyRaw(base, staged, false, async cohort => {
        if (!cohort.raw.equals(raw)) copyReject('COPY_STAGED_FILE_CHANGED');
        const assertStaged = async () => {
          await publication.validate();
          copyAssertDirectoryCohort(base, path.dirname(target), parentStat);
          copyAssertRawCohort(base, staged, cohort);
        };
        if (historical) await killpoint('before-import-copy-source-link');
        await assertStaged();
        if (useNative) {
          await input.publishFileExclusive({ sourcePath: staged, targetPath: target, assertCurrent: assertStaged });
        } else await fs.link(staged, target);
        if (historical) await killpoint('after-import-copy-source-link');
        // Only the exact private staging inode is retired. Any publication error
        // leaves staging and the original donor files for explicit reconciliation.
        await retireStaged(cohort);
      }));
      await copySyncDirectory(path.dirname(target));
      if (!(await copyRaw(base, target)).equals(raw)) copyReject('COPY_EXCLUSIVE_READBACK');
    } finally { await parent.close(); }
  }
  async function copyFreezeFile(base, target, publication) {
    await copyRaw(base, target, false, cohort => copyEffect(publication, 'import-copy-source-freeze', async () => {
      copyAssertRawCohort(base, target, cohort);
      await cohort.handle.chmod(0o400); await cohort.handle.sync();
    }));
  }
  async function copyFreezeDirectory(base, target, publication) {
    await copyDirectory(base, target);
    const handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    try {
      const stat = await handle.stat({ bigint: true });
      await copyEffect(publication, 'import-copy-carrier-freeze', async () => {
        copyAssertDirectoryCohort(base, target, stat);
        await handle.chmod(0o500); await handle.sync();
      });
    } finally { await handle.close(); }
  }
  function validateCopyBinding(binding, projectId) {
    if (!isPlainObject(binding) || Object.keys(binding).sort().join(',') !== 'files,manifestSha256,projectId,sourceProjectId'
      || binding.projectId !== projectId || !normalizeString(binding.sourceProjectId) || binding.sourceProjectId === projectId
      || !/^[a-f0-9]{64}$/u.test(binding.manifestSha256) || !Array.isArray(binding.files)
      || binding.files.length < 2 || binding.files.length > 3) copyReject('COPY_PRIVATE_BINDING_INVALID');
    try { projectIdentity(binding.sourceProjectId); } catch { copyReject('COPY_SOURCE_PROJECT_INVALID'); }
    for (let i = 0; i < binding.files.length; i++) {
      const file = binding.files[i];
      if (!isPlainObject(file) || Object.keys(file).sort().join(',') !== 'bytes,name,relativePath,sha256'
        || file.name !== copyNames[i] || file.relativePath !== copyRelative(file.name)
        || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > STAGE10_HISTORY_FILE_MAX_BYTES
        || !/^[a-f0-9]{64}$/u.test(file.sha256)) copyReject('COPY_SOURCE_ROSTER_INVALID');
    }
  }
  async function recoverImportedCopy(projectId, lease) {
    if (importedCopyCompleted) return null;
    const paths = pathsFor(projectId), intentPath = path.join(paths.anchorRoot, 'import-copy-intent.v1.json');
    if (!input.importCopyIntent && !await physicallyPresent(intentPath)) return null;
    const rawIntent = await copyRaw(anchorRoot, intentPath, true);
    const live = input.importCopyIntent;
    if (!rawIntent && !live) return null;
    const guard = async () => {
      if (live && (typeof input.revalidateImportCopy !== 'function' || await input.revalidateImportCopy() !== true)) copyReject('COPY_PRIVATE_CAPABILITY_REQUIRED');
      await lease.assertOwned();
    };
    await guard();
    let intent;
    if (rawIntent) {
      intent = copyJson(rawIntent);
      const { intentDigest, ...body } = intent;
      if (intent.schemaVersion !== 'yalken.stage10.importCopyIntent.v1' || intentDigest !== hashCanonicalValue(body)
        || rawIntent.toString('utf8') !== jsonText(intent)
        || intent.projectId !== projectId || intent.projectRoot !== projectRoot
        || live && hashCanonicalValue(live) !== hashCanonicalValue(intent.binding)) copyReject('COPY_INTENT_BINDING');
    } else {
      validateCopyBinding(live, projectId);
      if (await physicallyPresent(paths.anchor) && !await physicallyPresent(paths.transaction)) {
        // A repeated live call can only read an already trusted completed copy;
        // historical metadata alone never authorizes creating another bundle.
        const carrier = path.join(paths.recoveryRoot, 'import-copy-source', hashCanonicalValue(live.files.slice(0, 2)));
        const original = await Promise.all(live.files.map(file => copyRaw(projectRoot, path.join(carrier, file.name))));
        original.forEach((raw, i) => { if (raw.length !== live.files[i].bytes || copySha(raw) !== live.files[i].sha256) copyReject('COPY_COMPLETED_PROVENANCE_DRIFT'); });
        const sourceSession = copyJson(original[0]), sourceAuthority = copyJson(original[1]);
        try { validateStage10MissingAnchorRecoveryPair(sourceSession, sourceAuthority, live.sourceProjectId); }
        catch { copyReject('COPY_COMPLETED_SOURCE_INVALID'); }
        const expectedIndex = { schemaVersion: 'yalken.stage10.importCopySource.v1', role: 'HISTORICAL_ONLY', projectId,
          sourceProjectId: live.sourceProjectId, rawPairDigest: hashCanonicalValue(live.files.slice(0, 2)), files: live.files,
          denominator: { events: sourceSession.eventLog.events.length, uiEvents: sourceSession.uiEvents.length, receipts: sourceAuthority.receipts.length } };
        if (!(await copyRaw(projectRoot, path.join(carrier, 'provenance.v1.json'))).equals(Buffer.from(jsonText(expectedIndex)))) copyReject('COPY_COMPLETED_INDEX_INVALID');
        const manifest = await copyRaw(projectRoot, path.join(projectRoot, 'project.craftsman.json'));
        if (copySha(manifest) !== live.manifestSha256) copyReject('COPY_MANIFEST_DRIFT');
        const bundle = await readRawBundle(projectId);
        validateBundleIntegrity(projectId, bundle, bundle?.previousIntegrityAnchor || null);
        validateStage10MissingAnchorRecoveryPair(bundle.session, bundle.authorityStore, projectId);
        if (!bundle.session.coreState.data.projects[projectId]) copyReject('COPY_COMPLETED_PROJECT_MISSING');
        await guard(); importedCopyCompleted = true; return null;
      }
      if (await physicallyPresent(paths.anchor) || await physicallyPresent(paths.anchorRecovery)
        || await physicallyPresent(paths.transaction)) copyReject('COPY_EXISTING_TRUST_OR_TRANSACTION');
      const manifest = await copyRaw(projectRoot, path.join(projectRoot, 'project.craftsman.json'));
      if (copySha(manifest) !== live.manifestSha256 || copyJson(manifest).projectId !== projectId) copyReject('COPY_MANIFEST_DRIFT');
      const files = await Promise.all(live.files.map(file => copyRaw(projectRoot, path.join(projectRoot, file.relativePath))));
      files.forEach((raw, i) => { if (raw.length !== live.files[i].bytes || copySha(raw) !== live.files[i].sha256) copyReject('COPY_SOURCE_BYTES_DRIFT'); });
      const session = copyJson(files[0]), authority = copyJson(files[1]);
      try { validateStage10MissingAnchorRecoveryPair(session, authority, live.sourceProjectId); }
      catch { copyReject('COPY_SOURCE_PAIR_INVALID'); }
      const rawPairDigest = hashCanonicalValue(live.files.slice(0, 2));
      const parent = path.join(paths.recoveryRoot, 'import-copy-source');
      if (await physicallyPresent(parent)) {
        await copyDirectory(projectRoot, parent);
        for (const name of await fs.readdir(parent)) {
          if (!/^[a-f0-9]{64}$/u.test(name) || !(await fs.lstat(path.join(parent, name))).isDirectory()) copyReject('COPY_CARRIER_CONFLICT');
        }
        if (await physicallyPresent(path.join(parent, rawPairDigest))) copyReject('COPY_CARRIER_CONFLICT');
      }
      intent = { schemaVersion: 'yalken.stage10.importCopyIntent.v1', projectId, sourceProjectId: live.sourceProjectId,
        projectRoot, rootIdentity: copyIdentity(await fs.lstat(projectRoot)), anchorIdentity: copyIdentity(await fs.lstat(paths.anchorRoot)),
        binding: cloneJson(live), rawPairDigest,
        denominator: { events: session.eventLog.events.length, uiEvents: session.uiEvents.length, receipts: authority.receipts.length } };
      intent.intentDigest = hashCanonicalValue(intent);
      const validateInitial = async () => {
        await guard();
        if (!sameValue(copyIdentity(await fs.lstat(projectRoot)), intent.rootIdentity)
          || !sameValue(copyIdentity(await fs.lstat(paths.anchorRoot)), intent.anchorIdentity)
          || copySha(await copyRaw(projectRoot, path.join(projectRoot, 'project.craftsman.json'))) !== live.manifestSha256) copyReject('COPY_INITIAL_SOURCE_DRIFT');
        for (const file of live.files) {
          const raw = await copyRaw(projectRoot, path.join(projectRoot, file.relativePath));
          if (raw.length !== file.bytes || copySha(raw) !== file.sha256) copyReject('COPY_INITIAL_SOURCE_DRIFT');
        }
        await guard();
      };
      await copyExclusive(anchorRoot, intentPath, Buffer.from(jsonText(intent)), false,
        { lease, validate: validateInitial }, 'import-copy-intent-publish');
      await killpoint('import-copy-intent-written');
    }
    validateCopyBinding(intent.binding, projectId);
    if (Object.keys(intent).sort().join(',') !== 'anchorIdentity,binding,denominator,intentDigest,projectId,projectRoot,rawPairDigest,rootIdentity,schemaVersion,sourceProjectId'
      || intent.sourceProjectId !== intent.binding.sourceProjectId || intent.rawPairDigest !== hashCanonicalValue(intent.binding.files.slice(0, 2))
      || !isPlainObject(intent.denominator) || Object.keys(intent.denominator).sort().join(',') !== 'events,receipts,uiEvents'
      || Object.values(intent.denominator).some(value => !Number.isSafeInteger(value) || value < 1)
      || [intent.rootIdentity, intent.anchorIdentity].some(identity => !isPlainObject(identity)
        || Object.keys(identity).sort().join(',') !== 'dev,ino,uid' || !/^\d+$/u.test(identity.dev) || !/^\d+$/u.test(identity.ino)
        || !Number.isSafeInteger(identity.uid))) copyReject('COPY_INTENT_SHAPE');
    const validate = async () => {
      await guard();
      if (!sameValue(copyIdentity(await fs.lstat(projectRoot)), intent.rootIdentity)
        || !sameValue(copyIdentity(await fs.lstat(paths.anchorRoot)), intent.anchorIdentity)) copyReject('COPY_ROOT_CHANGED');
      const raw = await copyRaw(projectRoot, path.join(projectRoot, 'project.craftsman.json'));
      if (copySha(raw) !== intent.binding.manifestSha256 || copyJson(raw).projectId !== projectId) copyReject('COPY_MANIFEST_DRIFT');
      await guard();
    };
    await validate();
    const publication = { lease, validate };
    importCopyPublication = publication;
    const carrier = path.join(paths.recoveryRoot, 'import-copy-source', intent.rawPairDigest);
    await copyDirectory(projectRoot, path.dirname(carrier), true, publication);
    const exists = await physicallyPresent(carrier);
    if (!exists) { await copyCreateDirectory(projectRoot, carrier, publication, 'import-copy-carrier-publish'); await copySyncDirectory(path.dirname(carrier)); }
    await copyDirectory(projectRoot, carrier);
    const expectedNames = [...intent.binding.files.map(file => file.name), 'provenance.v1.json'];
    const stagedNames = intent.binding.files.map(file => `.import-copy-source-${file.sha256}.tmp`);
    for (const name of await fs.readdir(carrier)) if (!expectedNames.includes(name)
      && !(rawIntent && stagedNames.includes(name))) copyReject('COPY_CARRIER_CONFLICT');
    for (const file of intent.binding.files) {
      const target = path.join(carrier, file.name);
      const stat = await fs.lstat(target, { bigint: true }).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
      let raw = stat?.nlink === 2n ? null : await copyRaw(projectRoot, target, true);
      if (!raw) {
        raw = await copyRaw(projectRoot, path.join(projectRoot, file.relativePath));
      }
      if (raw.length !== file.bytes || copySha(raw) !== file.sha256) copyReject('COPY_PROVENANCE_DRIFT');
      await copyExclusive(projectRoot, target, raw, Boolean(rawIntent), publication, 'import-copy-source-publish');
      await killpoint(`import-copy-source-preserved:${file.name}`);
    }
    const sourceSession = copyJson(await copyRaw(projectRoot, path.join(carrier, SESSION_FILENAME)));
    const sourceAuthority = copyJson(await copyRaw(projectRoot, path.join(carrier, AUTHORITY_FILENAME)));
    try { validateStage10MissingAnchorRecoveryPair(sourceSession, sourceAuthority, intent.sourceProjectId); }
    catch { copyReject('COPY_HISTORICAL_PAIR_INVALID'); }
    if (!sameValue(intent.denominator, { events: sourceSession.eventLog.events.length,
      uiEvents: sourceSession.uiEvents.length, receipts: sourceAuthority.receipts.length })) copyReject('COPY_HISTORICAL_DENOMINATOR');
    const index = { schemaVersion: 'yalken.stage10.importCopySource.v1', role: 'HISTORICAL_ONLY',
      projectId, sourceProjectId: intent.sourceProjectId, rawPairDigest: intent.rawPairDigest,
      files: intent.binding.files, denominator: intent.denominator };
    await copyExclusive(projectRoot, path.join(carrier, 'provenance.v1.json'), Buffer.from(jsonText(index)), Boolean(rawIntent), publication, 'import-copy-index-publish');
    for (const name of expectedNames) await copyFreezeFile(projectRoot, path.join(carrier, name), publication);
    await copyFreezeDirectory(projectRoot, carrier, publication);
    await killpoint('import-copy-provenance-written');
    // Once ordinary initialization has a journal/anchor, its strict existing
    // recovery owns the active pair. Never classify its partial writes as donor.
    if (!await physicallyPresent(paths.anchor) && !await physicallyPresent(paths.transaction)) {
      for (const [name, point] of [[AUTHORITY_FILENAME, 'import-copy-authority-retired'], [SESSION_FILENAME, 'import-copy-session-retired']]) {
        const file = intent.binding.files.find(row => row.name === name), target = path.join(projectRoot, file.relativePath);
        const raw = await copyRaw(projectRoot, target, true);
        if (raw) {
          if (raw.length !== file.bytes || copySha(raw) !== file.sha256) copyReject('COPY_CANONICAL_PAIR_CONFLICT');
          await copyEffect(publication, point, async () => {
            await copyRaw(projectRoot, target, false, async cohort => {
              if (!cohort.raw.equals(raw)) copyReject('COPY_CANONICAL_PAIR_CHANGED');
              await validate();
              copyAssertRawCohort(projectRoot, target, cohort);
              await fs.unlink(target); await copySyncDirectory(path.dirname(target));
            });
          });
          await killpoint(point);
        }
      }
    }
    return intent;
  }
  async function finishImportedCopy(projectId, bundle, lease, intent) {
    if (!intent || !bundle?.session?.coreState?.data?.projects?.[projectId]) return;
    validateBundleIntegrity(projectId, bundle, bundle.previousIntegrityAnchor || null);
    validateStage10MissingAnchorRecoveryPair(bundle.session, bundle.authorityStore, projectId);
    const target = path.join(pathsFor(projectId).anchorRoot, 'import-copy-intent.v1.json');
    await copyEffect(importCopyPublication, 'import-copy-intent-retired', () => copyRaw(anchorRoot, target, false, async cohort => {
      if (!sameValue(JSON.parse(cohort.raw), intent)) copyReject('COPY_INTENT_CHANGED');
      const parent = await cohort.parent.stat({ bigint: true });
      await importCopyPublication.validate();
      // No await separates the final owned physical cohort check from issuing
      // unlink. The read FD remains open; a replacement is never our intent.
      const current = lstatSync(target, { bigint: true }), directory = lstatSync(path.dirname(target), { bigint: true });
      const root = lstatSync(projectRoot), anchor = lstatSync(pathsFor(projectId).anchorRoot);
      if (current.dev !== cohort.stat.dev || current.ino !== cohort.stat.ino || current.nlink !== 1n
        || current.mtimeNs !== cohort.stat.mtimeNs || current.ctimeNs !== cohort.stat.ctimeNs || !current.isFile()
        || directory.dev !== parent.dev || directory.ino !== parent.ino || !directory.isDirectory() || directory.isSymbolicLink()
        || !root.isDirectory() || root.isSymbolicLink() || !sameValue(copyIdentity(root), intent.rootIdentity)
        || !anchor.isDirectory() || anchor.isSymbolicLink() || !sameValue(copyIdentity(anchor), intent.anchorIdentity)) copyReject('COPY_INTENT_RETIRE_COHORT_CHANGED');
      await fs.unlink(target); await copySyncDirectory(path.dirname(target));
    }));
    importedCopyCompleted = true;
    await killpoint('import-copy-complete');
  }

  async function notesPublicationRootDigest() {
    const root = await fs.lstat(projectRoot, { bigint: true });
    if (!root.isDirectory() || root.isSymbolicLink() || await fs.realpath(projectRoot) !== projectRoot) {
      throw typedError('E_NOTES_PUBLICATION_ROOT', 'NOTES_PUBLICATION_ROOT');
    }
    return hashCanonicalValue([projectRoot, String(root.dev), String(root.ino)]);
  }

  async function assertNotesIntentImage(intent, digest) {
    if (await notesPublicationRootDigest() !== intent.rootDigest) {
      throw typedError('E_NOTES_PUBLICATION_ROOT', 'NOTES_PUBLICATION_ROOT');
    }
    const raw = await copyRaw(projectRoot, path.join(projectRoot, 'notes.craftsman.json'));
    if (createHash('sha256').update(raw).digest('hex') !== digest) {
      throw typedError('E_NOTES_PUBLICATION_STALE', 'NOTES_PUBLICATION_STALE');
    }
  }

  async function assertNotesAuthorityAdvance(previous, previousNotes, next, nextNotes, lease) {
    const { receipts, currentHead } = next.authorityStore;
    const last = receipts.at(-1);
    if (!previous || receipts.length !== previous.authorityStore.receipts.length + 1
      || last?.commandId !== STAGE10_NOTES_PUBLICATION_COMMAND
      || currentHead.previousAuthorityHeadDigest !== previous.authorityStore.currentHead.authorityHeadDigest
      || currentHead.authorityGeneration !== previous.authorityStore.currentHead.authorityGeneration + 1
      || hashCanonicalValue(receipts.slice(0, -1)) !== hashCanonicalValue(previous.authorityStore.receipts)
      || hashCanonicalValue(next.session) !== hashCanonicalValue({
        ...previous.session, commandReceiptAuthorityHeadRef: next.session.commandReceiptAuthorityHeadRef,
      })
      || (last.status === 'PREPARED' && (previousNotes.pending || !nextNotes.pending))
      || (last.status === 'COMMITTED' && (!previousNotes.pending || nextNotes.pending
        || last.details.intentDigest !== previousNotes.pending.receipt.details.intentDigest))
      || last.details.fencingGeneration !== lease.fencingGeneration
      || last.details.ownerTokenDigest !== lease.ownerTokenDigest) {
      throw typedError('E_NOTES_PUBLICATION_AUTHORITY_INVALID', 'NOTES_PUBLICATION_AUTHORITY_INVALID');
    }
    const { intent } = last.details;
    await assertNotesIntentImage(intent, last.status === 'PREPARED' ? intent.beforeNotesDigest : intent.afterNotesDigest);
    await lease.assertOwned();
  }

  async function readVerifiedCleanReopen(projectId) {
    const paths = pathsFor(projectId);
    const manifest = path.join(projectRoot, 'project.craftsman.json');
    const leasePaths = leaseManager.paths(projectId);
    const excluded = [
      paths.transaction,
      path.join(paths.anchorRoot, 'import-copy-intent.v1.json'),
      path.join(anchorRoot, paths.legacyProjectKey),
      projectTransactions.journalPathFor(manifest),
      leasePaths.legacyMetadataV1,
      leasePaths.legacyMetadataV2,
    ];
    const required = [paths.anchor, paths.session, paths.authority];
    function present(target) {
      try { lstatSync(target); return true; }
      catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    }
    const eligible = () => !input.importCopyIntent && !excluded.some(present) && required.every(present);
    if (!eligible()) return null;

    return serializeProjectOperation(projectId, async () => {
      if (!eligible()) return null;
      const canonical = await ensureProjectAnchorRootBinding(projectId, { allowLegacyMigration: false });
      if (!canonical || !eligible()) return null;
      const prepared = await leaseManager.withConfirmedRelease(projectId, async lease => {
        await lease.assertOwned();
        if (!eligible()) return null;

        const members = [
          ['manifest', projectRoot, manifest],
          ['session', projectRoot, paths.session],
          ['authorityStore', projectRoot, paths.authority],
          ['integrityAnchor', anchorRoot, paths.anchor],
          ['previousIntegrityAnchor', anchorRoot, paths.anchorRecovery, true],
          ['fence', anchorRoot, lease.paths.fence],
        ];
        const directories = new Map();
        const recheck = [];
        function directoryIdentity(directory) {
          const current = lstatSync(directory, { bigint: true });
          if (!current.isDirectory() || current.isSymbolicLink()) copyReject('COPY_DIRECTORY_BOUNDARY');
          return [current.dev, current.ino, current.uid, current.mode];
        }
        function sourceChanged(error) {
          if (error?.code === 'E_STAGE10_IMPORT_COPY_INVALID' || error?.code === 'ENOENT') {
            throw typedError('E_STAGE10_PERSISTENCE_REOPEN_SOURCE_CHANGED', 'CLEAN_REOPEN_COHORT_CHANGED', {
              reason: error.reason || error.code,
            });
          }
          throw error;
        }
        function assertCurrent() {
          try {
            if (!eligible()) copyReject('CLEAN_REOPEN_ROLE_CHANGED');
            for (const [directory, identity] of directories) {
              if (!directoryIdentity(directory).every((field, index) => field === identity[index])) {
                copyReject('COPY_DIRECTORY_COHORT_CHANGED');
              }
            }
            for (const assertMember of recheck) assertMember();
          } catch (error) { sourceChanged(error); }
        }
        const decoded = {};
        try {
          directories.set(path.dirname(anchorRoot), directoryIdentity(path.dirname(anchorRoot)));
          for (const [, base, target] of members) {
            for (let directory = path.dirname(target); !directories.has(directory); directory = path.dirname(directory)) {
              directories.set(directory, directoryIdentity(directory));
              if (directory === base) break;
            }
          }
          for (const [role, base, target, optional] of members) {
            // The ordinary local reader has no Copy-file size limit.
            const raw = await copyRaw(base, target, optional, ({ stat, parentStat }) => {
              recheck.push(() => copyAssertRawCohort(base, target, { stat, parentStat }));
            }, 1n, null);
            if (raw === null) {
              recheck.push(() => { if (present(target)) copyReject('CLEAN_REOPEN_ROLE_CHANGED'); });
              decoded[role] = null;
            } else {
              try { decoded[role] = JSON.parse(raw.toString('utf8')); }
              catch { throw typedError('E_STAGE10_PERSISTENCE_JSON_INVALID', 'PERSISTENCE_JSON_INVALID', { label: role }); }
            }
          }
        } catch (error) { sourceChanged(error); }
        const { manifest: savedManifest, fence, ...bundle } = decoded;
        if (savedManifest?.projectId !== projectId || fence?.projectId !== projectId ||
            fence.fencingGeneration !== lease.fencingGeneration || fence.ownerTokenDigest !== lease.ownerTokenDigest ||
            fence.processInstanceId !== lease.processInstanceId) {
          throw typedError('E_STAGE10_PERSISTENCE_REOPEN_SOURCE_CHANGED', 'CLEAN_REOPEN_OWNER_MISMATCH');
        }
        await lease.assertOwned();
        assertCurrent();
        assertRawAuthoredTimeBundle(bundle);
        const verified = validatePersistedBundle(bundle, projectId);
        await lease.assertOwned();
        assertCurrent();
        return { verified, assertCurrent };
      });
      if (!prepared) return null;
      prepared.assertCurrent();
      const handle = Object.freeze({});
      CLEAN_REOPEN_RESULTS.set(handle, { port, projectId, ...prepared });
      return handle;
    });
  }

  const port = {
    schemaVersion: STAGE10_MAIN_PERSISTENCE_PORT_SCHEMA,
    async prepareMissingIntegrityAnchorRecovery(projectId) {
      // A pending Main-owned transaction belongs to ordinary validated recovery,
      // including interrupted first persistence before its initial anchor.
      // Never replace that journal's authority with a new owner trust root.
      if(await physicallyPresent(pathsFor(projectId).transaction))return null;
      return (await missingAnchorRecoveryState(projectId))?.candidate || null;
    },
    async recoverMissingIntegrityAnchor(projectId, expectedCandidate, revalidateSelection) {
      if(!isPlainObject(expectedCandidate) || expectedCandidate.projectId!==projectId || typeof revalidateSelection!=='function') {
        throw typedError('E_STAGE10_RECOVERY_CAPABILITY_REQUIRED','RECOVERY_MAIN_CAPABILITY_REQUIRED');
      }
      const expectedDigest=hashCanonicalValue(expectedCandidate);
      return serializeProjectOperation(projectId,()=>leaseManager.withLease(projectId,async lease=>{
        await revalidateSelection();await lease.assertOwned();
        const fresh=await readMissingAnchorRecoveryPair(projectId);
        if(!fresh || fresh.rawSessionDigest!==expectedCandidate.rawSessionDigest || fresh.rawAuthorityStoreDigest!==expectedCandidate.rawAuthorityStoreDigest)throw typedError('E_STAGE10_RECOVERY_STALE','RECOVERY_CANDIDATE_STALE');
        const recoveryRoot={schemaVersion:'yalken.stage10.recoveryRoot.v1',trustBasis:'EXPLICIT_LOCAL_OWNER_REVALIDATION',
          recoveryId:randomUUID(),createdAtUtc:new Date().toISOString(),authorityGeneration:fresh.authorityStore.currentHead.authorityGeneration,
          authorityHeadDigest:fresh.authorityStore.currentHead.authorityHeadDigest,sessionDigest:stage10SessionDigest(fresh.session),
          authorityStoreDigest:stage10AuthorityStoreDigest(fresh.authorityStore),rawSessionDigest:fresh.rawSessionDigest,
          rawAuthorityStoreDigest:fresh.rawAuthorityStoreDigest,projectRootDigest:expectedCandidate.projectRootDigest,
          projectSnapshotDigest:expectedCandidate.snapshotDigest};
        const anchor=createStage10IntegrityAnchor({projectId,session:fresh.session,authorityStore:fresh.authorityStore,recoveryRoot});
        const valid=validateStage10IntegrityAnchor(anchor,{projectId,session:fresh.session,authorityStore:fresh.authorityStore});
        if(!valid.ok)throw valid.error;
        const paths=pathsFor(projectId),temporary=path.join(paths.anchorRoot,`.recovery-${recoveryRoot.recoveryId}.tmp`);
        let handle;
        try {
          handle=await fs.open(temporary,'wx',0o600);await handle.writeFile(jsonText(anchor),'utf8');await handle.sync();await handle.close();handle=null;
          await killpoint('before-recovery-anchor-link');
          await revalidateSelection();await lease.assertOwned();
          // Full fresh validation after every consent/preparation await; the
          // exclusive link also rejects a last-instant competing publication.
          const final=await missingAnchorRecoveryState(projectId);
          if(!final || hashCanonicalValue(final.candidate)!==expectedDigest)throw typedError('E_STAGE10_RECOVERY_STALE','RECOVERY_CANDIDATE_STALE');
          await lease.publish(async()=>{
            const pair=await readMissingAnchorRecoveryPair(projectId);
            if(!pair || pair.rawSessionDigest!==expectedCandidate.rawSessionDigest || pair.rawAuthorityStoreDigest!==expectedCandidate.rawAuthorityStoreDigest) {
              throw typedError('E_STAGE10_RECOVERY_STALE','RECOVERY_CANDIDATE_STALE');
            }
            const currentLease=await leaseManager.inspect(projectId);
            if(!currentLease.exists || currentLease.expired || !currentLease.ownershipBound)throw typedError('E_STAGE10_RECOVERY_LEASE_EXPIRED','RECOVERY_PROJECT_LEASE_NOT_CURRENT');
            await revalidateSelection();await lease.assertOwned();
            return linkArtifactExclusive(temporary,paths.anchor,'RECOVERY_ANCHOR_ALREADY_PRESENT');
          });
          await killpoint('after-recovery-anchor-link');
        } finally {
          await handle?.close();await fs.unlink(temporary).catch(error=>{if(error?.code!=='ENOENT')throw error;});
        }
        const bundle=await verifyBundleReadback(projectId,{session:fresh.session,authorityStore:fresh.authorityStore,integrityAnchor:anchor,previousIntegrityAnchor:null},lease);
        validateBundleIntegrity(projectId,bundle,null);
        return {ok:true,storageWritten:true,readbackVerified:true,integrityAnchorDigest:anchor.integrityAnchorDigest,recoveryRoot:cloneJson(recoveryRoot)};
      }));
    },
    notesPublicationRootDigest,
    async inspectNotesPublication(projectId, assertCurrent, options = {}) {
      const owner = await port.prepareLibrarySceneRecoveryOwner(projectId, assertCurrent, {
        includeBundle: true, allowAbsent: options.allowAbsent === true,
      });
      const state = owner.bundle
        ? verifyNotesPublicationAuthority(owner.bundle.authorityStore, owner.bundle.session.eventLog)
        : { pending: null, committed: null };
      return { ...owner, ...state };
    },
    async runNotesPublication(projectId, operation) {
      return serializeProjectOperation(projectId, () => leaseManager.withLease(projectId, async lease => {
        const commit = async (nextBundle, expected) => {
          await lease.assertOwned();
          const options = { ...expected, reason: STAGE10_NOTES_PUBLICATION_COMMAND };
          notesCommits.set(options, lease);
          try {
            return await port.commitStage10State(projectId, nextBundle, options);
          } finally {
            notesCommits.delete(options);
          }
        };
        return operation(lease, commit);
      }));
    },
    async prepareLibrarySceneRecoveryOwner(projectId, assertCurrent, options = {}) {
      if (typeof assertCurrent !== 'function') {
        throw typedError('E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_OWNER_REQUIRED');
      }
      const paths = pathsFor(projectId);
      const legacyRoot = path.join(anchorRoot, paths.legacyProjectKey);
      const copyIntent = path.join(paths.anchorRoot, 'import-copy-intent.v1.json');
      const requireAbsent = (target, code, reason) => {
        try { lstatSync(target); }
        catch (error) { if (error.code === 'ENOENT') return; throw error; }
        throw typedError(code, reason);
      };
      const checkClosedOwner = () => {
        assertCurrent();
        if (legacyRoot !== paths.anchorRoot) {
          requireAbsent(legacyRoot, 'E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_CANONICAL_OWNER_REQUIRED');
        }
        for (const target of [paths.transaction, copyIntent]) {
          requireAbsent(target, 'E_STAGE10_LIBRARY_RECOVERY_PENDING', 'LIBRARY_RECOVERY_STAGE10_PENDING');
        }
      };

      checkClosedOwner();
      const pinnedFiles = [];
      const readMember = async (base, target, optional = false) => {
        let raw;
        try {
          raw = await copyRaw(base, target, optional, cohort => {
            pinnedFiles.push(() => copyAssertRawCohort(base, target, cohort));
          });
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          throw typedError('E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_CANONICAL_OWNER_REQUIRED');
        }
        if (raw === null) {
          pinnedFiles.push(() => requireAbsent(target, 'E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_OWNER_CHANGED'));
          return null;
        }
        const text = raw.toString('utf8');
        if (!Buffer.from(text).equals(raw)) {
          throw typedError('E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_OWNER_INVALID');
        }
        return JSON.parse(text);
      };
      const assertOwner = () => {
        checkClosedOwner();
        for (const assertPinned of pinnedFiles) assertPinned();
      };
      if (options.allowAbsent === true && !await physicallyPresent(paths.anchor) && !await physicallyPresent(paths.anchorRecovery)) {
        // A restored archive can contain a historical owner pair without any
        // profile anchor. It never authenticates a Notes intent.
        const [session, store] = await Promise.all([
          readMember(projectRoot, paths.session, true), readMember(projectRoot, paths.authority, true),
        ]);
        if (Boolean(session) !== Boolean(store) || (store && (!Array.isArray(store.receipts)
          || store.receipts.some(receipt => receipt.commandId === STAGE10_NOTES_PUBLICATION_COMMAND)))) {
          throw typedError('E_NOTES_PUBLICATION_ANCHOR_REQUIRED', 'NOTES_PUBLICATION_ANCHOR_REQUIRED');
        }
        const assertAbsent = () => {
          assertOwner();
          for (const target of [paths.anchor, paths.anchorRecovery]) {
            requireAbsent(target, 'E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_OWNER_CHANGED');
          }
        };
        assertAbsent();
        return { assertCurrent: assertAbsent, bundle: null };
      }
      const [session, authorityStore, integrityAnchor, previousIntegrityAnchor] = await Promise.all([
        readMember(projectRoot, paths.session),
        readMember(projectRoot, paths.authority),
        readMember(anchorRoot, paths.anchor),
        readMember(anchorRoot, paths.anchorRecovery, true),
      ]);
      if (integrityAnchor.projectId !== projectId) {
        throw typedError('E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_CANONICAL_OWNER_REQUIRED');
      }
      const canonical = await inspectAnchorRootIdentity(paths.anchorRoot);
      if (canonical.projectId !== projectId) {
        throw typedError('E_STAGE10_LIBRARY_RECOVERY_OWNER', 'LIBRARY_RECOVERY_CANONICAL_OWNER_REQUIRED');
      }
      const bundle = { session, authorityStore, integrityAnchor, previousIntegrityAnchor };
      validateBundleIntegrity(projectId, bundle, previousIntegrityAnchor);
      validateStage10MissingAnchorRecoveryPair(session, authorityStore, projectId);

      assertOwner();
      return options.includeBundle === true ? { assertCurrent: assertOwner, bundle: cloneJson(bundle) } : assertOwner;
    },
    async readStage10State(projectId) {
      await ensureProjectAnchorRootBinding(projectId);
      return serializeProjectOperation(projectId, () => leaseManager.withLease(projectId, async (lease) => {
        const copyIntent = await recoverImportedCopy(projectId, lease);
        await recoverPendingTransaction(projectId, lease);
        const bundle = await readRawBundle(projectId);
        await lease.assertOwned();
        if (!bundle) return null;
        await finishImportedCopy(projectId, bundle, lease, copyIntent);
        return {
          ...cloneJson(bundle),
          ...(copyIntent && !importedCopyCompleted ? { importCopyNeedsProjectCreate: true } : {}),
          recoveryConsumed: recoveryConsumedProjects.has(projectStorageKey(projectId)),
        };
      }));
    },
    async commitStage10State(projectId, nextBundleInput, options = {}) {
      assertRawAuthoredTimeBundle(nextBundleInput);
      const reason = readAtlasAuthoredTimeKnowledgeOwnData(options, 'reason');
      const events = nextBundleInput?.session?.eventLog?.events;
      const event = Array.isArray(events) ? events.at(-1) : null;
      const envelope = event?.operationEnvelope;
      const eventPolicy = atlasBookCommandPolicy(envelope?.commandId, envelope?.payload);
      const eventSourcePolicy = reason === 'atlas.association.record' || events?.length === options.expectedPreviousRevision + 1
        ? eventPolicy : null;
      const sourcePolicy = eventSourcePolicy?.causalAssociation || eventSourcePolicy?.storyEvent
        ? eventSourcePolicy : atlasBookCommandPolicy(reason);
      const storyEvent = sourcePolicy?.storyEvent === true;
      const causal = sourcePolicy?.causalAssociation === true;
      const assertSourceCurrent = sourcePolicy ? readAtlasAuthoredTimeKnowledgeOwnData(options, 'assertSourceCurrent') : null;
      const refuseSource = (code, message) => ({ ok: false, storageWritten: false, error: typedError(code, message, { storageWritten: false }) });
      const strictSource = causal || storyEvent;
      const recoveryError = storyEvent ? ATLAS_STORY_EVENT_RECOVERY_REQUIRED : ATLAS_CAUSAL_RECOVERY_REQUIRED;
      if (strictSource && (reason !== event?.commandId || envelope?.projectId !== projectId || typeof assertSourceCurrent !== 'function')) {
        return refuseSource(sourcePolicy.errorCode, 'TRUSTED_SOURCE_CURRENT_CHECK_REQUIRED');
      }
      if (sourcePolicy && typeof assertSourceCurrent !== 'function') throw typedError(sourcePolicy.errorCode, 'TRUSTED_SOURCE_CURRENT_CHECK_REQUIRED');
      const paths = pathsFor(projectId);
      const strictSourceRootReady = async () => {
        try {
          let current = anchorRoot;
          if (!(await fs.lstat(current)).isDirectory()) return false;
          for (const part of paths.projectKey.split(path.sep)) {
            current = path.join(current, part);
            if (!(await fs.lstat(current)).isDirectory()) return false;
          }
          if (await physicallyPresent(path.join(anchorRoot, paths.legacyProjectKey))
            || await physicallyPresent(paths.transaction)
            || await physicallyPresent(path.join(paths.anchorRoot, 'import-copy-intent.v1.json'))
            || input.importCopyIntent && !importedCopyCompleted) return false;
          const anchor = await fs.lstat(paths.anchor);
          return anchor.isFile() && anchor.nlink === 1;
        } catch (error) {
          if (error?.code === 'ENOENT') return false;
          throw error;
        }
      };
      const notesLease = notesCommits.get(options);
      const canonicalAtlasWrite = typeof reason === 'string' && reason.startsWith('atlas.')
        && event?.commandId === reason && envelope?.commandId === reason && envelope.projectId === projectId
        && events.length === options.expectedPreviousRevision + 1 && isPlainObject(options.projectTruthMutation);
      // The same owned bundle and session bytes go through admission, the WAL and final publication.
      const checkedAtlasBundle = canonicalAtlasWrite ? cloneJson(nextBundleInput) : null;
      const checkedAtlasSession = checkedAtlasBundle ? prepareStage10AtlasSessionText(checkedAtlasBundle.session) : null;
      if (checkedAtlasSession?.ok === false) return checkedAtlasSession;
      const commit = async lease => {
        const bundleInput = checkedAtlasBundle ?? nextBundleInput;
        assertRawAuthoredTimeBundle(bundleInput);
        const nextBundle = checkedAtlasBundle ?? cloneJson(bundleInput);
        if (!isPlainObject(nextBundle.session) || !isPlainObject(nextBundle.authorityStore) || !isPlainObject(nextBundle.integrityAnchor)) {
          throw typedError('E_STAGE10_PERSISTENCE_BUNDLE_INVALID', 'PERSISTENCE_BUNDLE_REQUIRED');
        }
        if (strictSource) {
          await lease.assertOwned();
          if (!await strictSourceRootReady()) return refuseSource(recoveryError, storyEvent ? 'STORY_EVENT_RECOVERY_OR_MIGRATION_PENDING' : 'CAUSAL_RECOVERY_OR_MIGRATION_PENDING');
        }
        const copyIntent = strictSource ? null : await recoverImportedCopy(projectId, lease);
        if (!strictSource) await recoverPendingTransaction(projectId, lease);
        const previousBundle = await readRawBundle(projectId);
        const expectedPreviousDigest = normalizeString(options.expectedPreviousIntegrityAnchorDigest);
        const actualPreviousDigest = normalizeString(previousBundle?.integrityAnchor?.integrityAnchorDigest);
        if (expectedPreviousDigest !== actualPreviousDigest) {
          throw typedError('E_STAGE10_PERSISTENCE_STALE_COMMIT', 'PERSISTENCE_STALE_OR_ROLLED_BACK_COMMIT');
        }
        const expectedPreviousRevision = Number(options.expectedPreviousRevision);
        const actualPreviousRevision = bundleRevision(previousBundle);
        const expectedPreviousAuthorityHeadDigest = normalizeString(options.expectedPreviousAuthorityHeadDigest);
        const actualPreviousAuthorityHeadDigest = bundleAuthorityHeadDigest(previousBundle);
        if (!Number.isSafeInteger(expectedPreviousRevision) || expectedPreviousRevision !== actualPreviousRevision) {
          throw typedError('E_STAGE10_PERSISTENCE_REVISION_CAS_FAILED', 'PERSISTENCE_REVISION_CAS_FAILED', {
            expectedPreviousRevision,
            actualPreviousRevision,
          });
        }
        if (expectedPreviousAuthorityHeadDigest !== actualPreviousAuthorityHeadDigest) {
          throw typedError('E_STAGE10_PERSISTENCE_AUTHORITY_CAS_FAILED', 'PERSISTENCE_AUTHORITY_HEAD_CAS_FAILED');
        }
        await lease.renew({
          expectedRevision: expectedPreviousRevision,
          expectedAuthorityHeadDigest: expectedPreviousAuthorityHeadDigest,
        });
        const nextNotes = validateBundleIntegrity(projectId, nextBundle, previousBundle?.integrityAnchor || null);
        const previousNotes = previousBundle ? verifyNotesPublicationAuthority(previousBundle.authorityStore, previousBundle.session.eventLog) : {};
        if (notesLease) {
          if (previousBundle) validateBundleIntegrity(projectId, previousBundle, previousBundle.previousIntegrityAnchor);
          await assertNotesAuthorityAdvance(previousBundle, previousNotes, nextBundle, nextNotes, lease);
        } else if (previousNotes.pending || nextNotes.pending
          || nextNotes.committed?.receipt.receiptId !== previousNotes.committed?.receipt.receiptId) {
          throw typedError('E_NOTES_PUBLICATION_PENDING', 'NOTES_PUBLICATION_PENDING');
        }
        const projectTruthMutation = normalizeProjectTruthMutation(projectId, options.projectTruthMutation);
        if (strictSource && (!projectTruthMutation || projectTruthMutation.externalArtifactMutation)) {
          return refuseSource(sourcePolicy.errorCode, 'CANONICAL_PROJECT_TRUTH_MUTATION_REQUIRED');
        }
        if (sourcePolicy && !projectTruthMutation) throw typedError(sourcePolicy.errorCode, 'CANONICAL_PROJECT_TRUTH_MUTATION_REQUIRED');
        let externalArtifactReservation = null;
        if (projectTruthMutation) {
          await assertArtifactPublicationAvailable(projectTruthMutation.externalArtifactMutation, lease);
          try {
            await assertProjectTruthText(projectTruthMutation, projectTruthMutation.previousText,
              projectTruthMutation.previousHash, 'PROJECT_TRUTH_REVISION_CONFLICT');
          } catch (error) {
            if (!storyEvent) throw error;
            return refuseSource(sourcePolicy.errorCode, 'STORY_EVENT_MANIFEST_STALE');
          }
          if (projectTruthMutation.externalArtifactMutation?.schemaVersion === PDF_ARTIFACT_SCHEMA
            || projectTruthMutation.externalArtifactMutation?.format === 'markdown') {
            await assertExternalArtifactBefore(projectTruthMutation.externalArtifactMutation);
          }
          if (sourcePolicy) {
            // This is the admission point under the SAME lease used by Save.
            // No new recoverable decision exists before this callback succeeds.
            if (causal) {
              const expected = nextBundle.session.coreState?.data?.projects?.[projectId]?.atlas?.authoredAssociations?.[
                envelope.payload.associationId]?.revisions?.at(-1)?.causal;
              let current;
              try { current = await assertSourceCurrent(); }
              catch (error) {
                if (error?.code !== ATLAS_CAUSAL_SOURCE_STALE) throw error;
                return refuseSource(error.code, error.message);
              }
              if (!expected || !current || !sameValue(current, expected)) {
                return refuseSource(ATLAS_CAUSAL_SOURCE_STALE, 'TRUSTED_CAUSAL_BASIS_MISMATCH');
              }
            } else if (storyEvent) {
              const { payload } = envelope;
              const atlas = nextBundle.session.coreState?.data?.projects?.[projectId]?.atlas;
              const record = atlas?.storyEvents?.records?.[payload.eventId];
              const version = record?.versions.at(-1);
              let current;
              try { current = await assertSourceCurrent(); }
              catch (error) {
                if (error?.code !== ATLAS_STORY_EVENT_SOURCE_STALE) throw error;
                return refuseSource(error.code, error.message);
              }
              if (!record || !version || version.projectId !== projectId || version.actorId !== event.actorId || version.opId !== event.opId
                || envelope.correlationId !== event.opId || payload.projectId !== projectId
                || payload.expectedManifestRevision !== 'sha256:' + projectTruthMutation.previousHash
                || !sameValue(payload.source, record.source)
                || !sameValue(JSON.parse(projectTruthMutation.nextText).atlas?.storyEvents, atlas.storyEvents)
                || !sameValue(current, { projectId, manifestRevision: payload.expectedManifestRevision,
                  ...record.source, quote: record.origin.quote })) {
                return refuseSource(ATLAS_STORY_EVENT_SOURCE_STALE, 'TRUSTED_STORY_EVENT_SOURCE_MISMATCH');
              }
              try {
                await assertProjectTruthText(projectTruthMutation, projectTruthMutation.previousText,
                  projectTruthMutation.previousHash, 'STORY_EVENT_MANIFEST_STALE');
              } catch {
                return refuseSource(ATLAS_STORY_EVENT_SOURCE_STALE, 'STORY_EVENT_MANIFEST_STALE');
              }
            } else await assertSourceCurrent();
            await lease.assertOwned();
          }
          await writeProjectTruthRecovery(
            projectTruthMutation,
            options.reason,
            actualPreviousDigest,
            lease,
          );
          if (projectTruthMutation.externalArtifactMutation) {
            await assertExternalArtifactBefore(projectTruthMutation.externalArtifactMutation);
            externalArtifactReservation = createExternalArtifactReservation(
              projectId,
              projectTruthMutation.externalArtifactMutation,
              lease,
            );
          }
        }
        const transaction = {
          schemaVersion: STAGE10_MAIN_TRANSACTION_SCHEMA,
          projectId: normalizeString(projectId),
          reason: normalizeString(options.reason),
          previousBundle: previousBundle ? cloneJson(previousBundle) : null,
          nextBundle,
          previousBundleDigest: bundleDigest(previousBundle),
          nextBundleDigest: bundleDigest(nextBundle),
          projectTruthMutation,
          projectTruthMutationDigest: hashCanonicalValue(projectTruthMutation),
          externalArtifactReservation,
          externalArtifactReservationDigest: hashCanonicalValue(externalArtifactReservation),
          expectedPreviousRevision,
          expectedPreviousAuthorityHeadDigest,
          fencingGeneration: lease.fencingGeneration,
          leaseOwnerTokenDigest: lease.ownerTokenDigest,
        };
        transaction.fencingBindingDigest = transactionFencingBindingDigest(transaction);
        await lease.renew();
        await writeJson(paths.transaction, transaction, 'transaction', lease);
        await killpoint('after-transaction-write');
        await lease.renew();
        if (projectTruthMutation) {
          await writeProjectTruthText(projectTruthMutation, 'next', lease);
          await killpoint('after-project-truth-write');
          await lease.renew();
          if (projectTruthMutation.externalArtifactMutation) {
            await publishExternalArtifactReserved(
              projectTruthMutation.externalArtifactMutation,
              externalArtifactReservation,
              lease,
            );
            await killpoint('after-external-artifact-write');
            await lease.renew();
          }
        }
        await writeBundlePair(projectId, nextBundle, lease, checkedAtlasSession?.text);
        await lease.renew();
        await lease.assertOwned();
        const pairReadback = await Promise.all([
          readJsonIfPresent(paths.session, 'session'),
          readJsonIfPresent(paths.authority, 'authority'),
        ]);
        if (!sameValue(pairReadback[0], nextBundle.session) || !sameValue(pairReadback[1], nextBundle.authorityStore)) {
          throw typedError('E_STAGE10_PERSISTENCE_PAIR_READBACK_MISMATCH', 'PERSISTENCE_PAIR_READBACK_MISMATCH');
        }
        await lease.assertOwned();
        await writeAnchor(projectId, nextBundle.integrityAnchor, previousBundle?.integrityAnchor || null, lease);
        await lease.renew();
        const verified = await verifyBundleReadback(projectId, nextBundle, lease);
        if (notesLease && nextNotes.committed && !nextNotes.pending) {
          const { intent } = nextNotes.committed.receipt.details;
          await assertNotesIntentImage(intent, intent.afterNotesDigest);
          await lease.assertOwned();
        }
        if (projectTruthMutation) {
          await lease.assertOwned();
          await assertProjectTruthText(
            projectTruthMutation,
            projectTruthMutation.nextText,
            projectTruthMutation.nextHash,
            'PROJECT_TRUTH_READBACK_MISMATCH',
          );
          if (projectTruthMutation.externalArtifactMutation) {
            const artifactReadback = await readExternalArtifactText(projectTruthMutation.externalArtifactMutation);
            if (
              artifactReadback !== artifactText(projectTruthMutation.externalArtifactMutation, 'next')
              || artifactHash(artifactReadback, projectTruthMutation.externalArtifactMutation) !== projectTruthMutation.externalArtifactMutation.nextHash
            ) {
              throw typedError('E_STAGE10_EXTERNAL_ARTIFACT_READBACK_MISMATCH', 'EXTERNAL_ARTIFACT_READBACK_MISMATCH');
            }
          }
          await lease.assertOwned();
        }
        if (projectTruthMutation?.externalArtifactMutation) {
          await cleanupExternalArtifactReservation(
            projectTruthMutation.externalArtifactMutation,
            externalArtifactReservation,
            lease,
          );
        }
        await lease.renew();
        await lease.publish(() => fs.unlink(paths.transaction));
        await finishImportedCopy(projectId, verified, lease, copyIntent);
        return {
          ok: true,
          schemaVersion: STAGE10_MAIN_PERSISTENCE_PORT_SCHEMA,
          storageWritten: true,
          atomicWrite: true,
          readbackVerified: true,
          interprocessLeaseHeld: true,
          fencingVerified: true,
          fencingGeneration: lease.fencingGeneration,
          revisionCasVerified: true,
          authorityCasVerified: true,
          recoveredExpiredLease: lease.recoveredExpiredLease === true,
          bundle: cloneJson(verified),
        };
      };
      if (notesLease && strictSource) return refuseSource(sourcePolicy.errorCode, 'SAVE_LEASE_REQUIRED');
      if (notesLease) return commit(notesLease);
      if (strictSource) {
        if (!await strictSourceRootReady()) return refuseSource(recoveryError, storyEvent ? 'STORY_EVENT_RECOVERY_OR_MIGRATION_PENDING' : 'CAUSAL_RECOVERY_OR_MIGRATION_PENDING');
      } else await ensureProjectAnchorRootBinding(projectId);
      return serializeProjectOperation(projectId, () => leaseManager.withLease(projectId, commit));
    },
    async writeRecoverySnapshot(projectId, snapshotId, snapshotRecord) {
      await ensureProjectAnchorRootBinding(projectId);
      return serializeProjectOperation(projectId, () => leaseManager.withLease(projectId, async (lease) => {
        const paths = pathsFor(projectId);
        const safeSnapshotId = safeSnapshotKey(snapshotId);
        const targetPath = path.join(paths.recoveryRoot, `${safeSnapshotId}.json`);
        await recoverPendingTransaction(projectId, lease);
        const currentBundle = await readRawBundle(projectId);
        await lease.assertOwned();
        if (!currentBundle) {
          throw typedError('E_STAGE10_RECOVERY_CURRENT_STATE_MISSING', 'RECOVERY_CURRENT_STATE_REQUIRED');
        }
        const validated = validateStage10RecoverySnapshot(snapshotRecord, {
          projectId,
          lifecycleId: currentBundle.session?.lifecycleId,
          currentSession: currentBundle.session,
          currentAuthorityStore: currentBundle.authorityStore,
          currentIntegrityAnchor: currentBundle.integrityAnchor,
          requireCurrent: true,
        });
        if (!validated.ok || normalizeString(validated.snapshot?.snapshotId) !== normalizeString(snapshotId)) {
          throw typedError(
            validated.error?.code || 'E_STAGE10_RECOVERY_SNAPSHOT_ID_MISMATCH',
            validated.error?.reason || 'RECOVERY_SNAPSHOT_ID_MISMATCH',
            validated.error?.details,
          );
        }
        const existing = await readJsonIfPresent(targetPath, 'recoverySnapshot');
        if (existing && !sameValue(existing, validated.snapshot)) {
          throw typedError('E_STAGE10_RECOVERY_IMMUTABLE_CONFLICT', 'RECOVERY_SNAPSHOT_IMMUTABLE_CONFLICT');
        }
        await lease.renew();
        if (!existing) await writeJson(targetPath, validated.snapshot, 'recoverySnapshot', lease);
        return {
          ok: true,
          atomicWrite: true,
          readbackVerified: true,
          fencingVerified: true,
          fencingGeneration: lease.fencingGeneration,
        };
      }));
    },
    async readRecoverySnapshot(projectId, snapshotId) {
      await ensureProjectAnchorRootBinding(projectId);
      return serializeProjectOperation(projectId, () => leaseManager.withLease(projectId, async (lease) => {
        const paths = pathsFor(projectId);
        const safeSnapshotId = safeSnapshotKey(snapshotId);
        const snapshot = await readJsonIfPresent(
          path.join(paths.recoveryRoot, `${safeSnapshotId}.json`),
          'recoverySnapshot',
        );
        await lease.assertOwned();
        return snapshot;
      }));
    },
    paths(projectId) {
      return { ...pathsFor(projectId) };
    },
  };
  CLEAN_REOPEN_READERS.set(port, readVerifiedCleanReopen);
  return port;
}
