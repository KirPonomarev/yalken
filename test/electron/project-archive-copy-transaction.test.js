'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const {
  commitProjectTransaction, readVerifiedProjectTreeMutation, readVerifiedProjectTransaction, recoveryPacketPathFor,
  treeCommitPathFor, verifyArchivedPlainProjectSave,
} = require('../../src/core/project-transaction-v1.cjs');
const { buildProjectArchiveBuffer } = require('../../src/export/archive/projectArchiveExportHandler.js');

const donorName = 'Synthetic Archive Donor';
const copyName = 'Synthetic Archive Copy';
const beforeText = 'Лена нашла карту 🧭.';
const afterText = 'Лена сохранила маршрут 🧭.';
const manifestName = 'project.craftsman.json';
const pendingName = manifestName + '.wp201-transaction.json';
const suffix = '.wp201-commit.json';
const stateDir = '.stage10-local';
const sessionName = 'product-session.v2.json';
const authorityName = 'command-receipt-authority-store.v2.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const manifestAt = book => path.join(book, manifestName);
const archiveAt = (root, name) => path.join(root, name + '.zip');

function loadSettledEditorShim() {
  const filename = require.resolve('../support/atlas-reader-main.cjs');
  const shim = new Module(filename, module);
  shim.filename = filename;
  shim.paths = Module._nodeModulePaths(path.dirname(filename));
  const pending = 'h.url = url.href; return new Promise(() => {});';
  const ready = "if (channel === 'editor:snapshot-request')";
  const source = fs.readFileSync(filename, 'utf8');
  for (const literal of [pending, ready]) assert.equal(source.split(literal).length, 2, literal);
  shim._compile(source.replace(pending, 'h.url = url.href; return Promise.resolve();').replace(ready,
    "if (channel === 'set-dirty') { h.startupNotice = true; h.notifyStartup?.(); }\n        " + ready), filename);
  return shim.exports;
}

async function openHost(coldRoot = '', settleEditor = false) {
  const originalRequire = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function(id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) {
        dialog = value.dialog;
        // The new Main uses the recipient's existing profile, including its
        // own anchor produced by the real Copy command in the first process.
        if (coldRoot) value.app.getPath = key => key === 'documents' ? path.join(coldRoot, 'Documents')
          : key === 'userData' ? path.join(coldRoot, 'userData') : coldRoot;
      }
      return value;
    };
    const open = settleEditor ? loadSettledEditorShim() : openMain;
    host = await open({ after() {}, diagnostic() {} });
  } finally {
    Module.prototype.require = originalRequire;
  }
  const root = coldRoot || host.root;
  const library = path.join(root, 'Documents', 'craftsman');
  if (coldRoot) require('../../src/utils/fileManager.js').getDocumentsPath = () => library;
  if (settleEditor && !host.startupNotice) {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Synthetic editor startup did not finish')), 5000);
      host.notifyStartup = () => { clearTimeout(timeout); resolve(); };
    });
  }
  const call = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function command(id, payload) {
    const result = await call(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  }
  async function save(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    return command('cmd.project.save', {});
  }
  return { host, dialog, root, library, call, command, save };
}

function inputGuard(donor, archive) {
  const snapshot = () => fs.readdirSync(donor.book, { recursive: true }).sort().map(relative => {
    const file = path.join(donor.book, relative), stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isFile() ? sha(fs.readFileSync(file)) : 'directory', stat.ino, stat.mtimeNs, stat.ctimeNs];
  });
  const before = snapshot(), archiveSha = sha(fs.readFileSync(archive));
  return () => {
    assert.deepEqual(snapshot(), before);
    assert.equal(sha(fs.readFileSync(archive)), archiveSha);
  };
}

async function createArchives(root, h) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  await h.save(beforeText);
  const book = path.join(h.library, donorName);
  const scenes = fs.readdirSync(book, { recursive: true }).filter(name => name.startsWith('roman/') && name.endsWith('.txt'));
  assert.equal(scenes.length, 1);
  const [scene] = scenes;
  const marker = fs.readFileSync(path.join(book, scene + suffix));
  const old = JSON.parse(marker);
  const historyName = '.yalken-wp201.inherited-' + sha(marker) + '.json';
  assert.equal(old.manifestPath, manifestAt(book));
  assert.equal(old.scenePath, path.join(book, scene));
  assert.equal(old.manifestDigest, sha(fs.readFileSync(manifestAt(book))));
  assert.equal(old.sceneDigest, sha(fs.readFileSync(path.join(book, scene))));
  async function exportArchive(name) {
    const filePath = archiveAt(root, name);
    h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    const result = await h.command('cmd.project.exportFullArchiveV1', { requestId: name, confirmed: true });
    const bytes = fs.readFileSync(filePath);
    assert.equal(result.publication.writeHandleClosed, true);
    assert.equal(result.archiveSha256, sha(bytes));
    assert.equal(bytes.readUInt32LE(bytes.length - 22), 0x06054b50);
  }
  await exportArchive('ordinary');
  fs.writeFileSync(path.join(book, historyName), 'Independent attachment\n');
  await exportArchive('collision');
  fs.unlinkSync(path.join(book, historyName));
  // A mixed set must keep both original live paths; it is ineligible as a unit.
  const otherScene = path.join(path.dirname(scene), '02 Синтетика.txt');
  fs.writeFileSync(path.join(book, otherScene), beforeText);
  const unsupported = JSON.stringify({ ...old, schemaVersion: 'yalken.project-transaction.commit.v2',
    scenePath: path.join(book, otherScene), resources: [{ path: manifestAt(book), bytes: 1, digest: old.manifestDigest }] });
  fs.writeFileSync(path.join(book, otherScene + suffix), unsupported);
  await exportArchive('unsupported');
  fs.unlinkSync(path.join(book, otherScene + suffix));
  fs.unlinkSync(path.join(book, otherScene));
  const pending = JSON.stringify({ schemaVersion: 'yalken.project-transaction.journal.v1', scenePath: old.scenePath });
  fs.writeFileSync(path.join(book, pendingName), pending);
  await exportArchive('pending');
  fs.unlinkSync(path.join(book, pendingName));
  const { buildTransactionIntentPath, writeMarkdownWithTransactionRecovery } = await import('../../src/io/markdown/index.mjs');
  const scenePath = path.join(book, scene), intentPath = buildTransactionIntentPath(scenePath);
  const interruption = new Error('Synthetic interruption before manuscript publication');
  await assert.rejects(writeMarkdownWithTransactionRecovery(scenePath, afterText, {
    now: () => 1700000000000,
    afterStage: ({ stage }) => {
      assert.equal(stage, 'INTENT_CREATED');
      throw interruption;
    },
  }), error => error === interruption);
  assert.equal(json(intentPath).state, 'INTENT_CREATED');
  assert.equal(fs.readFileSync(scenePath, 'utf8'), beforeText);
  const manuscriptIntent = fs.readFileSync(intentPath, 'utf8');
  await exportArchive('manuscript-intent');
  fs.unlinkSync(intentPath);
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({ projectId, documentId, book, scene,
    historyName, markerSha: sha(marker), otherMarker: otherScene + suffix, unsupported, pending,
    intentMember: path.relative(book, intentPath), manuscriptIntent }));
}

function readProvenance(book, donor, projectId) {
  const parent = path.join(book, stateDir, 'recovery', 'import-copy-source');
  const pairs = fs.readdirSync(parent);
  assert.equal(pairs.length, 1);
  const folder = path.join(parent, pairs[0]), file = path.join(folder, 'provenance.v1.json');
  const provenance = json(file);
  assert.equal(provenance.role, 'HISTORICAL_ONLY');
  assert.equal(provenance.sourceProjectId, donor.projectId);
  assert.equal(provenance.projectId, projectId);
  for (const name of [sessionName, authorityName]) {
    assert.deepEqual(fs.readFileSync(path.join(folder, name)), fs.readFileSync(path.join(donor.book, stateDir, name)));
  }
  assert.deepEqual(Object.keys(json(path.join(book, stateDir, sessionName)).coreState.data.projects), [projectId]);
  return sha(fs.readFileSync(file));
}

function readAnchor(root) {
  const trust = path.join(root, 'userData', 'stage10-integrity-anchors');
  const files = fs.readdirSync(trust, { recursive: true }).filter(name => name.endsWith('/integrity-anchor.v1.json'));
  assert.equal(files.length, 1);
  return sha(fs.readFileSync(path.join(trust, files[0])));
}

async function copyArchive(root, phase, h, donor) {
  const filePath = archiveAt(root, phase), unchanged = inputGuard(donor, filePath);
  assert.deepEqual(fs.readdirSync(h.library), []);
  assert.deepEqual(fs.readdirSync(path.join(h.root, 'userData')), []);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  const request = { requestId: phase, mode: 'copy' };
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.equal(preview.archiveManifest.projectId, donor.projectId);
  assert.equal(preview.copyAvailable, true);
  const result = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport: phase === 'ordinary', projectName: copyName });
  const book = path.join(h.library, copyName);
  if (phase === 'collision') {
    assert.equal(result.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION', JSON.stringify(result));
    assert.deepEqual(fs.readdirSync(h.library), []);
  } else if (['unsupported', 'pending', 'manuscript-intent'].includes(phase)) {
    assert.equal(result.ok, true, JSON.stringify(result));
    const activeMarker = path.join(book, donor.scene + suffix);
    assert.ok(fs.existsSync(activeMarker), phase + ' preserves the active source marker');
    assert.equal(sha(fs.readFileSync(activeMarker)), donor.markerSha);
    assert.equal(fs.existsSync(path.join(book, donor.historyName)), false);
    const [member, bytes] = {
      unsupported: [donor.otherMarker, donor.unsupported],
      pending: [pendingName, donor.pending],
      'manuscript-intent': [donor.intentMember, donor.manuscriptIntent],
    }[phase];
    assert.equal(fs.readFileSync(path.join(book, member), 'utf8'), bytes);
  } else {
    assert.equal(result.ok, true, JSON.stringify(result));
    const { projectId, sourceProjectId, opened, documentId } = result.value;
    assert.equal(sourceProjectId, donor.projectId);
    assert.notEqual(projectId, donor.projectId);
    assert.equal(opened, true);
    assert.equal(documentId, donor.documentId);
    assert.equal(json(manifestAt(book)).copiedFromProjectId, donor.projectId);
    assert.equal(fs.readFileSync(path.join(book, donor.scene), 'utf8'), beforeText);
    fs.writeFileSync(path.join(root, 'copy.json'), JSON.stringify({ pid: process.pid, root: h.root, projectId, book,
      provenance: readProvenance(book, donor, projectId), anchor: readAnchor(h.root) }));
  }
  unchanged();
}

async function coldSave(root, h, donor, copy) {
  const unchanged = inputGuard(donor, archiveAt(root, 'ordinary'));
  assert.notEqual(process.pid, copy.pid);
  assert.equal(readAnchor(h.root), copy.anchor);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.equal(opened.stage10Bootstrap?.ok, true);
  assert.equal(opened.documentId, donor.documentId);
  assert.equal(h.host.editor.content, beforeText);
  const scene = path.join(copy.book, donor.scene), historical = path.join(copy.book, donor.historyName);
  const hadActiveMarker = fs.existsSync(scene + suffix);
  await h.save(afterText);
  assert.equal(hadActiveMarker, false);
  assert.equal(fs.readFileSync(scene, 'utf8'), afterText);
  assert.deepEqual(fs.readFileSync(historical), fs.readFileSync(path.join(donor.book, donor.scene + suffix)));
  const newMarker = json(scene + suffix);
  assert.equal(newMarker.scenePath, scene);
  assert.equal(newMarker.manifestPath, manifestAt(copy.book));
  assert.equal(newMarker.sceneDigest, sha(fs.readFileSync(scene)));
  assert.equal(newMarker.manifestDigest, sha(fs.readFileSync(manifestAt(copy.book))));
  assert.equal(readProvenance(copy.book, donor, copy.projectId), copy.provenance);
  assert.equal(readAnchor(h.root), copy.anchor);
  unchanged();
  console.log(JSON.stringify({ sourceProjectId: donor.projectId, projectId: copy.projectId, documentId: donor.documentId,
    copyPid: copy.pid, coldOpenPid: process.pid, historicalMarkerSha256: donor.markerSha,
    sceneSha256: newMarker.sceneDigest, manifestSha256: newMarker.manifestDigest,
    provenanceSha256: copy.provenance, anchorSha256: copy.anchor }));
}

function sceneById(node, id) {
  if (!node) return null;
  if (node.nodeId === id) return node;
  for (const child of node.children || []) {
    const match = sceneById(child, id);
    if (match) return match;
  }
  return null;
}

const archiveHistoryName = hash => '.yalken-wp201.inherited-' + hash + '.json';
const mixedAliasDocument = 'materials/Other.txt';
const mixedAliasReceipt = 'materials/Other.txt.WP201-COMMIT.JSON';
const pendingAlias = pendingName.toUpperCase();

async function createRenameArchives(root, h, renameCount, { savesBetween = 0, terminalSaves = 0 } = {}) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  await h.save(beforeText);
  const book = path.join(h.library, donorName), manifest = manifestAt(book);
  const readTree = () => h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const original = json(manifest).treeIdentity.nodes[documentId].bindingKey.slice('file:'.length);
  const names = ['Северный переход', 'Западная переправа', path.basename(original, '.txt')].slice(0, renameCount);
  let scene = original;
  async function saveChangedText(count) {
    if (count === 2) {
      const intermediate = beforeText + ' Маршрут начинался у маяка.';
      await h.save(intermediate);
      assert.equal(fs.readFileSync(path.join(book, scene), 'utf8'), intermediate);
    }
    await h.save(afterText);
    assert.equal(json(path.join(book, scene + suffix)).schemaVersion, 'yalken.project-transaction.commit.v1');
  }
  for (const [treeRevision, name] of names.entries()) {
    const before = await readTree();
    assert.equal(before.ok, true);
    assert.equal(before.treeRevision, treeRevision);
    const rename = await h.command('cmd.project.tree.renameNode', {
      projectId, nodeId: documentId, name, expectedTreeRevision: treeRevision,
    });
    assert.equal(rename.treeRevision, treeRevision + 1);
    assert.equal(rename.nodeId, documentId);
    const next = json(manifest).treeIdentity.nodes[documentId].bindingKey.slice('file:'.length);
    assert.notEqual(next, scene);
    assert.equal(fs.existsSync(path.join(book, scene)), false);
    scene = next;
    if (savesBetween && treeRevision === 0) await saveChangedText(savesBetween);
  }
  if (renameCount === 3) assert.equal(scene, original);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
  assert.equal(tree.receipt.kind, 'rename');
  assert.equal(tree.treeRevision, renameCount);
  assert.equal(tree.lastMutation.canUndo, true);
  const packet = path.relative(book, recoveryPacketPathFor(manifest, tree.receipt.transactionId));
  const packetDir = path.dirname(packet);
  const allPackets = fs.readdirSync(path.join(book, packetDir)).map(name => path.join(packetDir, name));
  assert.equal(allPackets.length, renameCount);
  assert.ok(allPackets.includes(packet));
  const predecessor = allPackets.find(name => name !== packet);
  const treeReceipt = path.basename(treeCommitPathFor(manifest));
  const files = [treeReceipt, ...allPackets, scene + suffix];
  if (terminalSaves) {
    const originalHistory = [treeReceipt, packet].map(name => fs.readFileSync(path.join(book, name)));
    await saveChangedText(terminalSaves);
    const saved = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: path.join(book, scene) });
    assert.equal(saved.sceneDigest, sha(afterText));
    assert.notEqual(saved.transactionId, tree.receipt.transactionId);
    const stale = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
    assert.equal(stale.lastMutation.canUndo, false);
    assert.equal(stale.lastMutation.unavailableReason, 'E_TREE_COHORT_UNKNOWN_BYTES');
    [treeReceipt, packet].forEach((name, index) => assert.deepEqual(fs.readFileSync(path.join(book, name)), originalHistory[index]));
  }
  const sceneText = savesBetween || terminalSaves ? afterText : beforeText;
  assert.equal(fs.readFileSync(path.join(book, scene), 'utf8'), sceneText);
  const records = Object.fromEntries(files.map(file => [file, sha(fs.readFileSync(path.join(book, file)))]));
  const archiveName = terminalSaves ? 'terminal-save' : 'rename';
  const filePath = archiveAt(root, archiveName);
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: archiveName, confirmed: true });
  assert.equal(exported.publication.writeHandleClosed, true);
  assert.equal(exported.archiveSha256, sha(fs.readFileSync(filePath)));

  // Negative fixtures have valid archive CRC and manifest digests. Only the
  // enclosed tree/scene proof changes, and never in the registered donor.
  const clone = path.join(root, 'altered-synthetic-input');
  const terminalBackups = tree.retainedPacket.entries.filter(entry => entry.role === 'backupMetadata' && entry.afterBase64 !== null);
  const variants = terminalSaves === 1 ? [
    ['terminal-backup', terminalBackups[0]?.relativePath, () => 'Unrelated archive backup bytes'],
    ['terminal-marker', scene + suffix, raw => JSON.stringify({ ...JSON.parse(raw), revision: 99 }) + '\n'],
    ['terminal-path', scene + suffix, raw => JSON.stringify({ ...JSON.parse(raw), scenePath: path.join(book, original) }) + '\n'],
    ['terminal-foreign', treeReceipt, raw => JSON.stringify({ ...JSON.parse(raw), projectId: 'foreign-project' })],
    ['terminal-pending', pendingAlias, () => '{"pending":true}'],
    ['terminal-notes', 'notes.craftsman.json', () => '{"retained":"notes 🧭"}'],
    ['terminal-comments', '.yalken/WORD-REVIEW/non-text-return-state.v1.json', () => '{"retained":"comments 🧭"}'],
  ] : terminalSaves === 2 ? [] : renameCount === 1 ? [
    ['rename-corrupt', packet, raw => JSON.stringify({ ...JSON.parse(raw), revision: 99 })],
    ['rename-digest', scene, () => 'Different archived scene bytes'],
    ['rename-foreign', files[0], raw => JSON.stringify({ ...JSON.parse(raw), projectId: 'foreign-project' })],
    ['rename-unknown', files[0], raw => JSON.stringify({ ...JSON.parse(raw), futureField: true })],
    ['rename-pending', pendingName, () => JSON.stringify({ schemaVersion: 'yalken.project-transaction.journal.v1' })],
    ['rename-pending-alias', pendingAlias, () => '{"pending":true}'],
    ['rename-mixed-alias', mixedAliasReceipt, () => '{"historical":true}'],
    ['rename-mixed', path.join(path.dirname(packet), 'wp201-' + 'a'.repeat(64) + '.json'), () => '{}'],
    ['rename-collision', archiveHistoryName(records[packet]).toUpperCase(), () => 'Existing attachment'],
  ] : renameCount === 3 ? [
    ['rename-chain-missing', predecessor, () => null],
    ['rename-chain-detached', path.join(packetDir, 'wp201-' + 'f'.repeat(64) + '.json'), () => '{}'],
    ['rename-chain-corrupt', predecessor, raw => JSON.stringify({ ...JSON.parse(raw), revision: 99 })],
  ] : [];
  const terminalVariants = {};
  for (const [variant, member, mutate] of variants) {
    assert.ok(member);
    fs.cpSync(book, clone, { recursive: true });
    const target = path.join(clone, member);
    if (variant === 'rename-mixed-alias') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(path.join(clone, mixedAliasDocument), 'Separate document');
    }
    const raw = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    const next = mutate(raw);
    if (next === null) fs.unlinkSync(target);
    else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, next);
    }
    if (variant === 'rename-chain-detached') fs.unlinkSync(path.join(clone, predecessor));
    if (terminalSaves) terminalVariants[variant] = { ...records, [member]: sha(next) };
    const built = await buildProjectArchiveBuffer(clone);
    fs.writeFileSync(archiveAt(root, variant), built.buffer);
    fs.rmSync(clone, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({
    projectId, documentId, book, scene, sceneText, records, predecessor, packetDir,
    ...(terminalSaves ? { archiveName, variants: terminalVariants } : {}),
  }));
}

async function createMoveArchive(root, h, multiple = false) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  const book = path.join(h.library, donorName), manifest = manifestAt(book);
  const readTree = () => h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const relative = id => json(manifest).treeIdentity.nodes[id].bindingKey.slice('file:'.length);
  const initial = await readTree();
  assert.equal(initial.ok, true);
  const roman = initial.root.children.find(node => node.kind === 'roman-root');
  const source = roman.children.find(node => node.children?.some(child => child.nodeId === documentId));
  const oldPath = relative(documentId);
  const { nodeId: destination } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Другой берег',
  });
  if (multiple) await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: source.nodeId, kind: 'scene', name: 'Соседняя сцена',
  });
  await h.save(beforeText);
  const saved = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: path.join(book, oldPath) });
  assert.equal(saved.schemaVersion, 'yalken.project-transaction.commit.v1');
  const before = await readTree();
  assert.equal(before.ok, true);
  assert.equal(before.treeRevision, 0);
  const move = await h.command('cmd.project.tree.moveNode', {
    projectId, nodeId: documentId, targetParentNodeId: destination, targetIndex: 0, expectedTreeRevision: before.treeRevision,
  });
  assert.equal(move.nodeId, documentId);
  assert.equal(move.treeRevision, 1);
  const scene = relative(documentId);
  assert.notEqual(path.dirname(oldPath), path.dirname(scene));
  assert.equal(path.dirname(scene), relative(destination));
  assert.equal(fs.existsSync(path.join(book, oldPath)), false);
  assert.equal(sha(fs.readFileSync(path.join(book, scene))), saved.sceneDigest);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
  assert.equal(tree.receipt.kind, 'move');
  assert.equal(tree.lastMutation.canUndo, true);
  const { plan, entries } = tree.retainedPacket;
  assert.equal(plan.pathBindings.length > 1, multiple);
  const receipt = path.basename(treeCommitPathFor(manifest));
  const packet = path.relative(book, recoveryPacketPathFor(manifest, tree.receipt.transactionId));
  const commits = entries.filter(entry => entry.role === 'sceneCommit' && entry.afterBase64 !== null).map(entry => entry.relativePath);
  const records = Object.fromEntries([receipt, packet, ...commits].map(file => [file, sha(fs.readFileSync(path.join(book, file)))]));
  if (!multiple) assert.equal(Object.keys(records).length, 3);
  const archiveName = 'move';
  const filePath = archiveAt(root, archiveName);
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: archiveName, confirmed: true });
  const archive = fs.readFileSync(filePath);
  assert.equal(exported.publication.writeHandleClosed, true);
  assert.equal(exported.archiveSha256, sha(archive));
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);

  const variants = {};
  if (!multiple) {
    const foreign = JSON.stringify({ ...json(path.join(book, receipt)), projectId: 'foreign-project' });
    for (const [phase, member, replacement] of [
      ['move-missing', packet, null], ['move-foreign', receipt, foreign], ['move-pending-alias', pendingAlias, '{"pending":true}'],
      ['move-notes-alias', 'Notes.craftsman.json', '{"retained":"notes 🧭"}'],
      ['move-comments-alias', '.yalken/WORD-REVIEW/non-text-return-state.v1.json', '{"retained":"comments 🧭"}'],
    ]) {
      const clone = path.join(root, phase);
      fs.cpSync(book, clone, { recursive: true });
      const target = path.join(clone, member);
      if (replacement === null) fs.unlinkSync(target);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, replacement);
      }
      variants[phase] = { ...records, [member]: replacement === null ? null : sha(replacement) };
      fs.writeFileSync(archiveAt(root, phase), (await buildProjectArchiveBuffer(clone)).buffer);
      fs.rmSync(clone, { recursive: true, force: true });
    }
  }
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({
    projectId, documentId, book, scene, sceneText: beforeText, records, archiveName, variants,
  }));
}

async function copyTreeHistoryArchive(root, phase, h, donor) {
  const restore = ['rename-restore', 'move-restore', 'terminal-restore'].includes(phase);
  const savedTwice = phase === 'rename-saved-twice';
  const supported = ['rename', 'move', 'terminal-save'].includes(phase);
  const sameArchive = supported || restore || savedTwice || phase === 'move-multi' || phase === 'terminal-two-saves';
  const filePath = archiveAt(root, sameArchive ? donor.archiveName || 'rename' : phase), unchanged = inputGuard(donor, filePath);
  assert.deepEqual(fs.readdirSync(h.library), []);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  const request = { requestId: phase, mode: restore ? 'restore' : 'copy' };
  await h.command('cmd.project.importFullArchiveV1', request);
  const wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false, projectName: copyName });
  if (phase === 'rename-collision') {
    assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION', JSON.stringify(wire));
    assert.deepEqual(fs.readdirSync(h.library), []);
    unchanged();
    return;
  }

  assert.equal(wire.ok, true, JSON.stringify(wire));
  assert.equal(wire.value.publication.readbackVerified, true);
  const { projectId } = wire.value;
  const book = path.join(h.library, fs.readdirSync(h.library).find(name => fs.existsSync(manifestAt(path.join(h.library, name)))));
  const manifest = manifestAt(book);
  assert.equal(json(manifest).treeIdentity.nodes[donor.documentId].bindingKey, 'file:' + donor.scene);
  if (restore) {
    assert.equal(projectId, donor.projectId);
    assert.deepEqual(fs.readFileSync(manifest), fs.readFileSync(manifestAt(donor.book)));
    for (const [file, hash] of Object.entries(donor.records)) {
      assert.equal(sha(fs.readFileSync(path.join(book, file))), hash);
      assert.equal(fs.existsSync(path.join(book, archiveHistoryName(hash))), false);
    }
    const restored = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
    assert.equal(restored.treeRevision, 1);
    assert.equal(restored.receipt.kind, donor.archiveName === 'move' ? 'move' : 'rename');
    if (phase === 'terminal-restore') assert.equal(restored.lastMutation.canUndo, false);
  } else if (donor.archiveName && !supported) {
    for (const [file, hash] of Object.entries(donor.variants[phase] || donor.records)) {
      const filePath = path.join(book, file);
      if (hash === null) assert.equal(fs.existsSync(filePath), false);
      else assert.equal(sha(fs.readFileSync(filePath)), hash);
    }
    assert.equal(fs.readdirSync(book).some(name => name.startsWith('.yalken-wp201.inherited-')), false);
    assert.equal(fs.readFileSync(path.join(book, donor.scene), 'utf8'), donor.sceneText);
  } else if (!supported) {
    for (const [file, hash] of Object.entries(donor.records)) {
      assert.equal(fs.existsSync(path.join(book, archiveHistoryName(hash))), false);
      if (file === donor.predecessor && ['rename-chain-missing', 'rename-chain-detached'].includes(phase)) {
        assert.equal(fs.existsSync(path.join(book, file)), false);
        continue;
      }
      const bytes = fs.readFileSync(path.join(book, file));
      assert.equal(fs.existsSync(path.join(book, archiveHistoryName(sha(bytes)))), false);
      if (phase === 'rename-chain-corrupt' && file === donor.predecessor) {
        assert.equal(JSON.parse(bytes).revision, 99);
      } else if (savedTwice) {
        assert.equal(sha(bytes), hash);
      }
    }
    if (savedTwice) assert.equal(fs.readFileSync(path.join(book, donor.scene), 'utf8'), donor.sceneText);
    if (phase === 'rename-chain-detached') {
      assert.equal(fs.readFileSync(path.join(book, donor.packetDir, 'wp201-' + 'f'.repeat(64) + '.json'), 'utf8'), '{}');
    }
    if (phase === 'rename-pending-alias') {
      assert.equal(fs.readFileSync(path.join(book, pendingAlias), 'utf8'), '{"pending":true}');
    }
    if (phase === 'rename-mixed-alias') {
      assert.equal(fs.readFileSync(path.join(book, mixedAliasDocument), 'utf8'), 'Separate document');
      assert.equal(fs.readFileSync(path.join(book, mixedAliasReceipt), 'utf8'), '{"historical":true}');
    }
  } else {
    assert.notEqual(projectId, donor.projectId);
    assert.equal(json(manifest).copiedFromProjectId, donor.projectId);
    assert.equal(fs.readFileSync(path.join(book, donor.scene), 'utf8'), donor.sceneText);
    fs.writeFileSync(path.join(root, 'copy.json'), JSON.stringify({
      pid: process.pid, root: h.root, projectId, book, provenance: readProvenance(book, donor, projectId),
    }));
  }
  unchanged();
}

async function coldTreeHistorySave(root, h, donor, copy) {
  const unchanged = inputGuard(donor, archiveAt(root, donor.archiveName || 'rename'));
  assert.notEqual(process.pid, copy.pid);
  const { projectId } = copy, nodeId = donor.documentId, manifestPath = manifestAt(copy.book);
  const scenePath = path.join(copy.book, donor.scene);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(opened.stage10Bootstrap?.ok, true);
  const navigator = await h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const document = await h.command('cmd.project.document.open', { projectId, nodeId });
  assert.equal(document.documentId, nodeId);
  assert.equal(h.host.editor.content, donor.sceneText);
  // Record both failure surfaces on the baseline. An ordinary direct command
  // only follows the stable ID already opened by the recipient lifecycle.
  const nextText = donor.sceneText === afterText ? afterText + ' И отметила поворот.' : afterText;
  const save = await h.save(nextText).catch(error => ({ error: error.message }));
  assert.equal(navigator.ok, true, JSON.stringify({ navigator, save }));
  assert.equal(save.ok, true, JSON.stringify(save));
  assert.equal(navigator.projectId, projectId);
  assert.equal(navigator.treeRevision, 0);
  assert.equal(navigator.lastMutation, null);
  assert.ok(sceneById(navigator.root, nodeId));
  assert.equal(fs.readFileSync(scenePath, 'utf8'), nextText);
  const firstSave = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.equal(firstSave.schemaVersion, 'yalken.project-transaction.commit.v1');
  assert.equal(firstSave.scenePath, scenePath);
  assert.equal(firstSave.manifestPath, manifestPath);
  assert.equal(firstSave.manifestDigest, sha(fs.readFileSync(manifestPath)));
  assert.equal(firstSave.sceneDigest, sha(fs.readFileSync(scenePath)));
  for (const [file, hash] of Object.entries(donor.records)) {
    if (file !== donor.scene + suffix) assert.equal(fs.existsSync(path.join(copy.book, file)), false);
    assert.equal(sha(fs.readFileSync(path.join(copy.book, archiveHistoryName(hash)))), hash);
  }
  const own = await h.command('cmd.project.tree.renameNode', {
    projectId, nodeId, name: 'Маршрут копии', expectedTreeRevision: 0,
  });
  assert.equal(own.treeRevision, 1);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(tree.receipt.projectId, projectId);
  assert.equal(tree.receipt.kind, 'rename');
  assert.equal(tree.lastMutation.canUndo, true);
  for (const hash of Object.values(donor.records)) assert.equal(sha(fs.readFileSync(path.join(copy.book, archiveHistoryName(hash)))), hash);
  assert.equal(readProvenance(copy.book, donor, projectId), copy.provenance);
  unchanged();
  console.log(JSON.stringify({ sourceProjectId: donor.projectId, projectId, nodeId, copyPid: copy.pid, coldPid: process.pid,
    firstSave: firstSave.sceneDigest, recipientTreeRevision: tree.treeRevision, inheritedHashes: Object.values(donor.records) }));
}

if (process.argv[2] === '--archive-copy-phase') {
  const [root, phase] = process.argv.slice(3);
  async function run() {
    const coldTreeHistory = ['rename-cold', 'move-cold', 'terminal-cold'].includes(phase);
    const copy = phase === 'cold-save' || coldTreeHistory ? json(path.join(root, 'copy.json')) : null;
    const h = await openHost(copy?.root, coldTreeHistory);
    if (phase === 'donor') return createArchives(root, h);
    if (phase === 'rename-donor') return createRenameArchives(root, h, 1);
    if (phase === 'rename-twice-donor') return createRenameArchives(root, h, 2);
    if (phase === 'rename-thrice-donor') return createRenameArchives(root, h, 3);
    if (phase === 'rename-bridge-donor') return createRenameArchives(root, h, 2, { savesBetween: 1 });
    if (phase === 'rename-two-saves-donor') return createRenameArchives(root, h, 2, { savesBetween: 2 });
    if (phase === 'terminal-donor') return createRenameArchives(root, h, 1, { terminalSaves: 1 });
    if (phase === 'terminal-two-saves-donor') return createRenameArchives(root, h, 1, { terminalSaves: 2 });
    if (phase === 'move-donor' || phase === 'move-multi-donor') return createMoveArchive(root, h, phase === 'move-multi-donor');
    const donor = json(path.join(root, 'donor.json'));
    if (coldTreeHistory) return coldTreeHistorySave(root, h, donor, copy);
    if (['rename', 'move', 'terminal'].some(prefix => phase.startsWith(prefix))) {
      return copyTreeHistoryArchive(root, phase, h, donor);
    }
    if (copy) return coldSave(root, h, donor, copy);
    return copyArchive(root, phase, h, donor);
  }
  run().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  const archiveTest = (title, phases) => test(title, {
    skip: process.platform !== 'darwin' && 'Archive Copy uses the macOS directory publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-copy-'));
    t.after(() => {
      for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    for (const phase of phases) {
      const child = spawnSync(process.execPath, [__filename, '--archive-copy-phase', root, phase], {
        env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, 0, phase + '\n' + child.stderr);
      if (child.stdout.trim()) t.diagnostic(child.stdout.trim());
    }
  });
  archiveTest('Full Archive Copy keeps donor history and saves the copied scene after cold Open',
    ['donor', 'ordinary', 'cold-save', 'unsupported', 'pending', 'manuscript-intent', 'collision']);
  archiveTest('Full Archive Copy retires only verified ordinary Rename history before cold Navigator and Save',
    ['rename-donor', 'rename', 'rename-cold', 'rename-restore', 'rename-corrupt', 'rename-digest', 'rename-foreign',
      'rename-unknown', 'rename-pending', 'rename-mixed-alias', 'rename-pending-alias', 'rename-mixed', 'rename-collision']);
  archiveTest('Full Archive Copy opens and saves a scene after two consecutive Renames',
    ['rename-twice-donor', 'rename', 'rename-cold']);
  archiveTest('Full Archive Copy verifies a full Rename chain that returns to its starting path',
    ['rename-thrice-donor', 'rename', 'rename-cold', 'rename-chain-missing', 'rename-chain-detached', 'rename-chain-corrupt']);
  archiveTest('Full Archive Copy opens and saves a scene with one verified plain Save bridge',
    ['rename-bridge-donor', 'rename', 'rename-cold']);
  archiveTest('Full Archive Copy preserves the whole donor roster after two changed Saves between Renames',
    ['rename-two-saves-donor', 'rename-saved-twice']);
  archiveTest('Full Archive Copy opens and saves a scene after its first verified cross-chapter Move',
    ['move-donor', 'move', 'move-cold', 'move-restore', 'move-missing', 'move-foreign', 'move-pending-alias',
      'move-notes-alias', 'move-comments-alias']);
  archiveTest('Full Archive Copy keeps the whole donor roster for a Move with multiple bindings',
    ['move-multi-donor', 'move-multi']);
  archiveTest('Full Archive Copy opens and saves after a verified terminal Save following the first Rename',
    ['terminal-donor', 'terminal-save', 'terminal-cold', 'terminal-restore', 'terminal-backup', 'terminal-marker',
      'terminal-path', 'terminal-foreign', 'terminal-pending', 'terminal-notes', 'terminal-comments']);
  archiveTest('Full Archive Copy keeps the whole donor roster after two changed terminal Saves',
    ['terminal-two-saves-donor', 'terminal-two-saves']);
  test('Archive Save bridge rejects a stock marker for an unrelated manifest change', async t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-save-proof-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const relative = 'roman/Bridge.txt', projectId = 'project-archive-save-proof';
    const scenePath = path.join(root, relative), manifestPath = manifestAt(root);
    const beforeManifest = { schemaVersion: 1, projectId, projectName: 'Synthetic source' };
    const { applyFreeEditProDataInvalidation } = await import('../../src/core/proRoundtripPreservation.mjs');
    const projected = applyFreeEditProDataInvalidation(beforeManifest,
      { changedSceneIds: [relative], deletedSceneIds: [], nowIso: '2026-01-01T00:00:00.000Z' });
    const before = JSON.stringify(beforeManifest, null, 2);
    const after = JSON.stringify({ ...projected.manifest, projectName: 'Unrelated change' }, null, 2);
    fs.mkdirSync(path.dirname(scenePath));
    fs.writeFileSync(scenePath, beforeText);
    fs.writeFileSync(manifestPath, before);
    const save = await commitProjectTransaction({ manifestPath, scenePath, sceneContent: afterText,
      expectedSceneContent: beforeText, manifestContent: after, expectedManifestContent: before, revision: 9,
      publishManifest: async ({ manifestPath: target, expectedText, nextText }) => {
        assert.equal(target, manifestPath);
        assert.equal(fs.readFileSync(target, 'utf8'), expectedText);
        fs.writeFileSync(target, nextText);
      } });
    const record = await readVerifiedProjectTransaction({ manifestPath, scenePath });
    assert.equal(record.transactionId, save.transactionId);
    await assert.rejects(verifyArchivedPlainProjectSave({ manifestPath, scenePath, projectId,
      marker: fs.readFileSync(scenePath + suffix),
      before: { manifest: Buffer.from(before), scene: Buffer.from(beforeText) },
      after: { manifest: Buffer.from(after), scene: Buffer.from(afterText) } }),
    { code: 'E_TREE_COHORT_ARCHIVE_SAVE_BRIDGE' });
  });
}
