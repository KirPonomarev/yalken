'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');
const { commitPathFor, journalPathFor, readVerifiedProjectTransaction, verifyArchivedPlainProjectSave,
  readPendingProjectTransactionBinding, recoverProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');

const replaceId = 'cmd.project.edit.replaceSingleSafe';
const plainReplaceWal = 'yalken.project-transaction.plain-single-replace-journal.v2';
const original = 'alpha beta';
const replacement = 'delta beta';
const newer = 'alpha beta with a newer edit';
const queryChannel = 'ui:workspace-query-bridge';
const signalChannel = 'ui:save-lifecycle-signal-bridge';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function edit(host, content, generation) {
  host.editor = { ...host.editor, content, generation };
  const signal = await host.invoke(signalChannel, 'signal.localDirty.set', { state: true, generation });
  assert.equal(signal.ok, true, JSON.stringify(signal));
}

async function fixture(t, { unmarked = false } = {}) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const created = await host.invoke('ui:command-bridge', 'cmd.project.lifecycle.create', { projectName: 'Synthetic Search Replace' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const { projectId, documentId } = created.value;
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  await edit(host, original, 1);
  const saved = await host.invoke('ui:command-bridge', 'cmd.project.save', {});
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const ack = sends.find(({ channel, message }) => channel === 'set-dirty' && message.ack?.kind === 'SAVED');
  assert.equal(ack?.message.ack.savedGeneration, 1);
  assert.equal(ack.message.state, false);
  sends.length = 0;
  const query = async term => host.invoke(queryChannel, 'query.projectSearch', { projectId, query: term });
  const found = await query('alpha');
  assert.equal(found.projectId, projectId);
  assert.equal(found.results?.length, 1, JSON.stringify(found));
  const [result] = found.results;
  assert.equal(result.preview.matchText, 'alpha');
  assert.equal(result.source.contentHash, digest(original));
  const root = path.join(host.documents, 'craftsman');
  const relative = fs.readdirSync(root, { recursive: true }).filter(file => file.endsWith('.txt'))
    .find(file => fs.readFileSync(path.join(root, file), 'utf8') === original);
  assert.ok(relative, 'Save did not publish the search source');
  const scenePath = path.join(root, relative);
  const manifestPath = path.join(root, 'Synthetic Search Replace', 'project.craftsman.json');
  const markerPath = commitPathFor(scenePath), journalPath = journalPathFor(manifestPath);
  if (unmarked) fs.unlinkSync(markerPath);
  return {
    host, scenePath, manifestPath, markerPath, journalPath, documentId, query, sends,
    payload: {
      projectId, searchResultId: result.id, source: result.source,
      range: { from: result.preview.from, to: result.preview.to },
      expectedText: result.preview.matchText, replacementText: 'delta',
    },
  };
}

function assertRefused(result, reason) {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.equal(result?.reason, reason, JSON.stringify(result));
  assert.notEqual(result?.applied, true);
}

function assertNoPublication(sends) {
  assert.equal(sends.some(({ channel, message }) => channel === 'editor:set-text' || message.state === false), false);
}

function coldReadScene(scenePath) {
  const markdownUrl = pathToFileURL(path.resolve(__dirname, '../../src/io/markdown/index.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { readMarkdownWithTransactionRecovery } = await import(process.argv[1]);
    const result = await readMarkdownWithTransactionRecovery(process.argv[2]);
    process.stdout.write(result.text);
  `, markdownUrl, scenePath], { encoding: 'utf8', timeout: 10000 });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  return child.stdout;
}

test('ordinary project search replacement commits through the registered command and remains readable', async t => {
  const { host, scenePath, manifestPath, payload, query, sends } = await fixture(t);
  const before = { scene: fs.readFileSync(scenePath), manifest: fs.readFileSync(manifestPath) };
  const prior = await readVerifiedProjectTransaction({ scenePath, manifestPath });
  assert.equal(prior.revision, 1);
  assert.equal(prior.sceneDigest, digest(original));
  const bridge = await host.invoke('ui:command-bridge', replaceId, payload);
  const result = bridge.value;
  assert.equal(result?.applied, true, JSON.stringify(bridge));
  assert.equal(result.receipt.contentHashBefore, digest(original));
  assert.equal(result.receipt.contentHashAfter, digest(replacement));
  const current = await readVerifiedProjectTransaction({ scenePath, manifestPath });
  assert.notEqual(current.transactionId, prior.transactionId);
  assert.equal(current.transactionId, result.receipt.recovery.transactionId);
  assert.equal(current.sceneDigest, digest(replacement));
  assert.equal(current.manifestDigest, digest(fs.readFileSync(manifestPath)));
  await verifyArchivedPlainProjectSave({
    scenePath, manifestPath, projectId: payload.projectId, marker: fs.readFileSync(commitPathFor(scenePath)),
    before, after: { scene: fs.readFileSync(scenePath), manifest: fs.readFileSync(manifestPath) },
  });
  assert.equal(result.receipt.recovery.snapshotCreated, true);
  assert.equal(fs.readFileSync(result.receipt.recovery.snapshotPath, 'utf8'), original);
  assert.equal(fs.readdirSync(path.dirname(scenePath)).some(leaf => leaf.startsWith(path.basename(scenePath) + '.')
    && leaf.endsWith('.tmp')), false);
  const markdown = await import('../../src/io/markdown/index.mjs');
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, replacement);
  assert.equal((await query('delta')).results[0]?.preview.matchText, 'delta');
  assert.ok(sends.some(({ channel, message }) => channel === 'editor:set-text' && message.content === replacement));
});


function observePlainRecovery(options) {
  if (!options.recoveryProbe) return null;
  const fsp = require('node:fs/promises');
  const { open, rename, unlink } = fsp;
  const journal = journalPathFor(options.manifestPath);
  const sceneDirectory = path.dirname(options.scenePath);
  const effects = { sceneRenames: 0, journalRetirements: 0, restoredDirectorySynced: false, retirementInterrupted: false };
  fsp.rename = async (from, target) => {
    await rename(from, target);
    if (target === options.scenePath) effects.sceneRenames += 1;
  };
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (file === sceneDirectory && flags === 'r') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        if (effects.sceneRenames !== 1 || !fs.existsSync(journal)
          || fs.readFileSync(options.scenePath, 'utf8') !== options.expected) return;
        effects.restoredDirectorySynced = true;
        if (options.recoveryProbe === 'interrupt-retirement') {
          effects.retirementInterrupted = true;
          throw Object.assign(Error('Synthetic interruption after sync of rollback before WAL retirement'), { code: 'EIO' });
        }
      };
    }
    return handle;
  };
  fsp.unlink = async target => {
    await unlink(target);
    if (target === journal) effects.journalRetirements += 1;
  };
  return {
    read(sends) {
      return { ...effects, saveAcks: sends.filter(row => row.channel === 'set-dirty' && row.message.ack?.kind === 'SAVED').length };
    },
    restore() { fsp.open = open; fsp.rename = rename; fsp.unlink = unlink; },
  };
}

async function openAndSaveFromCold(options) {
  const cleanups = [];
  const host = await openReadyMain({ after: callback => cleanups.push(callback), diagnostic() {} },
    { root: options.root, completeStartup: true });
  assert.ok(host.startup);
  await host.startup.ready;
  const pendingAtLibraryOpen = fs.existsSync(journalPathFor(options.manifestPath));
  const commands = (name, payload = {}) => host.invoke('ui:command-bridge', 'cmd.project.' + name, payload);
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    sends.push({ channel, message });
    return send(channel, message);
  };
  const recovery = observePlainRecovery(options);
  try {
    const editorBeforeOpen = { ...host.editor };
    const opened = await commands('lifecycle.open', { projectId: options.projectId });
    if (options.refuseLibrary) {
      assert.equal(opened.value?.code, options.refuseLibrary, JSON.stringify(opened));
      assert.equal(opened.ok, false, JSON.stringify(opened));
      assert.deepEqual(host.editor, editorBeforeOpen);
      assertNoPublication(sends);
      return { pid: process.pid, pendingAtLibraryOpen, refusal: opened.value.code, recovery: recovery?.read(sends) };
    }
    assert.equal(opened.value?.ok, true, JSON.stringify(opened));
    if (opened.value.documentId !== options.documentId) {
      const scene = await commands('document.open', { projectId: options.projectId, nodeId: options.documentId });
      assert.equal(scene.value?.ok ?? scene.ok, true, JSON.stringify(scene));
    }
    const adopted = sends.filter(row => row.channel === 'editor:set-text'
      && row.message.projectId === options.projectId && row.message.documentId === options.documentId);
    assert.equal(adopted.at(-1)?.message.content, options.expected);
    const authorityUrl = require('node:url').pathToFileURL(path.resolve('src/product/mainProjectManifestAuthority.mjs')).href;
    const { createMainProjectManifestAuthority } = await import(authorityUrl);
    const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(options.root, 'userData', 'stage10-integrity-anchors') });
    const readback = () => readVerifiedProjectTransaction({ scenePath: options.scenePath, manifestPath: options.manifestPath,
      verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId: options.projectId }) });
    const held = await readback();
    assert.equal(held.sceneDigest, digest(options.expected));

    let ack, saved;
    if (options.nextText !== undefined) {
      const generation = held.revision + 1;
      await edit(host, options.nextText, generation);
      if (options.refuseSave) {
        const markerPath = commitPathFor(options.scenePath);
        const foreign = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        foreign.sceneDigest = digest('Unrelated synthetic predecessor');
        const raw = JSON.stringify(foreign) + '\n';
        const manifest = fs.readFileSync(options.manifestPath);
        fs.writeFileSync(markerPath, raw);
        saved = await commands('save');
        const error = saved.error ?? saved.value?.error;
        assert.equal(saved.ok, false, JSON.stringify(saved));
        assert.equal(error?.code, 'E_PROJECT_SAVE_FAILED', JSON.stringify(saved));
        assert.equal(error.reason, 'PROJECT_TRANSACTION_FAILED');
        assert.equal(error.details?.causeCode, 'E_PROJECT_COMMIT_CORRUPT');
        assert.equal(sends.some(({ channel, message }) => channel === 'set-dirty'
          && message.ack?.kind === 'SAVED' && message.ack.savedGeneration === generation), false);
        assert.equal(host.editor.content, options.nextText);
        assert.equal(host.editor.generation, generation);
        assert.equal(fs.readFileSync(options.scenePath, 'utf8'), options.expected);
        assert.deepEqual(fs.readFileSync(options.manifestPath), manifest);
        assert.equal(fs.readFileSync(markerPath, 'utf8'), raw);
        return { pid: process.pid, documentId: options.documentId, originalTransaction: held.transactionId,
          pendingAtLibraryOpen, refusal: error.details.causeCode };
      }
      saved = await commands('save');
      assert.equal(saved.ok, true, JSON.stringify(saved));
      ack = sends.find(({ channel, message }) => channel === 'set-dirty'
        && message.ack?.kind === 'SAVED' && message.ack.savedGeneration === generation);
      assert.equal(ack?.message.state, false);
      const current = await readback();
      assert.equal(current.revision, generation);
      assert.notEqual(current.transactionId, held.transactionId);
      assert.equal(current.sceneDigest, digest(options.nextText));
      assert.equal(current.manifestDigest, digest(fs.readFileSync(options.manifestPath)));
      assert.equal(fs.readFileSync(options.scenePath, 'utf8'), options.nextText);
      const manifest = JSON.parse(fs.readFileSync(options.manifestPath, 'utf8'));
      assert.equal(manifest.projectId, options.projectId);
      assert.equal(manifest.treeIdentity.nodes[options.documentId]?.present, true);
    }
    return { pid: process.pid, documentId: options.documentId, originalTransaction: held.transactionId,
      pendingAtLibraryOpen, ack: ack?.message.ack ?? null, recovery: recovery?.read(sends) };
  } finally {
    recovery?.restore();
    for (const cleanup of cleanups) cleanup();
  }
}

function coldRegisteredProject(options) {
  const bindings = [
    "const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');",
    "const {createHash} = require('node:crypto');",
    "const {commitPathFor, journalPathFor, readVerifiedProjectTransaction} = require('./src/core/project-transaction-v1.cjs');",
    "const signalChannel = 'ui:save-lifecycle-signal-bridge';",
    'const digest = ' + digest.toString() + ';',
    edit.toString(), assertNoPublication.toString(), openReadyMain.toString(), observePlainRecovery.toString(), openAndSaveFromCold.toString(),
    "openAndSaveFromCold(JSON.parse(process.argv[1])).then(value => { console.log('P14_COLD_RESULT ' + JSON.stringify(value)); }, error => { console.error(error); process.exitCode = 1; });",
  ];
  const child = spawnSync(process.execPath, ['-e', bindings.join('\n'), JSON.stringify(options)], {
    encoding: 'utf8', timeout: 20000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const lines = child.stdout.split('\n').filter(line => line.startsWith('P14_COLD_RESULT '));
  assert.equal(lines.length, 1, child.stdout);
  const result = JSON.parse(lines[0].slice('P14_COLD_RESULT '.length));
  assert.notEqual(result.pid, process.pid);
  return result;
}

test('registered plain Replace survives Library Open and the first ordinary Save in a fresh process', async t => {
  const f = await fixture(t);
  const { projectId } = f.payload;
  const found = await f.host.invoke(queryChannel, 'query.projectTree', { projectId, tab: 'roman' });
  const chapter = found.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
  const sibling = await f.host.invoke('ui:command-bridge', 'cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Retained synthetic scene',
  });
  assert.equal(sibling.value?.ok, true, JSON.stringify(sibling));
  const manifest = JSON.parse(fs.readFileSync(f.manifestPath, 'utf8'));
  const otherLeaf = manifest.treeIdentity.nodes[sibling.value.nodeId].bindingKey.slice('file:'.length);
  const otherPath = path.join(path.dirname(f.manifestPath), otherLeaf);
  const siblingBytes = fs.readFileSync(otherPath);
  const sceneLeaf = manifest.treeIdentity.nodes[f.documentId].bindingKey.slice('file:'.length);
  const scenePath = path.join(path.dirname(f.manifestPath), sceneLeaf);
  assert.equal(fs.readFileSync(scenePath, 'utf8'), original);
  assert.equal(fs.existsSync(commitPathFor(scenePath)), true);
  const [hit] = (await f.query('alpha')).results;
  const applied = await f.host.invoke('ui:command-bridge', replaceId, { ...f.payload, searchResultId: hit.id, source: hit.source });
  assert.equal(applied.value?.applied, true, JSON.stringify(applied));
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(f.host.root, 'userData', 'stage10-integrity-anchors') });
  const commit = await readVerifiedProjectTransaction({ scenePath, manifestPath: f.manifestPath,
    verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId }) });
  assert.equal(commit.transactionId, applied.value.receipt.recovery.transactionId);
  assert.equal(commit.sceneDigest, digest(replacement));
  const opened = coldRegisteredProject({ root: f.host.root, projectId, documentId: f.documentId, scenePath,
    manifestPath: f.manifestPath, expected: replacement, nextText: 'delta beta plus a cold edit 🧭' });
  assert.equal(opened.originalTransaction, commit.transactionId);
  assert.equal(opened.ack?.savedGeneration, commit.revision + 1);
  assert.deepEqual(fs.readFileSync(otherPath), siblingBytes);
  const currentManifest = JSON.parse(fs.readFileSync(f.manifestPath, 'utf8'));
  assert.equal(currentManifest.treeIdentity.nodes[sibling.value.nodeId].bindingKey, 'file:' + otherLeaf);
  assert.equal(fs.existsSync(f.journalPath), false);
});

test('a refused first Save after cold plain Replace preserves the new draft and prior disk state', async t => {
  const f = await fixture(t);
  const applied = await f.host.invoke('ui:command-bridge', replaceId, f.payload);
  assert.equal(applied.value?.applied, true, JSON.stringify(applied));
  const result = coldRegisteredProject({ root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId,
    scenePath: f.scenePath, manifestPath: f.manifestPath, expected: replacement, nextText: 'delta beta plus an unsaved draft',
    refuseSave: true });
  assert.equal(result.refusal, 'E_PROJECT_COMMIT_CORRUPT');
  assert.equal(fs.readFileSync(f.scenePath, 'utf8'), replacement);
});

async function interruptPlainReplace(f, { committed }) {
  const fsp = require('node:fs/promises'), { rename, unlink } = fsp;
  const beforeMarker = fs.readFileSync(f.markerPath);
  let reached = false;
  fsp.rename = async (from, target) => {
    if (!committed && target === f.markerPath) {
      reached = fs.existsSync(f.journalPath) && fs.readFileSync(f.scenePath, 'utf8') === replacement;
      throw Object.assign(Error('Synthetic cut before commit marker rename'), { code: 'EIO' });
    }
    return rename(from, target);
  };
  fsp.unlink = async target => {
    if (committed && target === f.journalPath) {
      reached = JSON.parse(fs.readFileSync(f.markerPath, 'utf8')).sceneDigest === digest(replacement);
      throw Object.assign(Error('Synthetic cut after commit marker'), { code: 'EIO' });
    }
    return unlink(target);
  };
  let attempt;
  try {
    attempt = await f.host.invoke('ui:command-bridge', replaceId, f.payload);
  } finally { fsp.rename = rename; fsp.unlink = unlink; }
  assert.equal(reached, true, JSON.stringify(attempt));
  assertRefused(attempt.value, 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED');
  assertNoPublication(f.sends);
  const wal = JSON.parse(fs.readFileSync(f.journalPath, 'utf8'));
  const proof = wal.plainSingleReplace;
  assert.equal(wal.schemaVersion, plainReplaceWal);
  assert.equal(proof.projectId, f.payload.projectId);
  assert.equal(proof.nodeId, f.documentId);
  assert.equal(wal.before.manifestBase64, wal.after.manifestBase64);
  assert.deepEqual(Buffer.from(proof.priorCommitBase64, 'base64'), beforeMarker);
  assert.equal(proof.journalIdentity.ino, String(fs.lstatSync(f.journalPath, { bigint: true }).ino));
  assert.equal(proof.sceneStage.identity.ino, String(fs.lstatSync(f.scenePath, { bigint: true }).ino));
  const marker = committed ? f.markerPath : path.join(path.dirname(f.markerPath), proof.markerStage.name);
  assert.equal(proof.markerStage.identity.ino, String(fs.lstatSync(marker, { bigint: true }).ino));
  const rollback = path.join(path.dirname(f.scenePath), proof.rollbackStage.name);
  if (committed) assert.equal(fs.existsSync(rollback), false);
  else {
    assert.equal(fs.readFileSync(rollback, 'utf8'), original);
    assert.equal(proof.rollbackStage.identity.ino, String(fs.lstatSync(rollback, { bigint: true }).ino));
    assert.notEqual(proof.rollbackStage.identity.ino, proof.beforeSceneIdentity.ino);
    assert.notEqual(proof.rollbackStage.identity.ino, proof.sceneStage.identity.ino);
  }
  return wal;
}

async function afterPlainWalSync(f, effect) {
  const fsp = require('node:fs/promises'), open = fsp.open;
  const syncedSceneStages = new Map();
  let observed = false;
  fsp.open = async function(file, flags, ...args) {
    const handle = await open(file, flags, ...args);
    if (flags === 'r' && file === path.dirname(f.scenePath) && !fs.existsSync(f.journalPath)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const stages = fs.readdirSync(file)
          .filter(name => name.startsWith(path.basename(f.scenePath) + '.p2-') && name.endsWith('.tmp'))
          .map(name => [name, fs.lstatSync(path.join(file, name), { bigint: true }).ino]);
        await sync();
        for (const [name, inode] of stages) syncedSceneStages.set(name, String(inode));
      };
    }
    if (!observed && flags === 'r' && file === path.dirname(f.journalPath) && fs.existsSync(f.journalPath)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        if (observed) return;
        observed = true;
        const wal = JSON.parse(fs.readFileSync(f.journalPath, 'utf8'));
        assert.equal(wal.schemaVersion, plainReplaceWal);
        assert.equal(fs.readFileSync(f.scenePath, 'utf8'), original);
        const stage = path.join(path.dirname(f.scenePath), wal.plainSingleReplace.sceneStage.name);
        assert.equal(fs.readFileSync(stage, 'utf8'), replacement);
        assert.equal(wal.plainSingleReplace.sceneStage.identity.ino, String(fs.lstatSync(stage, { bigint: true }).ino));
        const rollback = path.join(path.dirname(f.scenePath), wal.plainSingleReplace.rollbackStage.name);
        assert.equal(syncedSceneStages.get(wal.plainSingleReplace.rollbackStage.name), wal.plainSingleReplace.rollbackStage.identity.ino);
        assert.equal(fs.readFileSync(rollback, 'utf8'), original);
        assert.equal(wal.plainSingleReplace.rollbackStage.identity.ino, String(fs.lstatSync(rollback, { bigint: true }).ino));
        await effect(wal);
      };
    }
    return handle;
  };
  try {
    const reply = await f.host.invoke('ui:command-bridge', replaceId, f.payload);
    assert.equal(observed, true, JSON.stringify(reply));
    return reply;
  } finally { fsp.open = open; }
}

function durablePlainRole(file) {
  const { dev, ino, birthtimeNs, mode, nlink, size, mtimeNs, ctimeNs } = fs.lstatSync(file, { bigint: true });
  return { stamp: [dev, ino, birthtimeNs], attributes: [mode, nlink, size, mtimeNs, ctimeNs], bytes: fs.readFileSync(file) };
}

function durablePlainRoles(f) {
  return [f.scenePath, f.markerPath, f.manifestPath, f.journalPath].map(durablePlainRole);
}

for (const foreign of [false, true]) {
  const name = foreign ? 'preserves a byte-equal foreign A' : 'resumes its own synced A without writing it again';
  test('ordinary Library Open ' + name + ' after interruption before plain Replace rollback WAL retirement', async t => {
    const f = await fixture(t);
    const prior = await readVerifiedProjectTransaction({ scenePath: f.scenePath, manifestPath: f.manifestPath });
    const wal = await interruptPlainReplace(f, { committed: false });
    const forward = durablePlainRoles(f);
    const pendingMarker = path.join(path.dirname(f.markerPath), wal.plainSingleReplace.markerStage.name);
    const originalStage = durablePlainRole(pendingMarker);
    const open = { root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId,
      scenePath: f.scenePath, manifestPath: f.manifestPath, expected: original };
    const interrupted = coldRegisteredProject({ ...open, recoveryProbe: 'interrupt-retirement', refuseLibrary: 'EIO' });
    assert.equal(interrupted.pendingAtLibraryOpen, true);
    assert.deepEqual(interrupted.recovery, { sceneRenames: 1, journalRetirements: 0, restoredDirectorySynced: true,
      retirementInterrupted: true, saveAcks: 0 });
    const restored = durablePlainRoles(f);
    assert.equal(restored[0].bytes.toString(), original);
    assert.notDeepEqual(restored[0].stamp, forward[0].stamp);
    assert.equal(restored[0].stamp[1].toString(), wal.plainSingleReplace.rollbackStage.identity.ino);
    assert.deepEqual(restored.slice(1), forward.slice(1));
    assert.deepEqual(durablePlainRole(pendingMarker), originalStage);
    t.diagnostic('Restored original scene after directory sync with the prior marker and WAL still held');

    if (foreign) {
      const saved = fs.lstatSync(f.scenePath);
      const intruder = f.scenePath + '.foreign';
      const held = fs.openSync(f.scenePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        fs.writeFileSync(intruder, restored[0].bytes, { flag: 'wx', mode: saved.mode & 0o777 });
        fs.utimesSync(intruder, saved.atime, saved.mtime);
        fs.renameSync(intruder, f.scenePath);
        const before = durablePlainRoles(f);
        assert.deepEqual(before[0].bytes, restored[0].bytes);
        assert.notDeepEqual(before[0].stamp, restored[0].stamp);
        const refused = coldRegisteredProject({ ...open, recoveryProbe: 'observe', refuseLibrary: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED' });
        assert.equal(refused.pendingAtLibraryOpen, true);
        assert.deepEqual(refused.recovery, { sceneRenames: 0, journalRetirements: 0, restoredDirectorySynced: false,
          retirementInterrupted: false, saveAcks: 0 });
        assert.deepEqual(durablePlainRoles(f), before);
        assert.deepEqual(durablePlainRole(pendingMarker), originalStage);
      } finally { fs.closeSync(held); }
      return;
    }

    const opened = coldRegisteredProject({ ...open, recoveryProbe: 'observe' });
    assert.equal(opened.pendingAtLibraryOpen, true);
    assert.equal(opened.originalTransaction, prior.transactionId);
    assert.deepEqual(opened.recovery, { sceneRenames: 0, journalRetirements: 1, restoredDirectorySynced: false,
      retirementInterrupted: false, saveAcks: 0 });
    assert.equal(fs.existsSync(f.journalPath), false);
    assert.equal(fs.existsSync(pendingMarker), false);
    assert.deepEqual([f.scenePath, f.markerPath, f.manifestPath].map(durablePlainRole), restored.slice(0, 3));
    assert.equal(fs.readdirSync(path.dirname(f.scenePath)).some(leaf => leaf.endsWith('.tmp')
      && leaf.startsWith(path.basename(f.scenePath) + '.')), false);
  });
}

for (const committed of [false, true]) {
  test('a fresh Main process preserves the correct plain Replace at the ' + (committed ? 'committed' : 'uncommitted') + ' WAL cut', async t => {
    const f = await fixture(t);
    const { projectId } = f.payload;
    const before = await readVerifiedProjectTransaction({ scenePath: f.scenePath, manifestPath: f.manifestPath });
    const wal = await interruptPlainReplace(f, { committed });
    const expected = committed ? replacement : original;
    const opened = coldRegisteredProject({ root: f.host.root, projectId, documentId: f.documentId, scenePath: f.scenePath,
      manifestPath: f.manifestPath, expected });
    assert.equal(opened.originalTransaction, committed ? wal.transactionId : before.transactionId);
    assert.equal(fs.readFileSync(f.scenePath, 'utf8'), expected);
    assert.equal(fs.existsSync(f.journalPath), false);
    t.diagnostic('WP201 WAL present at ordinary Library Open: ' + String(opened.pendingAtLibraryOpen));
  });
}

for (const committed of [false, true]) {
  test('cold plain Replace recovery refuses a byte-equal foreign scene at the ' + (committed ? 'committed' : 'uncommitted') + ' WAL cut', async t => {
    const f = await fixture(t);
    const wal = await interruptPlainReplace(f, { committed });
    const displaced = fs.lstatSync(f.scenePath);
    const foreign = f.scenePath + '.foreign';
    fs.writeFileSync(foreign, fs.readFileSync(f.scenePath), { flag: 'wx', mode: displaced.mode & 0o777 });
    fs.utimesSync(foreign, displaced.atime, displaced.mtime);
    fs.renameSync(foreign, f.scenePath);
    const before = durablePlainRoles(f);
    assert.equal(before[0].bytes.toString(), replacement);
    assert.notEqual(before[0].stamp[1].toString(), wal.plainSingleReplace.sceneStage.identity.ino);
    const refused = coldRegisteredProject({
      root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId, scenePath: f.scenePath,
      manifestPath: f.manifestPath, refuseLibrary: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED',
    });
    assert.equal(refused.pendingAtLibraryOpen, true);
    assert.deepEqual(durablePlainRoles(f), before);
  });
}

test('cold plain Replace recovery refuses a byte-equal foreign rollback stage before any scene write', async t => {
  const f = await fixture(t);
  const wal = await interruptPlainReplace(f, { committed: false });
  const stage = path.join(path.dirname(f.scenePath), wal.plainSingleReplace.rollbackStage.name);
  const originalRole = durablePlainRole(stage);
  const temporary = stage + '.foreign';
  fs.writeFileSync(temporary, originalRole.bytes, { flag: 'wx' });
  fs.renameSync(temporary, stage);
  const changedStage = durablePlainRole(stage);
  const before = durablePlainRoles(f);
  assert.deepEqual(changedStage.bytes, originalRole.bytes);
  assert.notDeepEqual(changedStage.stamp, originalRole.stamp);
  const refused = coldRegisteredProject({ root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId,
    scenePath: f.scenePath, manifestPath: f.manifestPath, recoveryProbe: 'observe',
    refuseLibrary: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED' });
  assert.equal(refused.pendingAtLibraryOpen, true);
  assert.deepEqual(refused.recovery, { sceneRenames: 0, journalRetirements: 0, restoredDirectorySynced: false,
    retirementInterrupted: false, saveAcks: 0 });
  assert.deepEqual(durablePlainRoles(f), before);
  assert.deepEqual(durablePlainRole(stage), changedStage);
});

for (const role of ['marker', 'WAL']) {
  test('cold plain Replace recovery retains a byte-equal foreign ' + role + ' after the marker cut', async t => {
    const f = await fixture(t);
    await interruptPlainReplace(f, { committed: true });
    const target = role === 'marker' ? f.markerPath : f.journalPath;
    const originalRole = fs.lstatSync(target, { bigint: true });
    const foreign = target + '.foreign';
    fs.writeFileSync(foreign, fs.readFileSync(target), { flag: 'wx' });
    fs.renameSync(foreign, target);
    assert.notEqual(fs.lstatSync(target, { bigint: true }).ino, originalRole.ino);
    const before = durablePlainRoles(f);
    const refused = coldRegisteredProject({
      root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId, scenePath: f.scenePath,
      manifestPath: f.manifestPath, refuseLibrary: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED',
    });
    assert.equal(refused.pendingAtLibraryOpen, true);
    assert.deepEqual(durablePlainRoles(f), before);
  });
}

for (const [stageRole, title, expected] of [
  ['sceneStage', 'stage', replacement],
  ['rollbackStage', 'rollback stage', original],
]) test('plain Replace preserves a byte-equal foreign ' + title + ' and leaves the original scene before publication', async t => {
  const f = await fixture(t);
  let stagedPath, foreignInode;
  const reply = await afterPlainWalSync(f, wal => {
    const stage = wal.plainSingleReplace[stageRole];
    stagedPath = path.join(path.dirname(f.scenePath), stage.name);
    const foreign = stagedPath + '.foreign';
    fs.writeFileSync(foreign, fs.readFileSync(stagedPath), { flag: 'wx' });
    foreignInode = fs.lstatSync(foreign, { bigint: true }).ino;
    fs.renameSync(foreign, stagedPath);
    assert.notEqual(String(foreignInode), stage.identity.ino);
  });
  assertRefused(reply.value, 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED');
  assert.equal(fs.readFileSync(f.scenePath, 'utf8'), original);
  assert.equal(fs.readFileSync(stagedPath, 'utf8'), expected);
  assert.equal(fs.lstatSync(stagedPath, { bigint: true }).ino, foreignInode);
  assertNoPublication(f.sends);
  const before = durablePlainRoles(f);
  const refused = coldRegisteredProject({
    root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId, scenePath: f.scenePath,
    manifestPath: f.manifestPath, refuseLibrary: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED',
  });
  assert.equal(refused.pendingAtLibraryOpen, true);
  assert.equal(fs.lstatSync(stagedPath, { bigint: true }).ino, foreignInode);
  assert.deepEqual(durablePlainRoles(f), before);
});

test('plain Library recovery reports an uncertain result if the retired WAL parent cannot be synced', async t => {
  const f = await fixture(t);
  const command = (name, payload) => f.host.invoke('ui:command-bridge', 'cmd.project.' + name, payload);
  const other = await command('lifecycle.create', { projectName: 'Synthetic active book at recovery sync cut' });
  assert.equal(other.value?.created, true, JSON.stringify(other));
  assert.equal((await command('lifecycle.open', { projectId: f.payload.projectId })).value?.ok, true);
  f.sends.length = 0;
  await interruptPlainReplace(f, { committed: true });
  assert.equal((await command('lifecycle.open', { projectId: other.value.projectId })).value?.opened, true);
  const before = durablePlainRoles(f).slice(0, 3);
  const priorEditor = { ...f.host.editor };
  f.sends.length = 0;
  const fsp = require('node:fs/promises'), { unlink, open } = fsp;
  let removed = false, fault = false;
  fsp.unlink = async file => {
    await unlink(file);
    if (file === f.journalPath) removed = true;
  };
  fsp.open = async (target, flags, ...args) => {
    const handle = await open(target, flags, ...args);
    if (removed && flags === 'r' && target === path.dirname(f.journalPath)) {
      handle.sync = async () => { fault = true; throw Object.assign(Error('Synthetic cold WAL sync failure'), { code: 'EIO' }); };
    }
    return handle;
  };
  let reply;
  try { reply = await command('lifecycle.open', { projectId: f.payload.projectId }); }
  finally { fsp.unlink = unlink; fsp.open = open; }
  assert.equal(removed && fault, true, JSON.stringify(reply));
  assert.equal(reply.value?.code, 'E_PROJECT_TRANSACTION_RECOVERY_UNCERTAIN', JSON.stringify(reply));
  assert.deepEqual(f.host.editor, priorEditor);
  assertNoPublication(f.sends);
  assert.equal(fs.existsSync(f.journalPath), false);
  assert.deepEqual([f.scenePath, f.markerPath, f.manifestPath].map(file => fs.readFileSync(file)), before.map(role => role.bytes));
});

test('ordinary WP201 recovery cannot consume the scoped Replace WAL and unknown versions remain pending', async t => {
  const f = await fixture(t);
  await interruptPlainReplace(f, { committed: false });
  const before = durablePlainRoles(f);
  await assert.rejects(recoverProjectTransaction({
    scenePath: f.scenePath, manifestPath: f.manifestPath, publishManifest: () => assert.fail('manifest publication'),
  }), { code: 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED' });
  assert.deepEqual(durablePlainRoles(f), before);
  const wal = JSON.parse(before[3].bytes);
  wal.schemaVersion = 'yalken.project-transaction.plain-single-replace-journal.unknown';
  fs.writeFileSync(f.journalPath, JSON.stringify(wal));
  const unknown = durablePlainRoles(f);
  await assert.rejects(readPendingProjectTransactionBinding({ manifestPath: f.manifestPath, includeDigest: true }),
    { code: 'E_PROJECT_TRANSACTION_JOURNAL_SCHEMA' });
  const refused = coldRegisteredProject({
    root: f.host.root, projectId: f.payload.projectId, documentId: f.documentId, scenePath: f.scenePath,
    manifestPath: f.manifestPath, refuseLibrary: 'E_PROJECT_TRANSACTION_JOURNAL_SCHEMA',
  });
  assert.equal(refused.pendingAtLibraryOpen, true);
  assert.deepEqual(durablePlainRoles(f), unknown);
});

for (const foreign of [false, true]) {
  test('Library Open from another book ' + (foreign ? 'refuses a foreign marker and leaves the WAL' : 'recovers the registered plain WAL'), async t => {
    const f = await fixture(t);
    const command = (name, payload) => f.host.invoke('ui:command-bridge', 'cmd.project.' + name, payload);
    const other = await command('lifecycle.create', { projectName: 'Synthetic other active book' });
    assert.equal(other.value?.created, true, JSON.stringify(other));
    assert.equal((await command('lifecycle.open', { projectId: f.payload.projectId })).value?.ok, true);
    f.sends.length = 0;
    await interruptPlainReplace(f, { committed: false });
    const otherOpen = await command('lifecycle.open', { projectId: other.value.projectId });
    assert.equal(otherOpen.value?.ok, true, JSON.stringify(otherOpen));
    assert.equal(f.host.editor.projectId, other.value.projectId);
    const journal = fs.readFileSync(f.journalPath);
    let foreignInode;
    if (foreign) {
      const bad = JSON.parse(fs.readFileSync(f.markerPath, 'utf8'));
      bad.scenePath = path.join(path.dirname(f.manifestPath), 'roman', 'foreign.txt');
      const staged = f.markerPath + '.foreign';
      fs.writeFileSync(staged, JSON.stringify(bad) + '\n', { flag: 'wx' });
      foreignInode = fs.lstatSync(staged).ino;
      fs.renameSync(staged, f.markerPath);
    }
    const beforeMarker = fs.readFileSync(f.markerPath);
    f.sends.length = 0;
    const opened = await command('lifecycle.open', { projectId: f.payload.projectId });
    if (foreign) {
      assert.equal(opened.value?.code, 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED', JSON.stringify(opened));
      assert.equal(f.host.editor.projectId, other.value.projectId);
      assert.equal(fs.readFileSync(f.scenePath, 'utf8'), replacement);
      assert.equal(fs.lstatSync(f.markerPath).ino, foreignInode);
      assert.deepEqual(fs.readFileSync(f.markerPath), beforeMarker);
      assert.deepEqual(fs.readFileSync(f.journalPath), journal);
      assertNoPublication(f.sends);
      return;
    }
    assert.equal(opened.value?.ok, true, JSON.stringify(opened));
    assert.equal(f.host.editor.projectId, f.payload.projectId);
    assert.equal(f.host.editor.documentId, f.documentId);
    assert.equal(f.host.editor.content, original);
    assert.equal(fs.existsSync(f.journalPath), false);
    const verified = await readVerifiedProjectTransaction({ scenePath: f.scenePath, manifestPath: f.manifestPath });
    assert.equal(verified.sceneDigest, digest(original));
  });
}

test('a corrupt marked scene refuses Single Replace before staging any recovery data', async t => {
  const f = await fixture(t);
  const corrupt = '{"revision":1}\n';
  fs.writeFileSync(f.markerPath, corrupt);
  const directory = path.dirname(f.scenePath);
  const before = fs.readdirSync(directory).sort();
  const result = await f.host.invoke('ui:command-bridge', replaceId, f.payload);
  assertRefused(result.value, 'REPLACE_SINGLE_SAFE_MARKER_INVALID');
  assert.equal(result.value.code, 'E_PROJECT_COMMIT_CORRUPT');
  assert.equal(fs.readFileSync(f.markerPath, 'utf8'), corrupt);
  assert.equal(fs.readFileSync(f.scenePath, 'utf8'), original);
  assert.equal(fs.existsSync(f.journalPath), false);
  assert.deepEqual(fs.readdirSync(directory).sort(), before);
  assertNoPublication(f.sends);
});

for (const role of ['scene', 'marker', 'journal']) {
  test('registered plain Replace leaves a late foreign ' + role + ' untouched before the WAL', async t => {
    const f = await fixture(t);
    const target = { scene: f.scenePath, marker: f.markerPath, journal: f.journalPath }[role];
    const bytes = role === 'journal' ? Buffer.from('Independent pending write') : fs.readFileSync(target);
    const marker = fs.readFileSync(f.markerPath), scene = fs.readFileSync(f.scenePath);
    const fsp = require('node:fs/promises'), open = fsp.open;
    let foreignInode;
    fsp.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (flags === 'wx' && typeof file === 'string' && file.startsWith(f.journalPath + '.p2-')) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          const next = target + '.synthetic-foreign';
          fs.writeFileSync(next, bytes, { flag: 'wx' });
          foreignInode = fs.lstatSync(next).ino;
          fs.renameSync(next, target);
        };
      }
      return handle;
    };
    let result;
    try { result = await f.host.invoke('ui:command-bridge', replaceId, f.payload); }
    finally { fsp.open = open; }
    assert.ok(foreignInode, JSON.stringify(result));
    assertRefused(result.value, {
      scene: 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH', marker: 'REPLACE_SINGLE_SAFE_MARKER_INVALID',
      journal: 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING',
    }[role]);
    assert.equal(fs.lstatSync(target).ino, foreignInode);
    assert.deepEqual(fs.readFileSync(target), bytes);
    assert.deepEqual(fs.readFileSync(f.scenePath), scene);
    assert.deepEqual(fs.readFileSync(f.markerPath), marker);
    assert.equal(fs.existsSync(f.journalPath), role === 'journal');
    assertNoPublication(f.sends);
  });
}

for (const role of ['marker', 'journal']) {
  test('plain Replace retains a late byte-equal foreign ' + role + ' after WAL publication', async t => {
    const f = await fixture(t);
    const target = role === 'marker' ? f.markerPath : f.journalPath;
    let foreignInode, bytes;
    const result = await afterPlainWalSync(f, async () => {
      const foreign = target + '.synthetic-foreign';
      bytes = fs.readFileSync(target);
      fs.writeFileSync(foreign, bytes, { flag: 'wx' });
      foreignInode = fs.lstatSync(foreign).ino;
      fs.renameSync(foreign, target);
    });
    assert.ok(foreignInode, JSON.stringify(result));
    assertRefused(result.value, 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED');
    assert.equal(fs.lstatSync(target).ino, foreignInode);
    assert.deepEqual(fs.readFileSync(target), bytes);
    assert.equal(fs.existsSync(f.journalPath), true);
    assert.equal(fs.readFileSync(f.scenePath, 'utf8'), original);
    assertNoPublication(f.sends);
  });
}

test('plain Replace preserves a newer draft and retains its WAL if ownership changes after staging', async t => {
  const f = await fixture(t);
  const marker = fs.readFileSync(f.markerPath);
  const result = await afterPlainWalSync(f, () => edit(f.host, newer, 2));
  assertRefused(result.value, 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED');
  assert.equal(f.host.editor.content, newer);
  assert.equal(f.host.editor.generation, 2);
  assert.equal(fs.readFileSync(f.scenePath, 'utf8'), original);
  assert.deepEqual(fs.readFileSync(f.markerPath), marker);
  assert.equal(fs.existsSync(f.journalPath), true);
  assertNoPublication(f.sends);
});

test('plain Replace remains uncertain if its WAL is unlinked and the parent sync fails', async t => {
  const f = await fixture(t);
  const fsp = require('node:fs/promises'), { open, unlink } = fsp;
  let removed = false, fault = false;
  fsp.unlink = async file => {
    await unlink(file);
    if (file === f.journalPath) removed = true;
  };
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (removed && flags === 'r' && file === path.dirname(f.journalPath)) {
      handle.sync = async () => {
        fault = true;
        throw Object.assign(Error('Synthetic plain scene parent sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  };
  let result;
  try { result = await f.host.invoke('ui:command-bridge', replaceId, f.payload); }
  finally { fsp.open = open; fsp.unlink = unlink; }
  assert.equal(removed && fault, true);
  assertRefused(result.value, 'REPLACE_SINGLE_SAFE_RESULT_UNCERTAIN');
  assert.equal(fs.existsSync(f.journalPath), false);
  const current = await readVerifiedProjectTransaction({ scenePath: f.scenePath, manifestPath: f.manifestPath });
  assert.equal(current.sceneDigest, digest(replacement));
  assertNoPublication(f.sends);
});

test('an already stale search hash refuses replacement without disk or editor changes', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  fs.writeFileSync(scenePath, newer);
  const bridge = await host.invoke('ui:command-bridge', replaceId, payload);
  assertRefused(bridge.value, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), newer);
  assertNoPublication(sends);
});

test('a newer scene before the disk queue refuses replacement before recovery staging', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  let wrote = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      fs.writeFileSync(scenePath, newer);
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(...args) {
          wrote = true;
          return markdown.writeMarkdownWithTransactionRecovery(...args);
        },
      };
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(wrote, false);
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, newer);
  assertNoPublication(sends);
});

test('an existing unresolved or corrupt recovery intent is preserved without starting a replacement write', async t => {
  const { host, scenePath, payload, query, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const intentPath = markdown.buildTransactionIntentPath(scenePath);
  const unresolved = JSON.stringify({
    schemaVersion: 'markdown-transaction-intent.v1', transactionId: 'existing-transaction',
    targetPath: scenePath, state: 'SNAPSHOT_CREATED', nextTextHash: digest(newer),
  });
  for (const intentBytes of [unresolved, '{incomplete-intent']) {
    fs.writeFileSync(intentPath, intentBytes);
    assert.equal((await query('alpha')).results[0]?.id, payload.searchResultId);
    let written = 0;
    const result = await host.main.handleReplaceSingleSafeCommand(payload, {
      async loadMarkdownIoModule() {
        return {
          ...markdown,
          writeMarkdownWithTransactionRecovery(...args) {
            written += 1;
            return markdown.writeMarkdownWithTransactionRecovery(...args);
          },
        };
      },
    });
    assertRefused(result, 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING');
    assert.equal(written, 0);
    assert.equal(fs.readFileSync(intentPath, 'utf8'), intentBytes);
    assert.equal(fs.readFileSync(scenePath, 'utf8'), original);
    assertNoPublication(sends);
  }
});

test('a scene changed after staging aborts before rename and remains readable with its snapshot', async t => {
  const { host, scenePath, payload, sends } = await fixture(t, { unmarked: true });
  const markdown = await import('../../src/io/markdown/index.mjs');
  let staged;
  let renamed = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          assert.equal(target, scenePath);
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            async afterTempWrite() {
              staged = await markdown.readTransactionIntent(scenePath);
              assert.equal(staged?.state, 'SNAPSHOT_CREATED');
              fs.writeFileSync(scenePath, newer);
            },
            afterRename() { renamed = true; },
          });
        },
      };
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(renamed, false);
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal(coldReadScene(scenePath), newer);
  assert.equal(fs.readFileSync(staged.snapshotPath, 'utf8'), original);
  assertNoPublication(sends);
});

for (const [label, currentScene, reason] of [
  ['a revised scene', newer, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH'],
  ['an unchanged scene', original, 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING'],
]) {
  test(`late replacement preserves a different transaction intent with ${label}`, async t => {
    const { host, scenePath, payload, sends } = await fixture(t, { unmarked: true });
    const markdown = await import('../../src/io/markdown/index.mjs');
    let otherIntent;
    const result = await host.main.handleReplaceSingleSafeCommand(payload, {
      async loadMarkdownIoModule() {
        return {
          ...markdown,
          writeMarkdownWithTransactionRecovery(target, content, options) {
            return markdown.writeMarkdownWithTransactionRecovery(target, content, {
              ...options,
              async afterTempWrite() {
                const staged = await markdown.readTransactionIntent(scenePath);
                otherIntent = { ...staged, transactionId: `${staged.transactionId}-other` };
                fs.writeFileSync(staged.intentPath, JSON.stringify(otherIntent));
                if (currentScene !== original) fs.writeFileSync(scenePath, currentScene);
              },
            });
          },
        };
      },
    });
    assertRefused(result, reason);
    assert.deepEqual(await markdown.readTransactionIntent(scenePath), otherIntent);
    assert.equal(fs.readFileSync(scenePath, 'utf8'), currentScene);
    assertNoPublication(sends);
  });
}

test('a scene edited during the transaction ownership read is not replaced', async t => {
  const { host, scenePath, payload, sends } = await fixture(t, { unmarked: true });
  const markdown = await import('../../src/io/markdown/index.mjs');
  let changed = false;
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        async readTransactionIntent(target) {
          const intent = await markdown.readTransactionIntent(target);
          if (!changed && intent?.state === 'SNAPSHOT_CREATED') {
            fs.writeFileSync(scenePath, newer);
            changed = true;
          }
          return intent;
        },
      };
    },
  });
  assert.equal(changed, true);
  assertRefused(result, 'REPLACE_SINGLE_SAFE_STALE_SOURCE_HASH');
  assert.equal(await markdown.readTransactionIntent(scenePath), null);
  assert.equal(coldReadScene(scenePath), newer);
  assertNoPublication(sends);
});

test('a dirty draft before the queue blocks replacement without a write or a clean acknowledgement', async t => {
  const { host, scenePath, payload, sends } = await fixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      await edit(host, newer, 2);
      return markdown;
    },
  });
  assertRefused(result, 'REPLACE_SINGLE_SAFE_DIRTY_EDITOR_BLOCKED');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), original);
  assert.equal(host.editor.content, newer);
  assert.equal(host.editor.generation, 2);
  assertNoPublication(sends);
});

test('a committed replacement preserves a draft edited before post-commit publication', async t => {
  const { host, scenePath, payload, sends } = await fixture(t, { unmarked: true });
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            async afterRename() { await edit(host, newer, 2); },
          });
        },
      };
    },
  });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal((await markdown.readMarkdownWithTransactionRecovery(scenePath)).text, replacement);
  assert.equal(host.editor.content, newer);
  assert.equal(host.editor.generation, 2);
  assertNoPublication(sends);
});

test('a later durable edit is not replaced in the editor by an older successful receipt', async t => {
  const { host, scenePath, payload, sends } = await fixture(t, { unmarked: true });
  const markdown = await import('../../src/io/markdown/index.mjs');
  const result = await host.main.handleReplaceSingleSafeCommand(payload, {
    async loadMarkdownIoModule() {
      return {
        ...markdown,
        writeMarkdownWithTransactionRecovery(target, content, options) {
          return markdown.writeMarkdownWithTransactionRecovery(target, content, {
            ...options,
            afterRename() { fs.writeFileSync(scenePath, newer); },
          });
        },
      };
    },
  });
  assert.equal(result.applied, true, JSON.stringify(result));
  assert.equal(result.receipt.contentHashAfter, digest(replacement));
  assert.equal(coldReadScene(scenePath), newer);
  assertNoPublication(sends);
});

const annotatedText = 'alpha followed by a long stable introductory phrase.\nCafe\u0301 🧭 author anchor and stable ending.';
const annotatedReplacement = annotatedText.replace('alpha', 'elephant');

function replaceRenderer(result, projectId, documentId, invoke, feedback = []) {
  class Element extends EventTarget {
    constructor(tag) {
      super();
      this.tag = tag;
      this.children = [];
      this.attributes = {};
      this.style = {};
    }
    append(...children) {
      for (const child of children) child.parent = this;
      this.children.push(...children);
    }
    get isConnected() { return this.tag === 'body' || Boolean(this.parent?.isConnected); }
    getClientRects() { return this.isConnected ? [{}] : []; }
    setAttribute(name, value) { this.attributes[name] = value; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    remove() {
      this.parent.children = this.parent.children.filter(child => child !== this);
      this.parent = null;
    }
    focus() { document.activeElement = this; }
    select() { this.selected = this.value; }
  }
  const body = new Element('body');
  const trigger = new Element('button');
  const searchInput = new Element('input');
  body.append(trigger, searchInput);
  searchInput.value = result.preview.matchText;
  const document = {
    body, activeElement: trigger,
    createElement: tag => new Element(tag),
    querySelector: () => body.children.find(child => child.tag === 'dialog' && child.open),
  };
  const calls = [];
  const refreshes = [];
  let schedulePublicationRefresh = true;
  const editorSource = fs.readFileSync(require.resolve('../../src/renderer/editor.js'), 'utf8');
  const start = editorSource.indexOf('async function replaceProjectSearchResult(');
  const end = editorSource.indexOf('function getReplaceableProjectSearchResults(', start);
  const saveStatusStart = editorSource.indexOf('function isOrdinarySaveViewCurrent(');
  const saveStatusEnd = editorSource.indexOf('function rememberOrdinarySaveAttempt(', saveStatusStart);
  assert.ok(start >= 0 && end > start && saveStatusStart >= 0 && saveStatusEnd > saveStatusStart);
  const context = vm.createContext({
    document, currentLeftTab: 'search', projectSearchWorkspace: { hidden: false },
    crypto: webcrypto, TextEncoder,
    currentProjectId: projectId, currentDocumentId: documentId, currentDocumentKind: 'scene',
    statusElement: { textContent: '', style: { visibility: '' } },
    currentTreeContentPublicationId: 'original-publication', atlasPublicationEpoch: 0, localEditGeneration: 1,
    incomingSelectionRange: null,
    leftSearchInput: searchInput, projectSearchRefreshTimer: null,
    projectSearchState: { projectId, sequence: 1, state: 'ready', stale: false, results: [result] },
    getProjectSearchResultById: id => context.projectSearchState.results.find(item => item.id === id),
    clearProjectSearchSaveFailureStatus() {},
    invalidateAtlasPublications() { context.atlasPublicationEpoch += 1; },
    renderProjectSearchResults() {},
    showEditorPanelFor() { context.projectSearchWorkspace.hidden = true; },
    renderTree() {
      if (schedulePublicationRefresh) {
        context.projectSearchRefreshTimer = () => {
          context.projectSearchRefreshTimer = null;
          return context.refreshProjectSearchResults(searchInput.value);
        };
      }
    },
    EXTRA_COMMAND_IDS: { EDIT_REPLACE_SINGLE_SAFE: replaceId },
    async invokePreloadUiCommandBridge(id, payload) {
      const request = structuredClone(payload);
      calls.push({ id, request });
      return invoke(id, request);
    },
    updateStatusText: status => feedback.push(status),
    async refreshProjectSearchResults(term) { refreshes.push(term); },
  });
  vm.runInContext(editorSource.slice(saveStatusStart, saveStatusEnd), context);
  vm.runInContext(editorSource.slice(start, end), context);
  const publicationStart = editorSource.indexOf('    const replaceSearch = projectSearchReplacePending?.observePublication ?', editorSource.indexOf('window.electronAPI.onEditorSetText('));
  const publicationEnd = editorSource.indexOf('    renderProjectSearchResults();', publicationStart);
  const renderStart = editorSource.indexOf("    const resolvedTitle = title || '';", publicationEnd);
  const renderEnd = editorSource.indexOf("    updateSaveStateText('loaded');", renderStart);
  assert.ok(publicationStart >= 0 && publicationEnd > publicationStart && renderStart > publicationEnd && renderEnd > renderStart);
  const publish = (content, scheduleRefresh = true) => {
    schedulePublicationRefresh = scheduleRefresh;
    context.nextProjectId = projectId;
    context.nextDocumentId = documentId;
    context.content = content;
    context.title = 'Current scene';
    context.shouldRevealActiveDocument = false;
    vm.runInContext(`{${editorSource.slice(publicationStart, publicationEnd)}${editorSource.slice(renderStart, renderEnd)}}`, context);
  };
  const open = () => {
    const done = context.replaceProjectSearchResult(result.id, trigger);
    const dialog = document.querySelector();
    assert.ok(dialog?.open);
    const [title, form] = dialog.children;
    const [label, input, actions] = form.children;
    assert.equal(dialog.attributes['aria-labelledby'], title.id);
    assert.equal(label.htmlFor, input.id);
    assert.equal(document.activeElement, input);
    assert.equal(input.selected, result.preview.matchText);
    function activate(text) {
      const button = actions.children.find(child => child.textContent === text);
      assert.ok(button);
      button.dispatchEvent(new Event('click'));
    }
    function enter({ isComposing = false, keyCode = 13 } = {}) {
      const event = new Event('keydown', { cancelable: true, bubbles: true });
      Object.assign(event, { key: 'Enter', isComposing, keyCode });
      Object.defineProperty(event, 'target', { value: input });
      dialog.dispatchEvent(event);
      return event;
    }
    return { done, dialog, input, activate, enter };
  };
  return { calls, refreshes, context, document, trigger, searchInput, open, publish };
}

// The registered Main harness owns Electron's shell. Reusing its existing
// synthetic directories allows a fresh process to exercise ordinary Library Open.
async function openReadyMain(t, { root, completeStartup = false } = {}) {
  const Module = require('node:module');
  const hostPath = path.resolve('test/support/atlas-reader-main.cjs');
  let hostSource = fs.readFileSync(hostPath, 'utf8');
  const pendingLoad = 'h.url = url.href; return new Promise(() => {});';
  assert.equal(hostSource.split(pendingLoad).length, 2);
  hostSource = hostSource.replace(pendingLoad, 'h.url = url.href; return Promise.resolve();');
  if (root) {
    const installRoot = "const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));";
    assert.equal(hostSource.split(installRoot).length, 2);
    assert.equal(hostSource.split('fs.mkdirSync(userData);').length, 2);
    assert.equal(fs.realpathSync(root), root);
    hostSource = hostSource.replace(installRoot, 'const root = arguments[1].root;')
      .replace('fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });');
  }
  const readyHost = new Module(hostPath, module);
  readyHost.filename = hostPath;
  readyHost.paths = Module._nodeModulePaths(path.dirname(hostPath));
  readyHost._compile(hostSource, hostPath);
  return readyHost.exports(t, { root, completeStartup });
}

async function annotatedFixture(t) {
  const host = await openReadyMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const command = (name, payload = {}) => host.invoke('ui:command-bridge', `cmd.project.${name}`, payload);
  const query = (name, payload) => host.invoke(queryChannel, name, payload);
  const created = await command('lifecycle.create', { projectName: 'Synthetic Footnote Replace' });
  assert.equal(created.value?.created, true, JSON.stringify(created));
  const { projectId, documentId: nodeId } = created.value;
  const binding = { projectId, nodeId };
  await edit(host, annotatedText, 1);
  assert.equal((await command('save')).ok, true);
  const notes = await query('query.projectNotes', { projectId });
  assert.equal(notes.manuscriptAuthoring.available, true, JSON.stringify(notes));
  const footnote = await command('notes.create', {
    projectId, subjectId: notes.manuscriptAuthoring.subjectId,
    expectedSceneSha256: notes.manuscriptAuthoring.expectedSceneSha256, expectedDocumentHash: notes.documentHash,
    manuscript: {
      kind: 'footnote', offsetUtf16: annotatedText.indexOf(' author anchor'),
      bodyJson: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Synthetic footnote 🧩' }] }] }),
    },
  });
  assert.equal(footnote.ok, true, JSON.stringify(footnote));
  const tree = await query('query.projectTree', { projectId, tab: 'roman' });
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
  const sibling = await command('tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Synthetic Unchanged Neighbor',
  });
  assert.equal(sibling.ok, true, JSON.stringify(sibling));
  const root = path.join(host.documents, 'craftsman', 'Synthetic Footnote Replace');
  const manifestPath = path.join(root, 'project.craftsman.json');
  const notesPath = path.join(root, 'notes.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const sceneId = manifest.treeIdentity.nodes[nodeId].bindingKey.slice('file:'.length);
  const scenePath = path.join(root, sceneId);
  const siblingPath = path.join(root, manifest.treeIdentity.nodes[sibling.value.nodeId].bindingKey.slice('file:'.length));
  const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');
  const markerPath = commitPathFor(scenePath), journalPath = journalPathFor(manifestPath);
  const noteId = footnote.value.note.id;
  const readNote = () => JSON.parse(fs.readFileSync(notesPath, 'utf8')).notes.find(note => note.id === noteId);
  const snapshot = () => Object.fromEntries(
    Object.entries({ scenePath, notesPath, markerPath, manifestPath, siblingPath, journalPath })
      .map(([key, file]) => [key, fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null]),
  );
  const sends = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') sends.push({ channel, message });
    return send(channel, message);
  };
  const feedback = [];
  const replace = async (term = 'alpha', replacementText = 'elephant', throughRenderer = false) => {
    const found = await query('query.projectSearch', { projectId, query: term });
    assert.equal(found.results.length, 1, JSON.stringify(found));
    const [result] = found.results;
    assert.equal(result.preview.matchText, term);
    if (!throughRenderer) {
      return (await command('edit.replaceSingleSafe', {
        projectId, searchResultId: result.id, source: result.source,
        range: { from: result.preview.from, to: result.preview.to },
        expectedText: term, replacementText,
      })).value;
    }
    let wire;
    const renderer = replaceRenderer(result, projectId, nodeId, async (id, payload) => {
      wire = await host.invoke('ui:command-bridge', id, payload);
      return wire;
    }, feedback);
    renderer.context.refreshProjectSearchResults = term => query('query.projectSearch', { projectId, query: term });
    const dialog = renderer.open();
    dialog.input.value = replacementText;
    dialog.activate('Заменить');
    await dialog.done;
    assert.equal(renderer.calls.length, 1);
    return wire.value;
  };
  return { host, binding, command, query, sceneId, scenePath, markerPath, notesPath, journalPath,
    siblingNodeId: sibling.value.nodeId, siblingPath, replace, readNote, snapshot, sends, feedback };
}

test('Single Replace leaves Escape and stale Search without IPC, and IME Enter does not submit', async () => {
  const result = {
    id: 'hit',
    source: { type: 'document', kind: 'scene', field: 'body', nodeId: 'scene', contentHash: digest('alpha') },
    preview: { from: 0, to: 5, matchText: 'alpha' },
  };
  const renderer = replaceRenderer(result, 'book', 'scene', async () => ({ ok: true, value: { ok: true } }));
  const cancel = renderer.open();
  cancel.input.value = '你好 🧭';
  cancel.input.dispatchEvent(new Event('compositionstart'));
  cancel.enter({ isComposing: true });
  cancel.input.dispatchEvent(new Event('compositionend'));
  cancel.enter({ keyCode: 229 });
  assert.equal(cancel.dialog.open, true);
  assert.equal(renderer.calls.length, 0);
  const escape = new Event('cancel', { cancelable: true });
  cancel.dialog.dispatchEvent(escape);
  await cancel.done;
  assert.equal(escape.defaultPrevented, true);
  assert.equal(renderer.document.activeElement, renderer.trigger);
  assert.equal(renderer.calls.length, 0);

  const stale = renderer.open();
  renderer.context.projectSearchRefreshTimer = 1;
  stale.activate('Заменить');
  await stale.done;
  assert.equal(renderer.document.activeElement, renderer.searchInput);
  assert.equal(renderer.calls.length, 0);

  renderer.context.projectSearchRefreshTimer = null;
  const updatedSource = renderer.open();
  const initialHash = result.source.contentHash;
  result.source.contentHash = digest('new alpha');
  updatedSource.activate('Заменить');
  await updatedSource.done;
  assert.equal(renderer.calls.length, 0);
  result.source.contentHash = initialHash;

  const empty = renderer.open();
  empty.input.value = '';
  assert.equal(empty.enter().defaultPrevented, true);
  await empty.done;
  assert.equal(renderer.calls.length, 1);
  assert.equal(renderer.calls[0].request.replacementText, '');
});

test('Single Replace replies leave a newer search with the same query untouched', async () => {
  const result = {
    id: 'hit',
    source: { type: 'document', kind: 'scene', field: 'body', nodeId: 'scene', contentHash: digest('alpha') },
    preview: { from: 0, to: 5, matchText: 'alpha' },
  };
  for (const reply of [
    { ok: false, reason: 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED' },
    { ok: true, value: { ok: true, applied: false, unchanged: true } },
  ]) {
    const feedback = [];
    let respond;
    const renderer = replaceRenderer(result, 'book', 'scene', () => new Promise(resolve => { respond = resolve; }), feedback);
    const dialog = renderer.open();
    dialog.activate('Заменить');
    await Promise.resolve();
    assert.equal(renderer.calls.length, 1);
    const newerSearch = {
      ...renderer.context.projectSearchState, sequence: 2, state: 'loading', results: [],
    };
    renderer.context.projectSearchState = newerSearch;
    respond(reply);
    await dialog.done;
    assert.equal(renderer.searchInput.value, 'alpha');
    assert.equal(renderer.context.projectSearchState, newerSearch);
    assert.deepEqual(feedback, []);
    assert.deepEqual(renderer.refreshes, []);
  }
});

test('an applied Single Replace can refresh its own same-scene publication', async () => {
  const result = {
    id: 'hit',
    source: { type: 'document', kind: 'scene', field: 'body', nodeId: 'scene', contentHash: digest('alpha') },
    preview: { from: 0, to: 5, matchText: 'alpha' },
  };
  for (const { published, schedule, superseded, accepted } of [
    { published: 'elephant', schedule: true, accepted: true },
    { published: 'elephant', schedule: false, accepted: true },
    { published: 'unrelated scene bytes', schedule: true, accepted: false },
    { published: 'elephant', schedule: true, superseded: 'sequence', accepted: false },
    { published: 'elephant', schedule: true, superseded: 'timer', accepted: false },
  ]) {
    const feedback = [];
    let respond;
    const renderer = replaceRenderer(result, 'book', 'scene', () => new Promise(resolve => { respond = resolve; }), feedback);
    const dialog = renderer.open();
    dialog.input.value = 'elephant';
    dialog.activate('Заменить');
    await Promise.resolve();
    assert.equal(renderer.calls.length, 1);
    renderer.publish(published, schedule);
    assert.equal(renderer.context.projectSearchState.sequence, 2);
    assert.equal(renderer.context.projectSearchState.state, 'loading');
    assert.equal(renderer.context.projectSearchWorkspace.hidden, true);
    const stockRefresh = renderer.context.projectSearchRefreshTimer;
    assert.equal(typeof stockRefresh, schedule ? 'function' : 'object');
    if (superseded === 'sequence') renderer.context.projectSearchState = { ...renderer.context.projectSearchState, sequence: 3 };
    if (superseded === 'timer') renderer.context.projectSearchRefreshTimer = () => {};
    respond({ ok: true, value: {
      ok: true, applied: true,
      receipt: {
        schemaVersion: 'replace-single-safe-receipt.v1', commandId: replaceId, projectId: 'book', nodeId: 'scene',
        searchResultId: 'hit', range: { from: 0, to: 5 },
        contentHashBefore: digest('alpha'), contentHashAfter: digest('elephant'),
      },
    } });
    await dialog.done;
    assert.deepEqual(feedback, accepted ? ['Замена применена'] : []);
    assert.deepEqual(renderer.refreshes, accepted && !schedule ? ['alpha'] : []);
    if (accepted && stockRefresh) {
      assert.equal(renderer.context.projectSearchRefreshTimer, stockRefresh);
      await stockRefresh();
      assert.deepEqual(renderer.refreshes, ['alpha']);
    }
  }
});

test('registered Unicode Single Replace rebases the same footnote and its synced scene history can restore it', async t => {
  const f = await annotatedFixture(t);
  const { projectId } = f.binding;
  const { manifestPath } = JSON.parse(fs.readFileSync(f.markerPath, 'utf8'));
  const previous = f.snapshot();
  const tree = await f.query('query.projectTree', { projectId, tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree));
  const roman = tree.root.children.find(node => node.kind === 'roman-root');
  const chapter = await f.command('tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Synthetic Later Chapter',
  });
  assert.equal(chapter.ok, true, JSON.stringify(chapter));
  const before = f.snapshot(), note = f.readNote();
  assert.equal(before.markerPath, previous.markerPath);
  assert.equal(before.scenePath, previous.scenePath);
  assert.equal(before.siblingPath, previous.siblingPath);
  assert.notEqual(JSON.parse(before.markerPath).manifestDigest, digest(before.manifestPath), 'exercise an actually continued manifest');
  assert.equal(JSON.parse(before.manifestPath).treeIdentity.nodes[chapter.value.nodeId].kind, 'chapter-folder');
  const { readVerifiedProjectTransaction } = require('../../src/core/project-transaction-v1.cjs');
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({
    anchorRoot: path.join(f.host.root, 'userData', 'stage10-integrity-anchors'),
  });
  const continued = await readVerifiedProjectTransaction({
    scenePath: f.scenePath, manifestPath,
    verifyManifestContinuation: input => authority.verifyManifestContinuation({ ...input, projectId }),
  });
  assert.equal(continued.transactionId, JSON.parse(before.markerPath).transactionId);
  const result = await f.replace();
  assert.equal(result?.applied, true, JSON.stringify(result));
  const after = f.snapshot(), updated = f.readNote();
  const expected = { ...note.manuscript.reference, offsetUtf16: annotatedReplacement.indexOf(' author anchor'),
    sourceTextSha256: digest(annotatedReplacement) };
  assert.deepEqual(updated, { ...note, manuscript: { ...note.manuscript, reference: expected } });
  assert.equal(after.scenePath, annotatedReplacement);
  assert.equal(after.manifestPath, before.manifestPath);
  assert.equal(after.siblingPath, before.siblingPath);
  assert.equal(after.journalPath, null);
  const marker = JSON.parse(after.markerPath);
  assert.equal(marker.sceneDigest, digest(annotatedReplacement));
  assert.equal(marker.manifestDigest, digest(before.manifestPath));
  assert.equal(result.receipt.recovery.transactionId, marker.transactionId);
  assert.equal(result.receipt.recovery.intentPath, '');
  assert.equal(result.receipt.recovery.snapshotCreated, true);
  assert.equal(fs.readFileSync(result.receipt.recovery.snapshotPath, 'utf8'), annotatedText);
  assert.ok(f.sends.some(({ channel, message }) => channel === 'editor:set-text' && message.content === annotatedReplacement));
  const opened = await f.command('document.open', f.binding);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.equal(f.host.editor.content, annotatedReplacement);
  assert.equal(f.host.editor.documentId, f.binding.nodeId);
  const notes = await f.query('query.projectNotes', { projectId: f.binding.projectId });
  assert.ok(notes.notes.some(item => item.id === note.id));

  const snapshotId = `recovery-snapshot-${result.receipt.recovery.snapshotPath.slice(-13)}`;
  const history = await f.query('query.sceneHistory', { ...f.binding, selectedSnapshotId: snapshotId });
  assert.equal(history.snapshots.find(row => row.snapshotId === snapshotId)?.contentHash, digest(annotatedText));
  const preview = await f.command('history.restorePreview', { ...f.binding, snapshotId });
  assert.equal(preview.value?.ok, true, JSON.stringify(preview));
  const envelope = require('../../src/core/document-content-envelope-v1.cjs');
  const snapshotListener = f.host.listeners.get('editor:snapshot-response');
  f.host.listeners.set('editor:snapshot-response', (event, reply) => snapshotListener(event, {
    ...reply, snapshot: { ...reply.snapshot, plainText: annotatedReplacement,
      // The regular TipTap snapshot carries a document envelope even for originally plain text.
      content: envelope.composeObservablePayload({ doc: envelope.buildParagraphDocumentFromText(annotatedReplacement) }),
      bookProfile: JSON.parse(after.manifestPath).bookProfile },
  }));
  const restored = await f.command('history.restoreApply', { confirmed: true, previewPlan: preview.value.previewPlan });
  assert.equal(restored.value?.applied, true, JSON.stringify(restored));
  assert.equal(f.host.editor.content, annotatedText);
  assert.deepEqual(f.readNote(), note);
  assert.equal(f.snapshot().siblingPath, before.siblingPath);
});

test('Single Replace overlapping a footnote point refuses before any history or transaction write', async t => {
  const f = await annotatedFixture(t);
  const before = f.snapshot(), roster = fs.readdirSync(path.dirname(f.scenePath));
  const result = await f.replace('Cafe\u0301 🧭 author anchor', 'replaced anchor', true);
  assert.equal(result?.code, 'NOTE_REFERENCE_EDIT_CONFLICT', JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.scenePath)), roster);
  assert.deepEqual(f.feedback, ['Замена затрагивает фрагмент, к которому привязана сноска.']);
  assertNoPublication(f.sends);
});

for (const phase of ['first WAL', 'final Notes']) {
  test(`Single Replace preserves foreign Notes changed at the ${phase} fsync cut`, async t => {
    const f = await annotatedFixture(t);
    const before = f.snapshot();
    const markdown = await import('../../src/io/markdown/index.mjs');
    const priorHistory = new Map();
    if (phase === 'first WAL') {
      for (let index = 0; index < 20; index += 1) {
        const file = path.join(path.dirname(f.scenePath), `.${path.basename(f.scenePath)}.bak.${1700000000000 + index}`);
        const content = `Existing scene version ${index}`;
        fs.writeFileSync(file, content);
        priorHistory.set(file, content);
      }
    }
    const newerNotes = before.notesPath.replace('Synthetic footnote', 'New independent footnote body');
    const target = phase === 'first WAL' ? f.journalPath : f.notesPath;
    const fsp = require('node:fs/promises'), open = fsp.open;
    let reached = false;
    fsp.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (flags === 'wx' && typeof file === 'string' && file.startsWith(`${target}.p2-`)) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          reached = true;
          assert.equal(fs.existsSync(f.journalPath), phase === 'final Notes');
          fs.writeFileSync(f.notesPath, newerNotes);
        };
      }
      return handle;
    };
    let result;
    try { result = await f.replace(undefined, undefined, true); } finally { fsp.open = open; }
    assert.equal(reached, true, JSON.stringify(result));
    assertRefused(result, phase === 'first WAL' ? 'REPLACE_SINGLE_SAFE_NOTES_STALE' : 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED');
    assert.deepEqual(f.feedback, phase === 'first WAL'
      ? ['Замена заблокирована: результат устарел или небезопасен']
      : ['Замена прервана. Попробуйте открыть сцену снова, чтобы проверить её состояние.']);
    const after = f.snapshot();
    assert.equal(after.notesPath, newerNotes);
    assert.equal(after.scenePath, phase === 'first WAL' ? annotatedText : annotatedReplacement);
    assert.equal(after.markerPath, before.markerPath);
    assert.equal(after.manifestPath, before.manifestPath);
    assert.equal(after.siblingPath, before.siblingPath);
    assert.equal(fs.readdirSync(path.dirname(target)).some(name => name.startsWith(`${path.basename(target)}.p2-`)), false);
    if (phase === 'first WAL') {
      assert.equal(after.journalPath, null);
      const snapshots = await markdown.listRecoverySnapshots(f.scenePath);
      assert.equal(snapshots.length, priorHistory.size + 1);
      assert.equal(fs.readFileSync(snapshots[0], 'utf8'), annotatedText);
      for (const [file, content] of priorHistory) assert.equal(fs.readFileSync(file, 'utf8'), content);
    } else {
      const journal = JSON.parse(after.journalPath);
      assert.equal(journal.noteState.beforeText, before.notesPath);
      assert.equal(journal.noteState.mode, 'MANUSCRIPT_POINT_REBASE_V1');
      assert.equal(JSON.parse(journal.noteState.afterText).notes[0].manuscript.reference.sourceTextSha256,
        digest(annotatedReplacement));
    }
    assertNoPublication(f.sends);
  });
}

test('ordinary unrelated Notes edits do not prevent a later atomic Single Replace in the footnoted scene', async t => {
  const f = await annotatedFixture(t);
  assert.equal((await f.replace())?.applied, true);
  const added = await f.command('notes.create', {
    projectId: f.binding.projectId, title: 'Unrelated plain note', body: 'Keep this newer note.',
  });
  assert.equal(added.ok, true, JSON.stringify(added));
  const second = await f.replace('elephant', 'lion');
  assert.equal(second?.applied, true, JSON.stringify(second));
  const after = f.snapshot();
  assert.equal(after.scenePath, annotatedText.replace('alpha', 'lion'));
  assert.ok(JSON.parse(after.notesPath).notes.some(note => note.id === added.value.note.id && note.body === 'Keep this newer note.'));
  assert.equal(f.readNote().manuscript.reference.offsetUtf16, after.scenePath.indexOf(' author anchor'));
  assert.equal(f.readNote().manuscript.reference.sourceTextSha256, digest(after.scenePath));
});

test('legacy Single Replace refuses when Notes appears during its final scene staging', async t => {
  const f = await annotatedFixture(t);
  fs.unlinkSync(f.markerPath);
  const before = f.snapshot();
  fs.unlinkSync(f.notesPath);
  const fsp = require('node:fs/promises'), open = fsp.open;
  const tempPrefix = path.join(path.dirname(f.scenePath), `.${path.basename(f.scenePath)}.tmp.`);
  let reached = false;
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (flags === 'w' && typeof file === 'string' && file.startsWith(tempPrefix)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        reached = true;
        fs.writeFileSync(f.notesPath, before.notesPath);
      };
    }
    return handle;
  };
  let result;
  try { result = await f.replace(); } finally { fsp.open = open; }
  assert.equal(reached, true, JSON.stringify(result));
  assertRefused(result, 'REPLACE_SINGLE_SAFE_NOTES_STALE');
  assert.deepEqual(f.snapshot(), before);
  const markdown = await import('../../src/io/markdown/index.mjs');
  assert.equal(await markdown.readTransactionIntent(f.scenePath), null);
  assertNoPublication(f.sends);
});

test('a late corrupt scene marker refuses without replacing it or creating a repair packet', async t => {
  const f = await annotatedFixture(t);
  const before = f.snapshot(), marker = '{"incomplete":true}\n';
  const packRoot = path.join(path.dirname(f.journalPath), '.yalken-recovery');
  const packets = () => fs.existsSync(packRoot) ? fs.readdirSync(packRoot) : [];
  const priorPackets = packets();
  const fsp = require('node:fs/promises'), readFile = fsp.readFile;
  let reached = false, markerReads = 0;
  fsp.readFile = async (file, ...args) => {
    if (file === f.markerPath && ++markerReads === 2) {
      reached = true;
      fs.writeFileSync(f.markerPath, marker);
    }
    return readFile(file, ...args);
  };
  let result;
  try { result = await f.replace(); } finally { fsp.readFile = readFile; }
  assert.equal(reached, true, JSON.stringify(result));
  assert.equal(result?.code, 'E_PROJECT_COMMIT_CORRUPT', JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.deepEqual(f.snapshot(), { ...before, markerPath: marker });
  assert.deepEqual(packets(), priorPackets);
  assertNoPublication(f.sends);
});

test('Single Replace reports uncertainty when journal unlink succeeds but the parent sync fails', async t => {
  const f = await annotatedFixture(t);
  const before = f.snapshot(), parent = path.dirname(f.journalPath);
  const fsp = require('node:fs/promises'), { open, unlink } = fsp;
  let removed = false, reached = false;
  fsp.unlink = async target => {
    await unlink(target);
    if (target === f.journalPath) removed = true;
  };
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (removed && !reached && file === parent && flags === 'r') {
      handle.sync = async () => {
        reached = true;
        throw Object.assign(new Error('Synthetic parent sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  };
  let result;
  try {
    result = await f.replace(undefined, undefined, true);
  } finally {
    fsp.open = open;
    fsp.unlink = unlink;
  }
  assert.equal(removed, true, JSON.stringify(result));
  assert.equal(reached, true, JSON.stringify(result));
  assertRefused(result, 'REPLACE_SINGLE_SAFE_RESULT_UNCERTAIN');
  assert.deepEqual(f.feedback, ['Результат замены нужно проверить. Попробуйте открыть сцену снова.']);
  const after = f.snapshot();
  assert.equal(after.journalPath, null);
  assert.equal(after.scenePath, annotatedReplacement);
  assert.equal(f.readNote().manuscript.reference.sourceTextSha256, digest(annotatedReplacement));
  assert.equal(JSON.parse(after.markerPath).sceneDigest, digest(annotatedReplacement));
  assert.equal(after.siblingPath, before.siblingPath);
  assertNoPublication(f.sends);
});

test('an exclusive Single Replace history snapshot preserves a foreign winner at the same name', async t => {
  const f = await annotatedFixture(t);
  const before = f.snapshot();
  const prefix = path.join(path.dirname(f.scenePath), `.${path.basename(f.scenePath)}.bak.`);
  const fsp = require('node:fs/promises'), open = fsp.open;
  const foreign = 'Independent history occupant.';
  let snapshotPath;
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (flags === 'wx' && typeof file === 'string' && file.startsWith(prefix) && file.includes('.p2-')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        snapshotPath = file.slice(0, file.lastIndexOf('.p2-'));
        fs.writeFileSync(snapshotPath, foreign, { flag: 'wx' });
      };
    }
    return handle;
  };
  let result;
  try { result = await f.replace(); } finally { fsp.open = open; }
  assert.ok(snapshotPath);
  assertRefused(result, 'REPLACE_SINGLE_SAFE_SNAPSHOT_FAILED');
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), foreign);
  assert.deepEqual(f.snapshot(), before);
  assertNoPublication(f.sends);
});

test('Single Replace reuses the exact snapshot after a pre-WAL snapshot parent sync failure', async t => {
  const f = await annotatedFixture(t);
  const before = f.snapshot();
  const markdown = await import('../../src/io/markdown/index.mjs');
  const fsp = require('node:fs/promises'), { open, link } = fsp;
  const prior = await markdown.listRecoverySnapshots(f.scenePath);
  let snapshotPath, reached = false;
  fsp.link = async (from, to) => {
    await link(from, to);
    if (path.basename(to).startsWith(`.${path.basename(f.scenePath)}.bak.`)) snapshotPath = to;
  };
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (snapshotPath && !reached && file === path.dirname(snapshotPath) && flags === 'r') {
      handle.sync = async () => {
        reached = true;
        throw Object.assign(new Error('Synthetic snapshot parent sync failure'), { code: 'EIO' });
      };
    }
    return handle;
  };
  let first;
  try {
    first = await f.replace();
  } finally {
    fsp.open = open;
    fsp.link = link;
  }
  assert.equal(reached, true, JSON.stringify(first));
  assertRefused(first, 'REPLACE_SINGLE_SAFE_SNAPSHOT_FAILED');
  assert.equal(fs.readFileSync(snapshotPath, 'utf8'), annotatedText);
  assert.deepEqual(f.snapshot(), before);
  assertNoPublication(f.sends);
  const second = await f.replace();
  assert.equal(second?.applied, true, JSON.stringify(second));
  assert.equal(second.receipt.recovery.snapshotPath, snapshotPath);
  assert.deepEqual(await markdown.listRecoverySnapshots(f.scenePath), [snapshotPath, ...prior]);
});

test('Single Replace ages out only the verified oldest snapshot after a successful Notes commit', async t => {
  const f = await annotatedFixture(t);
  const markdown = await import('../../src/io/markdown/index.mjs');
  const history = [];
  for (let index = 0; index < 20; index += 1) {
    const file = path.join(path.dirname(f.scenePath), `.${path.basename(f.scenePath)}.bak.${1700000000000 + index}`);
    const contents = `Older saved scene ${index}`;
    fs.writeFileSync(file, contents);
    history.push({ file, contents });
  }
  const result = await f.replace();
  assert.equal(result?.applied, true, JSON.stringify(result));
  assert.equal(fs.existsSync(history[0].file), false);
  for (const { file, contents } of history.slice(1)) assert.equal(fs.readFileSync(file, 'utf8'), contents);
  const retained = await markdown.listRecoverySnapshots(f.scenePath);
  assert.equal(retained.length, 20);
  assert.equal(retained[0], result.receipt.recovery.snapshotPath);
  assert.equal(fs.readFileSync(retained[0], 'utf8'), annotatedText);
});

test('legacy Single Replace preserves a late valid WP201 journal for the footnoted neighbor', async t => {
  const f = await annotatedFixture(t);
  assert.equal((await f.command('document.open', { ...f.binding, nodeId: f.siblingNodeId })).ok, true);
  await edit(f.host, 'emerald in the adjacent scene', f.host.editor.generation + 1);
  assert.equal((await f.command('save')).ok, true);
  fs.unlinkSync(commitPathFor(f.siblingPath));
  const before = f.snapshot();
  f.sends.length = 0;
  const { planManuscriptNoteAnchorSave } = require('../../src/core/word-manuscript-notes-v1.cjs');
  const { commitProjectTransaction, readPendingProjectTransactionBinding } = require('../../src/core/project-transaction-v1.cjs');
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const fileManager = require('../../src/utils/fileManager.js');
  const manifestPath = f.journalPath.slice(0, -'.wp201-transaction.json'.length);
  const { projectId } = f.binding;
  const authority = createMainProjectManifestAuthority({
    anchorRoot: path.join(f.host.root, 'userData', 'stage10-integrity-anchors'),
    writeFileAtomic: (...args) => fileManager.writeFileAtomic(...args),
  });
  const fsp = require('node:fs/promises'), open = fsp.open;
  const noteState = planManuscriptNoteAnchorSave({ projectId, sceneId: f.sceneId, beforeText: before.notesPath,
    beforeContent: annotatedText, afterContent: annotatedReplacement });
  await assert.rejects(authority.withProjectLease(projectId, lease => lease.publish(() => commitProjectTransaction({
    scenePath: f.scenePath, sceneContent: annotatedReplacement, expectedSceneContent: annotatedText,
    manifestPath, manifestContent: before.manifestPath, expectedManifestContent: before.manifestPath,
    noteState, revision: f.host.editor.generation,
    verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId }),
    publishManifest: ({ expectedText, nextText }) => authority.commitManifestText({
      projectId, lease, targetPath: manifestPath, expectedText, nextText,
    }),
    fsAdapter: { ...fsp, open(file, flags, ...args) {
      if (flags === 'wx' && typeof file === 'string' && file.startsWith(`${f.scenePath}.p2-`)) {
        throw Object.assign(new Error('Synthetic stop after durable Notes journal'), { code: 'EIO' });
      }
      return open(file, flags, ...args);
    } },
  }))), { code: 'E_SAVE_TEMP_WRITE' });
  const pending = await readPendingProjectTransactionBinding({ manifestPath, includeDigest: true });
  assert.equal(pending.scenePath, f.scenePath);
  const journal = fs.readFileSync(f.journalPath, 'utf8');
  assert.equal(pending.journalDigest, digest(journal));
  fs.unlinkSync(f.journalPath);
  assert.deepEqual(f.snapshot(), before);
  const prefix = path.join(path.dirname(f.siblingPath), `.${path.basename(f.siblingPath)}.tmp.`);
  let reached = false;
  fsp.open = async (file, flags, ...args) => {
    const handle = await open(file, flags, ...args);
    if (flags === 'w' && typeof file === 'string' && file.startsWith(prefix)) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        reached = true;
        fs.writeFileSync(f.journalPath, journal, { flag: 'wx' });
      };
    }
    return handle;
  };
  let result;
  try { result = await f.replace('emerald', 'sapphire'); } finally { fsp.open = open; }
  assert.equal(reached, true, JSON.stringify(result));
  assertRefused(result, 'REPLACE_SINGLE_SAFE_RECOVERY_PENDING');
  assert.deepEqual(f.snapshot(), { ...before, journalPath: journal });
  const markdown = await import('../../src/io/markdown/index.mjs');
  assert.equal(await markdown.readTransactionIntent(f.siblingPath), null);
  assertNoPublication(f.sends);
});

for (const phase of ['final Notes', 'journal retirement', 'editor publication']) {
  test(`Single Replace never claims a replaced History snapshot at ${phase}`, async t => {
    const f = await annotatedFixture(t);
    const before = f.snapshot();
    const markdown = await import('../../src/io/markdown/index.mjs');
    const fsp = require('node:fs/promises'), { open, unlink, readFile } = fsp;
    const newer = 'Independent replacement of that History item.';
    let removed = false, replaced;
    const replaceBackup = async () => {
      [replaced] = await markdown.listRecoverySnapshots(f.scenePath);
      assert.equal(fs.readFileSync(replaced, 'utf8'), annotatedText);
      fs.renameSync(replaced, `${replaced}.retained`);
      fs.writeFileSync(replaced, newer, { flag: 'wx' });
    };
    fsp.unlink = async target => {
      await unlink(target);
      if (target === f.journalPath) removed = true;
    };
    fsp.open = async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      const notesTemp = phase === 'final Notes' && flags === 'wx' && typeof file === 'string' && file.startsWith(`${f.notesPath}.p2-`);
      const journalParent = phase === 'journal retirement' && removed && flags === 'r' && file === path.dirname(f.journalPath);
      if (!replaced && (notesTemp || journalParent)) {
        const sync = handle.sync.bind(handle);
        handle.sync = async () => {
          await sync();
          await replaceBackup();
        };
      }
      return handle;
    };
    fsp.readFile = async (file, ...args) => {
      const bytes = await readFile(file, ...args);
      if (!replaced && phase === 'editor publication' && removed && file === f.scenePath) await replaceBackup();
      return bytes;
    };
    let result;
    try { result = await f.replace(undefined, undefined, true); }
    finally {
      fsp.open = open;
      fsp.unlink = unlink;
      fsp.readFile = readFile;
    }
    assert.ok(replaced, JSON.stringify(result));
    assert.equal(fs.readFileSync(replaced, 'utf8'), newer);
    assert.equal(fs.readFileSync(`${replaced}.retained`, 'utf8'), annotatedText);
    assertRefused(result, phase === 'final Notes'
      ? 'REPLACE_SINGLE_SAFE_RECOVERY_REQUIRED' : 'REPLACE_SINGLE_SAFE_RESULT_UNCERTAIN');
    assert.equal(result.details.causeCode, 'E_REPLACE_SINGLE_SAFE_SNAPSHOT_STALE');
    const after = f.snapshot();
    assert.equal(after.scenePath, annotatedReplacement);
    assert.equal(after.manifestPath, before.manifestPath);
    assert.equal(after.siblingPath, before.siblingPath);
    if (phase === 'final Notes') {
      assert.equal(after.notesPath, before.notesPath);
      assert.equal(after.markerPath, before.markerPath);
      assert.equal(JSON.parse(after.journalPath).noteState.beforeText, before.notesPath);
    } else {
      assert.equal(after.journalPath, null);
      assert.equal(f.readNote().manuscript.reference.sourceTextSha256, digest(annotatedReplacement));
      assert.equal(JSON.parse(after.markerPath).sceneDigest, digest(annotatedReplacement));
    }
    assertNoPublication(f.sends);
  });
}
