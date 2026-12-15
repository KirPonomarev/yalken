'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const { composeObservablePayload, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const {
  commitProjectTransaction, readVerifiedProjectTreeMutation, readVerifiedProjectTransaction, recoveryPacketPathFor,
  treeCommitPathFor, verifyArchivedPlainProjectSave,
} = require('../../src/core/project-transaction-v1.cjs');
const {
  ARCHIVE_MANIFEST_PATH, ARCHIVE_MANIFEST_PATH_V3, ARCHIVE_SCHEMA_VERSION, ARCHIVE_SCHEMA_VERSION_V2,
  buildProjectArchiveBuffer, buildZipArchive, readProjectArchivePayload, serializeAtlasGraphArchiveEntries,
} = require('../../src/export/archive/projectArchiveExportHandler.js');

const donorName = 'Synthetic Archive Donor';
const copyName = 'Synthetic Archive Copy';
const beforeText = 'Лена нашла карту 🧭.';
const afterText = 'Лена сохранила маршрут 🧭.';
const earlierCompanionText = 'Маяк загорелся раньше 🪶.';
const richMoveDocument = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [
    { type: 'text', text: 'Лена', marks: [{ type: 'bold' }] },
    { type: 'text', text: beforeText.slice('Лена'.length) },
  ] }],
};
const richCompanionDocument = marks => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: marks.length
    ? [{ type: 'text', text: 'Лена', marks: marks.map(type => ({ type })) },
      { type: 'text', text: afterText.slice('Лена'.length) }]
    : [{ type: 'text', text: afterText }] }],
});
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
  async function save(content, plainText = content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText, generation };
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

// Construct just the conflicting registry row on a separate synthetic donor.
// Publish it before the ordinary Save so the stock marker and owner digests
// really match, including the negative case.
async function changeFixtureRegistry(h, manifestPath, change) {
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(h.root, 'userData', 'stage10-integrity-anchors') });
  const expectedText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(expectedText);
  change(manifest.treeIdentity.nodes);
  const nextText = JSON.stringify(manifest, null, 2) + '\n';
  const committed = await authority.commitManifestText({
    projectId: manifest.projectId, targetPath: manifestPath, expectedText, nextText,
  });
  assert.equal(committed.readbackVerified, true);
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), nextText);
}

async function addOwnedMoveScene(h, { projectId, book, parentId, name, text, rich }) {
  const identity = await import('../../src/core/projectTreeIdentity.mjs');
  const manifest = manifestAt(book);
  const prior = fs.readFileSync(manifest);
  const registry = JSON.parse(prior).treeIdentity;
  const parent = registry.nodes[parentId];
  assert.deepEqual([parent.present, parent.kind], [true, 'chapter-folder']);
  const { nodeId: id } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: parentId, kind: 'scene', name,
  });
  const created = fs.readFileSync(manifest);
  assert.notDeepEqual(created, prior);
  const node = JSON.parse(created).treeIdentity.nodes[id];
  const relative = node.bindingKey.slice(5);
  assert.deepEqual([node.kind, node.present, 'file:' + path.dirname(relative)], ['scene', true, parent.bindingKey]);
  assert.equal(id, identity.createDeterministicTreeNodeId(projectId, node.bindingKey));
  assert.equal(Object.hasOwn(registry.nodes, id), false);
  assert.equal(Object.values(registry.nodes).some(row => row.bindingKey === node.bindingKey), false);
  assert.equal(identity.readProjectTreeTrashReservations(registry).has(identity.projectTreeTrashReservationKey(relative)), false);
  const file = path.join(book, relative);
  assert.equal(fs.readFileSync(file).length, 0);
  assert.equal(fs.existsSync(file + suffix), false);
  const opened = await h.command('cmd.project.document.open', { projectId, nodeId: id });
  assert.deepEqual([opened.documentId, h.host.editor.projectId, h.host.editor.documentId], [id, projectId, id]);
  assert.deepEqual(fs.readFileSync(manifest), created);
  assert.equal(fs.existsSync(file + suffix), false);
  const doc = { type: 'doc', content: [{ type: 'paragraph', content: [
    { type: 'text', text, marks: [{ type: 'bold' }] },
  ] }] };
  const body = rich ? composeObservablePayload({ doc }) : text;
  await saveWithAcknowledgment(h, body, text);
  assert.deepEqual(fs.readFileSync(file), Buffer.from(body));
  const record = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: file });
  assert.deepEqual([record.schemaVersion, record.sceneDigest, record.manifestDigest],
    ['yalken.project-transaction.commit.v1', sha(body), sha(fs.readFileSync(manifest))]);
  assert.notEqual(record.manifestDigest, sha(created));
  return { id, parentId, relative, bodySha: sha(body), markerSha: sha(fs.readFileSync(file + suffix)),
    beforeDigest: sha(prior), createDigest: sha(created), manifestDigest: record.manifestDigest };
}

async function ownedMoveOrder(h, projectId) {
  const tree = await h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree.error));
  assert.equal(tree.projectId, projectId);
  const result = [];
  function walk(node, parentId) {
    if (node.kind === 'scene') result.push([node.nodeId, parentId]);
    for (const child of node.children || []) walk(child, node.nodeId);
  }
  walk(tree.root);
  return result;
}

async function createMoveArchive(root, h, {
  multiple = false, splitAfterRichSave = false, saveAfterMove = false, saveNeighborAfterMove = false,
  archiveSchemaVersion = ARCHIVE_SCHEMA_VERSION_V2, movedSceneEncoding = 'plain', savedSceneEncoding = 'plain',
  saveEarlierCompanion = false, additionalScenes = 0, dormant = '', newParent = '', reopenDonor = false,
} = {}) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  const book = path.join(h.library, donorName), manifest = manifestAt(book);
  if (archiveSchemaVersion === 'yalken-project-archive.v3') {
    const registered = await h.command('atlas.entity.create', {
      projectId, editorMode: 'tiptap', entityId: 'lena', entityKind: 'character', name: 'Лена',
    });
    assert.equal(registered.receipt.status, 'APPLIED');
  }
  const readTree = () => h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const relative = id => json(manifest).treeIdentity.nodes[id].bindingKey.slice('file:'.length);
  const initial = await readTree();
  assert.equal(initial.ok, true);
  const roman = initial.root.children.find(node => node.kind === 'roman-root');
  const source = roman.children.find(node => node.children?.some(child => child.nodeId === documentId));
  const initialPath = relative(documentId);
  const { nodeId: destination } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Другой берег',
  });
  let createPacketPath, createReceipt;
  if (multiple) {
    const neighbor = await h.command('cmd.project.tree.createNode', {
      projectId, parentNodeId: source.nodeId, kind: 'scene', name: 'Соседняя сцена',
    });
    const created = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
    createReceipt = created.receipt;
    assert.equal(createReceipt.kind, 'legacy-create-and-order-scene');
    assert.equal(created.treeRevision, initial.treeRevision + 1);
    assert.deepEqual(created.retainedPacket.plan.createdNodeIds, [neighbor.nodeId]);
    createPacketPath = path.relative(book, recoveryPacketPathFor(manifest, createReceipt.transactionId));
    assert.equal(sha(fs.readFileSync(path.join(book, createPacketPath)).subarray(0, -1)), createReceipt.packetDigest);
    assert.notEqual(relative(documentId), initialPath);
    assert.equal(fs.existsSync(path.join(book, initialPath)), false);
  }
  let savedNeighbor, earlierNodeId, earlierChapter, dormantNode;
  const added = [];
  if (splitAfterRichSave || saveAfterMove && !newParent) {
    const neighbor = await h.command('cmd.project.tree.createNode', {
      projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Соседняя глава',
    });
    const scene = await h.command('cmd.project.tree.createNode', {
      projectId, parentNodeId: neighbor.nodeId, kind: 'scene', name: 'Соседняя сцена',
    });
    await h.command('cmd.project.document.open', { projectId, nodeId: scene.nodeId });
    if (savedSceneEncoding === 'plain') await h.save('Соседняя рукопись 🪶.');
    else await h.save(composeObservablePayload({ doc: richCompanionDocument([]) }), afterText);
    savedNeighbor = scene.nodeId;
    if (saveEarlierCompanion) {
      const chapter = await h.command('cmd.project.tree.createNode', {
        projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Третья глава',
      });
      const earlier = await h.command('cmd.project.tree.createNode', {
        projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Третья сцена',
      });
      earlierNodeId = earlier.nodeId;
      earlierChapter = chapter.nodeId;
      await h.command('cmd.project.document.open', { projectId, nodeId: earlierNodeId });
      await saveWithAcknowledgment(h, 'Маяк ещё не зажёгся.');
    }
    if (dormant) {
      const chapter = await h.command('cmd.project.tree.createNode', {
        projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Эхо',
      });
      earlierChapter = chapter.nodeId;
      const { createDeterministicTreeNodeId } = await import('../../src/core/projectTreeIdentity.mjs');
      const bindingKey = 'file:' + relative(earlierChapter) + '/01_' + dormant + '.txt';
      const id = createDeterministicTreeNodeId(projectId, bindingKey);
      const record = { present: false, kind: 'scene', bindingKey };
      assert.equal(fs.existsSync(path.join(book, bindingKey.slice(5))), false);
      await changeFixtureRegistry(h, manifest, nodes => { nodes[id] = record; });
      dormantNode = { id, record };
    }
    await h.command('cmd.project.document.open', { projectId, nodeId: documentId });
  }
  const oldPath = relative(documentId);
  assert.equal(h.host.editor.documentId, documentId);
  const canonicalMovedContent = movedSceneEncoding === 'plain' ? beforeText : composeObservablePayload({ doc: richMoveDocument });
  const movedContent = movedSceneEncoding === 'noncanonical-doc-v2' ? canonicalMovedContent + '\n' : canonicalMovedContent;
  await h.save(movedContent, beforeText);
  const saved = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: path.join(book, oldPath) });
  assert.equal(saved.schemaVersion, 'yalken.project-transaction.commit.v1');
  assert.equal(saved.sceneDigest, sha(movedContent));
  const before = await readTree();
  assert.equal(before.ok, true);
  assert.equal(before.treeRevision, createReceipt?.treeRevision ?? initial.treeRevision);
  const move = await h.command('cmd.project.tree.moveNode', {
    projectId, nodeId: documentId, targetParentNodeId: destination, targetIndex: 0, expectedTreeRevision: before.treeRevision,
  });
  assert.equal(move.nodeId, documentId);
  assert.equal(move.treeRevision, before.treeRevision + 1);
  const scene = relative(documentId);
  assert.notEqual(path.dirname(oldPath), path.dirname(scene));
  assert.equal(path.dirname(scene), relative(destination));
  assert.equal(fs.existsSync(path.join(book, oldPath)), false);
  assert.equal(sha(fs.readFileSync(path.join(book, scene))), saved.sceneDigest);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
  assert.equal(tree.receipt.kind, 'move');
  assert.equal(tree.treeRevision, move.treeRevision);
  assert.equal(tree.lastMutation.canUndo, true);
  const { plan, entries } = tree.retainedPacket;
  assert.equal(plan.pathBindings.length > 1, multiple);
  if (splitAfterRichSave) {
    await exportSplitAfterMove(root, h, { projectId, documentId, book, manifest, scene, move: tree });
    return;
  }
  const sceneText = saveAfterMove && !saveNeighborAfterMove ? afterText : beforeText;
  let mixedHistory;
  if (newParent) {
    const { createDeterministicTreeNodeId } = await import('../../src/core/projectTreeIdentity.mjs');
    const chapter = await h.command('cmd.project.tree.createNode', {
      projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Новый берег',
    });
    let parentId = chapter.nodeId;
    const binding = json(manifest).treeIdentity.nodes[parentId].bindingKey;
    assert.equal(parentId, createDeterministicTreeNodeId(projectId, binding));
    if (newParent === 'foreign') {
      const foreign = createDeterministicTreeNodeId('different-owner', binding);
      await changeFixtureRegistry(h, manifest, nodes => {
        nodes[foreign] = nodes[parentId];
        delete nodes[parentId];
      });
      parentId = foreign;
    }
    const last = await addOwnedMoveScene(h, { projectId, book, parentId, name: 'B', text: afterText, rich: false });
    assert.equal(last.manifestDigest, sha(fs.readFileSync(manifest)));
    assert.equal(Object.hasOwn(JSON.parse(plan.manifestText).treeIdentity.nodes, parentId), false);
    assert.equal(Object.hasOwn(JSON.parse(plan.manifestText).treeIdentity.nodes, last.id), false);
    mixedHistory = {
      movedId: documentId, savedId: last.id, neighborId: last.id, neighborPath: last.relative,
      movedMarkerSha: sha(fs.readFileSync(path.join(book, scene + suffix))), neighborMarkerSha: last.markerSha,
      newParent: { parentId, binding, expected: chapter.nodeId },
    };
    savedNeighbor = last.id;
  } else if (saveAfterMove) {
    assert.deepEqual(plan.pathBindings.map(binding => binding.nodeId), [documentId]);
    const neighborPath = relative(savedNeighbor);
    const neighborFile = path.join(book, neighborPath);
    const movedFile = path.join(book, scene);
    const movedMarker = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: movedFile });
    const neighborMarker = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: neighborFile });
    assert.equal(movedMarker.schemaVersion, 'yalken.project-transaction.commit.v7');
    assert.equal(neighborMarker.schemaVersion, movedMarker.schemaVersion);
    assert.equal(movedMarker.transactionId, tree.receipt.transactionId);
    assert.equal(neighborMarker.transactionId, tree.receipt.transactionId);
    const savedId = saveNeighborAfterMove ? savedNeighbor : documentId;
    const savedFile = saveNeighborAfterMove ? neighborFile : movedFile;
    const retainedFile = saveNeighborAfterMove ? movedFile : neighborFile;
    const retainedBytes = fs.readFileSync(retainedFile);
    const retainedCommitBytes = fs.readFileSync(retainedFile + suffix);
    let earlierSnapshot;
    if (earlierNodeId) {
      const earlierPath = relative(earlierNodeId), file = path.join(book, earlierPath);
      const fromMove = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: file });
      assert.deepEqual([fromMove.schemaVersion, fromMove.transactionId], [movedMarker.schemaVersion, movedMarker.transactionId]);
      const opened = await h.command('cmd.project.document.open', { projectId, nodeId: earlierNodeId });
      assert.equal(opened.documentId, earlierNodeId);
      await saveWithAcknowledgment(h, earlierCompanionText);
      const marker = fs.readFileSync(file + suffix);
      const record = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: file });
      assert.deepEqual([record.schemaVersion, record.sceneDigest, record.manifestDigest],
        ['yalken.project-transaction.commit.v1', sha(earlierCompanionText), sha(fs.readFileSync(manifest))]);
      assert.notEqual(record.manifestDigest, movedMarker.manifestDigest);
      earlierSnapshot = { earlierPath, file, marker, record };
      for (let i = 0; i < additionalScenes; i++) {
        if ((i + 1) % 16 === 0) {
          const chapter = await h.command('cmd.project.tree.createNode', {
            projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Берег ' + (i + 1),
          });
          earlierChapter = chapter.nodeId;
        }
        const extra = await addOwnedMoveScene(h, { projectId, book, parentId: earlierChapter,
          name: i === 0 ? 'D' : 'D' + i, text: 'Лена на мосту 🪶 ' + i, rich: i % 2 === 0 });
        if (i === 0) assert.equal(path.basename(extra.relative), '03_D.txt');
        if ((i + 1) % 16 !== 0) assert.equal(extra.beforeDigest, added.at(-1)?.manifestDigest ?? record.manifestDigest);
        added.push(extra);
      }
    }
    if (dormantNode) {
      const item = await addOwnedMoveScene(h, { projectId, book, parentId: earlierChapter,
        name: 'echo', text: 'Новая сцена 🪶', rich: false });
      assert.equal(path.basename(item.relative), '01_echo.txt');
      added.push(item);
    }
    if (reopenDonor) {
      // Library Open persists the reconciled tree. A read-only tree query
      // alone would not put the changed Imported row into the archive.
      const id = source.nodeId;
      const nodes = json(manifest).treeIdentity.nodes;
      const original = JSON.parse(plan.manifestText).treeIdentity.nodes[id];
      assert.deepEqual(original, { bindingKey: 'file:roman/Imported', kind: 'chapter-folder', present: true });
      assert.deepEqual(nodes[id], original);
      assert.deepEqual(fs.readdirSync(path.join(book, 'roman', 'Imported')), []);
      const reopened = await h.command('cmd.project.lifecycle.open', { projectId });
      assert.equal(reopened.stage10Bootstrap?.ok, true);
      assert.deepEqual(json(manifest).treeIdentity.nodes, { ...nodes, [id]: { ...original, present: false } });
      if (reopenDonor === 'nonempty') fs.mkdirSync(path.join(book, 'roman', 'Imported', 'extra'));
    }
    if (saveNeighborAfterMove) {
      const opened = await h.command('cmd.project.document.open', { projectId, nodeId: savedId });
      assert.equal(opened.documentId, savedId);
    }
    assert.equal(h.host.editor.documentId, savedId);
    let savedContent = afterText;
    if (savedSceneEncoding !== 'plain') {
      assert.equal(savedId, savedNeighbor);
      const previous = fs.readFileSync(savedFile, 'utf8');
      assert.equal(h.host.editor.content, previous);
      const baseline = parseObservablePayload(previous);
      assert.deepEqual([baseline.issue, baseline.payloadVersion, baseline.doc, baseline.text],
        [null, 2, richCompanionDocument([]), afterText]);
      assert.equal(neighborMarker.sceneDigest, sha(previous));
      savedContent = composeObservablePayload({ doc: richCompanionDocument(['bold']) });
      if (savedSceneEncoding === 'noncanonical-doc-v2') savedContent += '\n';
      assert.notEqual(sha(savedContent), neighborMarker.sceneDigest);
      assert.equal(parseObservablePayload(savedContent).text, baseline.text);
      await saveWithAcknowledgment(h, savedContent, baseline.text);
      assert.deepEqual(fs.readFileSync(savedFile), Buffer.from(savedContent));
    } else if (earlierSnapshot) await saveWithAcknowledgment(h, afterText);
    else await h.save(afterText);
    const currentMarker = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: savedFile });
    assert.equal(currentMarker.schemaVersion, 'yalken.project-transaction.commit.v1');
    assert.equal(currentMarker.sceneDigest, sha(savedContent));
    assert.ok(currentMarker.revision > movedMarker.revision);
    assert.deepEqual(fs.readFileSync(retainedFile), retainedBytes);
    assert.deepEqual(fs.readFileSync(retainedFile + suffix), retainedCommitBytes);
    const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
    const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(h.root, 'userData', 'stage10-integrity-anchors') });
    const retained = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: retainedFile,
      verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }) });
    assert.equal(retained.schemaVersion, movedMarker.schemaVersion);
    assert.equal(retained.transactionId, tree.receipt.transactionId);
    assert.notEqual(currentMarker.manifestDigest, retained.manifestDigest);
    assert.equal(json(manifest).treeIdentity.nodes[documentId].bindingKey, 'file:' + scene);
    assert.equal(json(manifest).treeIdentity.nodes[savedNeighbor].bindingKey, 'file:' + neighborPath);
    mixedHistory = {
      movedId: documentId, savedId, neighborId: savedNeighbor, neighborPath,
      movedMarkerSha: sha(fs.readFileSync(movedFile + suffix)), neighborMarkerSha: sha(fs.readFileSync(neighborFile + suffix)),
    };
    if (earlierSnapshot) {
      const { earlierPath, file, marker, record } = earlierSnapshot;
      assert.notEqual(record.manifestDigest, currentMarker.manifestDigest);
      assert.deepEqual(fs.readFileSync(file + suffix), marker);
      assert.equal(fs.readFileSync(file, 'utf8'), earlierCompanionText);
      assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: file,
        verifyManifestContinuation: proof => authority.verifyManifestContinuation({ ...proof, projectId }) }), record);
      mixedHistory.earlier = { id: earlierNodeId, relative: earlierPath, markerSha: sha(marker), manifestDigest: record.manifestDigest };
    }
  }
  const receipt = path.basename(treeCommitPathFor(manifest));
  const packet = path.relative(book, recoveryPacketPathFor(manifest, tree.receipt.transactionId));
  const commits = entries.filter(entry => entry.role === 'sceneCommit' && entry.afterBase64 !== null).map(entry => entry.relativePath);
  const recordPaths = [receipt, packet, ...commits, ...added.map(item => item.relative + suffix)];
  if (newParent) recordPaths.push(mixedHistory.neighborPath + suffix);
  if (added.length || newParent) {
    const order = await ownedMoveOrder(h, projectId);
    const expected = [documentId, savedNeighbor];
    if (earlierNodeId) expected.push(earlierNodeId);
    assert.deepEqual(order.map(([id]) => id), [...expected, ...added.map(item => item.id)]);
    if (newParent) assert.equal(order[1][1], mixedHistory.newParent.parentId);
    if (dormantNode) {
      const { id, record } = dormantNode;
      assert.deepEqual(JSON.parse(plan.manifestText).treeIdentity.nodes[id], record);
      assert.deepEqual(json(manifest).treeIdentity.nodes[id], record);
      mixedHistory.dormant = dormantNode;
    }
    for (const { id, parentId } of added) assert.deepEqual(order.find(row => row[0] === id), [id, parentId]);
    mixedHistory.reopened = Boolean(reopenDonor);
    mixedHistory.added = added;
    mixedHistory.order = order;
  }
  if (createReceipt) {
    assert.notEqual(createPacketPath, packet);
    assert.equal(sha(fs.readFileSync(path.join(book, createPacketPath)).subarray(0, -1)), createReceipt.packetDigest);
    recordPaths.push(createPacketPath);
  }
  const records = Object.fromEntries(recordPaths.map(file => [file, sha(fs.readFileSync(path.join(book, file)))]));
  if (!multiple && !saveAfterMove) assert.equal(Object.keys(records).length, 3);
  const archiveName = 'move';
  const filePath = archiveAt(root, archiveName);
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: archiveName, confirmed: true });
  const archive = fs.readFileSync(filePath);
  assert.equal(exported.publication.writeHandleClosed, true);
  assert.equal(exported.archiveSha256, sha(archive));
  assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
  assert.equal(readProjectArchivePayload(archive).manifest.schemaVersion, archiveSchemaVersion);

  const variants = {};
  if (!multiple && !saveAfterMove) {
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
    projectId, documentId, book, scene, sceneText, records, archiveName, archiveSchemaVersion, variants, mixedHistory,
    movedSceneEncoding, savedSceneEncoding,
    archiveSha: exported.archiveSha256, root: h.root, pid: process.pid,
    ownerDirectories: [h.root, path.join(h.root, 'userData'), h.library, book].map(directory => {
      const { dev, ino } = fs.lstatSync(directory);
      return [dev, ino];
    }),
    ...(createReceipt ? { createReceipt, createPacketPath } : {}),
  }));
}

async function exportSplitAfterMove(root, h, { projectId, documentId, book, manifest, scene, move }) {
  const { buildParagraphDocumentFromText, composeObservablePayload } =
    require('../../src/core/document-content-envelope-v1.cjs');
  const left = 'Лена перенесла карту к маяку 🧭.';
  const right = 'Вторая строка ё.';
  const text = left + '\n' + right;
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(text), metaEnabled: true });
  assert.equal(h.host.editor.documentId, documentId);
  await h.save(content, text);
  const changed = await readVerifiedProjectTransaction({ manifestPath: manifest, scenePath: path.join(book, scene) });
  assert.equal(changed.schemaVersion, 'yalken.project-transaction.commit.v1');
  assert.equal(changed.sceneDigest, sha(content));
  h.host.editor = { ...h.host.editor, selectionRange: { start: left.length + 1, end: left.length + 1 },
    rootSplitBoundary: { boundaryRootIndex: 1, position: left.length + 3 } };
  const split = await h.command('cmd.project.tree.splitScene', {
    projectId, nodeId: documentId, expectedDocumentId: documentId, expectedTreeRevision: 1,
    expectedGeneration: h.host.editor.generation, expectedTreeContentPublicationId: h.host.editor.treeContentPublicationId || '',
    boundaryRootIndex: 1, name: 'Правая часть',
  });
  assert.equal(split.treeRevision, 2);
  const terminal = await readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId });
  assert.equal(terminal.lastMutation.canUndo, true);
  assert.equal(terminal.receipt.kind, 'split');
  assert.deepEqual(terminal.retainedPacket.plan.pathBindings.map(binding => binding.nodeId), [documentId]);
  assert.equal(terminal.retainedPacket.plan.createdNodeIds.length, 1);
  const markers = terminal.retainedPacket.entries.filter(entry => entry.role === 'sceneCommit' && entry.afterBase64 !== null);
  assert.equal(markers.length, 3);
  assert.equal(JSON.parse(Buffer.from(markers.find(entry => entry.relativePath === scene + suffix).beforeBase64, 'base64')).transactionId,
    changed.transactionId);
  const retained = [treeCommitPathFor(manifest),
    recoveryPacketPathFor(manifest, move.receipt.transactionId),
    recoveryPacketPathFor(manifest, terminal.receipt.transactionId),
    ...markers.map(entry => path.join(book, entry.relativePath))];
  const records = Object.fromEntries(retained.map(file => [path.relative(book, file), sha(fs.readFileSync(file))]));
  const filePath = archiveAt(root, 'split');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
  const result = await h.command('cmd.project.exportFullArchiveV1', { requestId: 'split', confirmed: true });
  assert.equal(result.archiveSha256, sha(fs.readFileSync(filePath)));
  fs.writeFileSync(path.join(root, 'donor.json'), JSON.stringify({ projectId, book, records, archiveSha: result.archiveSha256 }));
}

function archiveFixtureRoster(directory) {
  return Object.fromEntries(fs.readdirSync(directory, { recursive: true }).sort().map(relative => {
    const file = path.join(directory, relative);
    return [relative, fs.statSync(file).isDirectory() ? 'directory' : sha(fs.readFileSync(file))];
  }));
}

async function checkUnsupportedSplitCopy(root, h, donor, restore) {
  const filePath = archiveAt(root, 'split');
  const unchanged = inputGuard(donor, filePath);
  const before = archiveFixtureRoster(h.root);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  const requestId = 'split';
  const preview = await h.command('cmd.project.importFullArchiveV1', { requestId });
  assert.equal(preview.archiveManifest.projectId, donor.projectId);
  const previewRoster = archiveFixtureRoster(h.root);
  assert.deepEqual(previewRoster, before);
  const reply = await h.call('cmd.project.importFullArchiveV1', {
    requestId, confirmed: true, mode: restore ? 'restore' : 'copy', openAfterImport: false,
    ...(restore ? { restoreToLibrary: true } : {}),
  });
  unchanged();
  assert.equal(sha(fs.readFileSync(filePath)), donor.archiveSha);
  assert.equal(preview.copyAvailable, false, JSON.stringify({ previewCopyAvailable: preview.copyAvailable,
    confirmedCopyPublished: reply.value?.imported, confirmedCopyError: reply.value?.error?.code }));
  assert.equal(preview.restoreAvailable, true);
  if (restore) {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.value?.projectId, donor.projectId);
    assert.equal(reply.value?.opened, false);
    const restored = path.join(h.library, reply.value.projectName);
    const verified = await readVerifiedProjectTreeMutation({ manifestPath: manifestAt(restored), projectId: donor.projectId });
    assert.equal(verified.receipt.kind, 'split');
    assert.equal(verified.treeRevision, 2);
    for (const [file, digest] of Object.entries(donor.records)) assert.equal(sha(fs.readFileSync(path.join(restored, file))), digest);
    return;
  }
  assert.equal(reply.ok, false, JSON.stringify(reply));
  assert.equal(reply.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SPLIT_HISTORY_UNSUPPORTED');
  assert.deepEqual(archiveFixtureRoster(h.root), before);
}

async function checkUnsupportedMoveCopy(root, h, donor) {
  const filePath = archiveAt(root, donor.archiveName);
  const unchanged = inputGuard(donor, filePath);
  const before = archiveFixtureRoster(h.root);
  const fileManager = require('../../src/utils/fileManager.js');
  const writeFileAtomic = fileManager.writeFileAtomic;
  const mkdir = fs.promises.mkdir;
  let dialogs = 0, journalWrites = 0, stagingStarts = 0;
  fs.promises.mkdir = async function(target, ...args) {
    if (typeof target === 'string' && path.dirname(target) === h.library
      && /\.project-archive-import-.*\.tmp$/u.test(path.basename(target))) stagingStarts++;
    return mkdir.call(this, target, ...args);
  };
  h.dialog.showOpenDialog = async () => { dialogs++; return { canceled: false, filePaths: [filePath] }; };
  fileManager.writeFileAtomic = async (target, ...args) => {
    if (target === path.join(h.library, '.project-lifecycle-journal.v1.json')) journalWrites++;
    return writeFileAtomic(target, ...args);
  };
  const request = { requestId: 'move-mixed', mode: 'copy' };
  try {
    const preview = await h.command('cmd.project.importFullArchiveV1', request);
    assert.equal(preview.preview, true);
    assert.equal(preview.imported, false);
    assert.equal(preview.archiveManifest.projectId, donor.projectId);
    assert.equal(preview.archiveManifest.schemaVersion, donor.archiveSchemaVersion);
    assert.equal(preview.archiveManifest.archiveSha256, donor.archiveSha);
    assert.deepEqual(archiveFixtureRoster(h.root), before);
    assert.equal(journalWrites, 0);
    const confirm = { ...request, confirmed: true, openAfterImport: false, projectName: copyName };
    const reply = await h.call('cmd.project.importFullArchiveV1', confirm);
    unchanged();
    let unreadableDonorReceipts = 0;
    if (reply.value?.imported) {
      // On the protected baseline, actual publication succeeds with both donor
      // markers still active and unreadable at the destination's own path.
      const { projectId } = reply.value;
      const book = projectById(h.library, projectId);
      assert.notEqual(projectId, donor.projectId);
      const manifestPath = manifestAt(book);
      const { movedId, neighborId, neighborPath, movedMarkerSha, neighborMarkerSha } = donor.mixedHistory;
      for (const [id, relative, markerSha] of [[movedId, donor.scene, movedMarkerSha], [neighborId, neighborPath, neighborMarkerSha]]) {
        assert.equal(json(manifestPath).treeIdentity.nodes[id].bindingKey, 'file:' + relative);
        const scenePath = path.join(book, relative), marker = fs.readFileSync(scenePath + suffix);
        assert.equal(sha(marker), markerSha);
        assert.equal(JSON.parse(marker).scenePath, path.join(donor.book, relative));
        await assert.rejects(readVerifiedProjectTransaction({ manifestPath, scenePath,
          verifyManifestContinuation: () => assert.fail('Continuation cannot repair a foreign receipt binding') }),
        { code: 'E_PROJECT_TRANSACTION_COMMIT_READBACK' });
        unreadableDonorReceipts++;
      }
    }
    assert.equal(preview.copyAvailable, false, JSON.stringify({ previewCopyAvailable: preview.copyAvailable,
      confirmedCopyPublished: reply.value?.imported, confirmedCopyError: reply.value?.error?.code, unreadableDonorReceipts, journalWrites }));
    const assertRefusal = response => {
      assert.equal(response.ok, false, JSON.stringify(response));
      assert.equal(response.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_MOVE_HISTORY_UNSUPPORTED');
      assert.equal(response.value.error.details.publication.publicationOutcome, 'NOT_STARTED');
      assert.equal(response.value.error.details.cleanup, 'NO_OWNED_STAGING');
      assert.equal(stagingStarts, 0);
      assert.deepEqual(archiveFixtureRoster(h.root), before);
      assert.equal(journalWrites, 0);
      unchanged();
    };
    assertRefusal(reply);
    assert.equal(dialogs, 1);
    // A different request picks the archive again without inheriting Preview.
    assertRefusal(await h.call('cmd.project.importFullArchiveV1', { ...confirm, requestId: 'move-mixed-direct' }));
    assert.equal(dialogs, 2);
    console.log(JSON.stringify({ archiveSchemaVersion: donor.archiveSchemaVersion, movedId: donor.mixedHistory.movedId,
      savedId: donor.mixedHistory.savedId, savedSceneEncoding: donor.savedSceneEncoding,
      copyAvailable: preview.copyAvailable, journalWrites, stagingStarts }));
  } finally { fileManager.writeFileAtomic = writeFileAtomic; fs.promises.mkdir = mkdir; }
}

async function checkMixedMoveRestorePreview(root, h, donor) {
  const commandId = 'cmd.project.importFullArchiveV1';
  const original = archiveAt(root, donor.archiveName);
  const unchanged = inputGuard(donor, original);
  const archive = readProjectArchivePayload(fs.readFileSync(original));
  const stagePair = [sessionName, authorityName].map(name => stateDir + '/' + name);
  assert.ok(stagePair.every(name => archive.entries.some(row => row.relativePath === name)));
  const files = archive.entries.filter(row => !row.relativePath.startsWith(stateDir + '/'));
  const bytes = await resealGraphArchive(archive, files);
  const variant = readProjectArchivePayload(bytes);
  assert.equal(variant.manifest.schemaVersion, archive.manifest.schemaVersion);
  assert.equal(variant.manifest.project.manifestSha256, archive.manifest.project.manifestSha256);
  assert.deepEqual(variant.entries.map(row => [row.relativePath, row.sha256]),
    files.map(row => [row.relativePath, row.sha256]));
  const file = archiveAt(root, 'move-mixed-no-stage10');
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  const sealed = readArchiveTestFile(file);

  assert.deepEqual(fs.readdirSync(h.library), []);
  const targetRoot = path.join(h.library, 'Interrupted Archive Import');
  const tempRoot = targetRoot + '.project-archive-import-1-1234abcd.tmp';
  fs.mkdirSync(tempRoot);
  fs.writeFileSync(path.join(tempRoot, manifestName), files.find(row => row.relativePath === manifestName).buffer);
  const pending = { schemaVersion: 'project-lifecycle-journal.v1', commandId, projectId: 'project-' + randomUUID(),
    sourceProjectId: donor.projectId, phase: 'importing-to-temp', targetRoot, tempRoot };
  fs.writeFileSync(path.join(h.library, '.project-lifecycle-journal.v1.json'), JSON.stringify(pending) + '\n', { flag: 'wx' });
  const before = readArchiveTestTree(h.root);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  const copy = await h.command(commandId, { requestId: 'move-mixed-pending-copy', mode: 'copy' });
  assert.equal(copy.archiveManifest.archiveSha256, variant.archiveSha256);
  assert.equal(copy.copyAvailable, false);
  const restore = await h.call(commandId, { requestId: 'move-mixed-pending-restore', mode: 'restore' });
  assert.deepEqual(readArchiveTestTree(h.root), before);
  assert.deepEqual(readArchiveTestFile(file), sealed);
  unchanged();
  assert.equal(restore.ok, false, JSON.stringify({ preview: restore.value?.preview, copyAvailable: restore.value?.copyAvailable,
    restoreAvailable: restore.value?.restoreAvailable, error: restore.value?.error?.code }));
  assert.equal(restore.value?.error?.code, 'E_PROJECT_ARCHIVE_IMPORT_RECOVERY_REQUIRED');
  assert.equal(restore.value.error.details.projectId, pending.projectId);
  assert.equal(restore.value.error.details.phase, pending.phase);
  assert.equal(restore.value.error.details.objectsPreserved, true);
}

function ownedMixedMoveInput(root, h, donor) {
  const profile = path.join(h.root, 'userData');
  assert.notEqual(process.pid, donor.pid);
  assert.equal(h.root, donor.root);
  assert.equal(h.library, path.join(donor.root, 'Documents', 'craftsman'));
  assert.equal(projectById(h.library, donor.projectId), donor.book);
  assert.deepEqual([h.root, profile, h.library, donor.book].map(directory => {
    assert.equal(fs.realpathSync(directory), directory);
    const { dev, ino } = fs.lstatSync(directory);
    return [dev, ino];
  }), donor.ownerDirectories);
  const index = json(path.join(profile, 'project-library-index.v1.json'));
  const registered = index.entries.filter(row => row.projectId === donor.projectId);
  assert.equal(registered.length, 1);
  assert.deepEqual([registered[0].projectRoot, registered[0].manifestPath], [donor.book, manifestAt(donor.book)]);
  const file = archiveAt(root, donor.archiveName);
  const archive = readProjectArchivePayload(fs.readFileSync(file));
  assert.equal(archive.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.equal(archive.archiveSha256, donor.archiveSha);
  assert.equal(archive.manifest.project.projectId, donor.projectId);
  const byPath = new Map(archive.entries.map(row => [row.relativePath, row]));
  const manifest = JSON.parse(byPath.get(manifestName).buffer);
  const { movedId, neighborId, savedId, neighborPath, movedMarkerSha, neighborMarkerSha } = donor.mixedHistory;
  assert.equal(savedId, neighborId);
  assert.notEqual(savedId, movedId);
  const bindings = [[movedId, donor.scene, movedMarkerSha], [neighborId, neighborPath, neighborMarkerSha]];
  const earlier = donor.mixedHistory.earlier;
  if (earlier) bindings.push([earlier.id, earlier.relative, earlier.markerSha]);
  const added = donor.mixedHistory.added || [];
  for (const row of added) bindings.push([row.id, row.relative, row.markerSha]);
  const scenes = bindings.map(([id, relative, markerSha]) => {
    assert.deepEqual([manifest.treeIdentity.nodes[id].present, manifest.treeIdentity.nodes[id].bindingKey], [true, 'file:' + relative]);
    const body = byPath.get(relative).buffer, marker = byPath.get(relative + suffix).buffer;
    assert.equal(sha(marker), markerSha);
    assert.deepEqual(fs.readFileSync(path.join(donor.book, relative)), body);
    assert.deepEqual(fs.readFileSync(path.join(donor.book, relative + suffix)), marker);
    const record = JSON.parse(marker);
    assert.equal(record.scenePath, path.join(donor.book, relative));
    assert.equal(record.manifestPath, manifestAt(donor.book));
    assert.equal(record.sceneDigest, sha(body));
    return { id, relative, body, marker, record };
  });
  const treePath = treeCommitPathFor(manifestName);
  const receipt = JSON.parse(byPath.get(treePath).buffer);
  const packetPath = path.relative(donor.book, recoveryPacketPathFor(manifestAt(donor.book), receipt.transactionId));
  const packetBytes = byPath.get(packetPath).buffer;
  assert.deepEqual([receipt.kind, receipt.treeRevision, receipt.projectId], ['move', 1, donor.projectId]);
  assert.equal(sha(packetBytes.subarray(0, -1)), receipt.packetDigest);
  assert.equal(scenes[0].record.schemaVersion, 'yalken.project-transaction.commit.v7');
  assert.equal(scenes[0].record.transactionId, receipt.transactionId);
  assert.equal(scenes[1].record.schemaVersion, 'yalken.project-transaction.commit.v1');
  assert.equal(scenes[1].record.manifestDigest, archive.manifest.project.manifestSha256);
  if (donor.movedSceneEncoding !== 'plain' || earlier || added.length || donor.mixedHistory.newParent) {
    const [moved, saved] = scenes, packet = JSON.parse(packetBytes);
    const [binding] = packet.plan.pathBindings;
    assert.equal(packet.plan.pathBindings.length, 1);
    assert.deepEqual([packet.transactionId, binding.nodeId, binding.newNodeId, binding.toRelativePath, binding.copy],
      [receipt.transactionId, moved.id, moved.id, moved.relative, false]);
    const source = packet.entries.find(entry => entry.role === 'scene' && entry.relativePath === binding.fromRelativePath);
    const destination = packet.entries.find(entry => entry.role === 'scene' && entry.relativePath === moved.relative);
    assert.deepEqual([source.beforeBase64, source.afterBase64, destination.afterBase64],
      [moved.body.toString('base64'), null, moved.body.toString('base64')]);
    assert.equal(moved.record.manifestDigest, sha(packet.plan.manifestText));
    assert.notEqual(moved.record.manifestDigest, saved.record.manifestDigest);
    if (earlier) {
      const third = scenes[2];
      assert.equal(new Set(scenes.map(scene => scene.id)).size, 3 + added.length);
      assert.equal(new Set(scenes.map(scene => scene.record.transactionId)).size, 3 + added.length);
      assert.equal(new Set(scenes.map(scene => scene.record.manifestDigest)).size, 3 + added.length);
      assert.deepEqual([third.record.schemaVersion, third.record.manifestDigest, third.body.toString('utf8')],
        ['yalken.project-transaction.commit.v1', earlier.manifestDigest, earlierCompanionText]);
      if (donor.movedSceneEncoding === 'plain') assert.equal(moved.body.toString('utf8'), beforeText);
    }
    for (const row of added) {
      const scene = scenes.find(item => item.id === row.id);
      assert.equal(Object.hasOwn(JSON.parse(packet.plan.manifestText).treeIdentity.nodes, row.id), false);
      assert.deepEqual([scene.record.schemaVersion, scene.record.sceneDigest, scene.record.manifestDigest],
        ['yalken.project-transaction.commit.v1', row.bodySha, row.manifestDigest]);
      assert.equal(manifest.treeIdentity.nodes[row.parentId].bindingKey, 'file:' + path.dirname(row.relative));
    }
    if (donor.movedSceneEncoding !== 'plain') {
      const parsed = parseObservablePayload(moved.body.toString('utf8'));
      assert.deepEqual([parsed.version, parsed.payloadVersion, parsed.issue, parsed.doc, parsed.text],
        [2, 2, null, richMoveDocument, beforeText]);
      const canonical = composeObservablePayload({ doc: richMoveDocument });
      const ending = donor.movedSceneEncoding === 'noncanonical-doc-v2' ? '\n' : '';
      assert.deepEqual(moved.body, Buffer.from(canonical + ending));
    }
  }
  const saved = scenes[1], savedDocument = parseObservablePayload(saved.body.toString('utf8'));
  if (donor.savedSceneEncoding !== 'plain') {
    const doc = richCompanionDocument(['bold']);
    const canonical = composeObservablePayload({ doc });
    const ending = donor.savedSceneEncoding === 'noncanonical-doc-v2' ? '\n' : '';
    assert.deepEqual([savedDocument.issue, savedDocument.payloadVersion, savedDocument.doc, savedDocument.text],
      [null, 2, doc, afterText]);
    assert.deepEqual(saved.body, Buffer.from(canonical + ending));
    assert.notEqual(saved.record.manifestDigest, scenes[0].record.manifestDigest);
  } else {
    assert.deepEqual([savedDocument.version, saved.body.toString('utf8')], [1, afterText]);
  }
  const history = [sessionName, authorityName, 'recovery/project-truth.latest.v1.json'].map(name => {
    const relative = stateDir + '/' + name, row = byPath.get(relative);
    assert.ok(row, relative);
    assert.deepEqual(fs.readFileSync(path.join(donor.book, relative)), row.buffer);
    return row;
  });
  return { file, archive, scenes, history, receipts: [treePath, packetPath, ...scenes.map(scene => scene.relative + suffix)]
    .map(relative => byPath.get(relative)), packetPath };
}

// Run the same registry predicate on the literal inputs of the registered
// Preview and both Confirms, so an unrelated earlier refusal cannot mask the
// distinction between the colliding and non-colliding historical paths.
async function checkPostMoveRegistry(input, donor) {
  const { dormant, newParent, added, reopened } = donor.mixedHistory;
  if (!dormant && !newParent && !reopened) return;
  const { assertArchiveCopyMoveRegistry } = loadNativeArchiveCopyPlanner();
  const raw = name => JSON.parse(input.archive.entries.find(row => row.relativePath === name).buffer);
  const source = raw(manifestName), { plan } = raw(input.packetPath);
  const move = JSON.parse(plan.manifestText);
  let reason;
  if (reopened) {
    const [id, node] = Object.entries(move.treeIdentity.nodes).find(([, row]) => row.bindingKey === 'file:roman/Imported');
    assert.equal(node.present, true);
    assert.deepEqual(source.treeIdentity.nodes[id], { ...node, present: false });
    if (input.archive.directories.some(row => row.relativePath === 'roman/Imported/extra')) reason = 'LOCAL_COPY_MOVE_BINDING';
  } else if (newParent) {
    const { parentId, binding, expected } = newParent;
    assert.equal(source.treeIdentity.nodes[parentId].bindingKey, binding);
    assert.equal('file:' + path.dirname(input.scenes[1].relative), binding);
    if (expected !== parentId) reason = 'LOCAL_COPY_MOVE_NEW_ID';
  } else {
    const key = value => value.normalize('NFC').toLowerCase();
    const matches = Object.entries(move.treeIdentity.nodes)
      .filter(([, node]) => key(node.bindingKey) === key('file:' + added[0].relative));
    assert.deepEqual(move.treeIdentity.nodes[dormant.id], dormant.record);
    if (matches.length) {
      assert.deepEqual(matches, [[dormant.id, dormant.record]]);
      reason = 'LOCAL_COPY_MOVE_PRIOR_PATH';
    }
  }
  const check = () => assertArchiveCopyMoveRegistry(source, plan, input.archive);
  if (reason) await assert.rejects(check, { message: reason });
  else await check();
  console.log(JSON.stringify({ registration: reason || 'verified', terminal: input.scenes[1].id }));
}

async function copyOwnedMixedMove(root, h, donor) {
  const input = ownedMixedMoveInput(root, h, donor), unchanged = inputGuard(donor, input.file);
  await checkPostMoveRegistry(input, donor);
  const request = { requestId: 'owned-mixed-move', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.file] });
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  const before = archiveFixtureRoster(h.library);
  const manager = require('../../src/utils/fileManager.js'), write = manager.writeFileAtomic;
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  let wire, journalWrites = 0;
  manager.writeFileAtomic = async (target, ...args) => {
    if (target === journal) journalWrites++;
    return write(target, ...args);
  };
  try { wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false }); }
  finally { manager.writeFileAtomic = write; }
  unchanged();
  if (!wire.ok) {
    assert.deepEqual(archiveFixtureRoster(h.library), before);
    assert.equal(wire.value?.error?.details?.publication?.publicationOutcome, 'NOT_STARTED');
    assert.equal(wire.value?.error?.details?.cleanup, 'NO_OWNED_STAGING');
    assert.equal(journalWrites, 0);
  }
  assert.deepEqual([preview.copyAvailable, wire.ok], [true, true], JSON.stringify({
    ownerVerified: true, archive: preview.archiveManifest.schemaVersion, copyAvailable: preview.copyAvailable,
    sceneCount: input.scenes.length, manifestDigests: input.scenes.map(({ record }) => record.manifestDigest),
    movedPayloadVersion: parseObservablePayload(input.scenes[0].body.toString('utf8')).payloadVersion,
    savedPayloadVersion: parseObservablePayload(input.scenes[1].body.toString('utf8')).payloadVersion,
    confirmedError: wire.value?.error?.code, journalWrites,
  }));
  assert.equal(preview.collision, true);
  const { projectId, sourceProjectId, publication } = wire.value;
  assert.equal(sourceProjectId, donor.projectId);
  assert.notEqual(projectId, donor.projectId);
  assert.deepEqual([publication.publicationOutcome, publication.readbackVerified], ['PUBLISHED', true]);
  const book = projectById(h.library, projectId);
  await assertOwnedMixedMoveRecipient(book, projectId, donor, input);
  fs.writeFileSync(path.join(root, 'owned-mixed-copy.json'), JSON.stringify({ root: h.root, book, projectId, pid: process.pid }), { flag: 'wx' });
}

async function assertOwnedMixedMoveRecipient(book, projectId, donor, input, { opened = false, savedSceneId = null } = {}) {
  const manifest = json(manifestAt(book));
  assert.deepEqual([manifest.projectId, manifest.copiedFromProjectId], [projectId, donor.projectId]);
  assert.deepEqual(manifest.atlas, json(manifestAt(donor.book)).atlas);
  assert.equal(manifest.atlas.entities.lena.name, 'Лена');
  const sourceNodes = json(manifestAt(donor.book)).treeIdentity.nodes;
  // Publication retains every row. The ordinary tree reader omits an empty
  // Imported after A has moved out, retaining the same ID as inactive.
  if (opened) {
    const imported = Object.values(sourceNodes).find(row => row.bindingKey === 'file:roman/Imported');
    assert.deepEqual([imported.kind, imported.present], ['chapter-folder', !donor.mixedHistory.reopened]);
    for (const root of [book, donor.book]) assert.deepEqual(fs.readdirSync(path.join(root, 'roman', 'Imported')), []);
    imported.present = false;
  }
  assert.deepEqual(manifest.treeIdentity.nodes, sourceNodes);
  assert.equal(input.receipts.length, input.scenes.length + 2);
  assert.deepEqual(fs.readdirSync(book).filter(name => name.startsWith('.yalken-wp201.inherited-')).sort(),
    input.receipts.map(row => archiveHistoryName(row.sha256)).sort());
  for (const { id, relative, body } of input.scenes) {
    assert.deepEqual([manifest.treeIdentity.nodes[id].present, manifest.treeIdentity.nodes[id].bindingKey], [true, 'file:' + relative]);
    if (id !== savedSceneId) assert.deepEqual(fs.readFileSync(path.join(book, relative)), body);
    assert.equal(fs.existsSync(path.join(book, relative + suffix)), id === savedSceneId);
  }
  const saved = input.scenes.find(scene => scene.id === savedSceneId);
  for (const row of input.receipts) {
    if (!saved || row.relativePath !== saved.relative + suffix) {
      assert.equal(fs.existsSync(path.join(book, row.relativePath)), false);
    }
    assert.deepEqual(fs.readFileSync(path.join(book, archiveHistoryName(row.sha256))), row.buffer);
  }
  const state = path.join(book, stateDir), carrierRoot = path.join(state, 'recovery', 'import-copy-source');
  const carriers = fs.readdirSync(carrierRoot);
  assert.equal(carriers.length, 1);
  const carrier = path.join(carrierRoot, carriers[0]), provenance = json(path.join(carrier, 'provenance.v1.json'));
  assert.deepEqual([provenance.role, provenance.projectId, provenance.sourceProjectId], ['HISTORICAL_ONLY', projectId, donor.projectId]);
  assert.deepEqual(provenance.files, input.history.map(row => ({ name: path.basename(row.relativePath),
    relativePath: row.relativePath, bytes: row.buffer.length, sha256: row.sha256 })));
  assert.equal(provenance.rawPairDigest, carriers[0]);
  for (const row of input.history) {
    assert.deepEqual(fs.readFileSync(path.join(carrier, path.basename(row.relativePath))), row.buffer);
  }
  const sessionBytes = fs.readFileSync(path.join(state, sessionName));
  const authorityBytes = fs.readFileSync(path.join(state, authorityName));
  const active = JSON.parse(sessionBytes), authority = JSON.parse(authorityBytes);
  assert.deepEqual([active.projectId, authority.projectId], [projectId, projectId]);
  assert.deepEqual(Object.keys(active.coreState.data.projects), [projectId]);
  const { inspectStage10ArchiveRestoreAdmission } = await import('../../src/product/stage10MainPersistenceAdapter.mjs');
  const anchorRoot = path.join(donor.root, 'userData', 'stage10-integrity-anchors');
  const anchorCurrent = inspectStage10ArchiveRestoreAdmission({ projectId, anchorRoot, sessionBytes, authorityBytes });
  assert.equal(anchorCurrent?.(), true);
  assert.equal(fs.existsSync(path.join(book, pendingName)), false);
}

async function saveWithAcknowledgment(h, content, plainText = content) {
  const contents = h.host.window.webContents, send = contents.send, acknowledgments = [];
  contents.send = function(channel, payload) {
    if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') acknowledgments.push(payload.ack.savedGeneration);
    return send.call(this, channel, payload);
  };
  try { assert.deepEqual(await h.save(content, plainText), { ok: true }); } finally { contents.send = send; }
  assert.deepEqual(acknowledgments, [h.host.editor.generation]);
}

async function coldSaveOwnedMixedMove(root, h, donor, copy) {
  const input = ownedMixedMoveInput(root, h, donor), unchanged = inputGuard(donor, input.file);
  assert.notEqual(process.pid, copy.pid);
  assert.equal(projectById(h.library, copy.projectId), copy.book);
  await assertOwnedMixedMoveRecipient(copy.book, copy.projectId, donor, input);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.equal(opened.stage10Bootstrap?.ok, true);
  const [moved, saved, ...earlier] = input.scenes;
  if (donor.mixedHistory.order) assert.deepEqual(await ownedMoveOrder(h, copy.projectId), donor.mixedHistory.order);
  for (const scene of [moved, ...earlier, saved]) {
    const result = await h.command('cmd.project.document.open', { projectId: copy.projectId, nodeId: scene.id });
    assert.deepEqual([result.documentId, h.host.editor.projectId, h.host.editor.documentId],
      [scene.id, copy.projectId, scene.id]);
    assert.deepEqual(Buffer.from(h.host.editor.content), scene.body);
    if (scene === moved && donor.mixedHistory.order) {
      const current = await h.host.invoke('ui:workspace-query-bridge', 'query.atlasCurrentScene',
        { projectId: copy.projectId, nodeId: scene.id });
      assert.equal(current.ok, true, JSON.stringify(current.error));
      assert.ok(current.atlasCurrentScene.mentions.some(row => row.entityId === 'lena'));
    }
  }
  await assertOwnedMixedMoveRecipient(copy.book, copy.projectId, donor, input, { opened: true });
  assert.equal(h.host.editor.documentId, saved.id);
  const richSave = donor.savedSceneEncoding === 'doc-v2';
  let changed = afterText + ' Первый Save получателя.';
  let visibleText = changed;
  if (richSave) {
    const parsed = parseObservablePayload(h.host.editor.content);
    assert.deepEqual(parsed.doc, richCompanionDocument(['bold']));
    const first = parsed.doc.content[0].content[0];
    first.marks.push({ type: 'italic' });
    changed = composeObservablePayload({ doc: parsed.doc });
    visibleText = parsed.text;
    assert.notEqual(sha(changed), saved.record.sceneDigest);
  }
  await saveWithAcknowledgment(h, changed, visibleText);
  const manifestPath = manifestAt(copy.book), scenePath = path.join(copy.book, saved.relative);
  const savedBytes = fs.readFileSync(scenePath);
  assert.deepEqual(savedBytes, Buffer.from(changed));
  if (richSave) {
    const parsed = parseObservablePayload(savedBytes.toString('utf8'));
    assert.deepEqual([parsed.issue, parsed.payloadVersion, parsed.doc, parsed.text],
      [null, 2, richCompanionDocument(['bold', 'italic']), afterText]);
  }
  const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([receipt.schemaVersion, receipt.scenePath, receipt.manifestPath, receipt.revision, receipt.sceneDigest, receipt.manifestDigest],
    ['yalken.project-transaction.commit.v1', scenePath, manifestPath, h.host.editor.generation, sha(changed), sha(fs.readFileSync(manifestPath))]);
  assert.notEqual(receipt.transactionId, saved.record.transactionId);
  await assertOwnedMixedMoveRecipient(copy.book, copy.projectId, donor, input, { opened: true, savedSceneId: saved.id });
  if (donor.mixedHistory.order) assert.deepEqual(await ownedMoveOrder(h, copy.projectId), donor.mixedHistory.order);
  unchanged();
  console.log(JSON.stringify({ copyPid: copy.pid, coldPid: process.pid, movedId: moved.id, savedId: saved.id,
    ...(earlier.length ? { earlierId: earlier[0].id } : {}),
    sceneCount: input.scenes.length, order: donor.mixedHistory.order, atlas: 'lena', reopenedDonor: donor.mixedHistory.reopened,
    sourceProjectId: donor.projectId, projectId: copy.projectId, firstSave: receipt.transactionId,
    movedPayloadVersion: parseObservablePayload(input.scenes[0].body.toString('utf8')).payloadVersion,
    savedPayloadVersion: parseObservablePayload(savedBytes.toString('utf8')).payloadVersion,
    firstSaveDigest: receipt.sceneDigest, donorSavedDigest: saved.record.sceneDigest, formatOnlyFirstSave: richSave,
    movedSha256: sha(input.scenes[0].body), historicalMoveRoles: input.receipts.length, historicalStage10: input.history.length }));
}

async function confirmOwnedCopyAtAbsentJournal(h, donor, request, onBeforeJournal) {
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const anchorRoot = path.join(h.root, 'userData', 'stage10-integrity-anchors');
  const reader = fs.promises, lstat = reader.lstat, mkdir = reader.mkdir;
  const manager = require('../../src/utils/fileManager.js'), write = manager.writeFileAtomic;
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const donorLease = path.join(anchorRoot, stage10ProjectPathIdentity(donor.projectId).canonicalKey, 'project-transaction.lease');
  let destinationLease;
  let observed = false, journalWrites = 0, stagingStarts = 0, wire;
  manager.writeFileAtomic = async (target, ...args) => {
    if (target === journal) journalWrites++;
    return write(target, ...args);
  };
  reader.mkdir = async function(target, ...args) {
    if (typeof target === 'string' && path.dirname(target) === h.library
      && /\.project-archive-import-.*\.tmp$/u.test(path.basename(target))) stagingStarts++;
    const result = await mkdir.call(this, target, ...args);
    if (typeof target === 'string' && target.startsWith(anchorRoot + path.sep) && target !== donorLease
      && path.basename(target) === 'project-transaction.lease') destinationLease = target;
    return result;
  };
  reader.lstat = async function(target, ...args) {
    try { return await lstat.call(this, target, ...args); }
    catch (error) {
      // The first journal writer has sampled absence under the destination lease.
      if (target === journal && error.code === 'ENOENT' && !observed && destinationLease && fs.existsSync(destinationLease)) {
        observed = true;
        onBeforeJournal();
      }
      throw error;
    }
  };
  try { wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false }); }
  finally { reader.lstat = lstat; reader.mkdir = mkdir; manager.writeFileAtomic = write; }
  return { wire, observed, journalWrites, stagingStarts };
}

function assertOwnedCopyStaleBeforeJournal({ wire, observed, journalWrites, stagingStarts }) {
  assert.deepEqual([observed, journalWrites, stagingStarts, wire.ok, wire.value?.error?.code],
    [true, 0, 0, false, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE'], JSON.stringify(wire));
  const { publication, cleanup } = wire.value.error.details;
  assert.deepEqual([publication.publicationOutcome, publication.namePublished, cleanup],
    ['NOT_STARTED', false, 'NO_OWNED_STAGING']);
}

async function rejectOwnedMixedMovePacketSwap(root, h, donor) {
  const input = ownedMixedMoveInput(root, h, donor), unchanged = inputGuard(donor, input.file);
  const request = { requestId: 'owned-mixed-move-packet-swap', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.file] });
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.equal(preview.copyAvailable, true);
  const packet = path.join(donor.book, input.packetPath), original = readArchiveTestFile(packet);
  const libraryBefore = archiveFixtureRoster(h.library);
  const result = await confirmOwnedCopyAtAbsentJournal(h, donor, request, () => {
    unchanged();
    const replacement = packet + '.synthetic-swap';
    fs.writeFileSync(replacement, original.bytes, { flag: 'wx', mode: Number(original.identity.mode & 0o777n) });
    fs.renameSync(replacement, packet);
    assert.notEqual(fs.lstatSync(packet, { bigint: true }).ino, original.identity.ino);
  });
  assertOwnedCopyStaleBeforeJournal(result);
  assert.deepEqual(fs.readFileSync(packet), original.bytes);
  assert.equal(sha(fs.readFileSync(input.file)), donor.archiveSha);
  assert.deepEqual(archiveFixtureRoster(h.library), libraryBefore);
  console.log(JSON.stringify({ equalBytePacketInodeSwaps: 1, journalWrites: result.journalWrites, code: result.wire.value.error.code }));
}

async function rejectEarlierCompanionStaleTransition(root, h, donor, edgeIndex) {
  const input = ownedMixedMoveInput(root, h, donor), unchanged = inputGuard(donor, input.file);
  const [moved, saved, earlier, added] = input.scenes;
  const manifestPath = manifestAt(donor.book), projectId = donor.projectId;
  const [moveDigest, earlierDigest, finalDigest] = [moved, earlier, saved].map(scene => scene.record.manifestDigest);
  const anchorRoot = path.join(h.root, 'userData', 'stage10-integrity-anchors');
  const transitions = path.join(anchorRoot, 'manifest-transitions', sha(projectId + '\0' + manifestPath));
  const digests = [moveDigest, earlierDigest];
  if (added) digests.push(donor.mixedHistory.added[0].createDigest, added.record.manifestDigest);
  const chain = [...digests, finalDigest];
  const edges = digests.map((previousHash, index) => {
    const nextHash = chain[index + 1];
    const file = path.join(transitions, previousHash, nextHash + '.json');
    const original = readArchiveTestFile(file);
    assert.deepEqual(JSON.parse(original.bytes), {
      schemaVersion: 'yalken.manifest-transition.v1', projectId, targetPath: manifestPath, previousHash, nextHash,
    });
    return { file, original };
  });
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot });
  const origins = [moveDigest, earlierDigest];
  if (added) origins.push(added.record.manifestDigest);
  const captures = await Promise.all(origins.map(fromDigest =>
    authority.verifyManifestContinuation({ projectId, manifestPath, fromDigest, toDigest: finalDigest, captureCurrent: true })));
  assert.deepEqual(captures.map(proof => [proof.ok, proof.isCurrent?.()]), origins.map(() => [true, true]));

  const request = { requestId: 'owned-earlier-companion-stale-edge', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.file] });
  const libraryBefore = archiveFixtureRoster(h.library);
  const open = fs.promises.open, lstatSync = fs.lstatSync;
  const opens = edges.map(() => 0);
  const syncStats = edges.map(() => 0);
  let changedInode = false, independentCurrent, previewCounts, result, opensAtJournal, recheckedStats;
  try {
    fs.promises.open = function(file, ...args) {
      const index = edges.findIndex(edge => edge.file === file);
      if (index >= 0) opens[index]++;
      return open.call(this, file, ...args);
    };
    fs.lstatSync = function(file, ...args) {
      const stat = lstatSync.call(this, file, ...args);
      const index = edges.findIndex(edge => edge.file === file);
      if (index >= 0) syncStats[index]++;
      if (!changedInode || index !== edgeIndex) return stat;
      assert.equal(stat.ino, edges[index].original.identity.ino);
      // Change only the observed inode; the authority reads actual bytes and paths.
      stat.ino += 1n;
      return stat;
    };
    Module.syncBuiltinESMExports();
    const preview = await h.command('cmd.project.importFullArchiveV1', request);
    assert.equal(preview.copyAvailable, true);
    previewCounts = opens.slice();
    opens.fill(0);
    let statsAtJournal;
    result = await confirmOwnedCopyAtAbsentJournal(h, donor, request, () => {
      unchanged();
      opensAtJournal = opens.slice();
      changedInode = true;
      independentCurrent = captures.map(proof => proof.isCurrent());
      statsAtJournal = syncStats.slice();
    });
    assertOwnedCopyStaleBeforeJournal(result);
    recheckedStats = syncStats.map((count, index) => count - statsAtJournal[index]);
    assert.ok(recheckedStats[edgeIndex] > 0);
    assert.deepEqual(opens, opensAtJournal);
    assert.deepEqual(independentCurrent, added ? [false, false, true] : [false, edgeIndex === 0]);
    const counts = added ? [1, 2, 2, 3] : [1, 2];
    assert.deepEqual([previewCounts, opensAtJournal], [counts, counts]);
  } finally {
    fs.promises.open = open;
    fs.lstatSync = lstatSync;
    Module.syncBuiltinESMExports();
  }
  unchanged();
  for (const { file, original } of edges) assert.deepEqual(readArchiveTestFile(file), original);
  assert.deepEqual(archiveFixtureRoster(h.library), libraryBefore);
  console.log(JSON.stringify({ staleTransition: added ? 'C_TO_X' : edgeIndex === 0 ? 'A_TO_C' : 'C_TO_B',
    independentCurrent, previewOpens: previewCounts, confirmOpens: opensAtJournal,
    afterJournalReadOpens: 0, recheckedStats, journalWrites: result.journalWrites, stagingStarts: result.stagingStarts,
    code: result.wire.value.error.code }));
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
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  if (phase === 'move') {
    assert.equal(preview.archiveManifest.schemaVersion, ARCHIVE_SCHEMA_VERSION_V2);
    assert.equal(preview.copyAvailable, true);
  }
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
    if (phase === 'move-multi') {
      assert.notEqual(projectId, donor.projectId);
      assert.equal(json(manifest).copiedFromProjectId, donor.projectId);
      assert.equal(donor.createReceipt.projectId, donor.projectId);
      assert.equal(sha(fs.readFileSync(path.join(book, donor.createPacketPath)).subarray(0, -1)), donor.createReceipt.packetDigest);
      const { LOCATION_FILENAME } = require('../../src/core/project-location-v1.cjs');
      const isUnchanged = name => name !== manifestName && name !== LOCATION_FILENAME
        && name !== stateDir && !name.startsWith(stateDir + '/');
      const rawSource = Object.entries(archiveFixtureRoster(donor.book)).filter(([name]) => isUnchanged(name));
      const rawCopy = Object.entries(archiveFixtureRoster(book)).filter(([name]) => isUnchanged(name));
      assert.deepEqual(rawCopy, rawSource);
      await assert.rejects(readVerifiedProjectTreeMutation({ manifestPath: manifest, projectId }),
        { code: 'E_TREE_COHORT_RECEIPT' });
    }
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

const reviewScene = 'roman/Imported/0001 Imported DOCX.txt';
const reviewComments = '.yalken/word-review/non-text-return-state.v1.json';
const reviewNotes = 'notes.craftsman.json';
const reviewCommentDatesUtc = ['2026-10-17T09:02:01Z', '2026-10-17T09:02:11Z',
  '2026-10-17T09:02:21Z', '2026-10-17T09:02:31Z'];
const reviewMembers = [manifestName, reviewScene, reviewScene + suffix, reviewComments, reviewNotes];
const reviewStateAt = (root, name) => path.join(root, 'review-' + name + '.json');

function projectById(library, projectId) {
  const books = fs.readdirSync(library).map(name => path.join(library, name))
    .filter(book => fs.existsSync(manifestAt(book)) && json(manifestAt(book)).projectId === projectId);
  assert.equal(books.length, 1);
  return books[0];
}

function reviewHashes(book, hasNotes = true) {
  return Object.fromEntries(reviewMembers.filter(name => hasNotes || name !== reviewNotes)
    .map(name => [name, sha(fs.readFileSync(path.join(book, name)))]));
}

async function openReviewedScene(h, { projectId, documentId, book }) {
  const opened = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(opened.projectId, projectId);
  assert.equal(h.host.editor.documentId, documentId);
  assert.equal(h.host.editor.projectId, projectId);
  assert.equal(json(manifestAt(book)).treeIdentity.nodes[documentId].bindingKey, 'file:' + reviewScene);
  assert.deepEqual(Buffer.from(h.host.editor.content), fs.readFileSync(path.join(book, reviewScene)));
}

async function readReviewedScene(h, { projectId, book }, hasNotes = true, hasLedger = true) {
  const query = (id, input) => h.host.invoke('ui:workspace-query-bridge', id, input);
  const review = await query('query.reviewSurface', {});
  const notes = await query('query.projectNotes', { projectId, scope: 'manuscript' });
  const { commentAuthoring: comments, pendingRevisions: pending } = review.reviewSurface;
  assert.equal(comments.available, true, JSON.stringify({ comments, pending, notes }));
  assert.equal(pending.available, true, JSON.stringify(pending));
  if (hasNotes) assert.equal(notes.state, 'ready', JSON.stringify(notes));
  else assert.deepEqual(notes.notes, []);
  assert.equal(comments.projectId, projectId);
  assert.equal(pending.projectId, projectId);
  const storedComments = json(path.join(book, reviewComments));
  assert.equal(storedComments.projectId, projectId);
  const storedNotes = hasNotes ? json(path.join(book, reviewNotes)) : null;
  if (storedNotes) {
    assert.equal(storedNotes.projectId, projectId);
    assert.equal(storedNotes.notes.length, 1);
  }
  assert.equal(comments.expectedStateSha256, sha(fs.readFileSync(path.join(book, reviewComments))));
  assert.equal(comments.expectedSceneSha256, sha(fs.readFileSync(path.join(book, reviewScene))));
  assert.equal(comments.threads.length, 3);
  const { projectId: _commentsProject, ...commentData } = storedComments;
  const { projectId: _notesProject, ...noteData } = storedNotes || {};
  if (!hasLedger) {
    const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
    const revisions = require('../../src/core/word-pending-text-revisions-v1.cjs');
    const parsed = parseObservablePayload(fs.readFileSync(path.join(book, reviewScene), 'utf8'));
    assert.equal(parsed.issue, null);
    assert.equal(parsed.payloadVersion, 3);
    assert.equal(Object.hasOwn(parsed.doc.attrs || {}, revisions.KEY), false);
    assert.equal(revisions.readLedger(parsed.doc), null);
    assert.equal(pending.hasHistory, false);
    assert.equal(fs.existsSync(path.join(book, reviewNotes)), false);
    return { threads: comments.threads, commentData };
  }
  return {
    current: pending.current, original: pending.original, revisions: pending.revisions,
    canUndo: pending.canUndo, canRedo: pending.canRedo,
    threads: comments.threads, commentData, noteData: storedNotes ? noteData : null,
  };
}

async function saveReviewedScene(h) {
  const acks = [];
  const web = h.host.window.webContents, send = web.send;
  web.send = function(channel, payload) {
    if (channel === 'set-dirty' && payload.ack) acks.push(payload.ack);
    return send.call(this, channel, payload);
  };
  try {
    await h.command('cmd.project.save', {});
    assert.ok(acks.some(ack => ack.kind === 'SAVED' && ack.savedGeneration === h.host.editor.generation),
      JSON.stringify(acks));
  } finally {
    web.send = send;
  }
}

async function writeReviewedDocxFixture(fixture, hasNotes, hasLedger) {
  const bytes = fs.readFileSync(path.join(__dirname, '../fixtures/docx-pending-deleted-comment-import.docx'));
  if (hasNotes) {
    fs.writeFileSync(fixture, bytes);
    return;
  }
  const { extractDocxReviewTransportPackagePartsFromZipBytes } = await import('../../src/io/revisionBridge/index.mjs');
  const { parts: original } = extractDocxReviewTransportPackagePartsFromZipBytes({ bytes });
  const parts = { ...original };
  const removals = [
    ['word/document.xml', /<w:r><w:footnoteReference w:id="7"\/><\/w:r>/u],
    ['word/_rels/document.xml.rels', /<Relationship[^>]+Target="footnotes\.xml"\/>/u],
    ['[Content_Types].xml', /<Override PartName="\/word\/footnotes\.xml"[^>]+\/>/u],
  ];
  for (const [name, pattern] of removals) {
    assert.match(parts[name], pattern);
    parts[name] = parts[name].replace(pattern, '');
  }
  assert.ok(parts['word/footnotes.xml']);
  delete parts['word/footnotes.xml'];
  if (!hasLedger) {
    const name = 'word/document.xml';
    const trackedRuns = [
      [/<w:ins w:id="10"[^>]*>(<w:r><w:t>ВСТАВКА😀<\/w:t><\/w:r>)<\/w:ins>/gu, '$1'],
      [/<w:del w:id="11"[^>]*><w:r><w:delText>(УДАЛЕНИЕ🧭)<\/w:delText><\/w:r><\/w:del>/gu, '<w:r><w:t>$1</w:t></w:r>'],
    ];
    for (const [pattern, replacement] of trackedRuns) {
      assert.equal([...parts[name].matchAll(pattern)].length, 1);
      parts[name] = parts[name].replace(pattern, replacement);
    }
    const firstRun = '<w:r><w:t>Одинаковая фраза: повтор 🧭.</w:t></w:r>';
    assert.equal(parts[name].split(firstRun).length, 2);
    parts[name] = parts[name].replace(firstRun, firstRun.replace('<w:r>',
      '<w:r><w:rPr><w:lang w:val="en-US" w:eastAsia="en-US" w:bidi="en-US"/></w:rPr>'));
    const anchors = xml => xml.match(/<w:comment(?:RangeStart|RangeEnd|Reference) w:id="\d+"\/>/gu);
    assert.equal(anchors(parts[name]).length, 9);
    assert.deepEqual(anchors(parts[name]), anchors(original[name]));
    assert.doesNotMatch(parts[name], /<w:(?:ins|del|delText|footnoteReference)\b/u);
    for (const member of Object.keys(original)) {
      if (member !== 'word/footnotes.xml' && !removals.some(([changed]) => changed === member)) {
        assert.equal(parts[member], original[member], member);
      }
    }
    const commentPart = 'word/comments.xml';
    const namespace = ' xmlns:w16du="http://schemas.microsoft.com/office/word/2023/wordml/word16du"';
    const wordIds = [];
    parts[commentPart] = original[commentPart].replace('<w:comments ', '<w:comments' + namespace + ' ')
      .replace(/<w:comment w:id="([0-3])"/gu, (entry, id) => {
        wordIds.push(Number(id));
        return entry + ' w16du:dateUtc="' + reviewCommentDatesUtc[id] + '"';
      });
    assert.deepEqual(wordIds, [0, 1, 2, 3]);
    assert.equal(parts[commentPart].replace(namespace, '').replace(/ w16du:dateUtc="[^"]*"/gu, ''),
      original[commentPart]);
  }
  const output = buildZipArchive(Object.entries(parts).map(([archivePath, xml]) => (
    { archivePath, buffer: Buffer.from(xml) }
  )));
  if (!hasLedger) assert.deepEqual({ ...extractDocxReviewTransportPackagePartsFromZipBytes({ bytes: output }).parts }, parts);
  fs.writeFileSync(fixture, output);
}

const reviewSynopsis = 'Синопсис у маяка 🧭';

async function readSynopsisInspector(h, { projectId, documentId, book }, expectedSynopsis) {
  const view = await h.host.invoke('ui:workspace-query-bridge', 'query.metadataInspector',
    { projectId, nodeId: documentId });
  assert.equal(view.state, 'ready', JSON.stringify(view));
  assert.equal(view.context.projectId, projectId);
  assert.equal(view.context.nodeId, documentId);
  assert.equal(view.contentHash, sha(fs.readFileSync(path.join(book, reviewScene))));
  assert.equal(view.metadata.synopsis, expectedSynopsis);
  return view;
}

async function writeReviewedSynopsis(h, subject) {
  const { projectId, documentId, book } = subject;
  const scenePath = path.join(book, reviewScene);
  const sceneBefore = fs.readFileSync(scenePath);
  const commentsBefore = fs.readFileSync(path.join(book, reviewComments));
  const { composeMetaBlock, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const before = parseObservablePayload(sceneBefore.toString('utf8'));
  assert.equal(before.hasMetaBlock, false);
  assert.equal(before.hasCardsBlock, false);
  assert.equal(before.doc.attrs, undefined);
  const inspector = await readSynopsisInspector(h, subject, '');
  const metadata = { ...inspector.metadata, synopsis: reviewSynopsis };
  const update = await h.command('cmd.project.metadata.update',
    { projectId, nodeId: documentId, baselineHash: inspector.contentHash, metadata });
  assert.equal(update.updated, true, JSON.stringify(update));
  assert.equal(update.receipt.contentHashBefore, sha(sceneBefore));
  assert.equal(update.receipt.recovery.snapshotHashMatchesInput, true);
  const sceneAfter = fs.readFileSync(scenePath);
  assert.deepEqual(sceneAfter, Buffer.concat([Buffer.from(composeMetaBlock(true, metadata) + '\n\n'), sceneBefore]));
  assert.equal(update.receipt.contentHashAfter, sha(sceneAfter));
  assert.deepEqual(fs.readFileSync(path.join(book, reviewComments)), commentsBefore);
  const receipt = await readVerifiedProjectTransaction({ manifestPath: manifestAt(book), scenePath });
  assert.equal(receipt.sceneDigest, sha(sceneAfter));
  assert.equal(receipt.commentState.afterDigest, sha(commentsBefore));
  const bucket = path.join('backups', sha(receipt.scenePath));
  const [backup, companion] = fs.readdirSync(path.join(book, bucket)).sort();
  assert.match(backup.slice(0, 14), /^\d{13}_$/u);
  assert.equal(backup.slice(14), path.basename(scenePath));
  assert.equal(companion, 'meta.json');
  assert.equal(fs.readdirSync(path.join(book, bucket)).length, 2);
  const bodyName = path.join(bucket, backup), metaName = path.join(bucket, companion);
  assert.deepEqual(fs.readFileSync(path.join(book, bodyName)), sceneBefore);
  assert.deepEqual(fs.readFileSync(path.join(book, metaName)),
    Buffer.from(JSON.stringify({ originalPath: receipt.scenePath, baseName: path.basename(scenePath) }, null, 2)));
  return { bodyName, metaName };
}

async function createReviewedArchive(root, h, hasNotes = true, hasLedger = true, hasSynopsis = false) {
  const fixture = path.join(root, 'original.docx');
  await writeReviewedDocxFixture(fixture, hasNotes, hasLedger);
  const fixtureSha = sha(fs.readFileSync(fixture));
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] });
  const [{ createCommandRegistry }, { createCommandRunner }, { runCommandThroughBus }, { registerProjectCommands, COMMAND_IDS }]
    = await Promise.all(['registry.mjs', 'runCommand.mjs', 'commandBusGuard.mjs', 'projectCommands.mjs']
      .map(file => import('../../src/renderer/commands/' + file)));
  const registry = createCommandRegistry();
  registerProjectCommands(registry, { electronAPI: { invokeUiCommandBridge: ({ commandId, payload }) => h.call(commandId, payload) } });
  const runner = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const input = payload => runCommandThroughBus(runner, COMMAND_IDS.PROJECT_IMPORT_DOCX_V1, payload, { route: 'command.bus' });
  const request = { requestId: 'archive-copy-reviewed-docx', target: 'new-project', editorMode: 'tiptap' };
  const preview = await input(request);
  assert.equal(preview.value?.newProjectPreview?.ok, true, JSON.stringify(preview));
  const imported = await input({ ...request, accept: true, docxImportPreviewRef: preview.value.docxImportPreviewRef });
  assert.equal(imported.value?.projectCreated, true, JSON.stringify(imported));
  const { projectId } = imported.value, book = projectById(h.library, projectId);
  const { documentId } = await h.command('cmd.project.lifecycle.open', { projectId });
  const { reviewSurface } = await h.host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  const pending = reviewSurface.pendingRevisions;
  assert.equal(pending.available, true, JSON.stringify(pending));
  if (hasLedger) {
    const insertion = pending.revisions.find(item => item.operation === 'insert' && item.text === 'ВСТАВКА😀');
    assert.equal(insertion.state, 'pending');
    const decision = await h.command('cmd.project.review.decidePendingRevision', {
      projectId, sceneId: reviewScene, subjectId: pending.subjectId,
      expectedSceneSha256: pending.expectedSceneSha256, action: 'accept', revisionId: insertion.id,
    });
    assert.equal(decision.receipt?.success, true, JSON.stringify(decision));
  } else {
    await readReviewedScene(h, { projectId, book }, hasNotes, hasLedger);
    assert.equal(fs.existsSync(path.join(book, reviewScene + suffix)), false);
  }
  let synopsisBackup = null;
  if (hasSynopsis) synopsisBackup = await writeReviewedSynopsis(h, { projectId, documentId, book });
  else await saveReviewedScene(h);
  const views = await readReviewedScene(h, { projectId, book }, hasNotes, hasLedger);
  if (hasLedger) {
    assert.deepEqual(views.revisions.map(row => [row.operation, row.state]), [['insert', 'accepted'], ['delete', 'pending']]);
    assert.equal(views.canUndo, true);
  } else {
    const receipt = await readVerifiedProjectTransaction({ manifestPath: manifestAt(book), scenePath: path.join(book, reviewScene) });
    assert.equal(receipt.commentState.afterDigest, sha(fs.readFileSync(path.join(book, reviewComments))));
    const messages = views.commentData.threads.flatMap(thread => thread.messages);
    assert.deepEqual(messages.map(message => message.provenance), [0, 3, 1, 2].map(id => ({
      author: 'Читатель',
      date: '2026-10-17T09:02:00Z',
      dateUtc: reviewCommentDatesUtc[id],
    })));
  }
  const repeat = views.commentData.threads.find(thread => thread.messages[0].body === 'Именно второй повтор');
  assert.equal(repeat.anchor.paragraphIndex, 3);
  assert.equal(repeat.anchor.selectedText, 'повтор 🧭');
  if (!hasLedger) assert.equal(repeat.anchor.startUtf16, 18);
  assert.deepEqual(views.commentData.threads.find(thread => thread.messages[0].body === 'Обсуждение вставки')
    .messages.map(message => message.body), ['Обсуждение вставки', 'Ответ к вставке']);
  const marker = json(path.join(book, reviewScene + suffix));
  assert.equal(marker.schemaVersion, 'yalken.project-transaction.commit.v4');
  assert.equal(marker.commentState.mode, 'SAFE_ANCHOR_REBASE_V1');
  const raw = fs.readFileSync(path.join(book, reviewScene), 'utf8');
  const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const { noteProjection } = require('../../src/core/word-pending-text-revisions-v1.cjs');
  const parsed = parseObservablePayload(raw);
  assert.equal(parsed.issue, null);
  assert.equal(noteProjection(parsed.doc)?.length || 0, hasNotes ? 1 : 0);
  assert.equal(fs.existsSync(path.join(book, reviewNotes)), hasNotes);
  const hashes = reviewHashes(book, hasNotes);
  const archive = archiveAt(root, 'review');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: archive });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: 'review-donor', confirmed: true });
  assert.equal(exported.publication.writeHandleClosed, true);
  assert.equal(sha(fs.readFileSync(archive)), exported.archiveSha256);
  assert.deepEqual(reviewHashes(book, hasNotes), hashes);
  fs.writeFileSync(reviewStateAt(root, 'donor'), JSON.stringify({
    projectId, documentId, book, root: h.root, archive, archiveSha: exported.archiveSha256,
    fixture, fixtureSha, views, hashes, transactionId: marker.transactionId,
    ...(hasSynopsis ? { synopsisBackup } : {}),
  }));
}

async function importReviewedArchive(h, archive, mode, requestId, openAfterImport = false) {
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [archive] });
  const request = { requestId, mode };
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.ok(preview.archiveManifest.projectId);
  return h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport, projectName: copyName });
}

async function rejectSynopsisBackupArchives(root, h, donor) {
  const { bodyName, metaName } = donor.synopsisBackup;
  const books = fs.readdirSync(h.library).sort();
  const profile = path.join(h.root, 'userData');
  const profileEntries = fs.readdirSync(profile).sort();
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  let journalWrites = 0;
  storage.writeFileAtomic = function(file, content) {
    if (file === journal) journalWrites++;
    return write.call(this, file, content);
  };
  const variants = {
    'wrong-owner': book => {
      const file = path.join(book, metaName);
      const meta = json(file);
      meta.originalPath = path.join(root, path.basename(meta.originalPath));
      fs.writeFileSync(file, JSON.stringify(meta, null, 2));
    },
    'wrong-bucket': book => {
      const folder = path.join(book, path.dirname(metaName));
      fs.renameSync(folder, path.join(path.dirname(folder), 'f'.repeat(64)));
    },
    'wrong-body': book => fs.appendFileSync(path.join(book, bodyName), '\n'),
    'missing-companion': book => fs.unlinkSync(path.join(book, metaName)),
    'missing-body': book => fs.unlinkSync(path.join(book, bodyName)),
    'extra-backup': book => {
      const duplicate = path.join(path.dirname(bodyName), '1780000000000_' + path.basename(reviewScene));
      fs.copyFileSync(path.join(book, bodyName), path.join(book, duplicate), fs.constants.COPYFILE_EXCL);
    },
  };
  try {
    for (const [id, mutate] of Object.entries(variants)) {
      const book = path.join(root, id);
      fs.cpSync(donor.book, book, { recursive: true });
      mutate(book);
      const archive = archiveAt(root, id);
      const { buffer } = await buildProjectArchiveBuffer(book);
      fs.writeFileSync(archive, buffer);
      const wire = await importReviewedArchive(h, archive, 'copy', id);
      assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_REVIEW_UNSUPPORTED', JSON.stringify({ id, wire }));
      assert.equal(journalWrites, 0);
      assert.deepEqual(fs.readdirSync(h.library).sort(), books);
      assert.deepEqual(fs.readdirSync(profile).sort(), profileEntries);
      assert.equal(fs.existsSync(journal), false);
      assert.deepEqual(fs.readFileSync(archive), buffer);
    }
  } finally {
    storage.writeFileAtomic = write;
  }
  console.log(JSON.stringify({ invalidSynopsisBackups: Object.keys(variants), journalWrites }));
}

async function rejectMixedReviewedArchives(root, h, donor, hasNotes = true) {
  const documentsBefore = fs.readdirSync(h.library);
  const profile = path.join(h.root, 'userData');
  const profileBefore = fs.readdirSync(profile);
  const markerName = reviewScene + suffix;
  const replaceJson = (name, changes) => book => JSON.stringify({ ...json(path.join(book, name)), ...changes });
  const incompatible = 'E_PROJECT_ARCHIVE_COPY_REVIEW_UNSUPPORTED';
  const variants = hasNotes ? [
    ['missing-comments', reviewComments, () => null, incompatible],
    ['missing-notes', reviewNotes, () => null, incompatible],
    ['missing-both-annotations', reviewComments, book => {
      fs.unlinkSync(path.join(book, reviewNotes));
      return null;
    }, incompatible],
    ['foreign-notes', reviewNotes, replaceJson(reviewNotes, { projectId: 'foreign-project' }), incompatible],
    ['foreign-note-attachment', reviewNotes, book => {
      const notes = json(path.join(book, reviewNotes));
      notes.notes[0].attachment = { scope: 'scene', sceneId: 'foreign-scene' };
      return JSON.stringify(notes);
    }, incompatible],
    ['tampered-marker', markerName, replaceJson(markerName, { sceneDigest: 'f'.repeat(64) }), incompatible],
    ['mixed-tree', path.basename(treeCommitPathFor(manifestName)), book => fs.readFileSync(path.join(book, markerName)), incompatible],
    ['mixed-word', '.yalken/recovery/non-text-return-state.v1.json', book => fs.readFileSync(path.join(book, reviewComments)), incompatible],
    ['aliased-notes', 'Notes.craftsman.json', book => fs.readFileSync(path.join(book, reviewNotes)), incompatible],
    ['aliased-history', archiveHistoryName(donor.hashes[markerName]).toUpperCase(), () => 'Independent attachment',
      'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION'],
  ] : [
    ['missing-comments', reviewComments, () => null, incompatible],
    ['missing-marker', markerName, () => null, incompatible],
    ['foreign-comments', reviewComments, replaceJson(reviewComments, { projectId: 'foreign-project' }), incompatible],
    ['aliased-notes-file', 'Notes.craftsman.json', () => '{}', incompatible],
    ['aliased-notes-directory', 'NOTES.CRAFTSMAN.JSON', () => undefined, incompatible],
    ['pending-scene', pendingName, book => fs.readFileSync(path.join(book, markerName)), incompatible],
  ];
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const written = [];
  storage.writeFileAtomic = function(file, content) {
    if (file === journal) written.push(file);
    return write.call(this, file, content);
  };
  try {
    for (const [id, member, replacement, refusal] of variants) {
      const clone = path.join(root, id);
      fs.cpSync(donor.book, clone, { recursive: true });
      const target = path.join(clone, member);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const bytes = replacement(clone);
      if (id === 'aliased-notes') fs.unlinkSync(path.join(clone, reviewNotes));
      if (bytes === undefined) fs.mkdirSync(target);
      else if (bytes === null) fs.unlinkSync(target);
      else fs.writeFileSync(target, bytes);
      const archive = archiveAt(root, id);
      fs.writeFileSync(archive, (await buildProjectArchiveBuffer(clone)).buffer);
      const archiveSha = sha(fs.readFileSync(archive));
      const wire = await importReviewedArchive(h, archive, 'copy', id);
      assert.equal(wire.value?.error?.code, refusal, JSON.stringify({ id, wire }));
      assert.deepEqual(written, []);
      assert.deepEqual(fs.readdirSync(h.library), documentsBefore);
      assert.deepEqual(fs.readdirSync(profile), profileBefore);
      assert.equal(sha(fs.readFileSync(archive)), archiveSha);
    }
    const selectedZip = archiveAt(root, 'review-preview-source');
    fs.copyFileSync(donor.archive, selectedZip);
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selectedZip] });
    const request = { requestId: 'review-preview-source', mode: 'copy' };
    await h.command('cmd.project.importFullArchiveV1', request);
    fs.copyFileSync(archiveAt(root, 'missing-comments'), selectedZip);
    const stale = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true });
    assert.equal(stale.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(stale));
    assert.deepEqual(written, []);
    assert.deepEqual(fs.readdirSync(h.library), documentsBefore);
  } finally {
    storage.writeFileAtomic = write;
  }
  console.log(JSON.stringify({ reviewedCopyRefusals: variants.map(([id, , , code]) => ({ id, code })),
    changedPreview: 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', journalWrites: written.length }));
}

async function refuseChangedReviewedStaging(h, donor) {
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  let substituted;
  storage.writeFileAtomic = async function(file, content) {
    const result = await write.call(this, file, content);
    if (result.success && file.startsWith(h.library + path.sep) && file.endsWith(path.sep + reviewNotes)) {
      assert.match(path.dirname(file), /project-archive-import/u);
      assert.equal(substituted, undefined);
      const value = JSON.parse(content);
      assert.notEqual(value.projectId, donor.projectId);
      value.notes[0].body += ' Подмена только в синтетическом staging.';
      fs.writeFileSync(file, JSON.stringify(value));
      substituted = file;
    }
    return result;
  };
  try {
    const wire = await importReviewedArchive(h, donor.archive, 'copy', 'reviewed-staging-readback');
    assert.ok(substituted);
    assert.equal(wire.value?.error?.reason, 'PROJECT_ARCHIVE_IMPORT_RAW_READBACK_MISMATCH', JSON.stringify(wire));
    assert.equal(wire.value?.error?.details?.publication?.namePublished, false);
    assert.equal(fs.existsSync(path.join(h.library, copyName)), false);
    assert.equal(fs.existsSync(substituted), true, 'a modified staging member must be left for recovery');
    console.log(JSON.stringify({ changedReviewedStaging: wire.value.error.reason, published: false }));
  } finally {
    storage.writeFileAtomic = write;
  }
}

async function refuseChangedReviewedSource(root, h, donor) {
  const selectedZip = archiveAt(root, 'selected-source');
  fs.copyFileSync(donor.archive, selectedZip);
  const libraryBefore = fs.readdirSync(h.library);
  const reader = fs.promises, read = reader.readFile;
  let replaced = false;
  reader.readFile = async function(file, ...args) {
    const result = await read.call(this, file, ...args);
    // The actual publisher reads the verified helper after its async guard.
    if (typeof file === 'string' && file.endsWith('/dist/native/project-archive-fs')) {
      assert.equal(replaced, false);
      const newObject = archiveAt(root, 'identical-replacement');
      fs.copyFileSync(selectedZip, newObject);
      fs.renameSync(newObject, selectedZip);
      replaced = true;
    }
    return result;
  };
  try {
    const wire = await importReviewedArchive(h, selectedZip, 'copy', 'changed-source-before-publish');
    assert.equal(replaced, true);
    assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(wire));
    assert.equal(wire.value?.error?.details?.publication?.namePublished, false);
    assert.equal(wire.value?.error?.details?.cleanup, 'OWNED_STAGING_REMOVED');
    assert.deepEqual(fs.readdirSync(h.library), libraryBefore);
    assert.equal(sha(fs.readFileSync(selectedZip)), donor.archiveSha);
    console.log(JSON.stringify({ changedReviewedSource: wire.value.error.code, journalCleared: true, published: false }));
  } finally {
    reader.readFile = read;
  }
}

async function restoreReviewedDonor(root, donor) {
  const parked = path.join(root, 'retained-reviewed-source');
  const unchanged = inputGuard(donor, donor.archive);
  unchanged();
  fs.renameSync(donor.book, parked);
  const sameParkedDonor = inputGuard({ book: parked }, donor.archive);
  const h = await openHost(donor.root);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.archive] });
  const request = { requestId: 'restore-reviewed-donor' };
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.equal(preview.restoreAvailable, true);
  assert.equal(preview.archiveManifest.projectId, donor.projectId);
  const imported = await h.command('cmd.project.importFullArchiveV1', { ...request, mode: 'restore', confirmed: true,
    openAfterImport: false, restoreToLibrary: true });
  assert.equal(imported.projectId, donor.projectId);
  assert.equal(imported.publication.readbackVerified, true);
  const book = projectById(h.library, donor.projectId);
  assert.deepEqual(reviewHashes(book), donor.hashes);
  assert.deepEqual(reviewHashes(parked), donor.hashes);
  assert.equal(fs.existsSync(path.join(book, archiveHistoryName(donor.hashes[reviewScene + suffix]))), false);
  sameParkedDonor();
  console.log(JSON.stringify({ sameIdRestoreReviewedBytes: reviewHashes(book) }));
}

async function runReviewedArchive(root, phase) {
  const prefix = ['review-docx-synopsis-', 'review-docx-no-ledger-', 'review-docx-comment-only-', 'review-docx-']
    .find(value => phase.startsWith(value));
  const step = phase.slice(prefix.length);
  const hasSynopsis = prefix === 'review-docx-synopsis-';
  const hasNotes = prefix === 'review-docx-';
  const hasLedger = !hasSynopsis && prefix !== 'review-docx-no-ledger-';
  if (step === 'donor') {
    return createReviewedArchive(root, await openHost('', true), hasNotes, hasLedger, hasSynopsis);
  }
  const donor = json(reviewStateAt(root, 'donor'));
  if (step === 'restore') return restoreReviewedDonor(root, donor);
  const unchanged = inputGuard(donor, donor.archive);
  if (step === 'unsupported') {
    if (hasSynopsis) await rejectSynopsisBackupArchives(root, await openHost(), donor);
    else await rejectMixedReviewedArchives(root, await openHost(), donor, hasNotes);
  } else if (step === 'staging-drift') {
    await refuseChangedReviewedStaging(await openHost(), donor);
  } else if (step === 'source-drift') {
    await refuseChangedReviewedSource(root, await openHost(), donor);
  } else if (step === 'copy') {
    const h = await openHost();
    const wire = await importReviewedArchive(h, donor.archive, 'copy', phase, hasNotes);
    assert.equal(wire.ok, true, JSON.stringify(wire));
    if (hasNotes) {
      assert.equal(wire.value?.opened, true, JSON.stringify(wire));
      assert.equal(wire.value?.documentId, donor.documentId);
    } else {
      assert.notEqual(wire.value?.opened, true);
      assert.equal(wire.value?.publication?.phase, 'PUBLISHED', JSON.stringify(wire));
    }
    assert.equal(wire.value?.publication?.readbackVerified, true, JSON.stringify(wire));
    const { projectId, sourceProjectId } = wire.value;
    assert.equal(sourceProjectId, donor.projectId);
    assert.notEqual(projectId, donor.projectId);
    const book = projectById(h.library, projectId);
    fs.writeFileSync(reviewStateAt(root, 'copy'), JSON.stringify({
      root: h.root, projectId, documentId: donor.documentId, book, pid: process.pid,
      provenance: readProvenance(book, donor, projectId), anchor: readAnchor(h.root),
    }));
  } else {
    const copy = json(reviewStateAt(root, 'copy'));
    assert.notEqual(process.pid, copy.pid);
    const h = await openHost(copy.root);
    await openReviewedScene(h, copy);
    const views = await readReviewedScene(h, copy, hasNotes, hasLedger);
    assert.deepEqual(views, hasLedger ? { ...donor.views, canUndo: false, canRedo: false } : donor.views);
    if (!hasLedger && step === 'cold') {
      assert.equal(sha(fs.readFileSync(path.join(copy.book, reviewScene))), donor.hashes[reviewScene]);
      const source = JSON.parse(fs.readFileSync(path.join(donor.book, reviewComments), 'utf8'));
      assert.deepEqual(json(path.join(copy.book, reviewComments)), { ...source, projectId: copy.projectId });
    }
    if (hasSynopsis) {
      await readSynopsisInspector(h, copy, reviewSynopsis);
      for (const filename of Object.values(donor.synopsisBackup)) {
        assert.deepEqual(fs.readFileSync(path.join(copy.book, filename)), fs.readFileSync(path.join(donor.book, filename)));
      }
    }
    if (!hasNotes) assert.equal(fs.existsSync(path.join(copy.book, reviewNotes)), false);
    assert.equal(readProvenance(copy.book, donor, copy.projectId), copy.provenance);
    assert.equal(readAnchor(h.root), copy.anchor);
    const scenePath = path.join(copy.book, reviewScene), manifestPath = manifestAt(copy.book);
    const markerPath = scenePath + suffix;
    assert.equal(sha(fs.readFileSync(path.join(copy.book, archiveHistoryName(donor.hashes[reviewScene + suffix])))),
      donor.hashes[reviewScene + suffix]);
    assert.equal(fs.existsSync(path.join(copy.book, pendingName)), false);
    if (step === 'cold') {
      assert.equal(fs.existsSync(markerPath), false);
      const unchangedMembers = [reviewComments, ...(hasLedger ? [reviewScene] : []), ...(hasNotes ? [reviewNotes] : [])];
      const unchangedHashes = unchangedMembers.map(name => sha(fs.readFileSync(path.join(copy.book, name))));
      await saveReviewedScene(h);
      const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath });
      assert.notEqual(receipt.transactionId, donor.transactionId);
      assert.equal(receipt.scenePath, scenePath);
      assert.equal(receipt.manifestPath, manifestPath);
      assert.equal(receipt.sceneDigest, sha(fs.readFileSync(scenePath)));
      assert.equal(receipt.manifestDigest, sha(fs.readFileSync(manifestPath)));
      assert.equal(fs.existsSync(path.join(copy.book, pendingName)), false);
      assert.deepEqual(await readReviewedScene(h, copy, hasNotes, hasLedger), views);
      if (!hasNotes) {
        assert.equal(receipt.schemaVersion, 'yalken.project-transaction.commit.v4');
        assert.equal(receipt.commentState.mode, 'SAFE_ANCHOR_REBASE_V1');
        assert.equal(receipt.commentState.afterDigest, sha(fs.readFileSync(path.join(copy.book, reviewComments))));
        assert.equal(Object.hasOwn(receipt, 'noteState'), false);
        assert.equal(fs.existsSync(path.join(copy.book, reviewNotes)), false);
      }
      const hashes = reviewHashes(copy.book, hasNotes);
      assert.deepEqual(unchangedMembers.map(name => hashes[name]), unchangedHashes);
      console.log(JSON.stringify({ donorProjectId: donor.projectId, projectId: copy.projectId, documentId: copy.documentId,
        copyPid: copy.pid, savePid: process.pid, recipientTransactionId: receipt.transactionId,
        donorTransactionId: donor.transactionId, threadCount: views.threads.length,
        hashes, ...(hasLedger ? { current: sha(views.current), original: sha(views.original) } : {}) }));
      fs.writeFileSync(reviewStateAt(root, 'save'), JSON.stringify({ pid: process.pid, hashes }));
    } else {
      const saved = json(reviewStateAt(root, 'save'));
      assert.notEqual(process.pid, saved.pid);
      assert.deepEqual(reviewHashes(copy.book, hasNotes), saved.hashes);
      console.log(JSON.stringify({ secondOpenPid: process.pid, savedPid: saved.pid, unchanged: saved.hashes }));
    }
  }
  unchanged();
  assert.equal(donor.fixtureSha, sha(fs.readFileSync(donor.fixture)));
  assert.equal(donor.archiveSha, sha(fs.readFileSync(donor.archive)));
}

const graphArchivePaths = [
  'atlas/atlas-export-ir-readable-json.json',
  'atlas/atlas-graph-package-json.json',
  'atlas/atlas-loss-report-json.json',
];

function graphEntryRows(attachments) {
  return attachments.map(({ buffer, ...row }) => ({ ...row, size: buffer.length, sha256: sha(buffer) }));
}

function graphArchiveWithAttachments(archive, attachments) {
  const { entries, directories, manifest } = archive;
  const graphManifest = { ...manifest, atlasGraphPackageEntries: graphEntryRows(attachments) };
  return buildZipArchive([
    { archivePath: ARCHIVE_MANIFEST_PATH_V3, buffer: Buffer.from(JSON.stringify(graphManifest, null, 2) + '\n') },
    ...entries,
    ...directories.map(row => ({ ...row, buffer: Buffer.alloc(0) })),
    ...attachments,
  ]);
}

async function checkGraphArchiveCodec(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-archive-codec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projectId = 'c04-codec-book';
  const emptyAtlas = { schemaVersion: 'atlas.author.v1', entities: {}, decisions: {} };
  const manifestBytes = Buffer.from(JSON.stringify({ projectId, projectName: 'C04 codec', atlas: emptyAtlas }));
  fs.writeFileSync(manifestAt(root), manifestBytes);
  fs.mkdirSync(path.join(root, 'roman'));
  fs.writeFileSync(path.join(root, 'roman', 'C04.txt'), beforeText);
  const { buildAtlasGraphPackage } = await import('../../src/export/atlas/v1/atlasGraphPackageV1.mjs');
  const graph = buildAtlasGraphPackage({ projectId, coreState: { data: { projects: {
    [projectId]: { id: projectId, title: 'C04 codec', atlas: emptyAtlas, snapshotRevision: 'c04-codec-r1' },
  } } } });
  assert.equal(graph.ok, true, JSON.stringify(graph));
  const ordinary = await buildProjectArchiveBuffer(root);
  const v2 = readProjectArchivePayload(ordinary.buffer);
  assert.equal(v2.manifest.schemaVersion, ARCHIVE_SCHEMA_VERSION_V2);
  assert.equal(v2.graphAttachments, undefined);
  const archive = await buildProjectArchiveBuffer(root, { graphPackage: graph.value });
  const v3 = readProjectArchivePayload(archive.buffer);
  assert.equal(v3.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.deepEqual(v3.graphAttachments.map(row => row.archivePath), graphArchivePaths);
  assert.deepEqual(v3.entries, v2.entries);
  assert.deepEqual(v3.directories, v2.directories);
  assert.equal(v3.entryCount, v2.entryCount);
  assert.equal(v3.attachmentCount, 3);
  assert.equal(v3.attachmentByteCount, v3.graphAttachments.reduce((sum, row) => sum + row.buffer.length, 0));
  assert.equal(v3.zipEntryCount, v3.entryCount + 4);
  assert.deepEqual(v3.manifest.atlasGraphPackageEntries, graphEntryRows(v3.graphAttachments));
  assert.throws(() => readProjectArchivePayload(graphArchiveWithAttachments(v3, v3.graphAttachments.slice(0, 2))),
    { code: 'E_PROJECT_ARCHIVE_MANIFEST_CORRUPT', reason: 'archive_graph_attachment_roster' });

  const profile = await import('../../src/core/pdf-archive-review-profile-v1.mjs');
  const identity = { projectId, entityId: projectId, generation: 1, sourceRevision: 'c04-codec-r1' };
  const model = profile.createProjectArchiveProfile({ identity, entries: [{ relativePath: manifestName, bytes: manifestBytes }] });
  assert.equal(model.ok, true, JSON.stringify(model));
  const v1 = profile.serializeProjectArchiveProfile({ envelope: model.value, expectedIdentity: identity });
  assert.equal(v1.ok, true, JSON.stringify(v1));
  assert.equal(v1.manifest.schemaVersion, ARCHIVE_SCHEMA_VERSION);
  assert.deepEqual(readProjectArchivePayload(v1.bytes).entries[0].buffer, manifestBytes);
  assert.equal(profile.parseProjectArchiveProfile({ bytes: v1.bytes, identity }).ok, true);
  assert.equal(profile.parseProjectArchiveProfile({ bytes: ordinary.buffer, identity }).ok, false);
  assert.equal(profile.parseProjectArchiveProfile({ bytes: archive.buffer, identity }).ok, false);
  const doubleManifest = buildZipArchive([
    ...v3.entries,
    ...v3.directories.map(row => ({ ...row, buffer: Buffer.alloc(0) })),
    ...v3.graphAttachments,
    { archivePath: ARCHIVE_MANIFEST_PATH_V3, buffer: Buffer.from(JSON.stringify(v3.manifest)) },
    { archivePath: ARCHIVE_MANIFEST_PATH, buffer: Buffer.from(JSON.stringify(v1.manifest)) },
  ]);
  assert.throws(() => readProjectArchivePayload(doubleManifest),
    { code: 'E_PROJECT_ARCHIVE_SCHEMA_UNSUPPORTED', reason: 'archive_manifest_conflict' });
}

function removeArchiveCopyFixture(root) {
  for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) fs.chmodSync(path.join(entry.parentPath, entry.name), 0o700);
  }
  fs.rmSync(root, { recursive: true, force: true });
}

function archiveTestFileIdentity(stat) {
  return {
    dev: stat.dev, ino: stat.ino, mode: stat.mode, nlink: stat.nlink, size: stat.size,
    mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
  };
}

function readArchiveTestFile(filename) {
  const before = fs.lstatSync(filename, { bigint: true });
  assert.ok(before.isFile() && before.nlink === 1n, filename);
  const identity = archiveTestFileIdentity(before);
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    assert.deepEqual(archiveTestFileIdentity(fs.fstatSync(fd, { bigint: true })), identity);
    const bytes = fs.readFileSync(fd);
    assert.equal(BigInt(bytes.length), before.size);
    assert.deepEqual(archiveTestFileIdentity(fs.fstatSync(fd, { bigint: true })), identity);
    assert.deepEqual(archiveTestFileIdentity(fs.lstatSync(filename, { bigint: true })), identity);
    return { identity, bytes };
  } finally {
    fs.closeSync(fd);
  }
}

function readArchiveTestTree(root) {
  assert.equal(fs.realpathSync(root), root);
  const entries = new Map();
  function visit(directory, relative) {
    const before = fs.lstatSync(directory, { bigint: true });
    assert.ok(before.isDirectory(), directory);
    const identity = archiveTestFileIdentity(before);
    entries.set(relative, { identity });
    for (const name of fs.readdirSync(directory).sort()) {
      const child = path.join(directory, name);
      const entry = relative ? `${relative}/${name}` : name;
      if (fs.lstatSync(child).isDirectory()) visit(child, entry);
      else entries.set(entry, readArchiveTestFile(child));
    }
    assert.deepEqual(archiveTestFileIdentity(fs.lstatSync(directory, { bigint: true })), identity);
  }
  visit(root, '');
  return entries;
}

// Read the stored ZIP records independently of the exporter's codec and receipt.
function readArchiveTestZip(buffer) {
  const end = buffer.length - 22;
  assert.ok(end >= 0);
  assert.equal(buffer.readUInt32LE(end), 0x06054b50);
  assert.equal(buffer.readUInt32LE(end + 4), 0);
  assert.equal(buffer.readUInt16LE(end + 20), 0);
  const count = buffer.readUInt16LE(end + 10);
  const central = buffer.readUInt32LE(end + 16);
  assert.equal(buffer.readUInt16LE(end + 8), count);
  assert.equal(central + buffer.readUInt32LE(end + 12), end);
  const entries = new Map();
  let local = 0;
  let cursor = central;
  for (let index = 0; index < count; index++) {
    assert.ok(cursor + 46 <= end && local + 30 <= central);
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50);
    assert.equal(buffer.readUInt32LE(cursor + 42), local);
    assert.equal(buffer.readUInt32LE(local), 0x04034b50);
    assert.equal(buffer.readUInt16LE(cursor + 10), 0);
    assert.equal(buffer.readUInt16LE(local + 8), 0);
    const size = buffer.readUInt32LE(cursor + 24);
    assert.equal(buffer.readUInt32LE(cursor + 20), size);
    assert.equal(buffer.readUInt32LE(local + 18), size);
    assert.equal(buffer.readUInt32LE(local + 22), size);
    const length = buffer.readUInt16LE(cursor + 28);
    assert.equal(buffer.readUInt16LE(local + 26), length);
    const body = local + 30 + length + buffer.readUInt16LE(local + 28);
    const next = cursor + 46 + length + buffer.readUInt16LE(cursor + 30) + buffer.readUInt16LE(cursor + 32);
    assert.ok(body + size <= central && next <= end);
    const nameBytes = buffer.subarray(cursor + 46, cursor + 46 + length);
    assert.deepEqual(buffer.subarray(local + 30, local + 30 + length), nameBytes);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
    assert.ok(!entries.has(name), name);
    const directory = name.endsWith('/');
    assert.equal(buffer.readUInt32LE(cursor + 38), directory ? 0x10 : 0);
    if (directory) assert.equal(size, 0, name);
    entries.set(name, { directory, bytes: buffer.subarray(body, body + size) });
    local = body + size;
    cursor = next;
  }
  assert.equal(local, central);
  assert.equal(cursor, end);
  return entries;
}

async function checkFullArchivePublicationAndStalePicker(t) {
  const h = await openHost();
  t.after(() => removeArchiveCopyFixture(h.root));
  const window = h.host.window;
  const send = t.mock.method(window.webContents, 'send');
  const publication = require('../../src/main/projectArchiveOutputPublication.cjs');
  const publish = t.mock.method(publication, 'publishProjectArchiveOutput');
  const projectName = 'Synthetic Full Archive Source';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(h.library, projectName);
  const manifestPath = manifestAt(book);
  const scenePaths = fs.readdirSync(book, { recursive: true })
    .filter(name => name.startsWith(`roman${path.sep}`) && name.endsWith('.txt'));
  assert.equal(scenePaths.length, 1);
  const [relativeScenePath] = scenePaths;
  const scenePath = path.join(book, relativeScenePath);
  const sceneEntry = relativeScenePath.split(path.sep).join('/');
  assert.equal(h.host.editor.documentId, documentId);
  const savedText = 'Лена сохранила рукопись 🧭.';
  await h.save(savedText);
  assert.ok(send.mock.calls.some(({ arguments: [channel, payload] }) =>
    channel === 'set-dirty' && payload?.state === false && payload.ack?.kind === 'SAVED'
    && payload.ack.savedGeneration === h.host.editor.generation));
  const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const projectKey = stage10ProjectPathIdentity(projectId).canonicalKey;
  const authorityRoot = path.join(h.root, 'userData', 'stage10-integrity-anchors');
  const fencePath = `${projectKey}/fencing-generation.v1.json`;
  function readAuthority() {
    const roles = readArchiveTestTree(authorityRoot);
    const fence = roles.get(fencePath);
    const record = JSON.parse(fence.bytes);
    assert.equal(record.projectId, projectId);
    assert.ok(Number.isSafeInteger(record.fencingGeneration) && record.fencingGeneration > 0);
    roles.delete(fencePath);
    // The own lease creates and removes names in this one directory.
    const { mtimeNs, ctimeNs, ...identity } = roles.get(projectKey).identity;
    roles.set(projectKey, { identity });
    return { roles, record, fence };
  }
  function assertAuthority(before, after) {
    assert.deepEqual(after.roles, before.roles);
    const advance = after.record.fencingGeneration - before.record.fencingGeneration;
    if (advance === 0) assert.deepEqual(after.fence, before.fence);
    else {
      assert.equal(advance, 1);
      assert.equal(after.record.ownerPid, process.pid);
      assert.equal(after.record.processInstanceId, before.record.processInstanceId);
    }
  }

  const resourcePath = 'assets/full-export.bin';
  const directoryPath = 'assets/empty-export-directory';
  fs.mkdirSync(path.join(book, directoryPath), { recursive: true });
  fs.writeFileSync(path.join(book, resourcePath), Buffer.from([0, 0xff, 0xa5, 0x42]), { flag: 'wx' });
  const authorBefore = readArchiveTestTree(book);
  const sceneBytes = authorBefore.get(sceneEntry).bytes;
  assert.equal(parseObservablePayload(sceneBytes.toString('utf8')).text, savedText);
  const commit = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.equal(commit.sceneDigest, sha(sceneBytes));
  assert.equal(commit.manifestDigest, sha(authorBefore.get(manifestName).bytes));
  assert.ok(authorBefore.has(sceneEntry + suffix));
  assert.equal(authorBefore.has(pendingName), false);

  const output = path.join(h.root, 'external-full-archive');
  fs.mkdirSync(output);
  const archive = path.join(output, 'manuscript.yalken.zip');
  assert.deepEqual(fs.readdirSync(output), []);
  const cleanEditor = structuredClone(h.host.editor);
  const commandId = 'cmd.project.exportFullArchiveV1';
  const pick = handler => t.mock.method(h.dialog, 'showSaveDialog', async (owner, options) => {
    assert.equal(owner, window);
    assert.equal(options.title, 'Экспорт полного архива проекта');
    assert.deepEqual(options.filters[0].extensions, ['zip']);
    await handler();
    return { canceled: false, filePath: archive };
  });
  const authorUnchanged = async () => {
    assert.deepEqual(readArchiveTestTree(book), authorBefore);
    assert.deepEqual(await readVerifiedProjectTransaction({ manifestPath, scenePath }), commit);
  };
  const assertNoEditorPublication = () => {
    assert.deepEqual(send.mock.calls.filter(({ arguments: [channel] }) =>
      channel === 'set-dirty' || channel === 'editor:set-text'), []);
  };
  const authorityBefore = readAuthority();
  send.mock.resetCalls();
  const firstPicker = pick(async () => assert.deepEqual(h.host.editor, cleanEditor));
  const exported = await h.command(commandId, { requestId: 'int05-full-archive-ordinary', confirmed: true });
  assert.equal(firstPicker.mock.callCount(), 1);
  firstPicker.mock.restore();
  assert.equal(publish.mock.callCount(), 1);
  assert.equal(publish.mock.calls[0].arguments[0].outPath, archive);
  assert.equal(exported.exported, true);
  assert.equal(exported.outPath, archive);
  assert.equal(exported.publication.readbackVerified, true);
  assert.equal(exported.publication.writeHandleClosed, true);
  assert.deepEqual(fs.readdirSync(output), [path.basename(archive)]);
  const incumbent = readArchiveTestFile(archive);
  assert.equal(exported.bytesWritten, incumbent.bytes.length);
  assert.equal(exported.archiveSha256, sha(incumbent.bytes));

  const zip = readArchiveTestZip(incumbent.bytes);
  const header = 'yalken-archive-manifest.v2.json';
  assert.equal(zip.get(header)?.directory, false);
  const index = JSON.parse(zip.get(header).bytes);
  assert.equal(index.schemaVersion, ARCHIVE_SCHEMA_VERSION_V2);
  assert.equal(index.archiveKind, 'full-project');
  assert.deepEqual(index.project, { projectId, projectName, manifestSha256: commit.manifestDigest });
  zip.delete(header);
  const fileRows = [];
  const directoryRows = [];
  for (const [relativePath, { bytes }] of authorBefore) {
    if (!relativePath) continue;
    const directory = bytes === undefined;
    const archivePath = `project/${relativePath}${directory ? '/' : ''}`;
    const entry = zip.get(archivePath);
    assert.equal(entry?.directory, directory, archivePath);
    if (directory) directoryRows.push({ type: 'directory', relativePath, archivePath });
    else {
      assert.equal(entry.bytes.length, bytes.length, archivePath);
      assert.equal(sha(entry.bytes), sha(bytes), archivePath);
      fileRows.push({ type: 'file', relativePath, archivePath, size: bytes.length, sha256: sha(bytes) });
    }
    zip.delete(archivePath);
  }
  assert.equal(zip.size, 0);
  const ordered = rows => rows.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));
  assert.deepEqual(ordered(index.entries), ordered(fileRows));
  assert.deepEqual(ordered(index.directories), ordered(directoryRows));
  assert.ok(index.directories.some(row => row.relativePath === directoryPath));
  assert.deepEqual(exported.archiveManifest, {
    schemaVersion: ARCHIVE_SCHEMA_VERSION_V2, archiveKind: 'full-project', projectId,
    fileCount: fileRows.length, directoryCount: directoryRows.length,
    byteCount: fileRows.reduce((total, row) => total + row.size, 0),
    entryCount: fileRows.length + directoryRows.length,
  });
  await authorUnchanged();
  assert.deepEqual(h.host.editor, cleanEditor);
  assertNoEditorPublication();
  const authorityAfterExport = readAuthority();
  assertAuthority(authorityBefore, authorityAfterExport);

  const outputBefore = readArchiveTestTree(output);
  const draftText = 'Черновик Лены остался в редакторе ✍.';
  const draft = { ...cleanEditor, content: draftText, plainText: draftText, generation: cleanEditor.generation + 1 };
  send.mock.resetCalls();
  const secondPicker = pick(async () => {
    assert.deepEqual(h.host.editor, cleanEditor);
    h.host.editor = structuredClone(draft);
    const dirty = await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set',
      { state: true, generation: draft.generation });
    assert.deepEqual(dirty, { ok: true });
  });
  const refused = await h.call(commandId, { requestId: 'int05-full-archive-stale', confirmed: true });
  assert.equal(secondPicker.mock.callCount(), 1);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.deepEqual(refused.value?.error, {
    code: 'E_PROJECT_ARCHIVE_SNAPSHOT_STALE', op: commandId, reason: 'project_archive_export_failed',
    details: { message: 'project_archive_snapshot_stale' },
  });
  assert.equal(refused.value?.exported, undefined);
  assert.equal(publish.mock.callCount(), 1, 'a stale capture must not enter staging');
  assert.deepEqual(readArchiveTestTree(output), outputBefore);
  assert.deepEqual(readArchiveTestFile(archive), incumbent);
  await authorUnchanged();
  assert.equal(h.host.window, window);
  assert.deepEqual(h.host.editor, draft);
  assertNoEditorPublication();
  assert.equal(send.mock.calls.some(({ arguments: [channel, status] }) =>
    channel === 'status-update' && status === 'Архив проекта экспортирован'), false);
  const authorityAfterRefusal = readAuthority();
  assertAuthority(authorityAfterExport, authorityAfterRefusal);
  t.diagnostic(JSON.stringify({ archiveSha256: exported.archiveSha256, archiveBytes: incumbent.bytes.length,
    files: fileRows.length, directories: directoryRows.length, sceneSha256: commit.sceneDigest,
    manifestSha256: commit.manifestDigest, savedRevision: commit.revision, stale: refused.value.error.code,
    fenceGenerations: [authorityBefore, authorityAfterExport, authorityAfterRefusal].map(item => item.record.fencingGeneration) }));
}

async function checkGraphArchiveFullArchivePreview(t) {
  const h = await openHost();
  t.after(() => removeArchiveCopyFixture(h.root));
  const projectName = 'Synthetic C04 Graph Archive';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(h.library, projectName);
  const archiveManifest = manifestAt(book);
  async function exportZip(requestId) {
    const filePath = archiveAt(h.root, requestId);
    h.dialog.showSaveDialog = async () => ({ canceled: false, filePath });
    const result = await h.command('cmd.project.exportFullArchiveV1', { requestId, confirmed: true });
    const bytes = fs.readFileSync(filePath);
    assert.equal(result.archiveSha256, sha(bytes));
    assert.equal(result.publication.writeHandleClosed, true);
    return { filePath, bytes, payload: readProjectArchivePayload(bytes) };
  }
  async function previewZip(filePath, requestId, mode = 'copy') {
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
    return h.call('cmd.project.importFullArchiveV1', { requestId, mode });
  }
  const original = fs.readFileSync(archiveManifest);
  const source = JSON.parse(original);
  assert.equal(Object.hasOwn(source, 'atlas'), false);
  assert.equal((await exportZip('c04-absent')).payload.manifest.schemaVersion, ARCHIVE_SCHEMA_VERSION_V2);
  try {
    const atlas = { schemaVersion: 'atlas.author.v1', entities: {}, decisions: {} };
    fs.writeFileSync(archiveManifest, JSON.stringify({ ...source, atlas }));
    const empty = await exportZip('c04-empty');
    assert.equal(empty.payload.attachmentCount, 3);
    const emptyPreview = await previewZip(empty.filePath, 'c04-empty-preview');
    assert.equal(emptyPreview.value?.graphPackagePreview?.previewOnly, true, JSON.stringify(emptyPreview));

    fs.writeFileSync(archiveManifest, JSON.stringify({ ...source, atlas: { ...atlas, entities: [] } }));
    const malformedPath = archiveAt(h.root, 'c04-malformed');
    h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: malformedPath });
    const failure = await h.call('cmd.project.exportFullArchiveV1', { requestId: 'c04-malformed', confirmed: true });
    assert.equal(failure.value?.error?.code, 'E_PROJECT_ARCHIVE_ATLAS_AUTHOR_DATA_INVALID', JSON.stringify(failure));
    assert.equal(fs.existsSync(malformedPath), false);
  } finally {
    fs.writeFileSync(archiveManifest, original);
  }

  await h.save(beforeText);
  await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId: 'lena', name: 'Лена', entityKind: 'character' });
  const sceneQuery = () => h.host.invoke('ui:workspace-query-bridge', 'query.atlasCurrentScene', { projectId, nodeId: documentId });
  const mention = (await sceneQuery()).atlasCurrentScene.mentions.find(row => row.entityId === 'lena');
  assert.ok(mention);
  await h.command('atlas.mention.confirm', {
    projectId, editorMode: 'tiptap', sceneId: documentId, entityId: 'lena',
    mentionId: mention.mentionId, evidenceAnchor: mention.evidenceAnchor,
  });
  const confirmed = (await sceneQuery()).atlasCurrentScene.mentions.find(row => row.entityId === 'lena');
  assert.equal(confirmed?.trustState, 'AUTHOR_CONFIRMED');
  assert.ok(confirmed.decisionId);
  const authorBytes = fs.readFileSync(archiveManifest);
  const zipped = await exportZip('c04-authored');
  const { payload } = zipped;
  assert.equal(payload.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.deepEqual(payload.graphAttachments.map(row => row.archivePath), graphArchivePaths);
  assert.deepEqual(payload.entries.find(row => row.relativePath === manifestName).buffer, authorBytes);
  const [readable, graph, loss] = payload.graphAttachments.map(row => JSON.parse(row.buffer));
  assert.deepEqual(readable, graph.readableJsonPacket);
  assert.deepEqual(loss, graph.lossReport);
  assert.equal(readable.exportIr.authorData.entities.lena.name, 'Лена');
  assert.ok(readable.exportIr.authorData.decisions[confirmed.decisionId]);
  assert.equal(graph.derivedData.persistedAsTruth, false);

  const observed = archiveFixtureRoster(h.root);
  const preview = await previewZip(zipped.filePath, 'c04-authored-preview');
  assert.equal(preview.ok, true, JSON.stringify(preview));
  assert.equal(preview.value.preview, true);
  assert.equal(preview.value.imported, false);
  assert.equal(preview.value.archiveManifest.projectId, projectId);
  assert.equal(preview.value.archiveManifest.archiveSha256, sha(zipped.bytes));
  const proof = preview.value.graphPackagePreview;
  assert.deepEqual(Object.keys(proof).sort(), [
    'attachmentCount', 'lossReportHash', 'packageHash', 'previewOnly', 'projectId', 'proofHash',
    'readableJsonPackageHash', 'rebuildProofHash',
  ].sort());
  assert.equal(proof.projectId, projectId);
  assert.equal(proof.packageHash, graph.packageHash);
  assert.equal(proof.previewOnly, true);
  assert.equal(proof.attachmentCount, 3);
  assert.deepEqual(archiveFixtureRoster(h.root), observed);

  await h.save(afterText);
  const later = await exportZip('c04-later-same-project');
  assert.equal(later.payload.manifest.project.projectId, projectId);
  const laterPreview = await previewZip(later.filePath, 'c04-later-preview');
  assert.equal(laterPreview.ok, true, JSON.stringify(laterPreview));
  assert.notEqual(laterPreview.value.graphPackagePreview.packageHash, proof.packageHash);
  const mismatch = 'E_PROJECT_ARCHIVE_GRAPH_PACKAGE_MISMATCH';
  const originalRows = payload.graphAttachments;
  for (const [requestId, attachments, errorCode] of [
    ['c04-partial', originalRows.slice(0, 2), 'E_PROJECT_ARCHIVE_MANIFEST_CORRUPT'],
    ['c04-mismatched', [later.payload.graphAttachments[0], ...originalRows.slice(1)], mismatch],
    ['c04-other-revision', later.payload.graphAttachments, mismatch],
  ]) {
    const fixture = archiveAt(h.root, requestId);
    fs.writeFileSync(fixture, graphArchiveWithAttachments(payload, attachments));
    const before = archiveFixtureRoster(h.root);
    const failure = await previewZip(fixture, requestId);
    assert.equal(failure.value?.error?.code, errorCode, JSON.stringify(failure));
    assert.deepEqual(archiveFixtureRoster(h.root), before);
  }

  const copyRequest = { requestId: 'c04-copy' };
  const copyPreview = await previewZip(zipped.filePath, copyRequest.requestId);
  assert.equal(copyPreview.value.copyAvailable, true);
  const copied = await h.command('cmd.project.importFullArchiveV1', {
    ...copyRequest, mode: 'copy', confirmed: true, openAfterImport: false, projectName: 'Synthetic C04 Graph Copy',
  });
  assert.notEqual(copied.projectId, projectId);
  const copiedBook = projectById(h.library, copied.projectId);
  const sceneBinding = JSON.parse(authorBytes).treeIdentity.nodes[documentId].bindingKey;
  assert.match(sceneBinding, /^file:/u);
  const sceneRelative = sceneBinding.slice('file:'.length);
  const sceneA = zipped.payload.entries.find(row => row.relativePath === sceneRelative).buffer;
  const sceneB = later.payload.entries.find(row => row.relativePath === sceneRelative).buffer;
  assert.notDeepEqual(sceneA, sceneB);
  assert.deepEqual(fs.readFileSync(path.join(copiedBook, sceneRelative)), sceneA);
  assert.deepEqual(fs.readFileSync(path.join(book, sceneRelative)), sceneB);
  assert.equal(json(manifestAt(copiedBook)).atlas.entities.lena.name, 'Лена');
  assert.equal(fs.existsSync(path.join(copiedBook, 'atlas')), false);

  fs.renameSync(book, path.join(h.root, 'c04-parked-donor'));
  const restoreRequest = { requestId: 'c04-restore' };
  const restoredPreview = await previewZip(zipped.filePath, restoreRequest.requestId, 'restore');
  assert.equal(restoredPreview.value.restoreAvailable, true);
  const restored = await h.command('cmd.project.importFullArchiveV1', {
    ...restoreRequest, mode: 'restore', confirmed: true, openAfterImport: false, restoreToLibrary: true,
  });
  assert.equal(restored.projectId, projectId);
  const restoredBook = projectById(h.library, projectId);
  assert.deepEqual(fs.readFileSync(manifestAt(restoredBook)), authorBytes);
  assert.equal(fs.existsSync(path.join(restoredBook, 'atlas')), false);
  t.diagnostic(JSON.stringify({
    projectId, documentId, archiveSha256: sha(zipped.bytes), projectManifestSha256: sha(authorBytes),
    archiveBytes: zipped.bytes.length, attachmentRows: graphEntryRows(payload.graphAttachments),
    decisionId: confirmed.decisionId, proofHash: proof.proofHash,
    rejected: ['partial', 'mismatched', 'same-project-other-revision'],
    copyProjectId: copied.projectId, restoredProjectId: restored.projectId,
  }));
}

// Evaluate only the pure archive planner and its read-port dependencies. The
// stock IPC sequence on the complete authored project is covered separately.
function loadNativeArchiveCopyPlanner() {
  const filename = require.resolve('../../src/main.js');
  const main = fs.readFileSync(filename, 'utf8');
  const declaration = name => {
    const start = main.indexOf('function ' + name + '(');
    assert.ok(start >= 0, name);
    const begin = main.lastIndexOf('\n', start) + 1;
    const end = main.indexOf('\n}', start);
    assert.ok(end > start, name);
    return main.slice(begin, end + 2);
  };
  const nativeStart = main.indexOf('const ARCHIVE_COPY_NATIVE_COMMENT_PATH =');
  const nativeEnd = main.indexOf('async function planArchiveCopyReceiptHistory(', nativeStart);
  assert.ok(nativeStart >= 0 && nativeEnd > nativeStart);
  const source = [
    `const path = require('node:path');
      const crypto = require('node:crypto');
      const { isDeepStrictEqual } = require('node:util');
      const { commitPathFor, journalPathFor, treeCommitPathFor, recoveryPacketPathFor,
        readVerifiedProjectTreeMutation, readVerifiedProjectTransaction,
        COMMIT_SCHEMA_VERSION } = require('./core/project-transaction-v1.cjs');
      const { paragraphs: commentSceneParagraphs } = require('./core/word-comment-anchor-save-v1.cjs');
      const wordMediaData = require('./io/documentMedia.js');
      const pendingTextRevisions = require('./core/word-pending-text-revisions-v1.cjs');
      const noFilesystem = () => { throw new Error('archive planner used the physical filesystem'); };
      const { locationPathFor } = require('./core/project-location-v1.cjs').createProjectLocationAdapter({
        fsAdapter: { lstat: noFilesystem, readFile: noFilesystem }, path, sha256: computeHash,
      });
      const PROJECT_MANIFEST_FILENAME = 'project.craftsman.json';
      const PROJECT_MANIFEST_SCHEMA_VERSION = 1;
      const ARCHIVE_COPY_REVIEW_SCENE_BYTES = 32 * 1024 * 1024;
      const ARCHIVE_COPY_REVIEW_MARKER_BYTES = 64 * 1024;
      const PROJECT_ARCHIVE_IMPORT_MAX_BYTES = 256 * 1024 * 1024;
      const loadProjectTreeIdentityModule = () => import('./core/projectTreeIdentity.mjs');
      const loadNotesStorageModule = () => import('./product/notesStoragePersistence.mjs');
      const loadMarkdownIoModule = () => import('./io/markdown/index.mjs');
      const manuscriptNoteModel = require('./core/word-manuscript-notes-v1.cjs');`,
    ...['isPlainObjectValue', 'projectLocationFailure', 'computeHash', 'inferArchiveRestoreManifestPath',
      'makeArchiveReceiptReadPort', 'decodeArchiveCopyLocalJson', 'isArchiveOrderedCreateReceipt',
      'readArchiveOrderedCreateHistory', 'buildCanonicalRomanExportSceneIndex', 'assertArchiveCopyMoveRegistry'].map(declaration),
    main.slice(nativeStart, nativeEnd),
    'module.exports = { archiveHasCopyNativeAnnotations, planArchiveCopyNativeAnnotations, assertArchiveCopyMoveRegistry };',
  ].join('\n');
  const isolated = new Module(filename, module);
  isolated.filename = filename;
  isolated.paths = Module._nodeModulePaths(path.dirname(filename));
  isolated._compile(source, filename);
  return isolated.exports;
}

async function nativeArchiveCopyFixture(book) {
  const { upsertProjectTreeIdentityNode } = await import('../../src/core/projectTreeIdentity.mjs');
  const { applyNotesMutation, buildEmptyNotesDocument } = await import('../../src/core/notesStorage.mjs');
  const { hashCanonicalValue } = await import('../../src/derived/deriveView.mjs');
  const { buildAtlasGraphPackage } = await import('../../src/export/atlas/v1/atlasGraphPackageV1.mjs');
  const { planCommentAuthoring } = require('../../src/core/word-comment-authoring-v1.cjs');
  const { paragraphs } = require('../../src/core/word-comment-anchor-save-v1.cjs');
  const { composeObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const projectId = 'project-177a6d10-0d21-4052-808d-a2b9ba687c72';
  const sceneId = 'roman/Imported/01 Native.txt', emptySceneId = 'roman/Imported/02 Empty.txt';
  const commentsName = '.yalken/word-review/non-text-return-state.v1.json', notesName = 'notes.craftsman.json';
  const markerName = sceneId + suffix;
  const createdAtUtc = '2026-01-01T00:00:00.000Z';
  const now = () => createdAtUtc;
  const { nodeId, value: registry } = upsertProjectTreeIdentityNode({ projectId, bindingKey: 'file:' + sceneId, kind: 'scene' });
  const { value: treeIdentity } = upsertProjectTreeIdentityNode({ projectId, registry, bindingKey: 'file:' + emptySceneId, kind: 'scene' });
  const atlas = { schemaVersion: 'atlas.author.v1', entities: {}, decisions: {} };
  const projectName = 'Native annotation Copy';
  const manifest = { schemaVersion: 1, projectId, projectName, treeIdentity, atlas };
  const encode = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const compose = (...texts) => composeObservablePayload({ doc: { type: 'doc', content: texts.map(text => ({
    type: 'paragraph', content: [{ type: 'text', text }],
  })) } });
  const content = compose(beforeText);
  const draft = compose(beforeText, 'Дальше лежал маршрут.');
  const create = planCommentAuthoring({ beforeText: null, projectId, sceneId, sceneSha256: sha(content),
    paragraphs: paragraphs(content), now: createdAtUtc, input: { requestId: 'native-copy-comment', action: 'create',
      projectId, sceneId, subjectId: 'native-copy', expectedStateSha256: '', expectedSceneSha256: sha(content),
      richBody: { schemaVersion: 'yalken.word.comment-body.v1', document: { type: 'doc', content: [
        { type: 'paragraph', content: [{ type: 'text', text: 'Проверить карту.' }] },
      ] } }, anchor: { paragraphIndex: 0, startUtf16: 0, selectedText: 'Лена' } } });
  const createNote = applyNotesMutation(buildEmptyNotesDocument(projectId, { now }), {
    op: 'create', title: 'Маршрут', body: 'Проверить северный маршрут.',
  }, { projectId, now });
  assert.equal(createNote.ok, true);
  const bindNote = applyNotesMutation(createNote.document, { op: 'attachToScene', noteId: createNote.noteId,
    sceneId, nodeId }, { projectId, now });
  assert.equal(bindNote.ok, true);
  const markerManifest = manifestAt(book || path.join(path.parse(process.cwd()).root, 'archive-logical'));
  const marker = Buffer.from(JSON.stringify({ schemaVersion: 'yalken.project-transaction.commit.v1',
    transactionId: sha('native annotation Save'), scenePath: path.join(path.dirname(markerManifest), sceneId),
    manifestPath: markerManifest, revision: 1, sceneDigest: sha(content), manifestDigest: sha(encode(manifest)),
  }) + '\n');
  const original = new Map([[manifestName, encode(manifest)], [sceneId, Buffer.from(content)], [emptySceneId, Buffer.alloc(0)],
    [markerName, marker], [commentsName, Buffer.from(create.afterText)], [notesName, encode(bindNote.document)],
    ['assets/media/unchanged.dat', Buffer.from('Independent asset')]]);
  const directories = ['.yalken', '.yalken/word-review', 'assets', 'assets/media', 'roman', 'roman/Imported']
    .map(relativePath => ({ type: 'directory', relativePath, archivePath: 'project/' + relativePath + '/' }));
  function buildArchive(files) {
    const activeProjectId = JSON.parse(files.get(manifestName)).projectId;
    const entries = [...files].map(([relativePath, buffer]) => ({ type: 'file', relativePath,
      archivePath: 'project/' + relativePath, size: buffer.length, sha256: sha(buffer), buffer }));
    const manifestSha256 = sha(files.get(manifestName));
    const snapshotRevision = hashCanonicalValue({ manifestSha256,
      files: entries.map(entry => [entry.relativePath, entry.size, entry.sha256])
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
      directories: directories.map(entry => entry.relativePath).sort(),
    });
    const graph = buildAtlasGraphPackage({ projectId: activeProjectId, coreState: { data: { projects: {
      [activeProjectId]: { id: activeProjectId, title: projectName, atlas, snapshotRevision },
    } } } });
    assert.equal(graph.ok, true);
    const attachments = serializeAtlasGraphArchiveEntries(graph.value);
    const archive = { schemaVersion: 'yalken-project-archive.v3', archiveKind: 'full-project', createdAtUtc,
      project: { projectId: activeProjectId, projectName, manifestSha256 },
      source: { localOnly: true, networkRequired: false, pathlessReceipt: true, sourceProjectMutated: false },
      entries: entries.map(({ buffer, ...row }) => row), directories,
      atlasGraphPackageEntries: graphEntryRows(attachments) };
    return buildZipArchive([
      { archivePath: ARCHIVE_MANIFEST_PATH_V3, buffer: encode(archive) }, ...entries,
      ...directories.map(row => ({ ...row, buffer: Buffer.alloc(0) })), ...attachments,
    ]);
  }
  return { projectId, nodeId, sceneId, emptySceneId, commentsName, notesName, markerName, marker, original,
    encode, buildArchive, manifest, treeIdentity, content, draft, createdAtUtc, compose, create, bindNote };
}

async function checkNativeArchiveCopyPlanner() {
  const { archiveHasCopyNativeAnnotations, planArchiveCopyNativeAnnotations } = loadNativeArchiveCopyPlanner();
  const { upsertProjectTreeIdentityNode } = await import('../../src/core/projectTreeIdentity.mjs');
  const { normalizeNotesDocument } = await import('../../src/core/notesStorage.mjs');
  const { planCommentAuthoring, readState } = require('../../src/core/word-comment-authoring-v1.cjs');
  const { paragraphs, planCommentAnchorSave } = require('../../src/core/word-comment-anchor-save-v1.cjs');
  const { planManuscriptNoteAnchorSave } = require('../../src/core/word-manuscript-notes-v1.cjs');
  const { projectId, sceneId, emptySceneId, commentsName, notesName, markerName, marker, original, encode,
    buildArchive, manifest, treeIdentity, content, draft, createdAtUtc, compose, create, bindNote } = await nativeArchiveCopyFixture();
  const copyId = 'project-922f386e-075f-4912-9dd4-2582d7d5f30a';
  const secondId = 'project-a435ac8e-bbfa-40d1-87da-feda3a43a233';
  const readArchive = files => readProjectArchivePayload(buildArchive(files));
  const input = readArchive(original);
  assert.equal(archiveHasCopyNativeAnnotations(input), true);
  const result = await planArchiveCopyNativeAnnotations(input, projectId, copyId);
  const memberBytes = payload => new Map(payload.entries.map(({ relativePath, buffer }) => [relativePath, buffer]));
  const files = memberBytes(result);
  assert.deepEqual(memberBytes(input), original);
  const commentHistory = '.yalken/word-review/non-text-return-state.inherited-' + sha(original.get(commentsName)) + '.json';
  const markerHistory = '.yalken-wp201.inherited-' + sha(marker) + '.json';
  assert.deepEqual(files.get(commentHistory), original.get(commentsName));
  assert.deepEqual(files.get(markerHistory), marker);
  assert.equal(files.has(markerName), false);
  for (const relativePath of [manifestName, sceneId, emptySceneId, 'assets/media/unchanged.dat']) {
    assert.deepEqual(files.get(relativePath), original.get(relativePath));
  }
  const commentText = files.get(commentsName).toString('utf8');
  assert.deepEqual(readState(commentText, copyId), { ...create.state, projectId: copyId, events: [] });
  assert.deepEqual(JSON.parse(files.get(notesName)), { ...bindNote.document, projectId: copyId });
  assert.equal(normalizeNotesDocument(JSON.parse(files.get(notesName)), { projectId: copyId }).changed, false);
  assert.deepEqual(planCommentAnchorSave({ beforeText: commentText, projectId: copyId, sceneId,
    beforeContent: content, afterContent: draft, includeUnchanged: true }),
  {
    mode: 'SAFE_ANCHOR_REBASE_V1', beforeText: commentText, afterText: commentText,
  });
  assert.equal(planManuscriptNoteAnchorSave({ beforeText: files.get(notesName).toString('utf8'), projectId: copyId,
    sceneId, beforeContent: content, afterContent: draft }), null);
  for (const row of result.entries) {
    assert.equal(row.sha256, sha(row.buffer), row.relativePath);
    assert.equal(row.size, row.buffer.length, row.relativePath);
  }
  for (const before of [
    { ...create.state, projectId: secondId },
    { ...create.state, threads: create.state.threads.map(thread => ({ ...thread, anchor: { ...thread.anchor, startUtf16: 1 } })) },
  ]) {
    const changed = readArchive(new Map(original).set(commentsName, encode(before)));
    assert.equal(archiveHasCopyNativeAnnotations(changed), true);
    await assert.rejects(planArchiveCopyNativeAnnotations(changed, projectId, copyId),
      { code: 'E_PROJECT_ARCHIVE_COPY_REVIEW_UNSUPPORTED' });
  }
  const collision = readArchive(new Map(original).set(commentHistory, Buffer.from('Other attachment')));
  await assert.rejects(planArchiveCopyNativeAnnotations(collision, projectId, copyId),
    { code: 'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION' });

  const unsupported = { code: 'E_PROJECT_ARCHIVE_COPY_REVIEW_UNSUPPORTED' };
  const extraScene = 'roman/Imported/03 Unregistered.txt';
  const orphanIntent = 'roman/Imported/.03 Unregistered.txt.tx.intent.json';
  const chapterFile = 'roman/03 Overview.txt';
  const chapterRegistry = upsertProjectTreeIdentityNode({ projectId, registry: treeIdentity,
    bindingKey: 'file:' + chapterFile, kind: 'chapter-file' });
  assert.equal(chapterRegistry.ok, true);
  for (const files of [
    new Map(original).set(extraScene, Buffer.from(content)),
    new Map(original).set(orphanIntent, encode({ state: 'INTENT_CREATED' })),
    new Map(original).set(extraScene, Buffer.from(content)).set(orphanIntent, encode({ state: 'INTENT_CREATED' })),
    new Map(original).set(chapterFile, Buffer.from(content))
      .set(manifestName, encode({ ...manifest, treeIdentity: chapterRegistry.value })),
  ]) {
    const changed = readArchive(files);
    assert.equal(archiveHasCopyNativeAnnotations(changed), true);
    await assert.rejects(planArchiveCopyNativeAnnotations(changed, projectId, copyId), unsupported);
  }

  const reply = (beforeText, sceneContent, requestId) => planCommentAuthoring({ beforeText, projectId, sceneId,
    sceneSha256: sha(sceneContent), paragraphs: paragraphs(sceneContent), now: createdAtUtc,
    input: { requestId, action: 'reply', projectId, sceneId, subjectId: 'native-copy', threadId: create.threadId,
      expectedStateSha256: sha(beforeText), expectedSceneSha256: sha(sceneContent), body: 'Проверено.' } });
  const firstReply = reply(create.afterText, content, 'native-copy-reply-1');
  const [first, secondEvent] = firstReply.state.events;
  for (const events of [
    [first, { ...secondEvent, operationId: first.operationId }],
    [first, { ...secondEvent, resultingRevision: first.resultingRevision }],
    [secondEvent, first],
  ]) {
    const changed = readArchive(new Map(original).set(commentsName, encode({ ...firstReply.state, events })));
    assert.equal(archiveHasCopyNativeAnnotations(changed), true);
    await assert.rejects(planArchiveCopyNativeAnnotations(changed, projectId, copyId), unsupported);
  }
  // An ordinary source Save can change an anchor revision without adding an authoring event.
  const revisedContent = compose(beforeText + ' След вёл к реке.');
  const moved = planCommentAnchorSave({ beforeText: firstReply.afterText, projectId, sceneId,
    beforeContent: content, afterContent: revisedContent, includeUnchanged: true });
  assert.equal(readState(moved.afterText, projectId).revision, 3);
  const gapped = reply(moved.afterText, revisedContent, 'native-copy-reply-2');
  assert.deepEqual(gapped.state.events.map(event => event.resultingRevision), [1, 2, 4]);
  const gappedFiles = new Map(original).set(sceneId, Buffer.from(revisedContent)).set(commentsName, Buffer.from(gapped.afterText));
  gappedFiles.delete(markerName);
  const gappedResult = memberBytes(await planArchiveCopyNativeAnnotations(readArchive(gappedFiles), projectId, copyId));
  assert.deepEqual(readState(gappedResult.get(commentsName).toString('utf8'), copyId),
    { ...gapped.state, projectId: copyId, events: [] });
  const gappedHistory = '.yalken/word-review/non-text-return-state.inherited-' + sha(gapped.afterText) + '.json';
  assert.deepEqual(gappedResult.get(gappedHistory), Buffer.from(gapped.afterText));

  // Publication writes the already validated new manifest after extraction.
  const ownArchive = readArchive(new Map(files).set(manifestName, encode({ ...manifest, projectId: copyId })));
  assert.equal(archiveHasCopyNativeAnnotations(ownArchive), true);
  const second = memberBytes(await planArchiveCopyNativeAnnotations(ownArchive, copyId, secondId));
  assert.deepEqual(second.get(commentHistory), original.get(commentsName));
  assert.deepEqual(second.get(markerHistory), marker);
  assert.deepEqual(readState(second.get(commentsName).toString('utf8'), secondId),
    { ...create.state, projectId: secondId, events: [] });
  assert.deepEqual(JSON.parse(second.get(notesName)), { ...bindNote.document, projectId: secondId });
  assert.equal(second.size, files.size);
}

async function checkRegisteredNativeArchiveCopy(root, h) {
  const donorBook = path.join(root, 'native-source');
  const { projectId, nodeId, sceneId, commentsName, notesName, markerName, marker, original, encode,
    buildArchive, content, draft, create, bindNote } = await nativeArchiveCopyFixture(donorBook);
  for (const [relativePath, bytes] of original) {
    const file = path.join(donorBook, relativePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes, { flag: 'wx' });
  }
  const good = archiveAt(root, 'native-copy'), bad = archiveAt(root, 'native-wrong-owner');
  fs.writeFileSync(good, buildArchive(original), { flag: 'wx' });
  const wrongOwner = { ...create.state, projectId: 'project-922f386e-075f-4912-9dd4-2582d7d5f30a' };
  fs.writeFileSync(bad, buildArchive(new Map(original).set(commentsName, encode(wrongOwner))), { flag: 'wx' });
  const unchanged = inputGuard({ book: donorBook }, good);
  const badSha = sha(fs.readFileSync(bad));
  const before = archiveFixtureRoster(h.root);
  const editor = structuredClone(h.host.editor);
  let picks = 0;
  async function preview(filePath, requestId) {
    h.dialog.showOpenDialog = async () => { picks++; return { canceled: false, filePaths: [filePath] }; };
    const result = await h.command('cmd.project.importFullArchiveV1', { requestId, mode: 'copy' });
    assert.deepEqual([result.preview, result.imported, result.archiveManifest.projectId, result.archiveManifest.archiveSha256],
      [true, false, projectId, sha(fs.readFileSync(filePath))]);
    assert.equal(result.graphPackagePreview.previewOnly, true);
    assert.deepEqual(archiveFixtureRoster(h.root), before);
    assert.deepEqual(h.host.editor, editor);
    return result;
  }
  assert.equal((await preview(bad, 'native-wrong-owner')).copyAvailable, false,
    'Native Preview must reject a foreign owner');
  assert.equal((await preview(good, 'native-copy')).copyAvailable, true);
  h.dialog.showOpenDialog = async () => { throw new Error('matched Confirm and Library Open must not pick'); };
  const copied = await h.command('cmd.project.importFullArchiveV1', { requestId: 'native-copy', mode: 'copy',
    confirmed: true, openAfterImport: false, projectName: copyName });
  assert.deepEqual([copied.imported, copied.mode, copied.sourceProjectId, copied.publication.publicationOutcome,
    copied.publication.readbackVerified, picks], [true, 'copy', projectId, 'PUBLISHED', true, 2]);
  assert.notEqual(copied.projectId, projectId);
  assert.deepEqual(h.host.editor, editor);
  const book = projectById(h.library, copied.projectId);
  const scene = path.join(book, sceneId), activeMarker = path.join(book, markerName);
  const commentPath = path.join(book, commentsName), notesPath = path.join(book, notesName);
  const commentHistory = path.join(book, path.dirname(commentsName),
    'non-text-return-state.inherited-' + sha(original.get(commentsName)) + '.json');
  const receiptHistory = path.join(book, archiveHistoryName(sha(marker)));
  const commentBytes = fs.readFileSync(commentPath);
  const notesBytes = fs.readFileSync(notesPath);
  assert.deepEqual(JSON.parse(commentBytes), { ...create.state, projectId: copied.projectId, events: [] },
    'Native Confirm must bind Comments to recipient');
  assert.deepEqual(JSON.parse(notesBytes), { ...bindNote.document, projectId: copied.projectId });
  assert.equal(fs.existsSync(activeMarker), false);
  assert.equal(fs.readFileSync(scene, 'utf8'), content);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copied.projectId });
  assert.deepEqual([opened.opened, opened.stage10Bootstrap.ok, opened.projectId, opened.documentId],
    [true, true, copied.projectId, nodeId]);
  assert.deepEqual([h.host.editor.projectId, h.host.editor.documentId, h.host.editor.content], [copied.projectId, nodeId, content]);
  const priorAnnotations = archiveFixtureRoster(book);
  const review = await h.host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  assert.equal(review.ok, true);
  const { revisionSession, commentAuthoring } = review.reviewSurface;
  assert.equal(revisionSession.projectId, copied.projectId);
  assert.deepEqual([commentAuthoring.available, commentAuthoring.projectId, commentAuthoring.sceneId,
    commentAuthoring.expectedStateSha256, commentAuthoring.threads.length], [true, copied.projectId, sceneId, sha(commentBytes), 1]);
  const [thread] = commentAuthoring.threads;
  assert.deepEqual([thread.threadId, thread.rootBody, thread.anchor.sceneId, thread.anchor.paragraphIndex,
    thread.anchor.selectedText, thread.anchor.selectedTextSha256, thread.anchor.authoritySource],
  [create.threadId, 'Проверить карту.', sceneId, 0, 'Лена', sha('Лена'), 'CANONICAL_LOCAL_AUTHORING']);
  assert.deepEqual(thread.messages[0].richBody, create.state.threads[0].messages[0].richBody);
  assert.deepEqual(archiveFixtureRoster(book), priorAnnotations);

  const { parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  assert.deepEqual(await h.save(draft, parseObservablePayload(draft).text), { ok: true });
  const manifestPath = manifestAt(book);
  const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath: scene });
  assert.deepEqual([receipt.schemaVersion, receipt.revision, receipt.scenePath, receipt.manifestPath,
    receipt.sceneDigest, receipt.manifestDigest], ['yalken.project-transaction.commit.v4', 1, scene, manifestPath,
    sha(draft), sha(fs.readFileSync(manifestPath))]);
  assert.deepEqual(receipt.commentState,
    { mode: 'SAFE_ANCHOR_REBASE_V1', beforeDigest: sha(commentBytes), afterDigest: sha(commentBytes) });
  assert.deepEqual(JSON.parse(fs.readFileSync(activeMarker)), receipt);
  assert.equal(fs.readFileSync(scene, 'utf8'), draft);
  assert.equal(json(manifestPath).projectId, copied.projectId);
  assert.equal(fs.existsSync(path.join(book, pendingName)), false);
  assert.deepEqual(fs.readFileSync(commentPath), commentBytes);
  assert.deepEqual(fs.readFileSync(notesPath), notesBytes);
  assert.deepEqual(fs.readFileSync(commentHistory), original.get(commentsName));
  assert.deepEqual(fs.readFileSync(receiptHistory), marker);
  unchanged();
  assert.equal(sha(fs.readFileSync(bad)), badSha);
  console.log(JSON.stringify({ copyProjectId: copied.projectId, stableSceneId: nodeId,
    commentThreadId: thread.threadId, sceneSha256: receipt.sceneDigest, transactionId: receipt.transactionId }));
}

async function checkRegisteredNativeOrderedCreateCopy(root, h) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: 'Native ordered Create' });
  const donor = projectById(h.library, projectId);
  const tree = await h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman', projectId });
  const chapter = tree.root.children.find(row => row.kind === 'roman-root').children
    .find(row => row.children.some(scene => scene.nodeId === documentId));
  const entity = await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap',
    entityId: 'native-create-entity', name: 'Лена', entityKind: 'character' });
  assert.equal(entity.receipt.status, 'APPLIED');
  assert.deepEqual(await h.save(beforeText), { ok: true });
  const { note } = await h.command('cmd.project.notes.create', { projectId, title: 'Маршрут', body: 'Сохранить привязку.' });
  await h.command('cmd.project.notes.attachToScene', { projectId, noteId: note.id, nodeId: documentId });
  const { reviewSurface } = await h.host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  const { available, sceneId, subjectId, expectedStateSha256, expectedSceneSha256 } = reviewSurface.commentAuthoring;
  assert.equal(available, true);
  const comment = await h.command('cmd.project.review.editComment', {
    projectId, sceneId, subjectId, expectedStateSha256, expectedSceneSha256,
    action: 'create', requestId: 'native-ordered-create-comment', anchor: { paragraphIndex: 0, startUtf16: 0, selectedText: 'Лена' },
    richBodyJson: JSON.stringify({ schemaVersion: 'yalken.word.comment-body.v1', document: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Проверить маршрут.' }] },
    ] } }),
  });
  assert.equal(comment.ok, true);
  const creation = await h.command('cmd.project.tree.createNode', { projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Соседняя' });
  assert.deepEqual([creation.ok, creation.treeRevision], [true, 1]);
  const pathOf = id => json(manifestAt(donor)).treeIdentity.nodes[id].bindingKey.slice(5);
  const firstPath = pathOf(documentId), secondPath = pathOf(creation.nodeId);
  const file = archiveAt(root, 'native-ordered-create');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  assert.equal((await h.command('cmd.project.exportFullArchiveV1', { requestId: 'native-create-export', confirmed: true })).exported, true);
  const assertDonorUnchanged = inputGuard({ book: donor }, file);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  const request = { requestId: 'native-ordered-create-copy', mode: 'copy' };
  assert.equal((await h.command(portableImportCommand, request)).copyAvailable, true);
  const copy = await h.command(portableImportCommand, { ...request, confirmed: true, openAfterImport: false });
  const copied = projectById(h.library, copy.projectId);
  assert.notEqual(copy.projectId, projectId);
  assert.deepEqual([copy.publication.publicationOutcome, copy.publication.readbackVerified], ['PUBLISHED', true]);
  const history = [treeCommitPathFor(manifestAt(donor)), recoveryPacketPathFor(manifestAt(donor), creation.transactionId)]
    .map(name => path.relative(donor, name));
  const source = { book: donor, file, projectId, documentId, scene: firstPath, targetId: chapter.nodeId,
    siblingId: creation.nodeId, sibling: secondPath, siblingChapter: chapter.nodeId, noteId: note.id,
    threadId: comment.threadId, history };
  const recipient = { projectId: copy.projectId, book: copied };
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.deepEqual([opened.opened, opened.stage10Bootstrap.ok, opened.documentId, h.host.editor.content],
    [true, true, documentId, beforeText]);
  const { notesBytes, commentBytes } = await assertNativeMoveRecipient(h, source, recipient, beforeText);
  const scenePath = path.join(copied, firstPath), manifestPath = manifestAt(copied);
  const markerPath = scenePath + suffix;
  assert.equal(fs.existsSync(markerPath), false);
  const draft = beforeText + '\nУ причала зажгли фонарь.';
  const acks = [], contents = h.host.window.webContents, send = contents.send;
  contents.send = function(channel, value) {
    if (channel === 'set-dirty' && value?.ack?.kind === 'SAVED') acks.push(value.ack.savedGeneration);
    return send.call(this, channel, value);
  };
  try { assert.deepEqual(await h.save(draft), { ok: true }); } finally { contents.send = send; }
  assert.deepEqual(acks, [h.host.editor.generation]);
  const saved = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([saved.scenePath, saved.manifestPath, saved.revision, saved.sceneDigest],
    [scenePath, manifestPath, h.host.editor.generation, sha(draft)]);
  assert.deepEqual(saved.commentState, { mode: 'SAFE_ANCHOR_REBASE_V1', beforeDigest: sha(commentBytes), afterDigest: sha(commentBytes) });
  const after = await assertNativeMoveRecipient(h, source, recipient, draft);
  assert.deepEqual([after.notesBytes, after.commentBytes], [notesBytes, commentBytes]);
  assertDonorUnchanged();
  fs.writeFileSync(path.join(root, 'native-ordered-create-saved.json'), JSON.stringify({
    source, recipient, root: h.root, pid: process.pid, draft, transactionId: saved.transactionId,
    markerSha: sha(fs.readFileSync(markerPath)), roster: archiveFixtureRoster(copied),
  }), { flag: 'wx' });
}

async function reopenNativeOrderedCreateCopy(state, h) {
  const { source, recipient, draft, markerSha, transactionId, roster } = state;
  assert.notEqual(process.pid, state.pid);
  const assertDonorUnchanged = inputGuard(source, source.file);
  assert.deepEqual(archiveFixtureRoster(recipient.book), roster);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: recipient.projectId });
  assert.deepEqual([opened.opened, opened.stage10Bootstrap.ok, opened.documentId, h.host.editor.documentId, h.host.editor.content],
    [true, true, source.documentId, source.documentId, draft]);
  await assertNativeMoveRecipient(h, source, recipient, draft);
  const scenePath = path.join(recipient.book, source.scene);
  const saved = await readVerifiedProjectTransaction({ manifestPath: manifestAt(recipient.book), scenePath });
  assert.deepEqual([saved.transactionId, saved.sceneDigest, sha(fs.readFileSync(scenePath + suffix))],
    [transactionId, sha(draft), markerSha]);
  assert.deepEqual(archiveFixtureRoster(recipient.book), roster);
  assertDonorUnchanged();
}

async function createNativeMoveArchive(root, h) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  const book = path.join(h.library, donorName), manifestPath = manifestAt(book);
  const relative = id => json(manifestPath).treeIdentity.nodes[id].bindingKey.slice(5);
  const readTree = () => h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const initial = await readTree();
  assert.equal(initial.ok, true);
  const roman = initial.root.children.find(node => node.kind === 'roman-root');
  const chapter = name => h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name,
  });
  const oldScene = relative(documentId);
  const { nodeId: targetId } = await chapter('Другой берег');
  const { nodeId: siblingChapter } = await chapter('Третий берег');
  const { nodeId: siblingId } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: siblingChapter, kind: 'scene', name: 'Пустая сцена',
  });
  const sibling = relative(siblingId);
  assert.equal(fs.readFileSync(path.join(book, sibling)).length, 0);
  assert.equal(fs.existsSync(path.join(book, sibling + suffix)), false);
  const entity = await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId: 'lena',
    name: 'Лена', entityKind: 'character' });
  assert.equal(entity.receipt.status, 'APPLIED');
  assert.deepEqual(await h.save(beforeText), { ok: true });
  const beforeCommit = await readVerifiedProjectTransaction({ manifestPath, scenePath: path.join(book, oldScene) });
  assert.equal(beforeCommit.schemaVersion, 'yalken.project-transaction.commit.v1');

  const { note } = await h.command('cmd.project.notes.create', { projectId, title: 'Маршрут', body: 'Проверить карту.' });
  await h.command('cmd.project.notes.attachToScene', { projectId, noteId: note.id, nodeId: documentId });
  const review = await h.host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  assert.equal(review.ok, true);
  const { available, sceneId, subjectId, expectedStateSha256, expectedSceneSha256 } = review.reviewSurface.commentAuthoring;
  assert.deepEqual([available, sceneId, expectedSceneSha256], [true, oldScene, beforeCommit.sceneDigest]);
  const authored = await h.command('cmd.project.review.editComment', {
    projectId, sceneId, subjectId, expectedStateSha256, expectedSceneSha256,
    action: 'create', requestId: 'native-move-comment', anchor: { paragraphIndex: 0, startUtf16: 0, selectedText: 'Лена' },
    richBodyJson: JSON.stringify({ schemaVersion: 'yalken.word.comment-body.v1', document: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Проверить маршрут.' }] },
    ] } }),
  });
  assert.deepEqual([authored.ok, authored.replay, authored.revision], [true, false, 1]);
  const originalEvents = json(path.join(book, reviewComments)).events;
  assert.equal(originalEvents.length, 1);
  assert.deepEqual([originalEvents[0].threadId, originalEvents[0].resultingRevision], [authored.threadId, 1]);
  assert.equal((await readTree()).treeRevision, 0);
  const moved = await h.command('cmd.project.tree.moveNode', {
    projectId, nodeId: documentId, targetParentNodeId: targetId, targetIndex: 0, expectedTreeRevision: 0,
  });
  assert.deepEqual([moved.moved, moved.nodeId, moved.treeRevision], [true, documentId, 1]);
  const scene = relative(documentId);
  assert.equal(path.posix.dirname(scene), relative(targetId));
  assert.equal(scene.split('/').length, 3);
  assert.notEqual(path.posix.dirname(scene), path.posix.dirname(oldScene));
  assert.deepEqual([relative(siblingId), fs.readFileSync(path.join(book, sibling)).length], [sibling, 0]);
  assert.equal(fs.existsSync(path.join(book, oldScene)), false);
  assert.equal(fs.existsSync(path.join(book, oldScene + suffix)), false);
  assert.equal(fs.readFileSync(path.join(book, scene), 'utf8'), beforeText);
  const state = json(path.join(book, reviewComments));
  assert.deepEqual(state.events, originalEvents);
  assert.deepEqual([state.revision, state.threads.length, state.threads[0].sceneId, state.threads[0].anchor.sceneId], [2, 1, scene, scene]);
  assert.equal(json(path.join(book, reviewNotes)).notes[0].attachment.sceneId, scene);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.deepEqual([tree.treeRevision, tree.receipt.kind, tree.lastMutation.canUndo], [1, 'move', true]);
  assert.deepEqual(tree.retainedPacket.plan.pathBindings, [{ nodeId: documentId, newNodeId: documentId,
    fromRelativePath: oldScene, toRelativePath: scene, copy: false }]);
  const v7Names = [scene + suffix, sibling + suffix];
  for (const relativePath of [scene, sibling]) {
    const marker = await readVerifiedProjectTransaction({ manifestPath, scenePath: path.join(book, relativePath) });
    assert.deepEqual([marker.schemaVersion, marker.transactionId, marker.noteState?.mode, marker.commentState?.mode, marker.resources],
      ['yalken.project-transaction.commit.v7', tree.receipt.transactionId, 'PROJECT_TREE_COHORT_V1', 'PROJECT_TREE_COHORT_V1', undefined]);
  }
  const history = [...v7Names, path.relative(book, treeCommitPathFor(manifestPath)),
    path.relative(book, recoveryPacketPathFor(manifestPath, tree.receipt.transactionId))];
  const beforeExport = archiveFixtureRoster(book);
  const file = archiveAt(root, 'native-move');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: 'native-move-export', confirmed: true });
  const bytes = fs.readFileSync(file);
  const payload = readProjectArchivePayload(bytes);
  assert.deepEqual([exported.exported, exported.archiveSha256, payload.manifest.schemaVersion, payload.graphAttachments.length],
    [true, sha(bytes), 'yalken-project-archive.v3', 3]);
  assert.deepEqual(archiveFixtureRoster(book), beforeExport);
  fs.writeFileSync(path.join(root, 'native-move-donor.json'), JSON.stringify({ projectId, documentId, book, scene, siblingId,
    sibling, targetId, siblingChapter, history, file, noteId: note.id, threadId: authored.threadId }));
}

async function withoutNativeMoveSiblingMarker(donor, destination) {
  const payload = readProjectArchivePayload(fs.readFileSync(donor.file));
  const { hashCanonicalValue } = await import('../../src/derived/deriveView.mjs');
  const { buildAtlasGraphPackage } = await import('../../src/export/atlas/v1/atlasGraphPackageV1.mjs');
  const entries = payload.entries.filter(row => row.relativePath !== donor.sibling + suffix);
  assert.equal(entries.length, payload.entries.length - 1);
  const manifest = payload.manifest;
  const { projectName, atlas } = JSON.parse(entries.find(entry => entry.relativePath === manifestName).buffer);
  const snapshotRevision = hashCanonicalValue({ manifestSha256: manifest.project.manifestSha256,
    files: entries.map(entry => [entry.relativePath, entry.size, entry.sha256]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    directories: payload.directories.map(row => row.relativePath).sort() });
  const projectId = donor.projectId;
  const graph = buildAtlasGraphPackage({ projectId, coreState: { data: { projects: {
    [projectId]: { id: projectId, title: projectName, atlas, snapshotRevision },
  } } } });
  assert.equal(graph.ok, true);
  const attachments = serializeAtlasGraphArchiveEntries(graph.value);
  const header = { ...manifest, entries: entries.map(({ buffer, ...row }) => row),
    atlasGraphPackageEntries: graphEntryRows(attachments) };
  const bytes = buildZipArchive([{ archivePath: ARCHIVE_MANIFEST_PATH_V3, buffer: Buffer.from(JSON.stringify(header, null, 2) + '\n') },
    ...entries, ...payload.directories.map(row => ({ ...row, buffer: Buffer.alloc(0) })), ...attachments]);
  assert.equal(readProjectArchivePayload(bytes).graphAttachments.length, 3);
  fs.writeFileSync(destination, bytes, { flag: 'wx' });
}

async function assertNativeMoveRecipient(h, donor, { book, projectId }, text) {
  const before = archiveFixtureRoster(book);
  const tree = await h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  assert.deepEqual([tree.ok, tree.treeRevision, tree.lastMutation], [true, 0, null]);
  const rows = json(manifestAt(book)).treeIdentity.nodes;
  for (const [nodeId, relativePath, parentId, content] of [
    [donor.documentId, donor.scene, donor.targetId, text], [donor.siblingId, donor.sibling, donor.siblingChapter, ''],
  ]) {
    assert.ok(sceneById(sceneById(tree.root, parentId), nodeId));
    assert.deepEqual(rows[nodeId], { kind: 'scene', bindingKey: 'file:' + relativePath, present: true });
    assert.equal(fs.readFileSync(path.join(book, relativePath), 'utf8'), content);
  }
  for (const original of donor.history) {
    if (original !== donor.scene + suffix || text === beforeText) assert.equal(fs.existsSync(path.join(book, original)), false);
    const source = fs.readFileSync(path.join(donor.book, original));
    assert.deepEqual(fs.readFileSync(path.join(book, archiveHistoryName(sha(source)))), source);
  }
  const sourceComments = fs.readFileSync(path.join(donor.book, reviewComments));
  const commentHistory = path.posix.join(path.posix.dirname(reviewComments), 'non-text-return-state.inherited-' + sha(sourceComments) + '.json');
  assert.deepEqual(fs.readFileSync(path.join(book, commentHistory)), sourceComments);
  const notesBytes = fs.readFileSync(path.join(book, reviewNotes));
  const commentBytes = fs.readFileSync(path.join(book, reviewComments));
  assert.deepEqual(JSON.parse(notesBytes), { ...json(path.join(donor.book, reviewNotes)), projectId });
  assert.deepEqual(JSON.parse(commentBytes), { ...JSON.parse(sourceComments), projectId, events: [] });
  const notes = await h.host.invoke('ui:workspace-query-bridge', 'query.projectNotes', { projectId });
  const [note] = notes.notes;
  assert.deepEqual([notes.ok, notes.state, notes.projectId, notes.notes.length, note.id, note.attachment.sceneId, note.attachment.nodeId],
    [true, 'ready', projectId, 1, donor.noteId, donor.scene, donor.documentId]);
  const review = await h.host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  const { commentAuthoring } = review.reviewSurface;
  const [thread] = commentAuthoring.threads;
  const sceneBytes = fs.readFileSync(path.join(book, donor.scene));
  assert.deepEqual([review.ok, commentAuthoring.available, commentAuthoring.projectId, commentAuthoring.sceneId,
    commentAuthoring.expectedStateSha256, commentAuthoring.expectedSceneSha256, commentAuthoring.threads.length,
    thread.threadId, thread.anchor.sceneId, thread.anchor.paragraphIndex, thread.anchor.selectedText,
    thread.anchor.selectedTextSha256, thread.anchor.authoritySource],
  [true, true, projectId, donor.scene, sha(commentBytes), sha(sceneBytes), 1,
    donor.threadId, donor.scene, 0, 'Лена', sha('Лена'), 'CANONICAL_LOCAL_AUTHORING']);
  assert.equal(Object.hasOwn(thread.anchor, 'startUtf16'), false);
  const [physicalThread] = JSON.parse(commentBytes).threads;
  const { sceneParagraphIndex, startUtf16, selectedText } = physicalThread.anchor;
  assert.deepEqual([physicalThread.threadId, sceneParagraphIndex, startUtf16, startUtf16 + selectedText.length,
    sceneBytes.toString('utf8').split('\n')[sceneParagraphIndex].slice(startUtf16, startUtf16 + selectedText.length)],
  [donor.threadId, 0, 0, 4, 'Лена']);
  assert.deepEqual(archiveFixtureRoster(book), before);
  return { notesBytes, commentBytes };
}

async function copyAndSaveNativeMove(root, h, donor) {
  const unchanged = inputGuard(donor, donor.file);
  const bad = archiveAt(root, 'native-move-missing-sibling-marker');
  await withoutNativeMoveSiblingMarker(donor, bad);
  const badDigest = sha(fs.readFileSync(bad));
  const before = archiveFixtureRoster(h.root), editor = structuredClone(h.host.editor);
  const preview = async (file, id) => {
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    const result = await h.command('cmd.project.importFullArchiveV1', { requestId: id, mode: 'copy' });
    assert.deepEqual([result.preview, result.imported, result.archiveManifest.archiveSha256, result.graphPackagePreview.previewOnly],
      [true, false, sha(fs.readFileSync(file)), true]);
    assert.deepEqual(archiveFixtureRoster(h.root), before);
    assert.deepEqual(h.host.editor, editor);
    h.dialog.showOpenDialog = async () => { throw Error('Confirm must reuse the selected archive'); };
    return result;
  };
  const confirm = requestId => h.call('cmd.project.importFullArchiveV1', { requestId, mode: 'copy', confirmed: true,
    openAfterImport: false, projectName: copyName });
  assert.equal((await preview(bad, 'native-move-bad')).copyAvailable, false);
  const failure = await confirm('native-move-bad');
  assert.equal(failure.ok, false);
  assert.equal(failure.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_REVIEW_UNSUPPORTED');
  assert.deepEqual(archiveFixtureRoster(h.root), before);
  assert.deepEqual(h.host.editor, editor);
  assert.equal((await preview(donor.file, 'native-move-good')).copyAvailable, true);
  const copied = await confirm('native-move-good');
  assert.equal(copied.ok, true, JSON.stringify(copied));
  const { projectId, publication } = copied.value;
  assert.notEqual(projectId, donor.projectId);
  assert.deepEqual([copied.value.imported, copied.value.mode, copied.value.sourceProjectId,
    publication.publicationOutcome, publication.readbackVerified], [true, 'copy', donor.projectId, 'PUBLISHED', true]);
  assert.deepEqual(h.host.editor, editor);
  const book = projectById(h.library, projectId), recipient = { projectId, book };
  const opened = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.deepEqual([opened.opened, opened.stage10Bootstrap.ok, opened.documentId], [true, true, donor.documentId]);
  assert.deepEqual([h.host.editor.projectId, h.host.editor.documentId, h.host.editor.content], [projectId, donor.documentId, beforeText]);
  const { notesBytes, commentBytes } = await assertNativeMoveRecipient(h, donor, recipient, beforeText);
  const provenance = readProvenance(book, donor, projectId), anchor = readAnchor(h.root);

  const draft = beforeText + '\nУ причала зажгли фонарь.';
  const events = [], contents = h.host.window.webContents, send = contents.send;
  contents.send = function(channel, payload) { events.push({ channel, payload }); return send.call(this, channel, payload); };
  try { assert.deepEqual(await h.save(draft), { ok: true }); } finally { contents.send = send; }
  const snapshots = events.filter(row => row.channel === 'editor:snapshot-request');
  const acknowledgements = events.filter(row => row.channel === 'set-dirty' && row.payload.ack?.kind === 'SAVED');
  const outcomes = events.filter(row => row.channel === 'status-update' && row.payload?.type === 'ordinary-scene-save');
  assert.equal(snapshots.length, 1);
  const [snapshot] = snapshots;
  assert.deepEqual(Object.keys(snapshot.payload), ['requestId', 'ordinarySaveAttempt']);
  assert.match(snapshot.payload.requestId, /^[a-f0-9]{16}$/u);
  assert.ok(Number.isSafeInteger(snapshot.payload.ordinarySaveAttempt) && snapshot.payload.ordinarySaveAttempt > 0);
  assert.deepEqual(acknowledgements.map(row => row.payload.ack.savedGeneration), [h.host.editor.generation]);
  assert.equal(outcomes.length, 1);
  const [outcome] = outcomes;
  assert.deepEqual([outcome.payload.attempt, outcome.payload.outcome, outcome.payload.projectId,
    outcome.payload.documentId, outcome.payload.generation],
  [snapshot.payload.ordinarySaveAttempt, 'saved', projectId, donor.documentId, h.host.editor.generation]);
  assert.match(outcome.payload.message, /^Сохранено/u);
  assert.ok(events.indexOf(snapshot) < events.indexOf(acknowledgements[0])
    && events.indexOf(acknowledgements[0]) < events.indexOf(outcome));
  const scenePath = path.join(book, donor.scene), manifestPath = manifestAt(book);
  const record = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([record.schemaVersion, record.scenePath, record.manifestPath, record.revision, record.sceneDigest, record.manifestDigest],
    ['yalken.project-transaction.commit.v4', scenePath, manifestPath, h.host.editor.generation, sha(draft), sha(fs.readFileSync(manifestPath))]);
  assert.deepEqual(record.commentState, { mode: 'SAFE_ANCHOR_REBASE_V1', beforeDigest: sha(commentBytes), afterDigest: sha(commentBytes) });
  assert.equal(record.noteState, undefined);
  assert.equal(fs.existsSync(path.join(book, pendingName)), false);
  const after = await assertNativeMoveRecipient(h, donor, recipient, draft);
  assert.deepEqual([after.notesBytes, after.commentBytes], [notesBytes, commentBytes]);
  assert.equal(readProvenance(book, donor, projectId), provenance);
  assert.equal(readAnchor(h.root), anchor);
  unchanged();
  assert.equal(sha(fs.readFileSync(bad)), badDigest);
  fs.writeFileSync(path.join(root, 'native-move-copy.json'), JSON.stringify({ ...recipient, root: h.root, pid: process.pid,
    draft, anchor, provenance, markerSha: sha(fs.readFileSync(scenePath + suffix)) }));
}

async function reopenNativeMoveCopy(root, h, donor, copy) {
  assert.notEqual(process.pid, copy.pid);
  const unchanged = inputGuard(donor, donor.file), before = archiveFixtureRoster(copy.book);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.deepEqual([opened.opened, opened.stage10Bootstrap.ok, opened.documentId, h.host.editor.projectId,
    h.host.editor.documentId, h.host.editor.content], [true, true, donor.documentId, copy.projectId, donor.documentId, copy.draft]);
  await assertNativeMoveRecipient(h, donor, copy, copy.draft);
  const scenePath = path.join(copy.book, donor.scene);
  const marker = await readVerifiedProjectTransaction({ manifestPath: manifestAt(copy.book), scenePath });
  const markerSha = sha(fs.readFileSync(scenePath + suffix));
  assert.equal(marker.sceneDigest, sha(copy.draft));
  assert.equal(markerSha, copy.markerSha);
  assert.equal(readProvenance(copy.book, donor, copy.projectId), copy.provenance);
  assert.equal(readAnchor(h.root), copy.anchor);
  assert.deepEqual(archiveFixtureRoster(copy.book), before);
  unchanged();
  fs.writeFileSync(path.join(root, 'native-move-reopen.json'), JSON.stringify({
    outcome: 'COLD_REOPENED', pid: process.pid, projectId: opened.projectId,
    sceneId: opened.documentId, sceneSha: marker.sceneDigest, markerSha,
  }), { flag: 'wx' });
}

function assertNativeMoveReopenReceipt(root, pid) {
  const donor = json(path.join(root, 'native-move-donor.json'));
  const copy = json(path.join(root, 'native-move-copy.json'));
  assert.deepEqual(json(path.join(root, 'native-move-reopen.json')), {
    outcome: 'COLD_REOPENED', pid, projectId: copy.projectId,
    sceneId: donor.documentId, sceneSha: sha(copy.draft), markerSha: copy.markerSha,
  });
}

const sameHostEvidence = (root, phase) => path.join(root, 'same-host-' + phase + '.json');
const sameHostRecipientName = 'Synthetic Same Host Receipt Copy';

async function createSameHostReceiptDonor(root, h) {
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  assert.deepEqual(await h.save(beforeText), { ok: true });
  const book = projectById(h.library, projectId), manifestPath = manifestAt(book);
  const manifestBefore = fs.readFileSync(manifestPath);
  const scene = fs.readdirSync(book, { recursive: true }).find(name => name.startsWith('roman/') && name.endsWith('.txt'));
  const scenePath = path.join(book, scene);
  const marker = fs.readFileSync(scenePath + suffix);
  const original = JSON.parse(marker);
  assert.deepEqual([original.schemaVersion, original.scenePath, original.manifestPath, original.manifestDigest],
    ['yalken.project-transaction.commit.v1', scenePath, manifestPath, sha(manifestBefore)]);
  const entity = await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap',
    entityId: 'lena', name: 'Лена', entityKind: 'character' });
  assert.deepEqual([entity.receipt.status, entity.receipt.storageWritten], ['APPLIED', true]);
  const donorDigest = sha(fs.readFileSync(manifestPath));
  assert.notEqual(donorDigest, original.manifestDigest);
  assert.deepEqual(fs.readFileSync(scenePath + suffix), marker);
  assert.equal(fs.readFileSync(scenePath, 'utf8'), beforeText);

  const file = archiveAt(root, 'same-host-receipt');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  const exported = await h.command('cmd.project.exportFullArchiveV1', { requestId: 'same-host-export', confirmed: true });
  const archive = readProjectArchivePayload(fs.readFileSync(file));
  assert.equal(archive.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.equal(archive.manifest.project.projectId, projectId);
  assert.equal(archive.entries.find(row => row.relativePath === manifestName).sha256, donorDigest);
  assert.deepEqual(archive.entries.find(row => row.relativePath === scene + suffix).buffer, marker);
  const archiveSha = sha(fs.readFileSync(file));
  assert.equal(exported.archiveSha256, archiveSha);
  const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
  const anchorRoot = path.join(h.root, 'userData', 'stage10-integrity-anchors');
  const authority = path.join(anchorRoot, stage10ProjectPathIdentity(projectId).canonicalKey);
  const transition = path.join(anchorRoot, 'manifest-transitions', sha(projectId + '\0' + manifestPath),
    original.manifestDigest, donorDigest + '.json');
  assert.deepEqual(json(transition), { schemaVersion: 'yalken.manifest-transition.v1', projectId,
    targetPath: manifestPath, previousHash: original.manifestDigest, nextHash: donorDigest });
  fs.writeFileSync(sameHostEvidence(root, 'donor'), JSON.stringify({ root: h.root, book, projectId, documentId, scene,
    pid: process.pid, file, archiveSha, markerSha: sha(marker), donorDigest, authority, transition }), { flag: 'wx' });
}

function assertSameHostHistory(donor, book) {
  const history = path.join(book, '.yalken-wp201.inherited-' + donor.markerSha + '.json');
  const archive = readProjectArchivePayload(fs.readFileSync(donor.file));
  const original = archive.entries.find(row => row.relativePath === donor.scene + suffix).buffer;
  assert.equal(sha(original), donor.markerSha);
  assert.deepEqual(fs.readFileSync(history), original);
}

function makeRecoverableDuplicatePending(h, label) {
  const tempRoot = path.join(h.library, 'Synthetic Pending Duplicate ' + label);
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  fs.mkdirSync(tempRoot);
  fs.writeFileSync(path.join(tempRoot, 'pending-copy.txt'), 'Independent pending duplicate');
  return {
    tempRoot,
    journal,
    publishJournal() {
      fs.writeFileSync(journal, JSON.stringify({ schemaVersion: 'project-lifecycle-journal.v1',
        commandId: 'cmd.project.lifecycle.duplicate', projectId: 'project-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        phase: 'copying-to-temp', tempRoot, targetRoot: path.join(h.library, 'Synthetic Duplicate Final ' + label) }), { flag: 'wx' });
    },
  };
}

async function copyAndSaveEarlierReceipt(root, h, donor, phase = 'saved') {
  const portable = phase === 'portable';
  const unchanged = inputGuard(donor, donor.file), donorAuthority = archiveFixtureRoster(donor.authority);
  assert.equal(h.host.editor.content, '');
  const request = { requestId: phase + '-earlier-receipt', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.deepEqual([preview.copyAvailable, preview.collision, preview.archiveManifest.archiveSha256], [true, !portable, donor.archiveSha]);
  // This independent legacy pending object appears after Preview, is observed
  // by Confirm, and is removed by stock recovery before the new donor proof.
  const pendingDuplicate = portable ? null : makeRecoverableDuplicatePending(h, 'Before Same Host Confirm');
  pendingDuplicate?.publishJournal();
  const copy = await h.command('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
    openAfterImport: false, projectName: sameHostRecipientName });
  assert.deepEqual([copy.imported, copy.sourceProjectId, copy.publication.publicationOutcome, copy.publication.readbackVerified],
    [true, donor.projectId, 'PUBLISHED', true]);
  if (pendingDuplicate) {
    assert.equal(fs.existsSync(pendingDuplicate.tempRoot), false);
    assert.equal(fs.existsSync(pendingDuplicate.journal), false);
  }
  assert.notEqual(copy.projectId, donor.projectId);
  const book = projectById(h.library, copy.projectId), scenePath = path.join(book, donor.scene), manifestPath = manifestAt(book);
  const before = fs.readFileSync(scenePath);
  assert.equal(before.toString('utf8'), beforeText);
  assert.equal(fs.existsSync(scenePath + suffix), false);
  assertSameHostHistory(donor, book);
  if (portable) {
    assertPortableDonorPathsAbsent(donor);
    const archive = readProjectArchivePayload(fs.readFileSync(donor.file));
    const received = archiveFixtureRoster(book);
    const originalMarker = donor.scene + suffix;
    const inertMarker = '.yalken-wp201.inherited-' + donor.markerSha + '.json';
    for (const { relativePath, sha256 } of archive.entries) {
      if (relativePath === manifestName || relativePath.startsWith(stateDir + '/')) continue;
      assert.equal(received[relativePath === originalMarker ? inertMarker : relativePath], sha256, relativePath);
    }
    for (const { relativePath } of archive.directories) assert.equal(received[relativePath], 'directory', relativePath);
    const historyRoot = path.join(book, stateDir, 'recovery', 'import-copy-source');
    const historyFolders = fs.readdirSync(historyRoot);
    assert.equal(historyFolders.length, 1);
    const historical = path.join(historyRoot, historyFolders[0]);
    const provenance = json(path.join(historical, 'provenance.v1.json'));
    assert.deepEqual([provenance.role, provenance.sourceProjectId, provenance.projectId],
      ['HISTORICAL_ONLY', donor.projectId, copy.projectId]);
    for (const { relativePath, buffer } of archive.entries.filter(row => row.relativePath.startsWith(stateDir + '/'))) {
      assert.deepEqual(fs.readFileSync(path.join(historical, path.basename(relativePath))), buffer);
    }
    assert.deepEqual(Object.keys(json(path.join(book, stateDir, sessionName)).coreState.data.projects), [copy.projectId]);
  }

  const opened = await h.command('cmd.project.lifecycle.open', { projectId: copy.projectId });
  assert.deepEqual([opened.opened, opened.documentId, h.host.editor.projectId, h.host.editor.content],
    [true, donor.documentId, copy.projectId, beforeText]);
  const mode = fs.lstatSync(scenePath).mode & 0o777;
  const draft = beforeText + '\nЛена развернула карту.';
  const contents = h.host.window.webContents, send = contents.send, events = [];
  contents.send = function(channel, payload) { events.push({ channel, payload }); return send.call(this, channel, payload); };
  try { assert.deepEqual(await h.save(draft), { ok: true }); } finally { contents.send = send; }
  assert.equal(events.filter(row => row.channel === 'editor:snapshot-request').length, 1);
  assert.deepEqual(events.filter(row => row.channel === 'set-dirty' && row.payload.ack?.kind === 'SAVED')
    .map(row => row.payload.ack.savedGeneration), [h.host.editor.generation]);
  assert.equal(fs.lstatSync(scenePath).mode & 0o777, mode);
  assert.deepEqual(fs.readFileSync(scenePath), Buffer.from(draft));
  const record = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([record.schemaVersion, record.scenePath, record.manifestPath, record.revision, record.sceneDigest, record.manifestDigest],
    ['yalken.project-transaction.commit.v1', scenePath, manifestPath, h.host.editor.generation, sha(draft), sha(fs.readFileSync(manifestPath))]);
  assert.equal(fs.existsSync(path.join(book, pendingName)), false);
  assertSameHostHistory(donor, book);
  assert.deepEqual(archiveFixtureRoster(donor.authority), donorAuthority);
  unchanged();
  if (portable) assertPortableDonorPathsAbsent(donor);
  fs.writeFileSync(sameHostEvidence(root, phase), JSON.stringify({ root: h.root, projectId: copy.projectId, documentId: donor.documentId,
    book, pid: process.pid, draft, markerSha: sha(fs.readFileSync(scenePath + suffix)), mode }), { flag: 'wx' });
}

async function reopenEarlierReceipt(root, h, donor, saved, phase = 'reopened') {
  const unchanged = inputGuard(donor, donor.file), before = archiveFixtureRoster(saved.book);
  const authority = archiveFixtureRoster(donor.authority);
  assert.notEqual(process.pid, saved.pid);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: saved.projectId });
  assert.deepEqual([opened.opened, opened.projectId, opened.documentId, h.host.editor.projectId,
    h.host.editor.documentId, h.host.editor.content], [true, saved.projectId, donor.documentId,
    saved.projectId, donor.documentId, saved.draft]);
  const scenePath = path.join(saved.book, donor.scene);
  const marker = await readVerifiedProjectTransaction({ manifestPath: manifestAt(saved.book), scenePath });
  assert.equal(marker.sceneDigest, sha(saved.draft));
  assert.equal(sha(fs.readFileSync(scenePath + suffix)), saved.markerSha);
  assert.equal(fs.lstatSync(scenePath).mode & 0o777, saved.mode);
  assertSameHostHistory(donor, saved.book);
  assert.deepEqual(archiveFixtureRoster(saved.book), before);
  assert.deepEqual(archiveFixtureRoster(donor.authority), authority);
  unchanged();
  if (phase === 'portable-cold') assertPortableDonorPathsAbsent(donor);
  fs.writeFileSync(sameHostEvidence(root, phase), JSON.stringify({ pid: process.pid,
    projectId: opened.projectId, documentId: opened.documentId, sceneSha: marker.sceneDigest, markerSha: saved.markerSha }), { flag: 'wx' });
}

async function rejectUnverifiedSameHostReceipt(root, h, donor) {
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  let journalWrites = 0;
  storage.writeFileAtomic = function(file, content) {
    if (file === journal) journalWrites++;
    return write.call(this, file, content);
  };
  const duplicate = path.join(h.library, 'Synthetic Duplicate Donor');
  const alias = path.join(h.library, 'Synthetic Linked Donor');
  const removed = path.join(root, 'held-transition.json');
  const pending = path.join(donor.book, pendingName);
  try {
    const variants = [
      ['duplicate', () => { fs.mkdirSync(duplicate); fs.copyFileSync(manifestAt(donor.book), manifestAt(duplicate)); },
        () => { fs.unlinkSync(manifestAt(duplicate)); fs.rmdirSync(duplicate); }],
      ['alias', () => fs.symlinkSync(donor.book, alias), () => fs.unlinkSync(alias)],
      ['missing-continuation', () => fs.renameSync(donor.transition, removed), () => fs.renameSync(removed, donor.transition)],
      ['pending-donor', () => fs.writeFileSync(pending, '{}', { flag: 'wx' }), () => fs.unlinkSync(pending)],
    ];
    for (const [label, prepare, restore] of variants) {
      prepare();
      try {
        const request = { requestId: 'same-host-' + label, mode: 'copy' };
        const library = fs.readdirSync(h.library).sort();
        h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
        const preview = await h.command('cmd.project.importFullArchiveV1', request);
        assert.equal(preview.copyAvailable, false);
        const wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false });
        assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_LOCAL_SOURCE_UNVERIFIED', JSON.stringify(wire));
        assert.deepEqual(fs.readdirSync(h.library).sort(), library);
        assert.equal(fs.existsSync(journal), false);
        assert.equal(journalWrites, 0);
      } finally { restore(); }
    }
    const request = { requestId: 'same-host-changed-after-preview', mode: 'copy' };
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
    assert.equal((await h.command('cmd.project.importFullArchiveV1', request)).copyAvailable, true);
    const manifest = manifestAt(donor.book), original = path.join(root, 'held-manifest');
    fs.renameSync(manifest, original);
    try {
      fs.copyFileSync(original, manifest, fs.constants.COPYFILE_EXCL);
      const wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false });
      assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(wire));
      assert.equal(journalWrites, 0);
    } finally { fs.renameSync(original, manifest); }
  } finally { storage.writeFileAtomic = write; }
  const request = { requestId: 'same-host-changed-before-spawn', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
  assert.equal((await h.command('cmd.project.importFullArchiveV1', request)).copyAvailable, true);
  const reader = fs.promises, read = reader.readFile;
  const marker = path.join(donor.book, donor.scene + suffix), replacement = path.join(root, 'same-marker-new-inode');
  const libraryBefore = fs.readdirSync(h.library).sort();
  let changed = false;
  reader.readFile = async function(file, ...args) {
    const data = await read.call(this, file, ...args);
    if (typeof file === 'string' && file.endsWith('/dist/native/project-archive-fs')) {
      assert.equal(changed, false);
      fs.copyFileSync(marker, replacement, fs.constants.COPYFILE_EXCL);
      fs.renameSync(replacement, marker);
      changed = true;
    }
    return data;
  };
  try {
    const wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true,
      openAfterImport: false, projectName: 'Synthetic Unpublished Recipient' });
    assert.equal(changed, true);
    assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(wire));
    assert.equal(wire.value.error.details.publication.namePublished, false);
    assert.equal(wire.value.error.details.cleanup, 'OWNED_STAGING_REMOVED');
    assert.deepEqual(fs.readdirSync(h.library).sort(), libraryBefore);
    assert.equal(fs.existsSync(journal), false);
    assert.equal(sha(fs.readFileSync(marker)), donor.markerSha);
    assert.equal(sha(fs.readFileSync(donor.file)), donor.archiveSha);
  } finally { reader.readFile = read; }
  const afterDonorSaveRefused = await refuseCopyAfterSameHostDonorSave(h, donor, journal);
  fs.writeFileSync(sameHostEvidence(root, 'refused'), JSON.stringify({ pid: process.pid, journalWrites,
    beforeSpawnRefused: changed, afterDonorSaveRefused }), { flag: 'wx' });
}

async function refuseCopyAfterSameHostDonorSave(h, donor, journal) {
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: donor.projectId });
  assert.deepEqual([opened.opened, opened.documentId, h.host.editor.content],
    [true, donor.documentId, beforeText]);
  const manifestPath = manifestAt(donor.book), scenePath = path.join(donor.book, donor.scene);
  const sourceManifest = fs.readFileSync(manifestPath);
  assert.equal(sha(sourceManifest), donor.donorDigest);
  const request = { requestId: 'same-host-advanced-after-preview', mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
  const preview = await h.command('cmd.project.importFullArchiveV1', request);
  assert.deepEqual([preview.copyAvailable, preview.collision], [true, true]);
  assert.deepEqual(await h.save(afterText), { ok: true });
  assert.equal(fs.readFileSync(scenePath, 'utf8'), afterText);
  const later = fs.readFileSync(manifestPath);
  assert.notDeepEqual(later, sourceManifest);
  const active = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([active.manifestDigest, active.sceneDigest], [sha(later), sha(afterText)]);

  const books = fs.readdirSync(h.library).sort(), box = archiveFixtureRoster(h.root);
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  let attempts = 0;
  storage.writeFileAtomic = function(file, content) {
    if (file === journal) attempts++;
    return write.call(this, file, content);
  };
  try {
    const wire = await h.call('cmd.project.importFullArchiveV1', { ...request, confirmed: true, openAfterImport: false,
      projectName: 'Synthetic Advanced Donor Refused' });
    assert.equal(wire.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(wire));
    assert.equal(attempts, 0);
    assert.equal(fs.existsSync(journal), false);
    assert.deepEqual(fs.readdirSync(h.library).sort(), books);
    assert.deepEqual(archiveFixtureRoster(h.root), box);
    assert.equal(sha(fs.readFileSync(donor.file)), donor.archiveSha);
    return true;
  } finally { storage.writeFileAtomic = write; }
}

function assertPortableDonorPathsAbsent(donor) {
  for (const file of donor.oldPaths) assert.throws(() => fs.lstatSync(file), { code: 'ENOENT' });
}

function holdPortableDonorOutsideItsOriginalPath(root, donor) {
  const archive = readProjectArchivePayload(fs.readFileSync(donor.file));
  const record = JSON.parse(archive.entries.find(row => row.relativePath === donor.scene + suffix).buffer);
  assert.deepEqual([record.manifestPath, record.scenePath], [manifestAt(donor.book), path.join(donor.book, donor.scene)]);
  const before = archiveFixtureRoster(donor.book);
  const book = path.join(root, 'portable-donor-custody');
  fs.renameSync(donor.book, book);
  assert.deepEqual(archiveFixtureRoster(book), before);
  const held = { ...donor, book, oldPaths: [record.manifestPath, record.scenePath] };
  assertPortableDonorPathsAbsent(held);
  fs.writeFileSync(path.join(root, 'portable-donor-custody.json'), JSON.stringify(held), { flag: 'wx' });
  return held;
}

async function portableArchiveWithChangedRecovery(root, donor, label, patch) {
  const archive = readProjectArchivePayload(fs.readFileSync(donor.file));
  const recoveryPath = stateDir + '/recovery/project-truth.latest.v1.json';
  const previous = archive.entries.find(row => row.relativePath === recoveryPath);
  const buffer = Buffer.from(JSON.stringify({ ...JSON.parse(previous.buffer), ...patch }));
  const files = archive.entries.map(row => row === previous ? { ...row, buffer, size: buffer.length, sha256: sha(buffer) } : row);
  const bytes = await resealGraphArchive(archive, files);
  assert.equal(readProjectArchivePayload(bytes).manifest.project.projectId, donor.projectId);
  const file = archiveAt(root, label);
  fs.writeFileSync(file, bytes, { flag: 'wx' });
  return file;
}

async function resealGraphArchive(archive, files) {
  const sourceManifest = files.find(row => row.relativePath === manifestName);
  const manifest = { ...archive.manifest, project: { ...archive.manifest.project, manifestSha256: sourceManifest.sha256 },
    entries: files.map(({ buffer, ...row }) => row), directories: archive.directories };
  const source = JSON.parse(sourceManifest.buffer);
  const { hashCanonicalValue } = await import('../../src/derived/deriveView.mjs');
  const { buildAtlasGraphPackage } = await import('../../src/export/atlas/v1/atlasGraphPackageV1.mjs');
  // Preview verifies Graph against every physical project entry, including
  // recovery metadata. Keep author facts while binding the changed roster.
  const snapshotRevision = hashCanonicalValue({ manifestSha256: sourceManifest.sha256,
    files: files.map(row => [row.relativePath, row.size, row.sha256])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    directories: archive.directories.map(row => row.relativePath).sort() });
  const projectId = source.projectId;
  const project = { id: projectId, title: source.projectName, atlas: source.atlas, snapshotRevision,
    ...(Object.hasOwn(source, 'unknownFields') ? { unknownFields: source.unknownFields } : {}) };
  const graph = buildAtlasGraphPackage({ projectId, coreState: { data: { projects: { [projectId]: project } } } });
  assert.equal(graph.ok, true, JSON.stringify(graph));
  return graphArchiveWithAttachments({ ...archive, manifest, entries: files }, serializeAtlasGraphArchiveEntries(graph.value));
}

async function rejectUnverifiedPortableReceipt(root, h, donor) {
  const commandId = 'cmd.project.importFullArchiveV1';
  const journal = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const storage = require('../../src/utils/fileManager.js'), write = storage.writeFileAtomic;
  let journalWrites = 0;
  storage.writeFileAtomic = function(file, content) {
    if (file === journal) journalWrites++;
    return write.call(this, file, content);
  };
  const choose = file => {
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
  };
  const refused = async (request, code) => {
    const reply = await h.call(commandId, { ...request, confirmed: true, openAfterImport: false });
    assert.equal(reply.value?.error?.code, code, JSON.stringify(reply));
  };
  try {
    assertPortableDonorPathsAbsent(donor);
    const initial = archiveFixtureRoster(h.root);
    choose(donor.file);
    await refused({ requestId: 'portable-no-preview', mode: 'copy' }, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE');
    assert.deepEqual(archiveFixtureRoster(h.root), initial);
    for (const [label, patch] of [
      ['portable-wrong-owner', { projectId: 'project-ffffffff-ffff-4fff-8fff-ffffffffffff' }],
      ['portable-bad-continuation', { previousText: '{}' }],
    ]) {
      choose(await portableArchiveWithChangedRecovery(root, donor, label, patch));
      const request = { requestId: label, mode: 'copy' };
      assert.equal((await h.command(commandId, request)).copyAvailable, false);
      await refused(request, 'E_PROJECT_ARCHIVE_COPY_PORTABLE_HISTORY_UNVERIFIED');
      assert.deepEqual(archiveFixtureRoster(h.root), initial);
    }

    // The old generic duplicate recovery would remove this staged object and
    // clear the journal. This Confirm has permission for neither operation.
    const pendingDuplicate = makeRecoverableDuplicatePending(h, 'Awaiting Portable Confirm');
    const foreign = pendingDuplicate.tempRoot;
    const selected = archiveAt(root, 'portable-selected');
    fs.copyFileSync(donor.file, selected, fs.constants.COPYFILE_EXCL);
    choose(selected);
    const request = { requestId: 'portable-bound-with-foreign-pending', mode: 'copy' };
    const preview = await h.command(commandId, request);
    assert.deepEqual([preview.copyAvailable, preview.collision], [true, false]);
    pendingDuplicate.publishJournal();
    const withPending = archiveFixtureRoster(h.root);
    const journalIdentity = fs.lstatSync(journal).ino, foreignIdentity = fs.lstatSync(foreign).ino;
    await refused({ ...request, requestId: 'portable-wrong-token' }, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE');
    await refused(request, 'E_PROJECT_ARCHIVE_IMPORT_JOURNAL_STALE');
    const replacement = archiveAt(root, 'portable-same-zip-different-inode');
    fs.copyFileSync(selected, replacement, fs.constants.COPYFILE_EXCL);
    fs.renameSync(replacement, selected);
    await refused(request, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE');
    assert.equal(journalWrites, 0);
    assert.deepEqual(archiveFixtureRoster(h.root), withPending);
    assert.equal(fs.lstatSync(journal).ino, journalIdentity);
    assert.equal(fs.lstatSync(foreign).ino, foreignIdentity);
    assert.equal(sha(fs.readFileSync(donor.file)), donor.archiveSha);
    fs.writeFileSync(sameHostEvidence(root, 'portable-refused'), JSON.stringify({ pid: process.pid, journalWrites }), { flag: 'wx' });
  } finally { storage.writeFileAtomic = write; }
}

const portableCrashExits = new Map([['portable-crash-before', 73], ['portable-crash-after', 74]]);
const portableImportCommand = 'cmd.project.importFullArchiveV1';

async function portableHandoffRequest(h, donor, phase) {
  assertPortableDonorPathsAbsent(donor);
  assert.deepEqual(fs.readdirSync(h.library), []);
  const request = { requestId: phase, mode: 'copy' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
  const preview = await h.command(portableImportCommand, request);
  assert.deepEqual([preview.copyAvailable, preview.collision, preview.archiveManifest.archiveSha256],
    [true, false, donor.archiveSha]);
  return { ...request, confirmed: true, openAfterImport: false };
}

function observePortableHandoff(h, donor) {
  const file = path.join(h.library, '.project-lifecycle-journal.v1.json');
  const bytes = fs.readFileSync(file, 'utf8'), journal = JSON.parse(bytes);
  const marker = '.yalken-wp201.inherited-' + donor.markerSha + '.json';
  assert.deepEqual([journal.phase, journal.sourceProjectId, journal.portableHistory.archiveSha256,
    journal.portableHistory.originalPath, journal.portableHistory.historicalPath, journal.portableHistory.markerSha256],
  ['importing-to-temp', donor.projectId, donor.archiveSha, donor.scene + suffix, marker, donor.markerSha]);
  assert.notEqual(journal.projectId, donor.projectId);
  assert.equal(path.dirname(journal.tempRoot), h.library);
  assert.equal(path.dirname(journal.targetRoot), h.library);
  return { file, bytes, journal, marker };
}

async function rejectStalePortableHandoff(root, h, donor) {
  const unchanged = inputGuard(donor, donor.file);
  const reader = fs.promises, read = reader.readFile;
  for (const kind of ['occupied-target', 'staging', 'journal-without-witness', 'journal-digest']) {
    const request = await portableHandoffRequest(h, donor, 'portable-stale-' + kind);
    let held;
    reader.readFile = async function(file, ...args) {
      const bytes = await read.call(this, file, ...args);
      if (typeof file === 'string' && file.endsWith('/dist/native/project-archive-fs')) {
        assert.equal(held, undefined);
        held = observePortableHandoff(h, donor);
        if (kind === 'occupied-target') {
          fs.writeFileSync(held.journal.targetRoot, 'Independent destination', { flag: 'wx' });
          held.targetInode = fs.lstatSync(held.journal.targetRoot).ino;
        } else if (kind === 'staging') {
          const marker = path.join(held.journal.tempRoot, held.marker);
          const replacement = path.join(root, 'staged-inert-new-inode');
          fs.copyFileSync(marker, replacement, fs.constants.COPYFILE_EXCL);
          fs.renameSync(replacement, marker);
        } else {
          const { portableHistory, ...foreign } = held.journal;
          assert.equal(portableHistory.markerSha256, donor.markerSha);
          // The legacy tuple stays exact while the authority witness is lost or replaced.
          if (kind === 'journal-digest') foreign.portableHistory = { ...portableHistory, markerSha256: '0'.repeat(64) };
          fs.writeFileSync(held.file, JSON.stringify(foreign) + '\n');
        }
        held.stage = archiveFixtureRoster(held.journal.tempRoot);
        held.journalBytes = fs.readFileSync(held.file);
      }
      return bytes;
    };
    let reply;
    try { reply = await h.call(portableImportCommand, request); }
    finally { reader.readFile = read; }
    assert.ok(held);
    if (kind === 'occupied-target') {
      assert.equal(reply.value?.error?.code, 'E_PROJECT_ARCHIVE_IMPORT_TARGET_EXISTS', JSON.stringify(reply));
      assert.deepEqual([reply.value.error.details.publication.namePublished, reply.value.error.details.cleanup],
        [false, 'OWNED_STAGING_REMOVED']);
      assert.equal(fs.readFileSync(held.journal.targetRoot, 'utf8'), 'Independent destination');
      assert.equal(fs.lstatSync(held.journal.targetRoot).ino, held.targetInode);
      assert.equal(fs.existsSync(held.journal.tempRoot), false);
      assert.equal(fs.existsSync(held.file), false);
      fs.renameSync(held.journal.targetRoot, path.join(root, 'portable-held-occupied-target'));
      unchanged();
      continue;
    }
    assert.equal(reply.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE', JSON.stringify(reply));
    assert.deepEqual([reply.value.error.details.publication.namePublished, reply.value.error.details.cleanup],
      [false, 'STAGING_OWNERSHIP_UNCONFIRMED']);
    assert.equal(fs.existsSync(held.journal.targetRoot), false);
    assert.deepEqual(archiveFixtureRoster(held.journal.tempRoot), held.stage);
    assert.deepEqual(fs.readFileSync(held.file), held.journalBytes);
    unchanged();
    // Park the retained test objects intact before selecting an independent guard.
    if (kind !== 'journal-digest') {
      fs.renameSync(held.journal.tempRoot, path.join(root, 'portable-held-stage-' + kind));
      fs.renameSync(held.file, path.join(root, 'portable-held-journal-' + kind + '.json'));
    }
  }
  fs.writeFileSync(sameHostEvidence(root, 'portable-handoff-refused'), JSON.stringify({ pid: process.pid }), { flag: 'wx' });
}

async function interruptPortablePublication(root, h, donor, phase) {
  const unchanged = inputGuard(donor, donor.file);
  const request = await portableHandoffRequest(h, donor, phase);
  const reader = fs.promises, read = reader.readFile;
  const after = phase === 'portable-crash-after';
  let reads = 0;
  reader.readFile = async function(file, ...args) {
    const bytes = await read.call(this, file, ...args);
    if (typeof file !== 'string' || !file.endsWith('/dist/native/project-archive-fs') || ++reads !== (after ? 2 : 1)) return bytes;
    const held = observePortableHandoff(h, donor);
    const { tempRoot, targetRoot, projectId } = held.journal;
    const book = after ? targetRoot : tempRoot;
    assert.equal(fs.existsSync(after ? tempRoot : targetRoot), false);
    assert.equal(json(manifestAt(book)).projectId, projectId);
    assert.equal(sha(fs.readFileSync(path.join(book, held.marker))), donor.markerSha);
    assert.equal(fs.existsSync(path.join(book, donor.scene + suffix)), false);
    unchanged();
    fs.writeFileSync(sameHostEvidence(root, phase), JSON.stringify({ pid: process.pid, root: h.root, after,
      journal: held.file, journalBytes: held.bytes, tempRoot, targetRoot, book, roster: archiveFixtureRoster(book) }), { flag: 'wx' });
    // Deliberately lose the Main process without its catch/finally or a return.
    process.exit(portableCrashExits.get(phase));
  };
  try { await h.call(portableImportCommand, request); }
  finally { reader.readFile = read; }
  assert.fail('The native publication checkpoint was not reached');
}

async function verifyInterruptedPortablePublication(root, h, donor, phase, held) {
  assert.notEqual(process.pid, held.pid);
  assertPortableDonorPathsAbsent(donor);
  const unchanged = inputGuard(donor, donor.file);
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [donor.file] });
  const request = { requestId: phase, mode: 'copy' };
  assert.equal((await h.command(portableImportCommand, request)).copyAvailable, true);
  const blocked = await h.call(portableImportCommand, { ...request, confirmed: true, openAfterImport: false });
  assert.equal(blocked.value?.error?.code, 'E_PROJECT_ARCHIVE_IMPORT_JOURNAL_STALE', JSON.stringify(blocked));
  assert.equal(fs.readFileSync(held.journal, 'utf8'), held.journalBytes);
  assert.equal(fs.existsSync(held.after ? held.tempRoot : held.targetRoot), false);
  assert.deepEqual(archiveFixtureRoster(held.book), held.roster);
  unchanged();
  fs.writeFileSync(sameHostEvidence(root, phase), JSON.stringify({ pid: process.pid, originalPid: held.pid }), { flag: 'wx' });
}

const plainBasisPhaseFile = (root, phase) => path.join(root, phase + '.json');
const plainBasisCarrier = stateDir + '/recovery/import-copy-source/';

function plainBasisInput(root) {
  const file = archiveAt(root, 'plain-basis');
  const bytes = fs.readFileSync(file);
  const archive = readProjectArchivePayload(bytes);
  const entries = new Map(archive.entries.map(row => [row.relativePath, row]));
  const manifest = JSON.parse(entries.get(manifestName).buffer);
  const scenes = Object.entries(manifest.treeIdentity.nodes)
    .filter(([, node]) => node.present && ['scene', 'chapter-file'].includes(node.kind))
    .map(([id, node]) => ({ id, relative: node.bindingKey.slice('file:'.length) }))
    .map(scene => ({ ...scene, source: entries.get(scene.relative).buffer,
      marker: entries.get(scene.relative + suffix)?.buffer }));
  assert.ok(scenes.length >= 2);
  const inherited = archive.entries.filter(row => row.relativePath.startsWith('.yalken-wp201.inherited-'));
  const treePath = treeCommitPathFor(manifestName);
  const createReceipt = entries.get(treePath);
  let createHistory = [];
  if (createReceipt) {
    const receipt = JSON.parse(createReceipt.buffer);
    assert.equal(receipt.kind, 'legacy-create-and-order-scene');
    const packetPath = path.relative('/portable', recoveryPacketPathFor('/portable/' + manifestName, receipt.transactionId));
    const packet = entries.get(packetPath);
    assert.ok(packet);
    assert.equal(sha(packet.buffer.subarray(0, -1)), receipt.packetDigest);
    createHistory = [createReceipt, packet];
  }
  return { file, bytes, archive, manifest, scenes, inherited, createHistory };
}

async function exportPlainBasisDonor(root, h) {
  const { WORKSPACE_QUERY_IDS } = require('../../src/shared/workspaceQueryRegistry.cjs');
  const { createDefaultBookProfile } = await import('../../src/core/bookProfile.mjs');
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName: donorName });
  const tree = await h.host.invoke('ui:workspace-query-bridge', WORKSPACE_QUERY_IDS.PROJECT_TREE, { projectId, tab: 'roman' });
  assert.equal(tree.ok, true);
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children.find(node => node.kind === 'chapter-folder');
  const ids = [documentId];
  let orderedCreate;
  for (const name of ['Basis B', 'Basis C']) {
    const node = await h.command('cmd.project.tree.createNode', { projectId, parentNodeId: chapter.nodeId, kind: 'scene', name });
    if (name === 'Basis B') orderedCreate = node;
    ids.push(node.nodeId);
  }
  // The ordinary V3 exporter includes Graph when the book has an Atlas
  // author domain. Create it before any Save, with no facts or later author receipt.
  await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap',
    entityId: 'basis-entity', name: 'Базовый персонаж', entityKind: 'character' });
  for (const [index, nodeId] of ids.entries()) {
    await h.command('cmd.project.document.open', { projectId, nodeId });
    h.host.editor.bookProfile = createDefaultBookProfile({ formatId: ['A4', 'A5', 'LETTER'][index] });
    await h.save(beforeText + ' ' + (index + 1));
  }
  const file = archiveAt(root, 'plain-basis');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: file });
  await h.command('cmd.project.exportFullArchiveV1', { requestId: 'plain-basis-export', confirmed: true });
  const input = plainBasisInput(root);
  assert.equal(input.archive.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.equal(input.scenes.length, 3);
  assert.equal(input.createHistory.length, 2);
  const [receipt, packet] = input.createHistory.map(row => JSON.parse(row.buffer));
  assert.deepEqual([receipt.transactionId, receipt.projectId, receipt.treeRevision, receipt.kind],
    [orderedCreate.transactionId, projectId, tree.treeRevision + 1, 'legacy-create-and-order-scene']);
  assert.deepEqual(packet.plan.createdNodeIds, [ids[1]]);
  assert.deepEqual(packet.plan.pathBindings.map(row => [row.nodeId, row.newNodeId]), [[documentId, documentId]]);
  assert.equal(input.scenes.filter(scene => JSON.parse(scene.marker).manifestDigest
    !== input.archive.manifest.project.manifestSha256).length, 2);
  const atlas = input.manifest.atlas;
  assert.ok(Object.values(atlas.continuityFactLedgers ?? {}).every(ledger => Object.keys(ledger).length === 0));
  assert.deepEqual(Object.keys(atlas.storyEvents?.records ?? {}), []);
  const session = JSON.parse(input.archive.entries.find(row => row.relativePath === stateDir + '/' + sessionName).buffer);
  const oldDigests = new Set(input.scenes.map(scene => JSON.parse(scene.marker).manifestDigest));
  assert.ok(session.eventLog.events.every(event => !oldDigests.has(event.operationEnvelope?.recoveryProvenance?.sourceHash)));

  fs.writeFileSync(plainBasisPhaseFile(root, 'plain-basis-donor'), JSON.stringify({ root: h.root, projectId }), { flag: 'wx' });
}

function assertPlainBasisHistory(book, input, activeId = null) {
  const expected = new Set(input.inherited.map(row => row.relativePath));
  for (const row of input.inherited) assert.deepEqual(fs.readFileSync(path.join(book, row.relativePath)), row.buffer);
  for (const row of input.createHistory) {
    const name = archiveHistoryName(sha(row.buffer));
    expected.add(name);
    assert.deepEqual(fs.readFileSync(path.join(book, name)), row.buffer);
    assert.equal(fs.existsSync(path.join(book, row.relativePath)), false);
  }
  assert.equal(fs.existsSync(treeCommitPathFor(manifestAt(book))), false);
  for (const scene of input.scenes) {
    if (scene.marker) {
      const name = archiveHistoryName(sha(scene.marker));
      expected.add(name);
      assert.deepEqual(fs.readFileSync(path.join(book, name)), scene.marker);
    }
    assert.equal(fs.existsSync(path.join(book, scene.relative + suffix)), scene.id === activeId);
  }
  const files = fs.readdirSync(book);
  assert.deepEqual(files.filter(name => name.startsWith('.yalken-wp201.inherited-')).sort(), [...expected].sort());
  assert.equal(fs.existsSync(path.join(book, pendingName)), false);
  assert.equal(fs.existsSync(path.join(book, '.yalken-location.v1.json')), false);
}

function assertPlainBasisProvenance(book, input, projectId, requireLive = true) {
  const manifest = json(manifestAt(book));
  assert.equal(manifest.projectId, projectId);
  assert.equal(manifest.copiedFromProjectId, input.manifest.projectId);
  for (const { id, relative } of input.scenes) assert.equal(manifest.treeIdentity.nodes[id].bindingKey, 'file:' + relative);
  for (const row of input.archive.entries.filter(row => row.relativePath.startsWith(plainBasisCarrier))) {
    assert.deepEqual(fs.readFileSync(path.join(book, row.relativePath)), row.buffer);
  }
  const pair = [sessionName, authorityName].map(name => input.archive.entries.find(row => row.relativePath === stateDir + '/' + name));
  const livePath = path.join(book, stateDir, sessionName);
  if (requireLive || pair.every(Boolean)) {
    const live = json(livePath);
    assert.equal(live.projectId, projectId);
    assert.deepEqual(Object.keys(live.coreState.data.projects), [projectId]);
  }
  if (pair.every(Boolean)) {
    const parent = path.join(book, stateDir, 'recovery/import-copy-source');
    const [carrier] = fs.readdirSync(parent).filter(name => {
      const record = json(path.join(parent, name, 'provenance.v1.json'));
      return record.sourceProjectId === input.manifest.projectId && record.projectId === projectId;
    });
    const historical = path.join(parent, carrier);
    const provenance = json(path.join(historical, 'provenance.v1.json'));
    assert.equal(provenance.role, 'HISTORICAL_ONLY');
    for (const row of pair) assert.deepEqual(fs.readFileSync(path.join(historical, path.basename(row.relativePath))), row.buffer);
  }
}

async function copyPlainBasisAndSave(root, h, phase, donorBook = null) {
  const input = plainBasisInput(root);
  const sourceProject = input.manifest.projectId;
  assert.equal(fs.readdirSync(h.library).some(name => {
    const file = manifestAt(path.join(h.library, name));
    return fs.existsSync(file) && json(file).projectId === sourceProject;
  }), Boolean(donorBook));
  const donorUnchanged = donorBook ? inputGuard({ book: donorBook }, input.file) : null;
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [input.file] });
  const request = { requestId: phase, mode: 'copy' };
  const preview = await h.command(portableImportCommand, request);
  assert.deepEqual([preview.copyAvailable, preview.collision], [true, Boolean(donorBook)]);
  const copied = await h.command(portableImportCommand, { ...request, confirmed: true, openAfterImport: false,
    projectName: 'Plain V3 ' + phase });
  assert.notEqual(copied.projectId, sourceProject);
  assert.equal(copied.publication.readbackVerified, true);
  const book = projectById(h.library, copied.projectId);
  const scene = input.scenes.find(row => row.marker
    && JSON.parse(row.marker).manifestDigest === input.archive.manifest.project.manifestSha256);
  assert.ok(scene);
  for (const row of input.scenes) assert.deepEqual(fs.readFileSync(path.join(book, row.relative)), row.source);
  assertPlainBasisProvenance(book, input, copied.projectId, false);
  await h.command('cmd.project.lifecycle.open', { projectId: copied.projectId });
  await h.command('cmd.project.document.open', { projectId: copied.projectId, nodeId: scene.id });
  const activeBefore = input.scenes.filter(row => fs.existsSync(path.join(book, row.relative + suffix)));
  const journalBefore = fs.existsSync(path.join(book, pendingName));
  const { composeDocumentContentFromBase, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const plainText = parseObservablePayload(scene.source.toString('utf8')).text + ' Получатель добавил новую строку.';
  const edit = composeDocumentContentFromBase({ baseContent: h.host.editor.content, nextVisibleText: plainText });
  assert.equal(edit.ok, true);
  const contents = h.host.window.webContents, send = contents.send, events = [];
  contents.send = function(channel, payload) { events.push({ channel, payload }); return send.call(this, channel, payload); };
  try { assert.deepEqual(await h.save(edit.content, plainText), { ok: true }); } finally { contents.send = send; }
  assert.equal(activeBefore.length, 0);
  assert.equal(journalBefore, false);
  assert.equal(events.filter(row => row.channel === 'editor:snapshot-request').length, 1);
  assert.deepEqual(events.filter(row => row.channel === 'set-dirty' && row.payload.ack?.kind === 'SAVED')
    .map(row => row.payload.ack.savedGeneration), [h.host.editor.generation]);
  const scenePath = path.join(book, scene.relative), manifestPath = manifestAt(book);
  const marker = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.deepEqual([marker.scenePath, marker.manifestPath, marker.revision, marker.sceneDigest, marker.manifestDigest],
    [scenePath, manifestPath, h.host.editor.generation, sha(edit.content), sha(fs.readFileSync(manifestPath))]);
  assertPlainBasisHistory(book, input, scene.id);
  for (const sibling of input.scenes.filter(row => row !== scene)) {
    assert.deepEqual(fs.readFileSync(path.join(book, sibling.relative)), sibling.source);
  }
  assertPlainBasisProvenance(book, input, copied.projectId);
  assert.deepEqual(fs.readFileSync(input.file), input.bytes);
  donorUnchanged?.();
  fs.writeFileSync(plainBasisPhaseFile(root, phase), JSON.stringify({ pid: process.pid, root: h.root, book,
    projectId: copied.projectId, sceneId: scene.id, relative: scene.relative,
    sceneSha: sha(edit.content), markerSha: sha(fs.readFileSync(scenePath + suffix)) }), { flag: 'wx' });
}

async function reopenPlainBasis(root, saved, h, phase) {
  const input = plainBasisInput(root);
  const before = archiveFixtureRoster(saved.book);
  assert.notEqual(process.pid, saved.pid);
  await h.command('cmd.project.lifecycle.open', { projectId: saved.projectId });
  await h.command('cmd.project.document.open', { projectId: saved.projectId, nodeId: saved.sceneId });
  assert.deepEqual([h.host.editor.projectId, h.host.editor.documentId, sha(h.host.editor.content)],
    [saved.projectId, saved.sceneId, saved.sceneSha]);
  const scenePath = path.join(saved.book, saved.relative);
  const marker = await readVerifiedProjectTransaction({ manifestPath: manifestAt(saved.book), scenePath });
  assert.equal(marker.sceneDigest, saved.sceneSha);
  assert.equal(sha(fs.readFileSync(scenePath + suffix)), saved.markerSha);
  for (const sibling of input.scenes.filter(row => row.id !== saved.sceneId)) {
    assert.deepEqual(fs.readFileSync(path.join(saved.book, sibling.relative)), sibling.source);
  }
  assertPlainBasisHistory(saved.book, input, saved.sceneId);
  assertPlainBasisProvenance(saved.book, input, saved.projectId);
  assert.deepEqual(archiveFixtureRoster(saved.book), before);
  fs.writeFileSync(plainBasisPhaseFile(root, phase), JSON.stringify({ pid: process.pid, savePid: saved.pid,
    projectId: saved.projectId, sceneId: saved.sceneId, markerSha: saved.markerSha, sceneSha: saved.sceneSha }), { flag: 'wx' });
}

async function exportPlainBasisRecopy(root, first, h) {
  await h.command('cmd.project.lifecycle.open', { projectId: first.projectId });
  await h.command('cmd.project.document.open', { projectId: first.projectId, nodeId: first.sceneId });
  assert.equal(sha(h.host.editor.content), first.sceneSha);
  fs.mkdirSync(root);
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: archiveAt(root, 'plain-basis') });
  await h.command('cmd.project.exportFullArchiveV1', { requestId: 'plain-basis-recopy-export', confirmed: true });
  const input = plainBasisInput(root);
  assert.equal(input.archive.manifest.schemaVersion, 'yalken-project-archive.v3');
  assert.equal(input.manifest.projectId, first.projectId);
  assert.equal(input.scenes.length, 3);
  assert.deepEqual(input.scenes.filter(row => row.marker).map(row => sha(row.marker)), [first.markerSha]);
  assert.equal(input.createHistory.length, 0);
  assert.equal(input.inherited.length, 5);
  assert.equal(input.archive.entries.filter(row => row.relativePath.startsWith(plainBasisCarrier)
    && row.relativePath.endsWith('/provenance.v1.json')).length, 1);
  fs.writeFileSync(plainBasisPhaseFile(root, 'first-copy-roster'), JSON.stringify(archiveFixtureRoster(first.book)), { flag: 'wx' });
}

async function rejectUnverifiedPlainBasisCarrier(root, h) {
  const input = plainBasisInput(root);
  const members = input.archive.entries.filter(row => row.relativePath.startsWith(plainBasisCarrier));
  const index = members.find(row => row.relativePath.endsWith('/provenance.v1.json'));
  const session = members.find(row => row.relativePath.endsWith('/' + sessionName));
  assert.ok(index && session);
  const libraryBefore = archiveFixtureRoster(h.root);
  const record = JSON.parse(index.buffer);
  const directory = path.posix.dirname(index.relativePath);
  const unexpected = directory + '/unknown.json';
  const cases = [
    ['role', index, { ...record, role: 'LIVE_AUTHORITY' }],
    ['foreign-owner', index, { ...record, projectId: 'project-foreign-archive-owner' }],
    ['pair-bytes', session, { ...JSON.parse(session.buffer), newAuthority: true }],
    ['extra-member', { relativePath: unexpected, archivePath: 'project/' + unexpected, type: 'file' }, {}],
  ];
  for (const [label, changed, value] of cases) {
    const buffer = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    const file = archiveAt(root, 'plain-basis-invalid-carrier-' + label);
    const rows = [...input.archive.entries.filter(row => row !== changed),
      { ...changed, buffer, size: buffer.length, sha256: sha(buffer) }];
    fs.writeFileSync(file, await resealGraphArchive(input.archive, rows), { flag: 'wx' });
    const before = fs.readFileSync(file);
    h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    const request = { requestId: 'plain-basis-carrier-' + label, mode: 'copy' };
    assert.equal((await h.command(portableImportCommand, request)).copyAvailable, false, label);
    const reply = await h.call(portableImportCommand, { ...request, confirmed: true, openAfterImport: false });
    assert.equal(reply.value?.error?.code, 'E_PROJECT_ARCHIVE_COPY_PORTABLE_HISTORY_UNVERIFIED', JSON.stringify(reply));
    assert.deepEqual(archiveFixtureRoster(h.root), libraryBefore);
    assert.deepEqual(fs.readFileSync(file), before);
  }
  assert.deepEqual(fs.readFileSync(input.file), input.bytes);
}

async function rejectUnverifiedPlainBasis(root, h) {
  const { projectId } = await h.command('cmd.project.lifecycle.create', { projectName: 'Blocked Copy draft' });
  const input = plainBasisInput(root);
  const scene = input.scenes[1];
  const markerName = scene.relative + suffix;
  const marker = JSON.parse(scene.marker);
  const rewrite = (relativePath, buffer) => ({ relativePath, archivePath: 'project/' + relativePath,
    type: 'file', buffer, size: buffer.length, sha256: sha(buffer) });
  const marked = (record, name = markerName) => input.archive.entries.map(row => row.relativePath === markerName
    ? rewrite(name, Buffer.from(JSON.stringify(record) + '\n')) : row);
  const markerPaths = input.scenes.map(row => row.relative + suffix);
  const wrongRole = { ...input.archive, directories: [...input.archive.directories, ...markerPaths.map(relativePath => ({
    relativePath, archivePath: 'project/' + relativePath + '/', type: 'directory',
  }))] };
  const cases = [
    ['foreign', marked({ ...marker, manifestPath: '/foreign-book/' + manifestName,
      scenePath: '/foreign-book/' + scene.relative })],
    ['digest', marked({ ...marker, sceneDigest: 'f'.repeat(64) })],
    ['unknown-shape', marked({ ...marker, extraAuthority: true })],
    ['orphan', marked(marker, path.posix.join(path.posix.dirname(scene.relative), 'Orphan.txt' + suffix))],
    ['pending', [...input.archive.entries, rewrite(pendingName, Buffer.from('{}'))]],
    ['partial-stage10', input.archive.entries.filter(row => row.relativePath !== stateDir + '/' + authorityName)],
    ['collision', [...input.archive.entries, rewrite(archiveHistoryName(sha(scene.marker)).toUpperCase(), scene.marker)],
      'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION'],
    ['marker-directories', input.archive.entries.filter(row => !markerPaths.includes(row.relativePath)), undefined, wrongRole],
  ];
  const [createReceipt, createPacket] = input.createHistory;
  assert.ok(createReceipt && createPacket);
  const record = JSON.parse(createReceipt.buffer);
  const replace = (member, value) => input.archive.entries.map(row => row === member
    ? rewrite(member.relativePath, Buffer.from(JSON.stringify(value) + '\n')) : row);
  const changePacket = JSON.parse(createPacket.buffer);
  changePacket.plan.createdNodeIds = [changePacket.plan.pathBindings[0].nodeId];
  const changedBytes = Buffer.from(JSON.stringify(changePacket) + '\n');
  const staleManifest = structuredClone(input.manifest);
  const [createdNodeId] = JSON.parse(createPacket.buffer).plan.createdNodeIds;
  const initialId = changePacket.plan.pathBindings[0].nodeId;
  [staleManifest.treeIdentity.nodes[createdNodeId].bindingKey, staleManifest.treeIdentity.nodes[initialId].bindingKey] =
    [staleManifest.treeIdentity.nodes[initialId].bindingKey, staleManifest.treeIdentity.nodes[createdNodeId].bindingKey];
  cases.push(
    ['create-wrong-kind', replace(createReceipt, { ...record, kind: 'move' })],
    ['create-wrong-revision', replace(createReceipt, { ...record, treeRevision: record.treeRevision + 1 })],
    ['create-foreign-owner', replace(createReceipt, { ...record, projectId: 'foreign-archive-owner' })],
    ['create-packet-missing', input.archive.entries.filter(row => row !== createPacket)],
    ['create-receipt-missing', input.archive.entries.filter(row => row !== createReceipt)],
    ['create-extra-packet', [...input.archive.entries,
      rewrite(path.posix.dirname(createPacket.relativePath) + '/wp201-' + 'e'.repeat(64) + '.json', createPacket.buffer)]],
    ['create-stale-node-bindings', replace(input.archive.entries.find(row => row.relativePath === manifestName), staleManifest)],
    ['create-mutated-plan', input.archive.entries.map(row =>
      row === createReceipt ? rewrite(row.relativePath, Buffer.from(JSON.stringify({ ...record,
        packetDigest: sha(changedBytes.subarray(0, -1)) }) + '\n'))
        : row === createPacket ? rewrite(row.relativePath, changedBytes) : row)],
    ['create-history-collision', [...input.archive.entries, rewrite(archiveHistoryName(sha(createPacket.buffer)).toUpperCase(), createPacket.buffer)],
      'E_PROJECT_ARCHIVE_COPY_HISTORY_COLLISION'],
  );
  const initial = archiveFixtureRoster(h.root);
  const choose = file => { h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] }); };
  async function refuse(request, code) {
    const reply = await h.call(portableImportCommand, { ...request, confirmed: true, openAfterImport: false });
    assert.equal(reply.value?.error?.code, code, JSON.stringify(reply));
  }
  for (const [label, entries, code = 'E_PROJECT_ARCHIVE_COPY_PORTABLE_HISTORY_UNVERIFIED', archive = input.archive] of cases) {
    const file = archiveAt(root, 'plain-basis-invalid-' + label);
    fs.writeFileSync(file, await resealGraphArchive(archive, entries), { flag: 'wx' });
    choose(file);
    const request = { requestId: label, mode: 'copy' };
    assert.equal((await h.command(portableImportCommand, request)).copyAvailable, false, label);
    await refuse(request, code);
    assert.deepEqual(archiveFixtureRoster(h.root), initial);
  }

  const pending = makeRecoverableDuplicatePending(h, 'Blocked Plain V3');
  choose(input.file);
  const request = { requestId: 'plain-basis-journal', mode: 'copy' };
  assert.equal((await h.command(portableImportCommand, request)).copyAvailable, true);
  pending.publishJournal();
  const prior = readArchiveTestTree(h.root);
  await refuse(request, 'E_PROJECT_ARCHIVE_IMPORT_JOURNAL_STALE');
  assert.deepEqual(readArchiveTestTree(h.root), prior);

  const pick = archiveAt(root, 'plain-basis-current');
  fs.copyFileSync(input.file, pick, fs.constants.COPYFILE_EXCL);
  choose(pick);
  const drift = { requestId: 'plain-basis-drift', mode: 'copy' };
  await h.command(portableImportCommand, drift);
  const replacement = archiveAt(root, 'plain-basis-same-bytes-new-inode');
  fs.copyFileSync(pick, replacement, fs.constants.COPYFILE_EXCL);
  fs.renameSync(replacement, pick);
  await refuse(drift, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE');
  assert.deepEqual(readArchiveTestTree(h.root), prior);

  choose(input.file);
  const dirtyRequest = { requestId: 'plain-basis-dirty', mode: 'copy' };
  assert.equal((await h.command(portableImportCommand, dirtyRequest)).copyAvailable, true);
  assert.equal(h.host.editor.projectId, projectId);
  const generation = h.host.editor.generation + 1;
  const { composeDocumentContentFromBase } = require('../../src/core/document-content-envelope-v1.cjs');
  const plainText = 'Новая строка, которую ещё не сохранили.';
  const edit = composeDocumentContentFromBase({ baseContent: h.host.editor.content, nextVisibleText: plainText });
  assert.equal(edit.ok, true);
  h.host.editor = { ...h.host.editor, generation, plainText, content: edit.content };
  assert.equal((await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
  const draft = structuredClone(h.host.editor);
  await refuse(dirtyRequest, 'E_PROJECT_ARCHIVE_COPY_SOURCE_STALE');
  assert.deepEqual(h.host.editor, draft);
  assert.deepEqual(readArchiveTestTree(h.root), prior);
  assert.deepEqual(fs.readFileSync(input.file), input.bytes);
}

async function rejectForeignActivePlainBasis(root, saved, h) {
  const input = plainBasisInput(root);
  await h.command('cmd.project.lifecycle.open', { projectId: saved.projectId });
  await h.command('cmd.project.document.open', { projectId: saved.projectId, nodeId: saved.sceneId });
  const scenePath = path.join(saved.book, saved.relative);
  const active = scenePath + suffix;
  const ownMarker = fs.readFileSync(active);
  const original = JSON.parse(input.scenes.find(row => row.id === saved.sceneId).marker);
  const foreign = { ...JSON.parse(ownMarker), scenePath: original.scenePath, manifestPath: original.manifestPath };
  fs.writeFileSync(active, JSON.stringify(foreign) + '\n');

  const generation = h.host.editor.generation + 1;
  const { composeDocumentContentFromBase, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
  const plainText = parseObservablePayload(h.host.editor.content).text + ' Незавершённое продолжение.';
  const edit = composeDocumentContentFromBase({ baseContent: h.host.editor.content, nextVisibleText: plainText });
  assert.equal(edit.ok, true);
  h.host.editor = { ...h.host.editor, generation, plainText, content: edit.content };
  assert.equal((await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
  const before = archiveFixtureRoster(saved.book);
  const draft = structuredClone(h.host.editor);
  const contents = h.host.window.webContents, send = contents.send, events = [];
  contents.send = function(channel, payload) { events.push({ channel, payload }); return send.call(this, channel, payload); };
  let reply;
  try { reply = await h.call('cmd.project.save', {}); } finally { contents.send = send; }
  assert.deepEqual(reply.value?.error?.details, { causeCode: 'E_PROJECT_COMMIT_CORRUPT', causePhase: 'RECOVER' });
  assert.equal(events.filter(row => row.payload?.ack?.kind === 'SAVED' || row.channel === 'editor:set-text').length, 0);
  assert.deepEqual(h.host.editor, draft);
  const after = archiveFixtureRoster(saved.book);
  const diagnostics = Object.keys(after).filter(name => !Object.hasOwn(before, name)
    && /^\.yalken-recovery\/wp201-[a-f0-9]{64}\.json$/u.test(name));
  assert.equal(diagnostics.length, 1);
  const packet = json(path.join(saved.book, diagnostics[0]));
  assert.equal(packet.binding.reasonCode, 'COMMIT_RECORD_BINDING');
  assert.equal(packet.repairContract.automaticRepairForbidden, true);
  assert.equal(packet.artifacts.find(row => row.role === 'TRANSACTION_JOURNAL').present, false);
  delete after[diagnostics[0]];
  if (!Object.hasOwn(before, '.yalken-recovery')) delete after['.yalken-recovery'];
  assert.deepEqual(after, before);
  assert.deepEqual(fs.readFileSync(input.file), input.bytes);
}

const retainedSaveCuts = new Map([
  ['wal-owned', { publication: 'wal', foreign: null }],
  ['wal-byte-equal', { publication: 'wal', foreign: beforeText }],
  ['wal-changed', { publication: 'wal', foreign: afterText }],
  ['marker-owned', { publication: 'marker', foreign: null }],
  ['marker-boundary-byte-equal', { publication: 'marker', foreign: beforeText, atRename: true }],
  ['marker-byte-equal', { publication: 'marker', foreign: beforeText }],
  ['marker-changed', { publication: 'marker', foreign: afterText }],
]);

function retainedSaveLeaf(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  assert.equal(stat.isFile() && stat.nlink === 1n, true);
  return {
    dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs),
    mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs), sha256: sha(fs.readFileSync(file)),
  };
}

async function interruptRetainedSave(root, phase, cut) {
  const h = await openHost('', true);
  const projectName = 'Synthetic retained Save';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  h.host.editor = { ...h.host.editor, selectionRange: { start: 2, end: 4 } };
  await h.save(beforeText);
  const book = path.join(h.library, projectName), manifestPath = manifestAt(book);
  const scenePath = path.join(book, json(manifestPath).treeIdentity.nodes[documentId].bindingKey.slice('file:'.length));
  const journalPath = path.join(book, pendingName), markerPath = scenePath + suffix;
  const settingsPath = path.join(h.root, 'userData', 'settings.json');
  const before = [scenePath, manifestPath, markerPath, settingsPath].map(retainedSaveLeaf);
  const prior = await readVerifiedProjectTransaction({ scenePath, manifestPath });
  const generation = h.host.editor.generation + 1;
  h.host.editor = { ...h.host.editor, documentId: 'tree-node-' + '0'.repeat(32), generation, selectionRange: { start: 5, end: 6 } };
  const dirty = await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));

  const saveEvents = [];
  const receiver = h.host.window.webContents, send = receiver.send;
  const presentationId = randomUUID();
  receiver.send = function(channel, payload) {
    if (channel === 'editor:snapshot-request' && payload?.ordinarySavePresentationId === presentationId) saveEvents.push('request');
    if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') saveEvents.push('ack');
    if (channel === 'status-update' && payload?.type === 'ordinary-scene-save' && payload.outcome === 'saved') saveEvents.push('saved');
    return send.call(this, channel, payload);
  };
  const open = fs.promises.open, rename = fs.promises.rename;
  const cutTarget = cut.publication === 'wal' ? journalPath : markerPath;
  let reached = 0, interceptSync = false;
  const publications = [];
  const insertForeignScene = () => {
    const foreignPath = scenePath + '.foreign';
    fs.writeFileSync(foreignPath, cut.foreign, { flag: 'wx' });
    fs.renameSync(foreignPath, scenePath);
  };
  fs.promises.rename = async function(from, to, ...args) {
    if (to === cutTarget && cut.atRename) {
      insertForeignScene();
      reached++;
    }
    await rename.call(this, from, to, ...args);
    if ([journalPath, markerPath, scenePath, manifestPath].includes(to)) publications.push(to);
    if (to === cutTarget && !cut.atRename) interceptSync = true;
  };
  fs.promises.open = async function(target, flags, ...args) {
    const handle = await open.call(this, target, flags, ...args);
    if (interceptSync && target === path.dirname(cutTarget) && flags === 'r') {
      interceptSync = false;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        await sync();
        reached++;
        if (cut.foreign === null) throw Object.assign(new Error('Synthetic loss of the sync result'), { code: 'EIO' });
        insertForeignScene();
      };
    }
    return handle;
  };

  let reply;
  try { reply = await h.call('cmd.project.save', { ordinarySavePresentationId: presentationId }); }
  finally {
    fs.promises.open = open;
    fs.promises.rename = rename;
    receiver.send = send;
  }
  assert.equal(reached, 1);
  assert.equal(reply.ok, false, JSON.stringify(reply));
  const causeCode = cut.publication === 'wal' && cut.foreign === null
    ? 'E_PROJECT_TRANSACTION_RECOVERY_UNCERTAIN' : 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED';
  assert.equal(reply.value?.error?.details?.causeCode, causeCode, JSON.stringify(reply));
  assert.deepEqual(saveEvents, ['request']);
  assert.deepEqual(publications, cut.publication === 'wal' ? [journalPath] : [journalPath, markerPath]);
  assert.deepEqual([h.host.editor.content, h.host.editor.generation], [beforeText, generation]);
  assert.deepEqual([manifestPath, settingsPath].map(retainedSaveLeaf), [before[1], before[3]]);
  const scene = retainedSaveLeaf(scenePath), marker = retainedSaveLeaf(markerPath);
  const wal = json(journalPath), record = json(markerPath), proof = wal.retainedSceneSave;
  const committed = cut.publication === 'marker';
  assert.equal(wal.schemaVersion, 'yalken.project-transaction.retained-save-journal.v1');
  assert.deepEqual([wal.revision, proof.projectId, proof.nodeId, proof.sceneStamp.ino], [generation, projectId, documentId, before[0].ino]);
  assert.equal(marker.ino, committed ? proof.markerStage.identity.ino : before[2].ino);
  assert.equal(record.transactionId, committed ? wal.transactionId : prior.transactionId);
  assert.equal(record.revision, committed ? generation : prior.revision);
  assert.equal(scene.sha256, sha(cut.foreign ?? beforeText));
  if (cut.foreign === null) assert.deepEqual(scene, before[0]);
  else assert.notEqual(scene.ino, before[0].ino);
  const stagePath = path.join(path.dirname(markerPath), proof.markerStage.name);
  const markerStage = committed ? null : retainedSaveLeaf(stagePath);
  if (markerStage) assert.equal(markerStage.ino, proof.markerStage.identity.ino);
  else assert.equal(fs.existsSync(stagePath), false);
  fs.writeFileSync(path.join(root, phase + '.json'), JSON.stringify({
    pid: process.pid, profile: h.root, projectId, documentId, scenePath, manifestPath, markerPath, journalPath,
    stagePath, markerStage, scene, manifest: before[1], marker, wal: retainedSaveLeaf(journalPath), foreign: cut.foreign !== null,
    content: cut.foreign ?? beforeText, transactionId: record.transactionId, revision: record.revision,
  }), { flag: 'wx' });
}

async function readRetainedSaveAfterCut(state) {
  assert.notEqual(process.pid, state.pid);
  const h = await openHost(state.profile, true);
  const sends = [];
  const contents = h.host.window.webContents, send = contents.send;
  contents.send = function(channel, payload) {
    if (channel === 'set-dirty' && payload?.ack?.kind === 'SAVED') sends.push(payload.ack);
    if (channel === 'status-update' && payload?.type === 'ordinary-scene-save' && payload.outcome === 'saved') sends.push(payload);
    return send.call(this, channel, payload);
  };
  assert.deepEqual(retainedSaveLeaf(state.journalPath), state.wal);
  const opened = await h.call('cmd.project.lifecycle.open', { projectId: state.projectId });
  if (state.foreign) {
    assert.equal(opened.ok, false, JSON.stringify(opened));
    assert.equal(opened.value?.code, 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED', JSON.stringify(opened));
    assert.deepEqual(retainedSaveLeaf(state.journalPath), state.wal);
    if (state.markerStage) assert.deepEqual(retainedSaveLeaf(state.stagePath), state.markerStage);
  } else {
    assert.equal(opened.ok, true, JSON.stringify(opened));
    assert.deepEqual([opened.value?.opened, opened.value?.projectId, h.host.editor.documentId, h.host.editor.content],
      [true, state.projectId, state.documentId, state.content]);
    assert.equal(fs.existsSync(state.journalPath), false);
    assert.equal(fs.existsSync(state.stagePath), false);
    const commit = await readVerifiedProjectTransaction({ scenePath: state.scenePath, manifestPath: state.manifestPath });
    assert.deepEqual([commit.transactionId, commit.revision], [state.transactionId, state.revision]);
  }
  assert.deepEqual([state.scenePath, state.manifestPath, state.markerPath].map(retainedSaveLeaf),
    [state.scene, state.manifest, state.marker]);
  assert.deepEqual(sends, []);
  console.log(JSON.stringify({ retainedSaveWarmPid: state.pid, coldPid: process.pid, revision: state.revision,
    admitted: opened.ok, pending: fs.existsSync(state.journalPath) }));
}

if (process.argv[2] === '--archive-copy-phase') {
  const [root, phase] = process.argv.slice(3);
  async function run() {
    if (phase.startsWith('retained-save-')) {
      const prefix = 'retained-save-';
      if (phase.endsWith('-cold')) return readRetainedSaveAfterCut(json(path.join(root, phase.slice(0, -'-cold'.length) + '.json')));
      return interruptRetainedSave(root, phase, retainedSaveCuts.get(phase.slice(prefix.length)));
    }
    if (phase === 'plain-basis-donor') return exportPlainBasisDonor(root, await openHost('', true));
    if (phase === 'plain-basis-local') {
      const donor = json(plainBasisPhaseFile(root, 'plain-basis-donor'));
      const h = await openHost(donor.root, true);
      return copyPlainBasisAndSave(root, h, phase, projectById(h.library, donor.projectId));
    }
    if (phase === 'plain-basis-portable') return copyPlainBasisAndSave(root, await openHost('', true), phase);
    if (phase.startsWith('plain-basis-recopy-')) {
      const recopy = path.join(root, 'recopy');
      const first = json(plainBasisPhaseFile(root, 'plain-basis-portable'));
      if (phase === 'plain-basis-recopy-export') {
        return exportPlainBasisRecopy(recopy, first, await openHost(first.root, true));
      }
      if (phase === 'plain-basis-recopy-copy') {
        await copyPlainBasisAndSave(recopy, await openHost('', true), phase);
      } else if (phase === 'plain-basis-recopy-cold') {
        const second = json(plainBasisPhaseFile(recopy, 'plain-basis-recopy-copy'));
        assert.notEqual(second.projectId, first.projectId);
        assert.notEqual(second.sceneSha, first.sceneSha);
        await reopenPlainBasis(recopy, second, await openHost(second.root, true), phase);
      } else if (phase === 'plain-basis-recopy-invalid') {
        await rejectUnverifiedPlainBasisCarrier(recopy, await openHost('', true));
      } else {
        throw Error('Unknown plain V3 Archive Copy phase: ' + phase);
      }
      assert.deepEqual(archiveFixtureRoster(first.book), json(plainBasisPhaseFile(recopy, 'first-copy-roster')));
      return;
    }
    if (phase === 'plain-basis-without-pair' || phase === 'plain-basis-without-pair-cold') {
      const withoutPair = path.join(root, 'without-pair');
      if (phase.endsWith('-cold')) {
        const saved = json(plainBasisPhaseFile(withoutPair, 'plain-basis-without-pair'));
        return reopenPlainBasis(withoutPair, saved, await openHost(saved.root, true), phase);
      }
      const { archive } = plainBasisInput(root);
      fs.mkdirSync(withoutPair);
      const files = archive.entries.filter(row => !row.relativePath.startsWith(stateDir + '/'));
      fs.writeFileSync(archiveAt(withoutPair, 'plain-basis'), await resealGraphArchive(archive, files), { flag: 'wx' });
      return copyPlainBasisAndSave(withoutPair, await openHost('', true), phase);
    }
    if (phase === 'plain-basis-invalid') return rejectUnverifiedPlainBasis(root, await openHost('', true));
    if (phase === 'plain-basis-foreign-active') {
      const saved = json(plainBasisPhaseFile(root, 'plain-basis-portable'));
      return rejectForeignActivePlainBasis(root, saved, await openHost(saved.root, true));
    }
    if (phase === 'plain-basis-local-cold' || phase === 'plain-basis-portable-cold') {
      const saved = json(plainBasisPhaseFile(root, phase.slice(0, -'-cold'.length)));
      return reopenPlainBasis(root, saved, await openHost(saved.root, true), phase);
    }
    if (phase === 'same-host-donor') return createSameHostReceiptDonor(root, await openHost());
    if (phase.startsWith('same-host-')) {
      const donor = json(sameHostEvidence(root, 'donor'));
      if (phase === 'same-host-portable-refused') {
        return rejectUnverifiedPortableReceipt(root, await openHost(), holdPortableDonorOutsideItsOriginalPath(root, donor));
      }
      if (phase.startsWith('same-host-portable')) {
        const held = json(path.join(root, 'portable-donor-custody.json'));
        const portablePhase = phase.slice('same-host-'.length);
        assertPortableDonorPathsAbsent(held);
        if (portablePhase === 'portable') return copyAndSaveEarlierReceipt(root, await openHost(), held, portablePhase);
        if (portablePhase === 'portable-cold') {
          const saved = json(sameHostEvidence(root, 'portable'));
          return reopenEarlierReceipt(root, await openHost(saved.root), held, saved, portablePhase);
        }
        if (portablePhase === 'portable-handoff-refused') return rejectStalePortableHandoff(root, await openHost(), held);
        if (portableCrashExits.has(portablePhase)) return interruptPortablePublication(root, await openHost(), held, portablePhase);
        if (portablePhase.endsWith('-restart')) {
          const interrupted = json(sameHostEvidence(root, portablePhase.slice(0, -'-restart'.length)));
          return verifyInterruptedPortablePublication(root, await openHost(interrupted.root), held, portablePhase, interrupted);
        }
        throw Error('Unknown portable Archive Copy phase: ' + phase);
      }
      const h = await openHost(donor.root);
      if (phase === 'same-host-saved') return copyAndSaveEarlierReceipt(root, h, donor);
      if (phase === 'same-host-reopened') return reopenEarlierReceipt(root, h, donor, json(sameHostEvidence(root, 'saved')));
      if (phase === 'same-host-refused') return rejectUnverifiedSameHostReceipt(root, h, donor);
      throw Error('Unknown same-host Archive Copy phase: ' + phase);
    }
    if (phase.startsWith('review-docx-')) return runReviewedArchive(root, phase);
    if (phase === 'native-ordered-create-copy') return checkRegisteredNativeOrderedCreateCopy(root, await openHost('', true));
    if (phase === 'native-ordered-create-cold') {
      const state = json(path.join(root, 'native-ordered-create-saved.json'));
      return reopenNativeOrderedCreateCopy(state, await openHost(state.root, true));
    }
    if (phase === 'native-move-donor') return createNativeMoveArchive(root, await openHost('', true));
    if (phase === 'native-move-copy-save' || phase === 'native-move-reopen') {
      const donor = json(path.join(root, 'native-move-donor.json'));
      if (phase === 'native-move-copy-save') return copyAndSaveNativeMove(root, await openHost(), donor);
      const copy = json(path.join(root, 'native-move-copy.json'));
      return reopenNativeMoveCopy(root, await openHost(copy.root), donor, copy);
    }
    if (['move-owned-reject-registry', 'move-owned-rich-foreign', 'move-owned-earlier-foreign',
      'move-owned-rich-noncanonical', 'move-owned-rich-companion-noncanonical'].includes(phase)) {
      const donor = json(path.join(root, 'donor.json'));
      const foreign = phase.endsWith('-foreign');
      const h = await openHost(foreign ? '' : donor.root);
      if (foreign) assert.notEqual(h.root, donor.root);
      else await checkPostMoveRegistry(ownedMixedMoveInput(root, h, donor), donor);
      return checkUnsupportedMoveCopy(root, h, donor);
    }
    if (['move-owned-earlier-stale-early', 'move-owned-earlier-stale-shared', 'move-owned-added-stale'].includes(phase)) {
      const donor = json(path.join(root, 'donor.json'));
      return rejectEarlierCompanionStaleTransition(root, await openHost(donor.root), donor,
        phase === 'move-owned-earlier-stale-early' ? 0 : 1);
    }
    if (['move-owned-mixed', 'move-owned-mixed-cold', 'move-owned-mixed-packet-swap'].includes(phase)) {
      const donor = json(path.join(root, 'donor.json'));
      if (phase === 'move-owned-mixed-cold') {
        const copy = json(path.join(root, 'owned-mixed-copy.json'));
        return coldSaveOwnedMixedMove(root, await openHost(copy.root, true), donor, copy);
      }
      if (phase === 'move-owned-mixed-packet-swap') return rejectOwnedMixedMovePacketSwap(root, await openHost(donor.root), donor);
      return copyOwnedMixedMove(root, await openHost(donor.root), donor);
    }
    const coldTreeHistory = ['rename-cold', 'move-cold', 'terminal-cold'].includes(phase);
    const copy = phase === 'cold-save' || coldTreeHistory ? json(path.join(root, 'copy.json')) : null;
    const companionDonors = {
      'move-owned-earlier-donor': { saveEarlierCompanion: true },
      'move-owned-parent-donor': { newParent: 'own', movedSceneEncoding: 'doc-v2' },
      'move-owned-foreign-parent-donor': { newParent: 'foreign', movedSceneEncoding: 'doc-v2' },
      'move-owned-dormant-donor': { dormant: 'Echa' },
      'move-owned-alias-donor': { dormant: 'Echo' },
      'move-owned-added-donor': { saveEarlierCompanion: true, additionalScenes: 1, movedSceneEncoding: 'doc-v2' },
      'move-owned-reopened-donor': { saveEarlierCompanion: true, additionalScenes: 1, movedSceneEncoding: 'doc-v2', reopenDonor: true },
      'move-owned-nonempty-donor': { saveEarlierCompanion: true, additionalScenes: 1, movedSceneEncoding: 'doc-v2', reopenDonor: 'nonempty' },
      'move-owned-eight-donor': { saveEarlierCompanion: true, additionalScenes: 5, savedSceneEncoding: 'doc-v2' },
      'move-owned-sixty-four-donor': { saveEarlierCompanion: true, additionalScenes: 61, movedSceneEncoding: 'doc-v2', reopenDonor: true },
      'move-owned-rich-companion-donor': { movedSceneEncoding: 'doc-v2', savedSceneEncoding: 'doc-v2' },
      'move-owned-rich-companion-noncanonical-donor': { movedSceneEncoding: 'doc-v2', savedSceneEncoding: 'noncanonical-doc-v2' },
      'move-owned-plain-with-rich-companion-donor': { savedSceneEncoding: 'doc-v2' },
    };
    const ownedMoveDonor = ['move-owned-mixed-donor', 'move-owned-rich-donor', 'move-owned-rich-noncanonical-donor'].includes(phase)
      || Object.hasOwn(companionDonors, phase);
    const mixedMoveDonor = ownedMoveDonor || ['move-mixed-donor', 'move-v2-mixed-donor', 'move-v2-neighbor-mixed-donor'].includes(phase);
    const h = await openHost(copy?.root, coldTreeHistory || phase === 'split-donor' || mixedMoveDonor);
    if (phase === 'native-archive-copy-registered') return checkRegisteredNativeArchiveCopy(root, h);
    if (phase === 'donor') return createArchives(root, h);
    if (phase === 'rename-donor') return createRenameArchives(root, h, 1);
    if (phase === 'rename-twice-donor') return createRenameArchives(root, h, 2);
    if (phase === 'rename-thrice-donor') return createRenameArchives(root, h, 3);
    if (phase === 'rename-bridge-donor') return createRenameArchives(root, h, 2, { savesBetween: 1 });
    if (phase === 'rename-two-saves-donor') return createRenameArchives(root, h, 2, { savesBetween: 2 });
    if (phase === 'terminal-donor') return createRenameArchives(root, h, 1, { terminalSaves: 1 });
    if (phase === 'terminal-two-saves-donor') return createRenameArchives(root, h, 1, { terminalSaves: 2 });
    if (mixedMoveDonor) {
      return createMoveArchive(root, h, { saveAfterMove: true,
        saveNeighborAfterMove: phase === 'move-v2-neighbor-mixed-donor' || ownedMoveDonor,
        archiveSchemaVersion: phase === 'move-mixed-donor' || ownedMoveDonor
          ? 'yalken-project-archive.v3' : ARCHIVE_SCHEMA_VERSION_V2,
        movedSceneEncoding: phase === 'move-owned-rich-noncanonical-donor' ? 'noncanonical-doc-v2'
          : phase === 'move-owned-rich-donor' ? 'doc-v2' : 'plain', ...companionDonors[phase] });
    }
    if (['move-donor', 'move-multi-donor', 'split-donor'].includes(phase)) {
      return createMoveArchive(root, h, { multiple: phase === 'move-multi-donor',
        splitAfterRichSave: phase === 'split-donor' });
    }
    const donor = json(path.join(root, 'donor.json'));
    if (['move-mixed', 'move-v2-mixed', 'move-v2-neighbor-mixed'].includes(phase)) return checkUnsupportedMoveCopy(root, h, donor);
    if (phase === 'move-mixed-restore-pending') return checkMixedMoveRestorePreview(root, h, donor);
    if (phase === 'split-refusal' || phase === 'split-restore') return checkUnsupportedSplitCopy(root, h, donor, phase === 'split-restore');
    if (coldTreeHistory) return coldTreeHistorySave(root, h, donor, copy);
    if (['rename', 'move', 'terminal'].some(prefix => phase.startsWith(prefix))) {
      return copyTreeHistoryArchive(root, phase, h, donor);
    }
    if (copy) return coldSave(root, h, donor, copy);
    return copyArchive(root, phase, h, donor);
  }
  run().catch(error => { console.error(error); process.exitCode = 1; });
} else {
  test('Full Archive Graph codec keeps V1 and V2 and verifies the physical V3 roster', checkGraphArchiveCodec);
  test('Native V3 Archive Copy plans usable local annotations and preserves donor history', checkNativeArchiveCopyPlanner);
  test('Full Archive delivers three snapshot-bound Atlas entries to ordinary Preview', checkGraphArchiveFullArchivePreview);
  test('Full Archive publishes the complete saved book and preserves it when the picker snapshot goes stale',
    checkFullArchivePublicationAndStalePicker);

  const archiveTest = (title, phases) => test(title, {
    skip: process.platform !== 'darwin' && 'Archive Copy uses the macOS directory publisher',
  }, t => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'archive-copy-'));
    t.after(() => removeArchiveCopyFixture(root));
    for (const phase of phases) {
      const child = spawnSync(process.execPath, [__filename, '--archive-copy-phase', root, phase], {
        env: { ...process.env, TMPDIR: root }, encoding: 'utf8', timeout: 15000,
      });
      if (child.error) throw child.error;
      assert.equal(child.status, portableCrashExits.get(phase.slice('same-host-'.length)) ?? 0, phase + '\n' + child.stderr);
      if (phase === 'native-move-reopen') assertNativeMoveReopenReceipt(root, child.pid);
      if (phase.startsWith('same-host-')) assert.equal(json(sameHostEvidence(root, phase.slice('same-host-'.length))).pid, child.pid);
      if (child.stdout.trim()) t.diagnostic(child.stdout.trim());
    }
  });
  archiveTest('Plain V3 Copy gives a multi-scene archived book its own first Save and cold Open',
    ['plain-basis-donor', 'plain-basis-local', 'plain-basis-local-cold', 'plain-basis-portable', 'plain-basis-portable-cold',
      'plain-basis-without-pair', 'plain-basis-without-pair-cold', 'plain-basis-invalid',
      'plain-basis-recopy-export', 'plain-basis-recopy-copy', 'plain-basis-recopy-cold', 'plain-basis-recopy-invalid',
      'plain-basis-foreign-active']);
  archiveTest('Registered retained-scene Save distinguishes both durable cuts on cold Library Open',
    [...retainedSaveCuts.keys()].flatMap(name => ['retained-save-' + name, 'retained-save-' + name + '-cold']));
  archiveTest('Registered Native V3 Archive Copy admits only owned annotations and saves in the recipient',
    ['native-archive-copy-registered']);
  archiveTest('Registered Native V3 Archive Copy retains ordered Create and its bound annotations',
    ['native-ordered-create-copy', 'native-ordered-create-cold']);
  archiveTest('Registered Native V3 Archive Copy preserves the first annotated Move across Save and cold Open',
    ['native-move-donor', 'native-move-copy-save', 'native-move-reopen']);
  archiveTest('Registered V3 same-host Copy retires an independently verified earlier Save receipt before Save and cold Open',
    ['same-host-donor', 'same-host-saved', 'same-host-reopened', 'same-host-refused',
      'same-host-portable-refused', 'same-host-portable', 'same-host-portable-cold', 'same-host-portable-handoff-refused',
      'same-host-portable-crash-before', 'same-host-portable-crash-before-restart',
      'same-host-portable-crash-after', 'same-host-portable-crash-after-restart']);
  archiveTest('No-ledger DOCX Full Archive Copy keeps an authored synopsis and Review in a new book',
    ['review-docx-synopsis-donor', 'review-docx-synopsis-copy', 'review-docx-synopsis-cold',
      'review-docx-synopsis-second', 'review-docx-synopsis-unsupported']);
  archiveTest('No-ledger DOCX Full Archive Copy keeps Review and can Save in a new book',
    ['review-docx-no-ledger-donor', 'review-docx-no-ledger-copy', 'review-docx-no-ledger-cold',
      'review-docx-no-ledger-second']);
  archiveTest('Comment-only DOCX Full Archive Copy keeps Review and can Save in a new book',
    ['review-docx-comment-only-donor', 'review-docx-comment-only-copy', 'review-docx-comment-only-cold',
      'review-docx-comment-only-second', 'review-docx-comment-only-unsupported']);
  archiveTest('Reviewed DOCX Full Archive Copy keeps authoring in the new book and can Save',
    ['review-docx-donor', 'review-docx-copy', 'review-docx-cold', 'review-docx-second',
      'review-docx-unsupported', 'review-docx-staging-drift', 'review-docx-source-drift', 'review-docx-restore']);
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
  archiveTest('Full Archive Copy refuses a verified Move and rich Save followed by Split before publication',
    ['split-donor', 'split-refusal', 'split-restore']);
  archiveTest('Full Archive Copy opens and saves a scene after its first verified cross-chapter Move',
    ['move-donor', 'move', 'move-cold', 'move-restore', 'move-missing', 'move-foreign', 'move-pending-alias',
      'move-notes-alias', 'move-comments-alias']);
  archiveTest('Full Archive Copy keeps the whole donor roster for a Move with multiple bindings',
    ['move-multi-donor', 'move-multi']);
  archiveTest('Full Archive Copy refuses mixed Save and Move receipts before destination effects',
    ['move-mixed-donor', 'move-mixed', 'move-mixed-restore-pending']);
  archiveTest('Full V2 Archive Copy refuses mixed Save and Move receipts before destination effects',
    ['move-v2-mixed-donor', 'move-v2-mixed']);
  archiveTest('Full V2 Archive Copy refuses mixed receipts after Save in the unmoved scene',
    ['move-v2-neighbor-mixed-donor', 'move-v2-neighbor-mixed']);
  archiveTest('Full V3 Archive Copy admits an owned Move and Save in a different scene',
    ['move-owned-mixed-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy preserves an earlier companion Save in a three-scene Move',
    ['move-owned-earlier-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy verifies a new scene between earlier and terminal Saves after Move',
    ['move-owned-added-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy keeps the empty Imported identity reconciled by a donor reopen before its last Save',
    ['move-owned-reopened-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy refuses a reconciled Imported row when the directory is no longer empty',
    ['move-owned-nonempty-donor', 'move-owned-reject-registry']);
  archiveTest('Full V3 Archive Copy binds a terminal Save under its new chapter',
    ['move-owned-parent-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy refuses a foreign new chapter with the correct terminal scene ID',
    ['move-owned-foreign-parent-donor', 'move-owned-reject-registry']);
  archiveTest('Full V3 Archive Copy keeps a nonconflicting inactive binding when a new scene is added',
    ['move-owned-dormant-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy refuses a new scene alias of an inactive Move binding',
    ['move-owned-alias-donor', 'move-owned-reject-registry']);
  archiveTest('Full V3 Archive Copy refuses inode drift between a companion Save and a later Create',
    ['move-owned-added-donor', 'move-owned-added-stale']);
  archiveTest('Full V3 Archive Copy keeps eight mixed scenes through a cold format-only Save',
    ['move-owned-eight-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy refuses foreign ownership or inode drift on an early or shared manifest transition',
    ['move-owned-earlier-donor', 'move-owned-earlier-foreign', 'move-owned-earlier-stale-early', 'move-owned-earlier-stale-shared']);
  archiveTest('Full V3 Archive Copy preserves an owned canonical doc-v2 Move and first Save of the plain neighbor',
    ['move-owned-rich-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy preserves two canonical doc-v2 scenes through a format-only first Save',
    ['move-owned-rich-companion-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy preserves a plain Move with a canonical doc-v2 companion',
    ['move-owned-plain-with-rich-companion-donor', 'move-owned-mixed', 'move-owned-mixed-cold']);
  archiveTest('Full V3 Archive Copy refuses a noncanonical doc-v2 companion before the journal',
    ['move-owned-rich-companion-noncanonical-donor', 'move-owned-rich-companion-noncanonical']);
  archiveTest('Full V3 Archive Copy refuses the rich Move without its registered owner or with a stale packet',
    ['move-owned-rich-donor', 'move-owned-rich-foreign', 'move-owned-mixed-packet-swap']);
  archiveTest('Full V3 Archive Copy refuses an owned noncanonical doc-v2 Move before the journal',
    ['move-owned-rich-noncanonical-donor', 'move-owned-rich-noncanonical']);
  archiveTest('Full V3 Archive Copy rejects an equal-byte owned Move packet inode change before writing the journal',
    ['move-owned-mixed-donor', 'move-owned-mixed-packet-swap']);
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
