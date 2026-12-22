import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { appendFile, lstat, mkdir, open, readdir, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectClosedProductApp } from './packaged-app-transfer.mjs';

const SCENARIOS = new Map([
  ['mac16', '--mac16-history-restore-undo'],
  ['archive', '--ci'],
  ['mac05', '--mac05-markdown'],
  ['mac07', '--mac07-docx-owned-input'],
]);
const BUNDLES = ['src/preload.bundle.cjs', 'src/renderer/editor.bundle.js'];
const SOURCE_ROLES = ['src/main.js', 'src/renderer/index.html'];
const OID = /^[a-f0-9]{40}$/u;
const SHA = /^[a-f0-9]{64}$/u;
const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const NUMBER = /^(?:[1-9][0-9]{0,18})$/u;
const MAX_FILE = 32 * 1024 ** 2;
const digest = data => createHash('sha256').update(data).digest('hex');
const json = value => JSON.stringify(value);
const emit = value => console.log(json(value));
const count = value => Number.isSafeInteger(value) && value > 0;
const nonNegativeCount = value => Number.isSafeInteger(value) && value >= 0;
const hash = value => typeof value === 'string' && SHA.test(value);
const identifier = value => typeof value === 'string' && TOKEN.test(value);
const same = (left, right) => json(left) === json(right);
const check = (condition, code) => {
  if (!condition) throw Object.assign(new Error(code), { code });
};
const reason = error => typeof error?.code === 'string' && /^[A-Z][A-Z_0-9]{0,63}$/u.test(error.code)
  ? error.code : 'PRODUCT_INTERNAL';

function git(root, ...args) {
  return execFileSync('/usr/bin/git', ['--no-optional-locks', '-C', root, ...args],
    { timeout: 10_000, maxBuffer: MAX_FILE, stdio: ['ignore', 'pipe', 'pipe'] });
}

async function ownedDirectory(dir, mode) {
  const s = await lstat(dir, { bigint: true });
  check(await realpath(dir) === dir && s.isDirectory() && s.uid === BigInt(process.getuid()) &&
    (mode === undefined || (s.mode & 0o777n) === mode), 'PRODUCT_DIRECTORY');
  return [s.dev, s.ino, s.uid, s.gid, s.mode].join(':');
}

function fileIdentity(s) {
  return [s.dev, s.ino, s.uid, s.gid, s.mode, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

async function readRole(file, max = MAX_FILE) {
  check(await realpath(file) === file, 'PRODUCT_FILE_PATH');
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await fd.stat({ bigint: true });
    check(s.isFile() && s.uid === BigInt(process.getuid()) && s.nlink === 1n &&
      s.size > 0n && s.size <= BigInt(max), 'PRODUCT_FILE_ROLE');
    const data = Buffer.alloc(Number(s.size));
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await fd.read(data, offset, data.length - offset, offset);
      check(bytesRead > 0, 'PRODUCT_FILE_DRIFT');
      offset += bytesRead;
    }
    const id = fileIdentity(s);
    check(BigInt(data.length) === s.size && id === fileIdentity(await fd.stat({ bigint: true })) &&
      id === fileIdentity(await lstat(file, { bigint: true })), 'PRODUCT_FILE_DRIFT');
    return { data, id };
  } finally {
    await fd.close();
  }
}

async function admittedJob() {
  const e = process.env;
  const root = process.cwd();
  check(process.platform === 'darwin' && process.arch === 'arm64' && process.version === 'v22.12.0' &&
    process.getuid() === process.geteuid() && process.getuid() !== 0 &&
    e.GITHUB_ACTIONS === 'true' && e.RUNNER_ENVIRONMENT === 'github-hosted' &&
    e.GITHUB_REPOSITORY === 'KirPonomarev/yalken' && e.GITHUB_JOB === 'editor' &&
    e.GITHUB_WORKSPACE === root && path.isAbsolute(e.RUNNER_TEMP || '') &&
    OID.test(e.GITHUB_SHA || '') && NUMBER.test(e.GITHUB_RUN_ID || '') &&
    NUMBER.test(e.GITHUB_RUN_ATTEMPT || '') && TOKEN.test(e.GITHUB_EVENT_NAME || '') &&
    ['true', 'false'].includes(e.PRODUCT_ARCHIVE_REQUIRED), 'PRODUCT_JOB');
  const runner = await ownedDirectory(e.RUNNER_TEMP);
  const holder = path.join(e.RUNNER_TEMP, 'yalken-product-evidence-' + e.GITHUB_RUN_ID + '-' + e.GITHUB_RUN_ATTEMPT);
  const binding = { head: e.GITHUB_SHA, run: e.GITHUB_RUN_ID, attempt: e.GITHUB_RUN_ATTEMPT,
    job: e.GITHUB_JOB, event: e.GITHUB_EVENT_NAME, archiveRequired: e.PRODUCT_ARCHIVE_REQUIRED === 'true' };
  return { root, runner, runnerTemp: e.RUNNER_TEMP, holder, binding };
}

async function snapshot({ root, runner, runnerTemp, holder, binding }, verifyPacked = false) {
  check(await ownedDirectory(runnerTemp) === runner, 'PRODUCT_RUNNER_DRIFT');
  const checkout = await ownedDirectory(root);
  const control = await ownedDirectory(holder, 0o700n);
  const head = git(root, 'rev-parse', '--verify', 'HEAD').toString().trim();
  const tree = git(root, 'rev-parse', '--verify', 'HEAD^{tree}').toString().trim();
  check(head === binding.head && OID.test(tree), 'PRODUCT_CHECKOUT');
  git(root, 'diff', '--no-ext-diff', '--quiet', 'HEAD', '--');

  const dist = path.join(root, 'dist');
  await ownedDirectory(dist);
  const app = path.join(dist, 'mac-arm64', 'Yalken.app');
  const dirs = (await readdir(dist)).filter(name => name.startsWith('mac'));
  const apps = [];
  for (const dir of dirs) {
    const folder = path.join(dist, dir);
    await ownedDirectory(folder);
    if ((await readdir(folder)).includes('Yalken.app')) apps.push(dir);
  }
  check(apps.length === 1 && apps[0] === 'mac-arm64', 'PRODUCT_APP');
  const asar = path.join(app, 'Contents', 'Resources', 'app.asar');
  const roles = {};
  const extract = verifyPacked ? createRequire(import.meta.url)('@electron/asar').extractFile : null;
  for (const name of [...SOURCE_ROLES, ...BUNDLES]) {
    const { data, id } = await readRole(path.join(root, name));
    if (SOURCE_ROLES.includes(name)) check(data.equals(git(root, 'show', head + ':' + name)), 'PRODUCT_SOURCE_ROLE');
    if (extract) check(data.equals(extract(asar, name)), 'PRODUCT_PACKED_ROLE');
    roles[name] = { sha256: digest(data), id };
  }
  const bundle = await inspectClosedProductApp(app, Date.now() + 30_000);
  return { ...binding, tree, runner, checkout, control, app, roles, bundle };
}

const terminal = {
  mac16: ['mac16-history-package', 'mac16-history-eof', 'mac16-history-closed-readback'],
  mac05: ['mac05-markdown-warm-saved', 'mac05-markdown-warm-closed', 'mac05-markdown-complete', 'mac05-markdown-exit'],
  mac07: ['mac07-owned-docx-preview-visible', 'mac07-owned-docx-eof', 'mac07-owned-docx-draft-at-eof'],
};
const diagnostics = new Set([
  'mac16-history-first-failure', 'mac16-history-cancel', 'mac16-history-restored',
  'mac16-history-undone', 'mac16-history-cold', 'mac16-history-caret', 'mac16-history-cold-recovery-stamps',
  'mac16-prepared-inventory', 'mac16-prepared-authority',
  'mac05-markdown-first-stop', 'mac05-markdown-save-ack-provenance', 'mac05-markdown-startup',
  'mac07-owned-docx-first-failure',
]);

function records(stdout, strict = false) {
  const rows = [];
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    if (line.length > 1024 ** 2) {
      if (strict) return null;
      continue;
    }
    try {
      const value = JSON.parse(line);
      if (strict && JSON.stringify(value) !== line) return null;
      rows.push(value);
    } catch { if (strict) return null; }
  }
  return rows;
}

function ordinaryEof(row) {
  return row.alreadyExited === false && row.outcome?.code === 0 && row.outcome?.signal === null;
}

// Physical witnesses may carry paths and product bytes alongside these fixed stat roles.
function physicalRole(role, fields) {
  const result = {};
  for (const field of fields) {
    const value = role?.[field];
    if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,20})$/u.test(value)) return null;
    result[field] = value;
  }
  return result;
}

const statFields = ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink'];
const stamps = ['mtimeNs', 'ctimeNs'];

function historyEvidence(unique, readbacks) {
  const cancel = unique('mac16-history-cancel');
  const restored = unique('mac16-history-restored');
  const undone = unique('mac16-history-undone');
  const cold = unique('mac16-history-cold');
  const recovery = unique('mac16-history-cold-recovery-stamps');
  const [warmClosed, coldClosed] = readbacks;
  if (!cancel || !restored || !undone || !cold || !recovery || readbacks.length !== 2 ||
      warmClosed.stage !== 'raw-warm-eof' || coldClosed.stage !== 'qualified-cold-eof' ||
      !identifier(cancel.sceneId) || !identifier(cancel.snapshotId) || cancel.snapshotId !== restored.snapshotId ||
      ![restored, undone, cold].every(row => row.sceneId === cancel.sceneId) || cold.wireObserved !== false ||
      ![cancel, restored, undone].every(row => hash(row.transactionId)) ||
      new Set([cancel.transactionId, restored.transactionId, undone.transactionId]).size !== 3 ||
      ![warmClosed, cold, coldClosed].every(row => row.transactionId === undone.transactionId) ||
      !count(restored.revision) || !count(undone.revision) ||
      restored.noteOffsetUtf16 !== 49 || undone.noteOffsetUtf16 !== 82) return null;
  const before = physicalRole(recovery.raw, statFields);
  const after = physicalRole(recovery.qualified, statFields);
  const rawTime = physicalRole(recovery.raw, stamps);
  const qualifiedTime = physicalRole(recovery.qualified, stamps);
  if (!before || !after || !rawTime || !qualifiedTime || before.nlink !== '2' || !same(before, after) ||
      stamps.some(key => BigInt(qualifiedTime[key]) < BigInt(rawTime[key]))) return null;
  const raw = { ...before, ...rawTime };
  const qualified = { ...after, ...qualifiedTime };
  const fields = [...statFields, ...stamps];
  if (!same(physicalRole(warmClosed.recovery, fields), raw) ||
      !same(physicalRole(coldClosed.recovery, fields), qualified)) return null;
  const sceneSha256 = digest(cancel.sceneId);
  const snapshotSha256 = digest(cancel.snapshotId);
  return new Map([
    [cancel, { transactionId: cancel.transactionId, sceneSha256, snapshotSha256 }],
    [restored, { transactionId: restored.transactionId, noteOffsetUtf16: restored.noteOffsetUtf16, sceneSha256, snapshotSha256 }],
    [undone, { transactionId: undone.transactionId, noteOffsetUtf16: undone.noteOffsetUtf16, sceneSha256 }],
    [warmClosed, { transactionId: warmClosed.transactionId, recovery: raw }],
    [recovery, { raw, qualified }],
    [cold, { transactionId: cold.transactionId, sceneSha256, wireObserved: false }],
    [coldClosed, { transactionId: coldClosed.transactionId, recovery: qualified }],
  ]);
}

function wp201(value) {
  if (!value || !hash(value.transactionId) || !count(value.revision)) return null;
  const result = { revision: value.revision, transactionId: value.transactionId };
  for (const name of ['manifest', 'scene', 'marker']) {
    const role = physicalRole(value[name], [...statFields, 'size', ...stamps]);
    if (!role || role.nlink !== '1' || !hash(value[name].sha256)) return null;
    result[name] = { ...role, sha256: value[name].sha256 };
  }
  return result;
}

function markdownEvidence(unique, complete) {
  const saved = unique('mac05-markdown-warm-saved');
  const closed = unique('mac05-markdown-warm-closed');
  const physical = wp201(saved?.physical);
  if (!saved || !closed || !physical || !identifier(saved.requestId) || !identifier(saved.projectId) ||
      !identifier(saved.documentId) || !count(saved.attempt) || !count(saved.documentEpoch) ||
      saved.projectId !== complete.projectId || saved.documentId !== complete.documentId ||
      saved.generation !== physical.revision || saved.ack?.kind !== 'SAVED' ||
      saved.ack.savedGeneration !== saved.generation || saved.ack.latestEditGeneration !== saved.generation ||
      !same(wp201(closed.physical), physical) || !same(wp201(complete.physical), physical) ||
      closed.pid !== complete.warmPid || complete.wireObserved !== false) return null;
  const wireId = saved.physical.wireId;
  const witnesses = [[saved.physical, saved.continuity], [closed.physical, closed.continuity],
    [complete.physical, complete.continuation]];
  if (typeof wireId !== 'string' || !/^roman\/Imported\/[^\r\n/]+\.txt$/u.test(wireId) ||
      !count(saved.continuity?.revision) ||
      !witnesses.every(([wp, continuity]) => wp.wireId === wireId && continuity?.wireId === wireId &&
        continuity.projectId === saved.projectId && count(continuity.revision) &&
        continuity.revision >= saved.continuity.revision)) return null;
  const ack = { kind: 'SAVED', savedGeneration: saved.ack.savedGeneration, latestEditGeneration: saved.ack.latestEditGeneration };
  if (hash(saved.ack.commentEditIntentsSha256)) ack.commentEditIntentsSha256 = saved.ack.commentEditIntentsSha256;
  const ownerSha256 = digest(json([saved.projectId, saved.documentId]));
  // The stock warm-saved row follows assertMarkdownSave's exact 1/1/1 and the physical WP201 read.
  return new Map([
    [saved, { strictCounts: [1, 1, 1], attempt: saved.attempt, documentEpoch: saved.documentEpoch,
      generation: saved.generation, requestSha256: digest(saved.requestId), ownerSha256, ack, physical }],
    [closed, { ownerSha256, physical, continuityRevision: closed.continuity.revision }],
    [complete, { ownerSha256, physical, continuityRevision: complete.continuation.revision, wireObserved: false }],
  ]);
}

const docxMaxBytes = 16 * 1024 ** 2;
const docxTraceFields = ['phase', 'ordinal', 'receiptOrdinal', 'receiptLine', 'receipts', 'readOrdinal',
  'readCalls', 'firstBytes', 'correlations', 'requestSha256', 'correlationSha256'];
const docxPositiveFields = ['sourceSha256', 'paragraphSha256', 'paragraphCount', 'writeEffects', 'distinctRefs'];
const docxSizeFields = ['maxBytes', 'sourceBytes', 'sourceIdentitySha256', 'decision', 'descriptorClosed', 'jobSettled',
  'readPortEntered', 'workerEntered', 'publicationEntered', 'previewStart', 'previewEnd', 'sceneSha256', 'producerPid'];
const docxScopeFields = ['head', 'tree', 'asarSha256', 'executableSha256', 'run', 'attempt', 'driverPid', 'appPid',
  'profileSha256', 'terminalInputIdentitySha256', 'sceneSha256'];
const closedDocxRecord = (record, fields) => record !== null && typeof record === 'object' && !Array.isArray(record) &&
  Object.keys(record).length === fields.length && fields.every(key => Object.hasOwn(record, key));

export function isMac07FinalizedSizeRefusal(trace) {
  return closedDocxRecord(trace, [...docxTraceFields, ...docxSizeFields]) &&
    trace.phase === 'size-refused' && trace.ordinal === 1 && trace.decision === 'FILE_TOO_LARGE' &&
    trace.correlations === 1 && hash(trace.requestSha256) && hash(trace.correlationSha256) &&
    trace.maxBytes === docxMaxBytes && trace.sourceBytes === docxMaxBytes + 1 &&
    hash(trace.sourceIdentitySha256) && hash(trace.sceneSha256) && count(trace.producerPid) &&
    trace.receipts === 0 && trace.receiptOrdinal === null && trace.receiptLine === null &&
    trace.readOrdinal === null && trace.readCalls === 0 && trace.firstBytes === 0 &&
    trace.descriptorClosed === true && trace.jobSettled === true &&
    trace.readPortEntered === false && trace.workerEntered === false && trace.publicationEntered === false &&
    count(trace.previewStart) && count(trace.previewEnd) && trace.previewStart < trace.previewEnd && trace.previewEnd <= 32;
}

function docxEvidence(row, eof, draft, seal, child) {
  if (!row || row.positive !== true || row.over !== true || row.noWrite !== true ||
      !Array.isArray(row.traces) || row.traces.length !== 2) return null;
  const [positive, over] = row.traces;
  const bound = (trace, ordinal) => trace?.ordinal === ordinal && trace.receipts === 1 &&
    count(trace.receiptOrdinal) && count(trace.receiptLine) &&
    hash(trace.requestSha256) && hash(trace.correlationSha256);
  if (!bound(positive, 0) || !over ||
      positive.requestSha256 === over.requestSha256 || positive.correlationSha256 === over.correlationSha256 ||
      positive.phase !== 'preview' || positive.distinctRefs !== true || positive.correlations !== 3 ||
      positive.writeEffects !== false || positive.paragraphCount !== 5 ||
      !hash(positive.sourceSha256) || !hash(positive.paragraphSha256) ||
      !count(positive.readOrdinal) || positive.receiptOrdinal >= positive.readOrdinal ||
      !count(positive.firstBytes) || positive.firstBytes > docxMaxBytes || !count(positive.readCalls)) return null;
  const pick = (trace, extra) => Object.fromEntries([...docxTraceFields, ...extra].map(key => [key, trace[key]]));
  if (child.mac07Finalized === true || [row, eof, draft].some(value => Object.hasOwn(value, 'scope'))) {
    const scope = row.scope;
    if (!closedDocxRecord(row, ['phase', 'positive', 'over', 'noWrite', 'scope', 'traces']) ||
        !closedDocxRecord(eof, ['phase', 'outcome', 'alreadyExited', 'scope']) ||
        !closedDocxRecord(draft, ['phase', 'saved', 'revision', 'scope']) ||
        !closedDocxRecord(scope, docxScopeFields) ||
        ![eof.scope, draft.scope].every(value => closedDocxRecord(value, docxScopeFields) &&
          docxScopeFields.every(key => value[key] === scope[key])) ||
        scope.head !== seal.head || scope.tree !== seal.tree ||
        !hash(scope.asarSha256) || scope.asarSha256 !== seal.bundle.asar ||
        !hash(scope.executableSha256) || scope.executableSha256 !== seal.bundle.executable ||
        typeof scope.run !== 'string' || !NUMBER.test(scope.run) || scope.run !== seal.run ||
        typeof scope.attempt !== 'string' || !NUMBER.test(scope.attempt) || scope.attempt !== seal.attempt ||
        scope.driverPid !== child.pid || !count(scope.appPid) || scope.appPid === scope.driverPid ||
        !hash(scope.profileSha256) || !hash(scope.terminalInputIdentitySha256) || !hash(scope.sceneSha256) ||
        !closedDocxRecord(positive, [...docxTraceFields, ...docxPositiveFields]) ||
        positive.sourceSha256 !== 'c6154dc6f8f5d79dc8330869e5f5cb5c15473d24aa7445b49d52e4e323e5e302' ||
        positive.paragraphSha256 !== '475c1995be2873c25b38191830c5c6451dba074543ab0bf3be12349814a073d6' ||
        !isMac07FinalizedSizeRefusal(over) || over.producerPid !== scope.appPid ||
        over.sourceIdentitySha256 !== scope.terminalInputIdentitySha256 || over.sceneSha256 !== scope.sceneSha256) return null;
    return new Map([[row, { scope, traces: [pick(positive, docxPositiveFields), pick(over, docxSizeFields)] }]]);
  }
  if (!bound(over, 1) || positive.receiptLine !== over.receiptLine ||
      over.phase !== 'over-limit' || over.correlations !== 1 || over.maxBytes !== docxMaxBytes ||
      over.readOrdinal !== null || over.readCalls !== 0 || over.firstBytes !== 0 ||
      docxSizeFields.some(key => key !== 'maxBytes' && Object.hasOwn(over, key))) return null;
  return new Map([[row, { traces: [pick(positive, docxPositiveFields), pick(over, ['maxBytes'])] }]]);
}

function readStockEvidence(name, rows, seal, child) {
  const by = (phase, predicate = () => true) =>
    rows.filter(row => row.phase === phase && predicate(row));
  const one = (phase, predicate) => by(phase).length === 1 && by(phase, predicate).length === 1;
  const unique = phase => one(phase) ? by(phase)[0] : null;
  const sameBuild = row => row.head === seal.head && row.tree === seal.tree &&
    [seal.bundle.asar, 'sha256:' + seal.bundle.asar].includes(row.asarSha256);
  const eof = (phase, key, stages) => by(phase).length === stages.length &&
    stages.every(stage => by(phase, row => row[key] === stage && ordinaryEof(row)).length === 1);
  switch (name) {
    case 'mac16': {
      return one('mac16-history-package', sameBuild) &&
        eof('mac16-history-eof', 'phaseName', ['prep', 'warm', 'cold']) &&
        historyEvidence(unique, by('mac16-history-closed-readback'));
    }
    case 'mac05':
      return one('mac05-markdown-complete', row => sameBuild(row) && count(row.warmPid) &&
        count(row.coldPid) && row.warmPid !== row.coldPid) &&
        eof('mac05-markdown-exit', 'name', ['warm', 'cold']) &&
        markdownEvidence(unique, unique('mac05-markdown-complete'));
    case 'mac07': {
      const preview = unique('mac07-owned-docx-preview-visible');
      const closed = unique('mac07-owned-docx-eof');
      const draft = unique('mac07-owned-docx-draft-at-eof');
      return preview && closed && draft && by('mac07-owned-docx-first-failure').length === 0 &&
        rows.indexOf(preview) < rows.indexOf(closed) && rows.indexOf(closed) < rows.indexOf(draft) &&
        ordinaryEof(closed) && draft.saved === true && count(draft.revision) && docxEvidence(preview, closed, draft, seal, child);
    }
    case 'archive': {
      const row = rows[0];
      const verified = rows.length === 1 && row.status === 'APP_TRANSFER_READBACK_PASS' &&
        row.members === seal.bundle.roles + 1 && row.nativeChanges?.inode === row.members &&
        count(row.archiveBytes) && nonNegativeCount(row.metadataCompanions) &&
        hash(row.archiveSha256) && hash(row.manifestSha256) && row.asarSha256 === seal.bundle.asar;
      return verified ? new Map() : null;
    }
  }
}

function archiveBoundary({ capped, tar, delivery, caught, localDestroy, streams, firstIncompleteClose } = {}) {
  const safe = value => typeof value === 'boolean' || Number.isSafeInteger(value) ||
    (typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(value));
  const fields = (source, keys) => Object.fromEntries(keys.flatMap(key =>
    safe(source?.[key]) ? [[key, source[key]]] : []));
  const event = value => safe(value) ? value : fields(value,
    ['ordinal', 'outcome', 'observation', 'errorClass', 'readableEnded', 'writableFinished', 'destroyed', 'closed']);
  return {
    ...fields({ capped, localDestroy }, ['capped', 'localDestroy']),
    tar: event(tar), delivery: event(delivery), caught: event(caught),
    firstIncompleteClose: safe(firstIncompleteClose) ? firstIncompleteClose :
      fields(firstIncompleteClose, ['role', 'ordinal', 'side']),
    streams: Array.isArray(streams) ? streams.slice(0, 3).map(row => ({
      ...fields(row, ['role', 'startedOpen']), end: event(row?.end), finish: event(row?.finish),
      close: event(row?.close), error: event(row?.error),
    })) : [],
  };
}

const oneOf = (...choices) => value => choices.includes(value);
const boolean = value => typeof value === 'boolean';
const nullable = validate => value => value === null || validate(value);

function closedFields(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const result = {};
  for (const [key, validate] of Object.entries(schema)) {
    if (!Object.hasOwn(value, key) || !validate(value[key])) return null;
    result[key] = value[key];
  }
  return result;
}

const historyPostUpdateOrder = ['PAGE', 'FRAME', 'FOCUS_OWNER', 'MOUNTED_VIEW', 'LIVE_EDITOR', 'SCENE',
  'STATUS_HOST', 'SAVE_EPOCH', 'SAVE_PENDING', 'SAVE_INDICATOR', 'UNSAVED', 'WIRE_PUBLICATION', 'WIRE_COUNTERS',
  'WIRE_ACK', 'PM_DOC', 'PM_SELECTION', 'PM_CARET', 'DOM_RANGE', 'DOM_NODES', 'DOM_ANCHOR', 'DOM_FOCUS',
  'UTF16', 'EDITOR_JSON'];

function historyFailure(row) {
  const link = closedFields(row.finishLink, {
    part: oneOf('TEXT', 'ENTER'), inputAcknowledged: boolean,
    reply: oneOf('UNKNOWN', 'RENDERER_RESULT', 'RENDERER_EXCEPTION'),
    rendererStatus: oneOf('UNKNOWN', 'REFUSED', 'ACCEPTED'),
    rendererReason: oneOf(null, 'context', 'unarmed-event', 'foreign-event', 'duplicate-event', 'event-admission',
      'stale-caret', 'unbound-edit', 'unbound-update', 'closed', 'phase', 'missing-event', 'edit-result', 'complete'),
    eventLinked: nullable(boolean), transactionLinked: nullable(boolean), updateLinked: nullable(boolean),
    hostFrame: oneOf('UNKNOWN', 'CURRENT', 'INVALID'),
    lastProven: oneOf('NONE', 'INPUT_TRANSPORT', 'RENDERER_FINISH', 'RENDERER_EVENT', 'RENDERER_TRANSACTION', 'RENDERER_UPDATE'),
  });
  if (!link || typeof row.operand !== 'string' ||
      !['accept', 'dispatch'].some(step => row.operand === 'caret-native-' + step + '-' + link.part.toLowerCase())) return {};
  const { eventLinked, transactionLinked, updateLinked, reply, rendererStatus, rendererReason } = link;
  if (reply === 'RENDERER_RESULT') {
    if (![eventLinked, transactionLinked, updateLinked].every(boolean) || !link.inputAcknowledged ||
        (updateLinked && !transactionLinked) || (transactionLinked && !eventLinked) ||
        (rendererStatus === 'REFUSED' && (rendererReason !== 'stale-caret' || !eventLinked || transactionLinked)) ||
        (rendererReason === 'missing-event' && eventLinked) || (rendererReason === 'edit-result' && !updateLinked) ||
        (rendererStatus === 'ACCEPTED' && (!updateLinked || rendererReason !== (link.part === 'ENTER' ? 'complete' : null))) ||
        (rendererStatus === 'UNKNOWN' && [null, 'complete'].includes(rendererReason))) return {};
  } else if (rendererStatus !== 'UNKNOWN' || rendererReason !== null ||
      ![eventLinked, transactionLinked, updateLinked].every(value => value === null)) return {};
  const last = updateLinked ? 'RENDERER_UPDATE' : transactionLinked ? 'RENDERER_TRANSACTION'
    : eventLinked ? 'RENDERER_EVENT' : reply === 'RENDERER_RESULT' ? 'RENDERER_FINISH'
      : link.inputAcknowledged ? 'INPUT_TRANSPORT' : 'NONE';
  if (last !== link.lastProven) return {};
  const postUpdate = row.finishLink.postUpdate;
  const state = postUpdate?.state;
  if (['UNKNOWN', 'UNAVAILABLE', 'PASSED', 'NOT_EVALUATED'].includes(state)) {
    // Keep an explicitly incomplete stock witness without interpreting it as an observed predicate.
    if ((state !== 'PASSED' || rendererStatus === 'ACCEPTED') &&
        (state !== 'NOT_EVALUATED' || reply === 'RENDERER_RESULT' && rendererReason !== 'edit-result')) {
      link.postUpdate = { state };
    }
  } else if (state === 'FIRST_FALSE' && updateLinked && rendererReason === 'edit-result') {
    const index = historyPostUpdateOrder.indexOf(postUpdate.firstFalse);
    const passed = historyPostUpdateOrder.slice(0, index);
    if (index >= 0 && Array.isArray(postUpdate.passed) && postUpdate.passed.length === index &&
        passed.every((name, i) => postUpdate.passed[i] === name) &&
        postUpdate.remaining === (index + 1 === historyPostUpdateOrder.length ? 'NONE' : 'NOT_EVALUATED')) {
      link.postUpdate = { state, firstFalse: postUpdate.firstFalse, passed, remaining: postUpdate.remaining };
    }
  }
  return { finishLink: link };
}

const ackWitnessLimit = 8;
const retainedAcks = value => nonNegativeCount(value) && value <= ackWitnessLimit;
const ackOrdinal = value => count(value) && value <= ackWitnessLimit;

function mainAckWitness(value, owned) {
  const main = closedFields(value, {
    count: oneOf('UNKNOWN', 'AT_LEAST', 'RECORDS_OBSERVED'),
    observed: nullable(value => count(value) && value <= ackWitnessLimit + 1),
    unbound: nullable(retainedAcks), retained: retainedAcks,
  });
  if (!main || !Array.isArray(value.rows) || value.rows.length !== main.retained) return null;
  const { observed, unbound, retained } = main;
  if (observed === null ? main.count !== 'UNKNOWN' || unbound !== null || retained !== 0 :
    !owned || unbound === null || retained + unbound !== Math.min(observed, ackWitnessLimit) ||
    main.count !== (observed > ackWitnessLimit ? 'AT_LEAST' : 'RECORDS_OBSERVED')) return null;
  const rows = value.rows.map(row => closedFields(row, {
    ordinal: ackOrdinal, producer: oneOf('ORDINARY', 'AUTO', 'UNKNOWN'),
    request: oneOf('EXACT_ORDINARY_SNAPSHOT', 'MAIN_SNAPSHOT_ONLY', 'UNKNOWN'),
    attempt: nullable(nonNegativeCount), saved: nullable(nonNegativeCount), latest: nullable(nonNegativeCount),
    revision: nullable(nonNegativeCount), transactionClass: nullable(ackOrdinal), idempotent: nullable(boolean),
    receiptLink: oneOf('UNKNOWN', 'DURABLE_RECEIPT_AT_SEND'),
  }));
  if (rows.some((row, i) => !row || row.ordinal !== unbound + i + 1 ||
      (row.transactionClass !== null && row.transactionClass > row.ordinal) ||
      (row.receiptLink === 'DURABLE_RECEIPT_AT_SEND') !== (row.transactionClass !== null))) return null;
  return { ...main, rows };
}

function rendererAckWitness(value, owned) {
  const renderer = closedFields(value, {
    count: oneOf('UNKNOWN', 'CALLBACKS_OBSERVED'),
    observed: nullable(nonNegativeCount), retained: retainedAcks, capped: boolean,
  });
  if (!renderer || !Array.isArray(value.rows) || value.rows.length !== renderer.retained) return null;
  const { observed, retained, capped } = renderer;
  if (observed === null ? capped || renderer.count !== 'UNKNOWN' :
    !owned || observed < retained || capped !== (observed > retained) || renderer.count !== 'CALLBACKS_OBSERVED') return null;
  if (!owned && retained !== 0) return null;
  const rows = value.rows.map(row => closedFields(row, {
    ordinal: ackOrdinal, owner: oneOf('BOUND', 'UNKNOWN'), saved: nullable(nonNegativeCount), latest: nullable(nonNegativeCount),
  }));
  if (rows.some((row, i) => row?.ordinal !== i + 1)) return null;
  return { ...renderer, rows };
}

function markdownFailure(row) {
  const result = closedFields(row, {
    failurePhase: oneOf('SIGNAL_WAIT', 'SAVE_ASSERTION'), owner: oneOf('OWNED_WARM', 'UNKNOWN'),
    comparison: oneOf('UNKNOWN'), deliveryLink: oneOf('UNKNOWN'),
  });
  if (!result) return {};
  const owned = result.owner === 'OWNED_WARM';
  const main = mainAckWitness(row.main, owned);
  const renderer = rendererAckWitness(row.renderer, owned);
  return { ...result, ...(row.commonCut === 'UNPROVEN' ? { commonCut: row.commonCut } : {}),
    ...(main ? { main } : {}), ...(renderer ? { renderer } : {}) };
}

function docxRearmFailure(value, ordinal) {
  const match = oneOf('unavailable', 'match', 'mismatch');
  const result = closedFields(value, {
    main: oneOf('present', 'absent', 'invalid'), isolated: oneOf('observed', 'absent', 'invalid-or-stale'),
    correlation: match, callsite: match,
  });
  if (!result) return null;
  if (result.isolated !== 'observed' && (result.correlation !== 'unavailable' || result.callsite !== 'unavailable')) return null;
  const coupled = result.main === 'present' && result.isolated === 'observed' && result.correlation === 'match';
  if (value.predicate === undefined && value.operands === undefined) return result;
  const isPredicate = oneOf('isolated-witness', 'ordinal', 'correlation', 'receipt-count', 'receipt-line',
    'receipt-ordinal', 'read-ordinal', 'read-after-rearm', 'read-calls', 'first-bytes', 'over-limit-no-read');
  if (!isPredicate(value.predicate)) return null;
  const operand = value => value === 'unavailable' ||
    coupled && (nonNegativeCount(value) || ['missing', 'invalid'].includes(value));
  const operands = closedFields(value.operands, Object.fromEntries(
    ['ordinal', 'receipts', 'receiptOrdinal', 'receiptLine', 'readOrdinal', 'readCalls', 'firstBytes'].map(key => [key, operand])));
  if (!operands || (nonNegativeCount(operands.ordinal) && operands.ordinal !== ordinal)) return null;
  return { ...result, predicate: value.predicate, operands };
}

function docxWriteFailure(value) {
  if (value?.producer === 'unknown') {
    return closedFields(value, {
      producer: oneOf('unknown'), timing: oneOf('unknown'), reason: oneOf('physical-unverified',
        'wp201-unchanged', 'order-invalid', 'preview-order-missing', 'writer-ambiguous', 'writer-unjoined',
        'writer-mismatch', 'writer-unknown'),
    });
  }
  const position = value => count(value) && value <= 32;
  const result = closedFields(value, {
    producer: oneOf('ordinary-save', 'autosave'), timing: oneOf('before-preview', 'after-preview', 'within-preview-bounds', 'overlap'),
    transactionSha256: hash, revision: nonNegativeCount, writeStart: position, writeEnd: position,
    previewStart: position, previewEnd: position,
  });
  if (!result) return null;
  const { writeStart, writeEnd, previewStart, previewEnd, timing } = result;
  if (writeStart >= writeEnd || previewStart >= previewEnd ||
      new Set([writeStart, writeEnd, previewStart, previewEnd]).size !== 4) return null;
  const observed = writeEnd < previewStart ? 'before-preview' : previewEnd < writeStart ? 'after-preview'
    : previewStart < writeStart && writeEnd < previewEnd ? 'within-preview-bounds' : 'overlap';
  return timing === observed ? result : null;
}

function docxFailure(row) {
  const ordinal = [null, 0, 1].includes(row.ordinal) ? { ordinal: row.ordinal } : {};
  const isolated = row.checkpoint === 'preview-isolated-rearm';
  const mainRead = ['preview-receipt', 'preview-main-receipt-invalid', 'preview-main-receipt-deadline',
    'preview-main-receipt-shape'].includes(row.checkpoint);
  const rearm = [0, 1].includes(row.ordinal) && (isolated ||
    (mainRead && row.rearm?.predicate === undefined && row.rearm?.operands === undefined))
    ? docxRearmFailure(row.rearm, row.ordinal) : null;
  const hasComparison = ['protected-files', 'protected-wp201', 'external-inputs',
    'saved-editor-comparison', 'preview-cancel'].includes(row.checkpoint);
  const write = row.write?.producer === 'unknown' || hasComparison ? docxWriteFailure(row.write) : null;
  return { ...ordinal, ...(rearm ? { rearm } : {}), ...(write ? { write } : {}) };
}

const failureProjectors = {
  mac16: ['mac16-history-first-failure', historyFailure],
  mac05: ['mac05-markdown-save-ack-provenance', markdownFailure],
  mac07: ['mac07-owned-docx-first-failure', docxFailure],
};

// These two checks qualify only the diagnostic. They do not change the stock
// package seal or block the original MAC-16 consumer if its observer is unavailable.
async function mac16ModulePins(root, head) {
  const modules = {};
  for (const [role, file] of [['collector', 'product-required-evidence.mjs'], ['observer', 'packaged-scene-review-docx.mjs']]) {
    const name = 'test/support/' + file;
    if (role === 'collector') check(fileURLToPath(import.meta.url) === path.join(root, name), 'PRODUCT_COLLECTOR_ENTRY');
    const { data } = await readRole(path.join(root, name));
    check(data.equals(git(root, 'show', head + ':' + name)), 'PRODUCT_OBSERVER_SOURCE');
    modules[role] = digest(data);
  }
  return modules;
}

const postSavePhase = 'mac16-post-save';
const beforeWidgetPhase = 'mac16-post-save-capture';

// This first DOM sample is supplemental. The query and the Product verdict
// retain their existing, separate evidence gates.
function mac16DecorationReceipt(sample, { capture, identity, callbacks, durable, prefixFrame, frame, renderer }) {
  const unavailable = { state: 'UNAVAILABLE', ackState: 'UNKNOWN' };
  const foreign = { state: 'FOREIGN', ackState: 'UNKNOWN' };
  if (!sample || typeof sample !== 'object' || Array.isArray(sample)) return unavailable;
  if (sample.state === 'FOREIGN') return foreign;
  if (sample.state !== 'OBSERVED' || capture !== 'FINAL' || !identity || !count(callbacks) ||
      !hash(prefixFrame) || !hash(frame) || !hash(renderer) || !hash(sample.frame) || !hash(sample.bundle)) return unavailable;
  if (sample.frame !== prefixFrame || sample.frame !== frame || sample.bundle !== renderer) return foreign;
  const ackState = callbacks === 1 ? 'EXACT' : 'AMBIGUOUS';
  if (Object.keys(sample).sort().join(',') !== 'ackState,bundle,buttons,count,expectedButton,frame,matchesExpected,onScreen,state' ||
      sample.ackState !== ackState || !nonNegativeCount(sample.count) || sample.count > 16 ||
      !nonNegativeCount(sample.buttons) || sample.buttons > 16 ||
      (sample.matchesExpected !== null && typeof sample.matchesExpected !== 'boolean') ||
      typeof sample.expectedButton !== 'boolean' || typeof sample.onScreen !== 'boolean' ||
      (sample.matchesExpected && !sample.count) || (sample.expectedButton && sample.buttons !== 1) ||
      (sample.onScreen && sample.buttons !== 1)) return unavailable;
  return { state: 'OBSERVED', ackState, frame: sample.frame, bundle: sample.bundle, count: sample.count,
    matchesExpected: durable ? sample.matchesExpected : null, buttons: sample.buttons,
    expectedButton: sample.expectedButton, onScreen: sample.onScreen };
}

function mac16FirstRendererCallReceipt(sample, { capture, identity, callbacks, prefixFrame, frame, renderer }) {
  const unavailable = { state: 'UNAVAILABLE' };
  if (!sample || typeof sample !== 'object' || Array.isArray(sample) || capture !== 'FINAL') return unavailable;
  if (sample.state === 'FOREIGN') return { state: 'FOREIGN' };
  if (!identity || !count(callbacks) || !hash(prefixFrame) || !hash(frame) || !hash(renderer) ||
      !hash(sample.frame) || !hash(sample.bundle)) return unavailable;
  if (sample.frame !== frame || sample.frame !== prefixFrame || sample.bundle !== renderer) return { state: 'FOREIGN' };
  if (!['OBSERVED', 'NO_SEND', 'AMBIGUOUS_ACK', 'AMBIGUOUS_SEND', 'LATE'].includes(sample.state) ||
      !count(sample.callbacks) || sample.callbacks > 24 || sample.callbacks < callbacks ||
      (sample.state === 'AMBIGUOUS_ACK' ? sample.callbacks < 2 : sample.callbacks !== 1)) return unavailable;
  const attributed = Object.hasOwn(sample, 'request') || Object.hasOwn(sample, 'ackOrdinal');
  if (Object.keys(sample).sort().join(',') !== (attributed ? 'ackOrdinal,bundle,callbacks,frame,request,state' : 'bundle,callbacks,frame,state') ||
      (attributed && (!count(sample.request) || !count(sample.ackOrdinal) || sample.ackOrdinal > sample.callbacks)) ||
      (['OBSERVED', 'AMBIGUOUS_SEND'].includes(sample.state) && !attributed) ||
      (['NO_SEND', 'LATE'].includes(sample.state) && attributed)) return unavailable;
  return { state: sample.state, frame, bundle: renderer, callbacks: sample.callbacks,
    ...(attributed ? { request: sample.request, ackOrdinal: sample.ackOrdinal } : {}) };
}

function mac16NotesAwaitReceipt(sample, firstRendererCall) {
  const unobserved = { state: 'UNOBSERVED' };
  if (!count(firstRendererCall?.request) || !count(firstRendererCall?.ackOrdinal)) return unobserved;
  const value = closedFields(sample, {
    state: oneOf('RESOLVED_FRESH', 'RESOLVED_STALE', 'RESOLVED_FRESH_INVALID', 'FOREIGN', 'LATE', 'AMBIGUOUS'),
    request: count, ackOrdinal: count,
  });
  if (!value || Object.keys(sample).length !== 3 ||
      value.request !== firstRendererCall.request || value.ackOrdinal !== firstRendererCall.ackOrdinal) return unobserved;
  return value;
}

function mac16AwaitEvidence(row, first, durable) {
  if (!Object.hasOwn(row, 'notesAwait')) return {};
  const notesAwait = mac16NotesAwaitReceipt(row.notesAwait, first);
  if (!Object.hasOwn(row, 'awaitSetup') && !Object.hasOwn(row, 'awaitCheck')) return { notesAwait };
  const unknown = { notesAwait: { state: 'UNOBSERVED' }, awaitSetup: 'UNAVAILABLE', awaitCheck: 'INCOMPLETE' };
  const { awaitSetup, awaitCheck, saveSequence } = row;
  if (!first?.request || !oneOf('BOUND', 'NO_SITE', 'MOVED', 'REMOVE_FAILED', 'SETUP_ERROR', 'UNAVAILABLE')(awaitSetup) ||
      !oneOf('CHECKED', 'NO_EVENT', 'OTHER_REQUEST', 'INVALID_EVENT', 'INCOMPLETE', 'ORDER', 'TARGET_MOVED',
        'NO_TARGET', 'NOT_ARMED', 'CALL')(awaitCheck) ||
      ((awaitSetup !== 'BOUND') !== (awaitCheck === 'NOT_ARMED')) ||
      ((awaitCheck === 'CHECKED') !== (notesAwait.state !== 'UNOBSERVED'))) return unknown;
  const evidence = { notesAwait, awaitSetup, awaitCheck };
  if (awaitSetup !== 'BOUND' || !saveSequence || !durable ||
      !['OBSERVED', 'AMBIGUOUS_ACK'].includes(first.state) || first.ackOrdinal !== 1 ||
      first.callbacks > 2 || row.ackCount !== first.callbacks) return evidence;
  const sequence = closedFields(saveSequence, {
    snapshots: n => nonNegativeCount(n) && n <= 24, ordinary: boolean, overlap: oneOf('OBSERVED', 'UNKNOWN'),
    auto: oneOf('SAVED', 'OTHER', 'UNKNOWN'), order: oneOf('IN_ORDER', 'REVERSE', 'UNKNOWN'),
    rows: rows => Array.isArray(rows) && rows.length === first.callbacks,
  });
  if (!sequence || Object.keys(saveSequence).length !== 6 || (sequence.ordinary && !sequence.snapshots) ||
      (sequence.overlap === 'OBSERVED' &&
        (sequence.snapshots !== 2 || !sequence.ordinary || sequence.auto === 'UNKNOWN'))) return evidence;
  const rows = [];
  for (const raw of sequence.rows) {
    const item = closedFields(raw, {
      request: count, ackOrdinal: count, settlement: oneOf('RESOLVED_FRESH', 'RESOLVED_STALE', 'RESOLVED_FRESH_INVALID',
        'FOREIGN', 'LATE', 'AMBIGUOUS', 'UNOBSERVED'),
      dirty: nullable(boolean), duringAuto: nullable(boolean),
      note: oneOf('MATCH', 'OTHER', 'UNKNOWN'),
      source: oneOf('MATCH', 'OTHER', 'UNVERIFIED', 'COMMENT_SAVE_SCENE_FIRST', 'UNKNOWN'),
      installed: oneOf('MATCH', 'OTHER', 'EMPTY', 'UNCHANGED', 'UNOBSERVED'),
    });
    if (!item || Object.keys(raw).length !== 8 || item.request !== first.request + rows.length ||
        item.ackOrdinal !== rows.length + 1 || (!rows.length && item.settlement !== notesAwait.state) ||
        (item.settlement !== 'RESOLVED_FRESH' && item.installed !== 'UNOBSERVED') ||
        (!['RESOLVED_FRESH', 'RESOLVED_STALE'].includes(item.settlement) && (item.source !== 'UNKNOWN' || item.note !== 'UNKNOWN' || item.dirty !== null)) ||
        (sequence.overlap === 'OBSERVED' && item.duringAuto === null) ||
        (item.duringAuto !== null && sequence.auto === 'UNKNOWN')) return evidence;
    rows.push(item);
  }
  if (sequence.order !== 'UNKNOWN' && (rows.length !== 2 ||
      rows.some(item => !['RESOLVED_FRESH', 'RESOLVED_STALE'].includes(item.settlement)))) return evidence;
  return { ...evidence, saveSequence: { ...sequence, rows } };
}

// Optional evidence cannot invalidate the original grade or the other signal.
function mac16AwaitSiteReceipt(prefix, row, first, evidence) {
  if (!prefix || !first?.request || !first.ackOrdinal || !['OBSERVED', 'AMBIGUOUS_ACK'].includes(first.state) ||
      ['firstRendererCall', 'notesAwait', 'awaitSetup', 'awaitCheck', 'saveSequence'].some(k => Object.hasOwn(prefix, k)) ||
      prefix.awaitSiteShape !== row.awaitSiteShape) return 'UNKNOWN';
  const shape = row.awaitSiteShape;
  if (shape === 'EXACT' && ['BOUND', 'MOVED', 'REMOVE_FAILED'].includes(evidence.awaitSetup)) return shape;
  return evidence.awaitSetup === 'NO_SITE' && evidence.awaitCheck === 'NOT_ARMED' &&
    row.notesAwait?.state === 'UNOBSERVED' && Object.keys(row.notesAwait).length === 1 && !Object.hasOwn(row, 'saveSequence') &&
    ['EMPTY', 'EXACT_TYPED', 'SINGLE_OTHER', 'EXACT_PLUS_OTHER', 'OTHER_OR_INVALID'].includes(shape) ? shape : 'UNKNOWN';
}

function mac16DecorationKeyReceipt(prefix, row, decoration, durable) {
  if (!prefix || Object.hasOwn(prefix, 'keyProof') || !durable || decoration?.state !== 'OBSERVED' ||
      typeof decoration.matchesExpected !== 'boolean') return 'UNKNOWN';
  const proof = closedFields(row.keyProof, { refs: oneOf('VERIFIED_DISTINCT'), hasKey: boolean, oldMatch: boolean });
  if (!proof || Object.keys(row.keyProof).length !== 3) return 'UNKNOWN';
  if (!proof.hasKey) return proof.oldMatch || decoration.matchesExpected ? 'UNKNOWN' : 'NO_KEY';
  if (!decoration.count || (proof.oldMatch && decoration.matchesExpected)) return 'UNKNOWN';
  return proof.oldMatch ? 'OLD' : decoration.matchesExpected ? 'NEW' : 'OTHER';
}

// The sample is taken before selecting History and transported by the existing
// cancel record. A missing or mismatched link changes only this late category.
function mac16LateDecorationKey(rows, row, prefix, firstKey, firstCall, normalEof) {
  const cancels = rows.filter(r => r.phase === 'mac16-history-cancel');
  const [cancel] = cancels;
  const index = phase => rows.findIndex(r => r.phase === phase);
  const end = rows.findIndex(r => r.phase === 'mac16-history-eof' && r.phaseName === 'warm');
  const proof = closedFields(cancel?.lateProof, { key: oneOf('OLD', 'NEW', 'OTHER', 'NO_KEY'), link: hash });
  if (firstKey === 'UNKNOWN' || !normalEof || !prefix || !proof || Object.keys(cancel.lateProof).length !== 2 ||
      cancels.length !== 1 || rows.some(r => r !== cancel && Object.hasOwn(r, 'lateProof')) ||
      !(index('mac16-history-package') < index('mac16-history-prepared') &&
        index('mac16-history-prepared') < rows.indexOf(prefix) && rows.indexOf(row) < rows.indexOf(cancel) &&
        rows.indexOf(cancel) < end) || !identifier(cancel.snapshotId) || cancel.sceneId !== row.scene ||
      cancel.transactionId !== row.physical.transaction || ![1, 2].includes(row.ackCount) ||
      firstCall?.callbacks !== row.ackCount || !['OBSERVED', 'AMBIGUOUS_ACK'].includes(firstCall.state) ||
      !firstCall.request || !firstCall.ackOrdinal || row.query?.detachUnconfirmed) return 'UNKNOWN';
  // A later failure can omit Restore or Undo. Any present steps must still
  // follow the cancel of this snapshot, in order, within the warm process.
  const after = rows.filter(r => ['mac16-history-restored', 'mac16-history-undone'].includes(r.phase));
  const [restored, undone] = after;
  if (after.length > 2 || (restored && (restored.phase !== 'mac16-history-restored' ||
      rows.indexOf(restored) <= rows.indexOf(cancel) || rows.indexOf(restored) >= end ||
      restored.sceneId !== cancel.sceneId || restored.snapshotId !== cancel.snapshotId ||
      !hash(restored.transactionId) || restored.transactionId === cancel.transactionId)) ||
      (undone && (undone.phase !== 'mac16-history-undone' || rows.indexOf(undone) >= end ||
        undone.sceneId !== cancel.sceneId || !hash(undone.transactionId) ||
        [cancel.transactionId, restored.transactionId].includes(undone.transactionId)))) return 'UNKNOWN';
  return proof.link === digest(json([row, proof.key])) ? proof.key : 'UNKNOWN';
}

function mac16SaveReceipt(row, rows, sealed, child) {
  const childPid = child.pid;
  const phase = postSavePhase;
  const eof = rows.filter(r => r.phase === 'mac16-history-eof' && r.phaseName === 'warm');
  const normalEof = eof.length === 1 && eof[0].pid === row.appPid && ordinaryEof(eof[0]);
  const prepared = rows.filter(r => r.phase === 'mac16-history-prepared');
  const packaged = rows.filter(r => r.phase === 'mac16-history-package');
  const base = prepared[0], app = packaged[0];
  const capture = row.phase === beforeWidgetPhase ? 'BEFORE_WIDGET' : 'FINAL';
  const provenance = { phase, capture, normalEof, awaitSiteShape: 'UNKNOWN', decorationKey: 'UNKNOWN', lateDecorationKey: 'UNKNOWN',
    collector: child.modules?.collector, observer: child.modules?.observer,
    seal: digest(json(sealed)), head: sealed.head, tree: sealed.tree, run: sealed.run, attempt: sealed.attempt, asar: sealed.bundle.asar };
  if (!hash(provenance.collector) || !hash(provenance.observer) || !base || !app) return { ...provenance, grade: 'UNBOUND' };
  const prefixes = rows.filter(r => r.phase === beforeWidgetPhase);
  const changes = ['driverPid', 'appPid', 'observer', 'head', 'tree', 'asar', 'run', 'attempt', 'project', 'scene', 'peer', 'note', 'peerNote', 'epoch', 'ack', 'ackCount'];
  if (rows.filter(r => r.phase === row.phase).length !== 1 || prefixes.length > 1 ||
      (prefixes.length && (rows.indexOf(prefixes[0]) > rows.indexOf(row) || changes.some(k => prefixes[0][k] !== row[k]))) ||
      row.head !== sealed.head || row.tree !== sealed.tree || row.asar !== sealed.bundle.asar ||
      row.run !== sealed.run || row.attempt !== sealed.attempt || row.observer !== provenance.observer ||
      packaged.length !== 1 || app.head !== sealed.head || app.tree !== sealed.tree || app.asarSha256 !== sealed.bundle.asar ||
      prepared.length !== 1 || !hash(base.transactionId) || base.projectId !== row.project || base.sceneId !== row.scene ||
      base.siblingId !== row.peer || base.noteId !== row.note || base.siblingNoteId !== row.peerNote ||
      row.driverPid !== childPid || !count(row.appPid) || row.appPid === childPid ||
      (eof.length > 0 && (eof.length !== 1 || eof[0].pid !== row.appPid))) return { ...provenance, grade: 'FOREIGN' };
  const id = v => identifier(v) ? v : null;
  const integer = v => nonNegativeCount(v) ? v : null;
  const sha = v => hash(v) ? v : null;
  const p = row.physical ?? {}, q = row.query ?? {};
  const physical = { readFailed: p.readFailed === true, revision: integer(p.revision), transaction: sha(p.transaction), marker: sha(p.marker),
    scene: sha(p.scene), manifest: sha(p.manifest), notes: sha(p.notes), afterDigest: sha(p.afterDigest),
    v5: p.v5 === true, authority: p.authority === true, notesExact: p.notesExact === true, peerExact: p.peerExact === true,
    noteOffset: integer(p.noteOffset), peerOffset: integer(p.peerOffset) };
  const states = ['NO_ACK', 'NO_SEND', 'NO_REPLY', 'NO_ACCEPT', 'FOREIGN', 'STALE', 'ACCEPTED', 'UNAVAILABLE'];
  const query = { state: states.includes(q.state) ? q.state : 'UNAVAILABLE', request: integer(q.request),
    reply: integer(q.reply), accept: integer(q.accept), epoch: integer(q.epoch), generation: integer(q.generation),
    sceneHash: sha(q.sceneHash), bundle: sha(q.bundle), frame: sha(q.frame), detachUnconfirmed: q.detachUnconfirmed === true };
  const prefixFrame = sha(prefixes[0]?.query?.frame);
  if (prefixFrame && query.frame && prefixFrame !== query.frame) return { ...provenance, grade: 'FOREIGN' };
  const widget = ['EXPECTED', 'MISSING', 'OTHER', 'FOREIGN'].includes(row.widget) ? row.widget : 'UNOBSERVED';
  const ids = Object.fromEntries(['project', 'scene', 'peer', 'note', 'peerNote'].map(k => [k, id(row[k])]));
  const identity = Object.values(ids).every(Boolean) && ids.scene !== ids.peer && ids.note !== ids.peerNote &&
    count(row.epoch) && count(row.ack);
  const owned = identity && row.ackCount === 1;
  const durable = !physical.readFailed && physical.authority && physical.v5 && physical.revision === row.ack &&
    physical.transaction && physical.transaction !== base.transactionId && physical.marker && physical.scene && physical.manifest &&
    physical.notes && physical.afterDigest === physical.notes && physical.notesExact && physical.peerExact &&
    physical.noteOffset === 82 && physical.peerOffset === 25;
  const adopted = query.state === 'ACCEPTED' && count(query.request) && query.reply === query.request &&
    query.accept === query.request && query.generation === row.ack && query.epoch === row.epoch && !query.detachUnconfirmed &&
    prefixFrame && query.frame && query.bundle && query.bundle === sealed.roles?.['src/renderer/editor.bundle.js']?.sha256 &&
    query.sceneHash === physical.scene;
  const complete = capture === 'FINAL' && prefixes.length === 1 && owned && durable && adopted &&
    widget === 'EXPECTED' && row.onScreen === true;
  const ownedDecoration = Object.hasOwn(row, 'ownedDecoration') ? mac16DecorationReceipt(row.ownedDecoration, {
    capture, identity, callbacks: row.ackCount, durable, prefixFrame, frame: query.frame,
    renderer: sealed.roles?.['src/renderer/editor.bundle.js']?.sha256,
  }) : undefined;
  const firstRendererCall = Object.hasOwn(row, 'firstRendererCall') ? mac16FirstRendererCallReceipt(row.firstRendererCall, {
    capture, identity, callbacks: row.ackCount, prefixFrame, frame: query.frame,
    renderer: sealed.roles?.['src/renderer/editor.bundle.js']?.sha256,
  }) : undefined;
  const evidence = mac16AwaitEvidence(row, firstRendererCall, durable);
  const prefix = capture === 'FINAL' ? prefixes[0] : undefined;
  const decorationKey = mac16DecorationKeyReceipt(prefix, row, ownedDecoration, durable);
  return { ...provenance, ...ids, driverPid: childPid, appPid: row.appPid, epoch: integer(row.epoch), ack: integer(row.ack),
    ackCount: integer(row.ackCount), physical, query, widget, onScreen: typeof row.onScreen === 'boolean' ? row.onScreen : null,
    grade: complete ? 'OBSERVED' : 'PARTIAL', ...(ownedDecoration ? { ownedDecoration } : {}),
    ...(firstRendererCall ? { firstRendererCall } : {}),
    ...evidence, awaitSiteShape: mac16AwaitSiteReceipt(prefix, row, firstRendererCall, evidence),
    decorationKey, lateDecorationKey: mac16LateDecorationKey(rows, row, prefix, decorationKey, firstRendererCall, normalEof) };
}

function technicalReceipts(name, rows, evidence, failed, sealed, child, allowCheckpointStatusCode = false) {
  const keys = ['phaseName', 'checkpoint', 'operand', 'failure', 'failurePhase', 'step', 'stage',
    'name', 'pid', 'warmPid', 'coldPid', 'revision', 'positive', 'over', 'noWrite', 'saved',
    'head', 'tree', 'asarSha256', 'members', 'metadataCompanions', 'archiveBytes', 'archiveSha256',
    'manifestSha256', 'packedMembers', 'supplierMembers', 'lockedRuntimePackages', 'nestedNoticeCount',
    'mainSha256', 'supplierCreditsSha256', 'looseSupplierCredits', 'code', 'role', 'check',
    'expectedOffset', 'expectedPosition', 'from', 'to', 'anchor', 'sameScene', 'sameEpoch'];
  const scenarioPhase = row => terminal[name]?.includes(row.phase) ||
    (diagnostics.has(row.phase) && row.phase.startsWith(name + '-'));
  const [failurePhase, projectFailure] = failureProjectors[name] ?? [];
  const firstFailure = failed && failurePhase ? rows.find(row => row.phase === failurePhase) : undefined;
  const postSave = name === 'mac16' ? rows.find(r => r.phase === postSavePhase) ?? rows.find(r => r.phase === beforeWidgetPhase) : undefined;
  const diagnosticLimit = 40 - Number(Boolean(firstFailure)) - Number(Boolean(postSave));
  let diagnosticsEmitted = 0;
  return rows.filter(row => row === firstFailure || row === postSave || (evidence && (evidence.has(row) || terminal[name]?.includes(row.phase))) ||
    ((scenarioPhase(row) || (name === 'archive' &&
    ['APP_TRANSFER_READBACK_PASS', 'APP_TRANSFER_STOP'].includes(row.status))) && diagnosticsEmitted++ < diagnosticLimit)).map(row => {
    if (row === postSave) return mac16SaveReceipt(row, rows, sealed, child);
    const selected = scenarioPhase(row) ? { phase: row.phase } : { status: row.status };
    for (const key of keys) {
      const value = row[key];
      if (key === 'code') {
        const checkpointStatusCode = value === 'CHECKPOINT_STATUS_DEADLINE' || value === 'CHECKPOINT_STATUS_READ_REJECTED';
        const historyFailure = row.phase === 'mac16-history-first-failure';
        if ((historyFailure || checkpointStatusCode) &&
            (!allowCheckpointStatusCode || !historyFailure || row !== firstFailure || row.phaseName !== 'warm' ||
             row.checkpoint !== 'checkpoint-setup' || row.operand !== 'checkpoint-status' ||
             row.failure !== 'exception' || !checkpointStatusCode)) continue;
      }
      if (typeof value === 'boolean' || Number.isSafeInteger(value) ||
          (typeof value === 'string' && (TOKEN.test(value) || /^sha256:[a-f0-9]{64}$/u.test(value)))) selected[key] = value;
    }
    if (typeof row.alreadyExited === 'boolean') selected.alreadyExited = row.alreadyExited;
    if (row.outcome === null || (row.outcome && (Number.isSafeInteger(row.outcome.code) || row.outcome.code === null) &&
        (row.outcome.signal === null || /^SIG[A-Z0-9]+$/u.test(row.outcome.signal)))) {
      selected.outcome = row.outcome && { code: row.outcome.code, signal: row.outcome.signal };
    }
    if (Number.isSafeInteger(row.nativeChanges?.inode)) selected.physicalRoles = row.nativeChanges.inode;
    if (row.status === 'APP_TRANSFER_STOP' && row.archiveVerification) {
      const { first, secondary, boundary } = row.archiveVerification;
      const fields = (source, names) => Object.fromEntries(names.flatMap(key =>
        typeof source?.[key] === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/u.test(source[key]) ? [[key, source[key]]] : []));
      selected.archiveVerification = {
        first: fields(first, ['branch', 'role', 'origin', 'nativeCode']),
        secondary: fields(secondary, ['relation', 'branch', 'timing', 'nativeCode']),
        ...(boundary && typeof boundary === 'object' ? { boundary: archiveBoundary(boundary) } : {}),
      };
    }
    return { ...selected, ...evidence?.get(row), ...(row === firstFailure ? projectFailure(row) : {}) };
  });
}

// Wait for both the driver and its stdio to close. Report spawn independently of completion.
function stockCommand(name, app, temp, launched) {
  const archive = name === 'archive';
  const script = archive ? 'packaged-app-transfer.mjs' : 'packaged-scene-review-docx.mjs';
  const argv = ['test/support/' + script, SCENARIOS.get(name), ...(archive ? [] : [app])];
  return new Promise(resolve => {
    let pid;
    const child = execFile(process.execPath, argv,
      { env: { ...process.env, TMPDIR: temp }, maxBuffer: 8 * 1024 ** 2 }, (error, stdout) => {
        resolve({ pid, code: error ? error.code : 0, signal: error?.signal ?? null, stdout,
          ...(name === 'mac07' ? { mac07Finalized: true } : {}) });
      });
    child.once('spawn', () => { pid = child.pid; launched(pid); });
  });
}

// One consumer can fail while the shared operands still qualify for the next consumer.
export async function runProductConsumer(name, sealed, observe, run) {
  try {
    check(same(await observe(), sealed), 'PRODUCT_IDENTITY_DRIFT');
  } catch (error) {
    return { status: 'BLOCKED', original: false, code: reason(error), started: false, receipts: [] };
  }
  let child;
  try {
    child = await run();
  } catch (error) {
    return { status: 'BLOCKED', original: false, code: reason(error), started: false, receipts: [] };
  }
  const parsed = records(child.stdout, name === 'mac07' && child.mac07Finalized === true);
  const rows = parsed?.filter(row => row && typeof row === 'object' && !Array.isArray(row)) ?? [];
  const started = count(child.pid);
  const completed = started && child.code === 0 && child.signal === null;
  try {
    check(same(await observe(), sealed), 'PRODUCT_IDENTITY_DRIFT');
  } catch (error) {
    return { status: 'BLOCKED', original: false, code: reason(error), started, completed,
      receipts: technicalReceipts(name, rows, undefined, started && !completed, sealed, { ...child, modules: null }) };
  }
  const evidence = completed && parsed && readStockEvidence(name, rows, sealed, child);
  const allowCheckpointStatusCode = name === 'mac16' && started && Number.isSafeInteger(child.code)
    && child.code > 0 && child.signal === null;
  const receipts = technicalReceipts(name, rows, evidence || undefined, started && !completed, sealed, child,
    allowCheckpointStatusCode);
  const status = started && !completed ? 'FAIL' : evidence ? 'PASS' : 'MISSING';
  const failure = completed ? {} : {
    exit: Number.isSafeInteger(child.code) ? child.code : null,
    signal: typeof child.signal === 'string' && /^SIG[A-Z0-9]+$/u.test(child.signal) ? child.signal : null,
  };
  return { status, original: true, started, completed, ...failure, receipts };
}

const REQUIRED = ['seal', 'mac16', 'tests', 'review', 'mac14', 'archive', 'mac05', 'mac07'];

export function aggregateProduct(outcomes, seals, seal, archiveRequired) {
  const results = {};
  for (const name of REQUIRED) {
    const outcome = outcomes[name];
    const optional = name === 'archive' && !archiveRequired;
    if (optional && outcome === 'skipped') results[name] = 'NOT_APPLICABLE';
    else if (outcome === 'failure') results[name] = 'FAIL';
    else if (outcome === 'cancelled') results[name] = 'CANCELLED';
    else if (outcome === 'success' &&
        ((name !== 'seal' && !SCENARIOS.has(name)) || (SHA.test(seal || '') && (name === 'seal' || seals[name] === seal)))) {
      results[name] = 'PASS';
    } else results[name] = 'MISSING';
  }
  const statuses = Object.values(results);
  return { status: statuses.includes('CANCELLED') ? 'CANCELLED'
    : statuses.every(value => ['PASS', 'NOT_APPLICABLE'].includes(value)) ? 'PASS' : 'FAIL', results };
}

async function outputSeal(value) {
  await appendFile(process.env.GITHUB_OUTPUT, 'seal=' + value + '\n');
}

async function cli(name) {
  if (name === 'aggregate') {
    check(['true', 'false'].includes(process.env.PRODUCT_ARCHIVE_REQUIRED), 'PRODUCT_JOB');
    const outcomes = {}, seals = {};
    for (const role of REQUIRED) {
      outcomes[role] = process.env['PRODUCT_OUTCOME_' + role.toUpperCase()];
      if (SCENARIOS.has(role)) seals[role] = process.env['PRODUCT_EVIDENCE_' + role.toUpperCase()];
    }
    const result = aggregateProduct(outcomes, seals, process.env.PRODUCT_SEAL, process.env.PRODUCT_ARCHIVE_REQUIRED === 'true');
    emit({ phase: 'product-required', ...result });
    if (result.status !== 'PASS') process.exitCode = 1;
    return;
  }
  check(name === 'seal' || SCENARIOS.has(name), 'PRODUCT_ARGUMENT');
  const job = await admittedJob();
  const sealPath = path.join(job.holder, 'seal.json');
  if (name === 'seal') {
    await mkdir(job.holder, { mode: 0o700 });
    const data = json(await snapshot(job, true));
    await writeFile(sealPath, data, { flag: 'wx', mode: 0o400 });
    const seal = digest(data);
    check(digest((await readRole(sealPath, 16_384)).data) === seal, 'PRODUCT_SEAL_READBACK');
    await outputSeal(seal);
    const { head, tree, run, attempt, roles, bundle } = JSON.parse(data);
    const source = Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, role.sha256]));
    emit({ phase: 'product-original-seal', seal, head, tree, run, attempt, ...bundle, source });
    return;
  }
  const seal = process.env.PRODUCT_SEAL;
  check(SHA.test(seal || ''), 'PRODUCT_SEAL');
  await ownedDirectory(job.holder, 0o700n);
  const { data } = await readRole(sealPath, 16_384);
  check(digest(data) === seal, 'PRODUCT_SEAL_DRIFT');
  const expected = JSON.parse(data);
  check(name !== 'archive' || job.binding.archiveRequired, 'PRODUCT_ARCHIVE_INELIGIBLE');
  const temp = path.join(job.holder, name);
  let profileId;
  const observe = async () => {
    const current = await snapshot(job);
    if (profileId) check(await ownedDirectory(temp, 0o700n) === profileId, 'PRODUCT_PROFILE_DRIFT');
    return current;
  };
  const result = await runProductConsumer(name, expected, observe, async () => {
    await mkdir(temp, { mode: 0o700 });
    profileId = await ownedDirectory(temp, 0o700n);
    check((await readdir(temp)).length === 0, 'PRODUCT_PROFILE_NOT_EMPTY');
    const readModules = () => mac16ModulePins(job.root, expected.head).catch(() => null);
    const before = name === 'mac16' ? await readModules() : null;
    const child = await stockCommand(name, expected.app, temp, pid => emit({ phase: 'product-stock-start', consumer: name, seal, pid }));
    if (before && same(before, await readModules())) child.modules = before;
    return child;
  });
  for (const row of result.receipts) emit(row);
  const { receipts, ...status } = result;
  emit({ phase: 'product-stock-result', consumer: name, seal, ...status });
  if (result.status === 'PASS') await outputSeal(seal);
  else process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    check(process.argv.length === 3, 'PRODUCT_ARGUMENT');
    await cli(process.argv[2]);
  } catch (error) {
    emit({ phase: 'product-required-stop', status: 'BLOCKED', code: reason(error) });
    process.exitCode = 1;
  }
}
