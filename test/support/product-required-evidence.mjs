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

function records(stdout) {
  return stdout.split('\n').flatMap(line => {
    if (!line.startsWith('{') || line.length > 1024 ** 2) return [];
    try { return [JSON.parse(line)]; } catch { return []; }
  });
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

function docxEvidence(row) {
  if (!row || row.positive !== true || row.over !== true || row.noWrite !== true ||
      !Array.isArray(row.traces) || row.traces.length !== 2) return null;
  const [positive, over] = row.traces;
  const bound = (trace, ordinal) => trace?.ordinal === ordinal && trace.receipts === 1 &&
    count(trace.receiptOrdinal) && count(trace.receiptLine) &&
    hash(trace.requestSha256) && hash(trace.correlationSha256);
  if (!bound(positive, 0) || !bound(over, 1) ||
      positive.receiptLine !== over.receiptLine ||
      positive.requestSha256 === over.requestSha256 || positive.correlationSha256 === over.correlationSha256 ||
      positive.phase !== 'preview' || positive.distinctRefs !== true || positive.correlations !== 3 ||
      positive.writeEffects !== false || positive.paragraphCount !== 5 ||
      !hash(positive.sourceSha256) || !hash(positive.paragraphSha256) ||
      !count(positive.readOrdinal) || positive.receiptOrdinal >= positive.readOrdinal ||
      !count(positive.firstBytes) || !count(positive.readCalls) ||
      over.phase !== 'over-limit' || over.correlations !== 1 || over.maxBytes !== 16 * 1024 ** 2 ||
      over.readOrdinal !== null || over.readCalls !== 0 || over.firstBytes !== 0) return null;
  const common = ['phase', 'ordinal', 'receiptOrdinal', 'receiptLine', 'receipts', 'readOrdinal',
    'readCalls', 'firstBytes', 'correlations', 'requestSha256', 'correlationSha256'];
  const pick = (trace, extra) => Object.fromEntries([...common, ...extra].map(key => [key, trace[key]]));
  return new Map([[row, { traces: [
    pick(positive, ['sourceSha256', 'paragraphSha256', 'paragraphCount', 'writeEffects', 'distinctRefs']),
    pick(over, ['maxBytes']),
  ] }]]);
}

function readStockEvidence(name, rows, seal) {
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
    case 'mac07':
      return one('mac07-owned-docx-eof', ordinaryEof) &&
        one('mac07-owned-docx-draft-at-eof', row => row.saved === true && count(row.revision)) &&
        docxEvidence(unique('mac07-owned-docx-preview-visible'));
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

function technicalReceipts(name, rows, evidence) {
  const keys = ['phaseName', 'checkpoint', 'operand', 'failure', 'failurePhase', 'step', 'stage',
    'name', 'pid', 'warmPid', 'coldPid', 'revision', 'positive', 'over', 'noWrite', 'saved',
    'head', 'tree', 'asarSha256', 'members', 'metadataCompanions', 'archiveBytes', 'archiveSha256',
    'manifestSha256', 'packedMembers', 'supplierMembers', 'lockedRuntimePackages', 'nestedNoticeCount',
    'mainSha256', 'supplierCreditsSha256', 'looseSupplierCredits', 'code', 'role', 'check',
    'expectedOffset', 'expectedPosition', 'from', 'to', 'anchor', 'sameScene', 'sameEpoch'];
  const scenarioPhase = row => terminal[name]?.includes(row.phase) ||
    (diagnostics.has(row.phase) && row.phase.startsWith(name + '-'));
  let diagnosticsEmitted = 0;
  return rows.filter(row => (evidence && (evidence.has(row) || terminal[name]?.includes(row.phase))) ||
    ((scenarioPhase(row) || (name === 'archive' &&
    ['APP_TRANSFER_READBACK_PASS', 'APP_TRANSFER_STOP'].includes(row.status))) && diagnosticsEmitted++ < 40)).map(row => {
    const selected = scenarioPhase(row) ? { phase: row.phase } : { status: row.status };
    for (const key of keys) {
      const value = row[key];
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
    return { ...selected, ...evidence?.get(row) };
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
        resolve({ pid, code: error ? error.code : 0, signal: error?.signal ?? null, stdout });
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
  const rows = records(child.stdout).filter(row => row && typeof row === 'object' && !Array.isArray(row));
  const started = count(child.pid);
  const completed = started && child.code === 0 && child.signal === null;
  try {
    check(same(await observe(), sealed), 'PRODUCT_IDENTITY_DRIFT');
  } catch (error) {
    return { status: 'BLOCKED', original: false, code: reason(error), started, completed, receipts: technicalReceipts(name, rows) };
  }
  const evidence = completed && readStockEvidence(name, rows, sealed);
  const receipts = technicalReceipts(name, rows, evidence || undefined);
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
    return stockCommand(name, expected.app, temp, pid => emit({ phase: 'product-stock-start', consumer: name, seal, pid }));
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
