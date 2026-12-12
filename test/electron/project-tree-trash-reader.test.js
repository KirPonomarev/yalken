'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { buildParagraphDocumentFromText, composeObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const {
  captureRetainedSceneDelete, commitPathFor, commitProjectTransaction, journalPathFor, readPendingProjectTransactionBinding,
  readVerifiedProjectTransaction, readVerifiedProjectTreeMutation, recoverProjectTransaction, recoveryPacketPathFor,
  treeCommitPathFor, verifyArchivedRetainedScenes,
} = require('../../src/core/project-transaction-v1.cjs');

const sha = content => createHash('sha256').update(content).digest('hex');
const b64 = content => Buffer.from(content).toString('base64');
const sourceBytes = value => JSON.stringify(value, null, 2) + '\n';
const envelopeVersion = 'yalken.project-transaction.journal.v7';
const retirementTime = '2026-11-30T11:20:30.000Z';

const harnessPath = require.resolve('../support/atlas-reader-main.cjs');
const harness = fs.readFileSync(harnessPath, 'utf8');
const pendingLoad = 'h.url = url.href; return new Promise(() => {});';
assert.equal(harness.split(pendingLoad).length, 2);
const shim = new Module(harnessPath, module);
shim.filename = harnessPath;
shim.paths = Module._nodeModulePaths(path.dirname(harnessPath));
shim._compile(harness.replace(pendingLoad, 'h.url = url.href; return Promise.resolve();')
  .replace("  const mainPath = path.resolve('src/main.js')", "  h.dialog = electron.dialog; const mainPath = path.resolve('src/main.js')"), harnessPath);

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

async function openedBook(t, version = 1) {
  const host = await shim.exports(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
  const ok = async (id, payload) => {
    const result = await invoke(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  };
  const projectName = 'Trash reader fixture';
  const { projectId } = await ok('cmd.project.lifecycle.create', { projectName });
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const tree = () => host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const originalTree = await tree();
  assert.equal(originalTree.ok, true, JSON.stringify(originalTree));
  const roman = originalTree.root.children.find(node => node.kind === 'roman-root');
  const chapter = await ok('cmd.project.tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Trash history chapter',
  });
  const initial = await ok('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Original',
  });
  const nodeId = initial.nodeId;
  const createNeighbor = () => ok('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Neighbor',
  });
  let neighbor;
  if (version === 1) neighbor = await createNeighbor();
  assert.equal((await ok('cmd.project.document.open', { projectId, nodeId })).documentId, nodeId);
  const save = async (value, generation) => {
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(value) });
    host.editor = { ...host.editor, content, plainText: value, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    const result = await ok('cmd.project.save');
    assert.equal(result.ok, true, JSON.stringify(result));
    return content;
  };
  await save('Original scene 📚 Café', 1);
  let beforeSibling;
  if (version >= 2) {
    beforeSibling = fs.readFileSync(manifestPath, 'utf8');
    neighbor = await createNeighbor();
  }
  const neighborId = neighbor.nodeId;
  const createdTree = await tree();
  assert.equal(createdTree.ok, true, JSON.stringify(createdTree));
  assert.equal(createdTree.treeRevision, 0);
  assert.equal(createdTree.lastMutation, null);
  const currentChapter = createdTree.root.children.find(node => node.kind === 'roman-root').children
    .find(node => node.nodeId === chapter.nodeId);
  assert.deepEqual(currentChapter.children.map(node => node.nodeId), [nodeId, neighborId]);
  await ok('cmd.project.lifecycle.open', { projectId });
  await ok('cmd.project.document.open', { projectId, nodeId: neighborId });
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  const relativePath = manifest.treeIdentity.nodes[nodeId].bindingKey.slice(5);
  const neighborPath = path.join(book, manifest.treeIdentity.nodes[neighborId].bindingKey.slice(5));
  const scenePath = path.join(book, relativePath);
  const markerPath = commitPathFor(scenePath);
  if (version >= 2) {
    const prior = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    assert.equal(prior.manifestDigest, sha(beforeSibling));
    assert.notEqual(prior.manifestDigest, sha(manifestText));
    const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
    const authority = createMainProjectManifestAuthority({
      anchorRoot: path.join(host.root, 'userData', 'stage10-integrity-anchors'),
    });
    const verified = await readVerifiedProjectTransaction({
      scenePath, manifestPath,
      verifyManifestContinuation: input => authority.verifyManifestContinuation({ ...input, projectId }),
    });
    assert.equal(verified.transactionId, prior.transactionId);
  }
  return { host, root: host.root, invoke, ok, tree, projectId, nodeId, chapter, book, manifestPath, manifestText,
    relativePath, neighborId, neighborPath, scenePath, markerPath, save };
}

function sealedPlan(beforePlan, manifestPath) {
  const plan = { ...beforePlan, planDigest: sha(canonical(beforePlan)) };
  const revision = 1;
  const transactionId = sha(`${plan.projectId}\n${plan.planDigest}\n${revision}`);
  const packet = { schemaVersion: envelopeVersion, projectId: plan.projectId, manifestPath,
    transactionId, revision, plan, entries: plan.entries };
  const receipt = { schemaVersion: 'yalken.project-transaction.tree-receipt.v1', projectId: plan.projectId,
    transactionId, treeRevision: plan.expectedTreeRevision + 1, packetDigest: sha(canonical(packet)), kind: plan.kind };
  return { plan, packet, receipt, receiptText: canonical(receipt) + '\n', packetText: canonical(packet) + '\n',
    packetPath: recoveryPacketPathFor(manifestPath, transactionId), receiptPath: treeCommitPathFor(manifestPath) };
}

async function modeledTrash(book, version = 1) {
  const { applyFreeEditProDataInvalidation } = await import('../../src/core/proRoundtripPreservation.mjs');
  const { manifestText, manifestPath, relativePath, nodeId, projectId } = book;
  const operationId = 'tree-fixture-trash';
  const after = JSON.parse(manifestText);
  after.treeIdentity.nodes[nodeId] = { ...after.treeIdentity.nodes[nodeId],
    present: false, bindingKey: `virtual:trashed:${nodeId}`,
    ...(version === 3 ? { trashReservation: {
      schemaVersion: 'PROJECT_TREE_SCENE_PATH_RESERVATION_V1', relativePath,
    } } : {}) };
  const trashRelativePath = `trash/${operationId}_${path.basename(relativePath)}`;
  const snapshotRelativePath = `${path.posix.dirname(relativePath)}/.${path.posix.basename(relativePath)}.bak.1796037630000`;
  const inventory = [
    { relativePath, role: 'scene', contentBase64: b64(fs.readFileSync(book.scenePath)) },
    { relativePath: relativePath + '.wp201-commit.json', role: 'sceneCommit', contentBase64: b64(fs.readFileSync(book.markerPath)) },
    { relativePath: snapshotRelativePath, role: 'recoverySnapshot', contentBase64: b64('Older saved scene text 📚') },
  ];
  const manifestAfter = applyFreeEditProDataInvalidation(after, {
    deletedSceneIds: [relativePath], staleReason: 'FREE_SCENE_DELETED', nowIso: retirementTime,
  }).manifest;
  const plan = {
    mode: 'PROJECT_TREE_COHORT_V1', projectId, operationId, expectedTreeRevision: 0,
    kind: 'trash-scene', changed: true, code: 'TREE_COHORT_READY',
    beforeManifestText: manifestText, manifestText: sourceBytes(manifestAfter),
    entries: [
      ...inventory.map(({ relativePath, role, contentBase64 }) => ({ relativePath, role, beforeBase64: contentBase64, afterBase64: null })),
      { relativePath: trashRelativePath, role: 'trashScene', beforeBase64: null, afterBase64: inventory[0].contentBase64 },
    ].sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    directories: [], affectedScenes: [], pathBindings: [],
    identityMap: { nodes: {}, scenes: {}, notes: {}, bookmarks: {}, threads: {}, messages: {} },
    input: { schemaVersion: `PROJECT_TREE_SCENE_TRASH_V${version}`, projectId, operationId, manifestPath,
      expectedTreeRevision: 0, beforeManifestText: manifestText, source: { nodeId, parentNodeId: book.chapter.nodeId, relativePath },
      inventory, now: retirementTime },
  };
  const forward = sealedPlan(plan, manifestPath);
  const inverse = sealedPlan({
    mode: plan.mode, projectId, operationId: 'tree-fixture-undo', expectedTreeRevision: 1,
    kind: 'undo', changed: true, code: 'TREE_COHORT_READY', beforeManifestText: plan.manifestText,
    manifestText, entries: plan.entries.map(entry => ({
      ...entry, beforeBase64: entry.afterBase64, afterBase64: entry.beforeBase64,
    })),
    directories: [], affectedScenes: [], pathBindings: [], identityMap: plan.identityMap,
    input: { projectId, operationId: 'tree-fixture-undo', expectedTreeRevision: 1, lastMutation: forward.receipt.transactionId,
      receipt: forward.receipt, retainedPacket: forward.packet, currentManifestText: plan.manifestText,
      currentInventory: [{ relativePath: trashRelativePath, role: 'trashScene', contentBase64: inventory[0].contentBase64 }] },
  }, manifestPath);
  return { forward, inverse, trashRelativePath, snapshotRelativePath };
}

function installModeledTerminal(book, terminal) {
  fs.writeFileSync(book.manifestPath, terminal.plan.manifestText);
  for (const entry of terminal.plan.entries) {
    const file = path.join(book.book, entry.relativePath);
    if (entry.afterBase64 === null) fs.rmSync(file, { force: true });
    else fs.writeFileSync(file, Buffer.from(entry.afterBase64, 'base64'));
  }
  fs.mkdirSync(path.dirname(terminal.packetPath), { recursive: true });
  fs.writeFileSync(terminal.packetPath, terminal.packetText);
  fs.writeFileSync(terminal.receiptPath, terminal.receiptText);
}

function bookBytes(book) {
  return Object.fromEntries(fs.readdirSync(book.book, { recursive: true }).sort().flatMap(relative => {
    const file = path.join(book.book, relative);
    return fs.lstatSync(file).isFile() ? [[relative, sha(fs.readFileSync(file))]] : [];
  }));
}

function runColdMain(book) {
  const program = `
    const fs = require('node:fs');
    const Module = require('node:module');
    const path = require('node:path');
    const [harnessPath, root, projectId, neighborId] = process.argv.slice(1);
    const source = fs.readFileSync(harnessPath, 'utf8')
      .replace("const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'wse-main-'));", "const root = process.argv[2];")
      .replace('fs.mkdirSync(userData);', 'fs.mkdirSync(userData, { recursive: true });')
      .replace('h.main = compiled.exports; h.main.createWindow();',
        'h.main = compiled.exports; h.startCold = async () => { ' +
        'const previousLoad = Module._load; ' +
        'Module._load = function(id, ...args) { return id === "electron" ? electron : previousLoad.call(this, id, ...args); }; ' +
        'try { await h.main.initializeApp(); h.main.createWindow(); } finally { Module._load = previousLoad; } ' +
        '};')
      .replace(${JSON.stringify(pendingLoad)}, 'h.url = url.href; return Promise.resolve();');
    const module = new Module(harnessPath);
    module.filename = harnessPath;
    module.paths = Module._nodeModulePaths(path.dirname(harnessPath));
    module._compile(source, harnessPath);
    (async () => {
      const host = await module.exports({ diagnostic() {}, after() {} });
      let result;
      try {
        await host.startCold();
        const open = await host.invoke('ui:command-bridge', 'cmd.project.document.open', { projectId, nodeId: neighborId });
        const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
        result = { ok: open.ok && tree.ok, documentId: host.editor.documentId, mutation: tree.lastMutation,
          openCode: open.ok ? undefined : open, treeError: tree.error, treeProject: tree.projectId, sceneContent: host.editor.content };
      } catch (error) {
        result = { ok: false, code: error.code, message: error.message };
      }
      fs.writeFileSync(1, JSON.stringify(result));
      process.exit(0);
    })().catch(error => { process.stderr.write(String(error.stack)); process.exit(1); });
  `;
  const child = spawnSync(process.execPath, ['-e', program, harnessPath, book.root, book.projectId, book.neighborId],
    { encoding: 'utf8', timeout: 15_000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  return JSON.parse(child.stdout);
}

for (const [version, kind] of [[1, 'forward'], [1, 'inverse'], [2, 'forward'], [2, 'inverse'], [3, 'forward'], [3, 'inverse']]) {
  test(`Terminal Trash V${version} ${kind} keeps Navigator and ordinary neighbor Save available without admitting Undo`, async t => {
    const book = await openedBook(t, version);
    const originalMarker = fs.readFileSync(book.markerPath);
    const packets = await modeledTrash(book, version);
    const terminal = packets[kind];
    if (kind === 'inverse') installModeledTerminal(book, packets.forward);
    installModeledTerminal(book, terminal);
    const verified = await readVerifiedProjectTreeMutation({ projectId: book.projectId, manifestPath: book.manifestPath });
    assert.equal(verified.lastMutation.canUndo, false);
    assert.equal(verified.lastMutation.unavailableReason, kind === 'forward' ? 'E_TREE_TRASH_UNDO_REQUIRES_WRITER' : 'TREE_UNDO_CONSUMED');
    const projection = await book.tree();
    assert.equal(projection.ok, true, JSON.stringify(projection));
    assert.equal(projection.lastMutation.id, terminal.receipt.transactionId);
    assert.equal(projection.lastMutation.canUndo, false);
    const cold = runColdMain(book);
    assert.equal(cold.ok, true, JSON.stringify(cold));
    assert.equal(cold.documentId, book.neighborId);
    assert.equal(cold.mutation.id, terminal.receipt.transactionId);
    assert.equal(cold.mutation.canUndo, false);
    if (version >= 2) {
      const beforeUndo = bookBytes(book);
      const undo = await book.invoke('cmd.project.tree.undoLastMutation', {
        projectId: book.projectId, expectedTreeRevision: projection.treeRevision, mutationId: projection.lastMutation.id,
      });
      assert.equal(undo.ok, false, JSON.stringify(undo));
      assert.deepEqual(bookBytes(book), beforeUndo);
    }
    if (kind === 'forward') {
      const before = bookBytes(book);
      const retiredOpen = await book.invoke('cmd.project.document.open', { projectId: book.projectId, nodeId: book.nodeId });
      assert.equal(retiredOpen.ok, false);
      assert.deepEqual(bookBytes(book), before);
    }
    if (kind === 'inverse' && version >= 2) {
      await book.ok('cmd.project.document.open', { projectId: book.projectId, nodeId: book.nodeId });
      assert.deepEqual(fs.readFileSync(book.markerPath), originalMarker);
    }
    await book.ok('cmd.project.document.open', { projectId: book.projectId, nodeId: book.neighborId });
    await book.save('Independently saved neighbor 🖋️', 2);
    assert.match(fs.readFileSync(book.neighborPath, 'utf8'), /Independently saved neighbor/);
    assert.equal(fs.readFileSync(terminal.packetPath, 'utf8'), terminal.packetText);
    assert.equal(fs.readFileSync(terminal.receiptPath, 'utf8'), terminal.receiptText);
    if (kind === 'inverse') {
      assert.equal(fs.readFileSync(packets.forward.packetPath, 'utf8'), packets.forward.packetText);
      if (version >= 2) assert.deepEqual(fs.readFileSync(book.markerPath), originalMarker);
    }
    const afterSave = JSON.parse(fs.readFileSync(book.manifestPath, 'utf8'));
    const owner = afterSave.treeIdentity.nodes[book.nodeId];
    assert.equal(owner.present, kind === 'inverse');
    if (kind === 'forward') {
      assert.equal(owner.bindingKey, `virtual:trashed:${book.nodeId}`);
      assert.deepEqual(afterSave.proDataInvalidation.sceneTombstones,
        JSON.parse(terminal.plan.manifestText).proDataInvalidation.sceneTombstones);
    }
    const retained = terminal.plan.entries.find(entry => entry.relativePath
      === (kind === 'forward' ? packets.trashRelativePath : packets.snapshotRelativePath));
    assert.equal(b64(fs.readFileSync(path.join(book.book, retained.relativePath))), retained.afterBase64);
  });
}

async function checkMarkedRefusals(t, version) {
  const book = await openedBook(t, version);
  const { forward, inverse } = await modeledTrash(book, version);
  const forbidden = () => assert.fail('Reader invocation crossed into publication');
  for (const [terminal, previous] of [[forward, null], [inverse, forward]]) {
    if (previous) installModeledTerminal(book, previous);
    const options = { manifestPath: book.manifestPath, revalidate: forbidden, publishManifest: forbidden };
    const before = bookBytes(book);
    await assert.rejects(commitProjectTransaction({ ...options, revision: 1, treeCohort: terminal.plan }),
      { code: 'E_TREE_TRASH_WRITE_REQUIRES_WRITER' });
    assert.deepEqual(bookBytes(book), before);
    const journal = journalPathFor(book.manifestPath);
    fs.writeFileSync(journal, canonical({ schemaVersion: envelopeVersion, manifestPath: book.manifestPath,
      transactionId: terminal.receipt.transactionId, previousReceiptText: previous?.receiptText ?? null,
      receiptText: terminal.receiptText, packet: terminal.packet }) + '\n');
    const atPending = bookBytes(book);
    await assert.rejects(recoverProjectTransaction(options), { code: 'E_TREE_TRASH_RECOVERY_REQUIRES_WRITER' });
    const refused = await book.invoke('cmd.project.document.open', { projectId: book.projectId, nodeId: book.neighborId });
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.deepEqual(bookBytes(book), atPending);
    const cold = runColdMain(book);
    assert.equal(cold.ok, false, JSON.stringify(cold));
    assert.equal(cold.code, 'E_TREE_TRASH_RECOVERY_REQUIRES_WRITER');
    assert.deepEqual(bookBytes(book), atPending);
    fs.unlinkSync(journal);
  }
}

for (const version of [1, 2, 3]) {
  test(`Both V${version} marked phases refuse capable Core write and pending recovery before any effect`, t =>
    checkMarkedRefusals(t, version));
}

test('Resealed marked artifacts cannot change the owned parent, marker or recognized provenance', async t => {
  const book = await openedBook(t);
  const { forward, inverse } = await modeledTrash(book);
  installModeledTerminal(book, forward);
  const cases = [
    ['E_TREE_TRASH_SOURCE', (plan) => { plan.input.source.parentNodeId = book.neighborId; }],
    ['E_TREE_TRASH_MARKER', (plan) => {
      const marker = plan.input.inventory.find(item => item.role === 'sceneCommit');
      const record = JSON.parse(Buffer.from(marker.contentBase64, 'base64').toString());
      record.scenePath = book.neighborPath;
      marker.contentBase64 = b64(sourceBytes(record));
    }],
    ['E_TREE_TRASH_COMPANION', (plan) => {
      const snapshot = plan.input.inventory.find(item => item.role === 'recoverySnapshot');
      snapshot.relativePath = `${path.posix.dirname(book.relativePath)}/.Foreign.txt.bak.1796037630000`;
    }],
    ['E_TREE_COHORT_PLAN_MISMATCH', (plan) => { plan.extraPath = 'trash/foreign.txt'; }],
  ];
  for (const [code, change] of cases) {
    const plan = structuredClone(forward.plan);
    delete plan.planDigest;
    change(plan);
    const malformed = sealedPlan(plan, book.manifestPath);
    fs.writeFileSync(malformed.packetPath, malformed.packetText);
    fs.writeFileSync(malformed.receiptPath, malformed.receiptText);
    const before = bookBytes(book);
    await assert.rejects(readVerifiedProjectTreeMutation({
      projectId: book.projectId, manifestPath: book.manifestPath,
    }), { code });
    assert.deepEqual(bookBytes(book), before);
  }
  const malformedInverse = structuredClone(inverse.plan);
  delete malformedInverse.planDigest;
  malformedInverse.input.receipt.schemaVersion = 'foreign-tree-receipt';
  const terminal = sealedPlan(malformedInverse, book.manifestPath);
  fs.writeFileSync(terminal.packetPath, terminal.packetText);
  fs.writeFileSync(terminal.receiptPath, terminal.receiptText);
  const before = bookBytes(book);
  await assert.rejects(readVerifiedProjectTreeMutation({
    projectId: book.projectId, manifestPath: book.manifestPath,
  }), { code: 'E_TREE_UNDO_CAS' });
  assert.deepEqual(bookBytes(book), before);
});

test('V2 rejects non-continued, malformed and foreign markers and a resealed inverse that rewrites the original', async t => {
  const book = await openedBook(t, 2);
  const { forward, inverse } = await modeledTrash(book, 2);
  const { validateProjectTreeCohort } = await import('../../src/core/project-tree-cohort-v1.mjs');
  const v1 = await modeledTrash(book);
  assert.throws(() => validateProjectTreeCohort(v1.forward.plan), { code: 'E_TREE_TRASH_MARKER' });
  const unknownVersion = structuredClone(forward.plan);
  delete unknownVersion.planDigest;
  unknownVersion.input.schemaVersion = 'PROJECT_TREE_SCENE_TRASH_V4';
  assert.throws(() => validateProjectTreeCohort(sealedPlan(unknownVersion, book.manifestPath).plan),
    { code: 'E_TREE_TRASH_INPUT' });
  installModeledTerminal(book, forward);
  const alteredMarkers = [
    { manifestDigest: sha(book.manifestText) },
    { manifestDigest: 'invalid digest' },
    { manifestPath: path.join(book.book, 'foreign.craftsman.json') },
    { sceneDigest: 'f'.repeat(64) },
  ];
  for (const changes of alteredMarkers) {
    const plan = structuredClone(forward.plan);
    delete plan.planDigest;
    const input = plan.input.inventory.find(item => item.role === 'sceneCommit');
    const marker = { ...JSON.parse(Buffer.from(input.contentBase64, 'base64').toString('utf8')), ...changes };
    input.contentBase64 = b64(sourceBytes(marker));
    plan.entries.find(item => item.role === 'sceneCommit').beforeBase64 = input.contentBase64;
    const malformed = sealedPlan(plan, book.manifestPath);
    fs.writeFileSync(malformed.packetPath, malformed.packetText);
    fs.writeFileSync(malformed.receiptPath, malformed.receiptText);
    const before = bookBytes(book);
    await assert.rejects(readVerifiedProjectTreeMutation({ projectId: book.projectId, manifestPath: book.manifestPath }),
      { code: 'E_TREE_TRASH_MARKER' });
    assert.deepEqual(bookBytes(book), before);
  }
  const wrongInverse = structuredClone(inverse.plan);
  delete wrongInverse.planDigest;
  const restored = wrongInverse.entries.find(item => item.role === 'sceneCommit');
  const marker = JSON.parse(Buffer.from(restored.afterBase64, 'base64').toString('utf8'));
  marker.manifestDigest = sha(book.manifestText);
  restored.afterBase64 = b64(sourceBytes(marker));
  const resealed = sealedPlan(wrongInverse, book.manifestPath);
  fs.writeFileSync(resealed.packetPath, resealed.packetText);
  fs.writeFileSync(resealed.receiptPath, resealed.receiptText);
  const before = bookBytes(book);
  await assert.rejects(readVerifiedProjectTreeMutation({ projectId: book.projectId, manifestPath: book.manifestPath }),
    { code: 'E_TREE_COHORT_PLAN_MISMATCH' });
  assert.deepEqual(bookBytes(book), before);
});

test('Reserved V3 leaf refuses ordinary Create and path-based adoption while an occupied slot leaves Navigator healthy', async t => {
  const book = await openedBook(t, 3);
  const original = fs.readFileSync(book.scenePath);
  const { forward, trashRelativePath } = await modeledTrash(book, 3);
  installModeledTerminal(book, forward);

  const beforeCreate = bookBytes(book);
  const expectedName = path.basename(book.scenePath, '.txt');
  for (const name of [expectedName, expectedName.toUpperCase()]) {
    const create = await book.invoke('cmd.project.tree.createNode', {
      projectId: book.projectId, parentNodeId: book.chapter.nodeId, kind: 'file', name,
    });
    assert.equal(create.ok, false, JSON.stringify(create));
    assert.match(JSON.stringify(create), /E_TREE_SCENE_PATH_RESERVED/);
    assert.deepEqual(bookBytes(book), beforeCreate);
  }

  fs.writeFileSync(book.scenePath, original, { flag: 'wx' });
  const occupied = bookBytes(book);
  const tree = await book.tree();
  assert.equal(tree.ok, true, JSON.stringify(tree));
  assert.equal(tree.lastMutation.canUndo, false);
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children
    .find(node => node.nodeId === book.chapter.nodeId);
  assert.deepEqual(chapter.children.map(node => node.nodeId), [book.neighborId]);

  const priorEditor = book.host.editor;
  const adopted = await book.invoke('cmd.project.document.open', {
    projectId: book.projectId, sceneId: book.relativePath,
  });
  assert.equal(adopted.ok, false, JSON.stringify(adopted));
  assert.match(JSON.stringify(adopted), /E_TREE_SCENE_PATH_RESERVED/);
  book.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [book.scenePath] });
  const fileOpen = await book.host.handlers.get('file:open')(book.host.event(), { intent: 'open' });
  assert.equal(fileOpen.ok, false, JSON.stringify(fileOpen));
  assert.match(JSON.stringify(fileOpen), /E_TREE_SCENE_PATH_RESERVED/);
  assert.deepEqual(book.host.editor, priorEditor);
  assert.deepEqual(bookBytes(book), occupied);
  assert.deepEqual(fs.readFileSync(book.scenePath), original);
  assert.deepEqual(fs.readFileSync(path.join(book.book, trashRelativePath)), original);

  const flowPort = require('node:fs/promises');
  const priorRead = flowPort.readFile;
  let forbiddenFlowReads = 0;
  try {
    flowPort.readFile = async (target, ...args) => {
      if (target === book.scenePath) forbiddenFlowReads += 1;
      return priorRead(target, ...args);
    };
    const flow = await book.host.handlers.get('m:cmd:project:flow:open:v1')(book.host.event());
    assert.equal(flow.ok, 1, JSON.stringify(flow));
    assert.ok(flow.scenes.some(scene => scene.nodeId === book.neighborId));
    assert.ok(!flow.scenes.some(scene => scene.sceneId === book.relativePath));
    const flowSave = await book.host.handlers.get('m:cmd:project:flow:save:v1')(book.host.event(), {
      scenes: [{ path: book.scenePath, sceneId: book.relativePath, baselineHash: sha(original), content: 'A stale edit' }],
    });
    assert.equal(flowSave.ok, 0, JSON.stringify(flowSave));
    assert.equal(flowSave.error.code, 'M7_FLOW_PATH_FORBIDDEN');
    assert.equal(forbiddenFlowReads, 0);
  } finally { flowPort.readFile = priorRead; }
  assert.deepEqual(book.host.editor, priorEditor);
  assert.deepEqual(bookBytes(book), occupied);

  const ancestor = await book.invoke('cmd.project.tree.renameNode', {
    projectId: book.projectId, nodeId: book.chapter.nodeId, name: 'Do not adopt the reserved subtree',
    expectedTreeRevision: tree.treeRevision,
  });
  assert.equal(ancestor.ok, false, JSON.stringify(ancestor));
  assert.match(JSON.stringify(ancestor), /E_TREE_SCENE_PATH_RESERVED/);
  assert.deepEqual(bookBytes(book), occupied);

  const neighborRename = {
    projectId: book.projectId, nodeId: book.neighborId, name: 'Neighbor after reservation',
    expectedTreeRevision: tree.treeRevision,
  };
  // A reservation can leave one regular external leaf in place. It cannot
  // make a link to the parked scene into an authorized roster member.
  fs.unlinkSync(book.scenePath);
  fs.symlinkSync(path.join(book.book, trashRelativePath), book.scenePath);
  const unsafe = await book.invoke('cmd.project.tree.renameNode', neighborRename);
  assert.equal(unsafe.ok, false, JSON.stringify(unsafe));
  assert.match(JSON.stringify(unsafe), /E_TREE_COHORT_FOREIGN_ENTRY/);
  assert.equal(fs.lstatSync(book.scenePath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(forward.receiptPath, 'utf8'), forward.receiptText);
  fs.unlinkSync(book.scenePath);
  fs.writeFileSync(book.scenePath, original, { flag: 'wx' });
  assert.deepEqual(bookBytes(book), occupied);

  const caseAlias = path.join(path.dirname(book.scenePath), path.basename(book.scenePath).toUpperCase());
  const sidecar = commitPathFor(book.scenePath);
  fs.writeFileSync(sidecar, '{"external":true}\n', { flag: 'wx' });
  const filePort = require('node:fs/promises');
  const read = filePort.readFile;
  let foreignReads = 0;
  try {
    filePort.readFile = async (target, ...args) => {
      if ([caseAlias, sidecar].includes(target)) foreignReads += 1;
      return read(target, ...args);
    };
    const foreignSidecar = await book.invoke('cmd.project.tree.renameNode', neighborRename);
    assert.equal(foreignSidecar.ok, false, JSON.stringify(foreignSidecar));
    assert.match(JSON.stringify(foreignSidecar), /E_TREE_COHORT_FOREIGN_ENTRY/);
    assert.equal(fs.readFileSync(sidecar, 'utf8'), '{"external":true}\n');
    fs.unlinkSync(sidecar);
    fs.renameSync(book.scenePath, caseAlias);
    const alias = await book.invoke('cmd.project.tree.renameNode', neighborRename);
    assert.equal(alias.ok, false, JSON.stringify(alias));
    assert.match(JSON.stringify(alias), /E_TREE_COHORT_FOREIGN_ENTRY/);
    assert.equal(foreignReads, 0);
    fs.renameSync(caseAlias, book.scenePath);
  } finally { filePort.readFile = read; }
  assert.deepEqual(bookBytes(book), occupied);

  const renamed = await book.ok('cmd.project.tree.renameNode', neighborRename);
  assert.equal(renamed.nodeId, book.neighborId);
  const cold = runColdMain(book);
  assert.equal(cold.ok, true, JSON.stringify(cold));
  assert.equal(cold.documentId, book.neighborId);
  assert.deepEqual(fs.readFileSync(book.scenePath), original);
  assert.equal(fs.existsSync(commitPathFor(book.scenePath)), false);
  assert.deepEqual(fs.readFileSync(path.join(book.book, trashRelativePath)), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(book.manifestPath)).treeIdentity.nodes[book.nodeId].trashReservation, {
    schemaVersion: 'PROJECT_TREE_SCENE_PATH_RESERVATION_V1', relativePath: book.relativePath,
  });
});

test('File and Save As cannot adopt the reserved leaf in an inactive book', async t => {
  const book = await openedBook(t, 3);
  const source = fs.readFileSync(book.scenePath);
  const { forward } = await modeledTrash(book, 3);
  installModeledTerminal(book, forward);
  const active = await book.ok('cmd.project.lifecycle.create', { projectName: 'Independent Writer book' });
  assert.notEqual(active.projectId, book.projectId);
  const physicalBefore = bookBytes(book);
  const draft = 'A newer draft in a different book 🖋️';
  const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(draft) });
  book.host.editor = { ...book.host.editor, content, plainText: draft, generation: 2 };
  const dirty = await book.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation: 2 });
  assert.equal(dirty.ok, true);
  book.host.dialog.showSaveDialog = async () => ({ canceled: false, filePath: book.scenePath });
  const saved = await book.invoke('cmd.project.saveAs');
  assert.equal(saved.ok, false, JSON.stringify(saved));
  assert.equal(book.host.editor.content, content);
  assert.deepEqual(bookBytes(book), physicalBefore);

  await book.ok('cmd.project.save');
  fs.writeFileSync(book.scenePath, source, { flag: 'wx' });
  const before = bookBytes(book);
  book.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [book.scenePath] });
  const opened = await book.host.handlers.get('file:open')(book.host.event(), { intent: 'open' });
  assert.equal(opened.ok, false, JSON.stringify(opened));
  assert.match(JSON.stringify(opened), /E_TREE_SCENE_PATH_RESERVED/);
  assert.equal(book.host.editor.projectId, active.projectId);
  assert.equal(book.host.editor.content, content);
  assert.deepEqual(bookBytes(book), before);
});

test('Generic DOCX accepts an ordinary import and refuses a derived reserved path before an attempt', async t => {
  const book = await openedBook(t);
  const { buildImportOperationId, validateDocxImportPreviewPlan } = require('../../src/utils/docxImportSafeCreate.js');
  const source = path.join(book.root, 'Synthetic scene.docx');
  const { buildStoredZip } = require('../../src/export/docx/docxMinBuilder.js');
  const beforeDocx = buildStoredZip([
    { name: '[Content_Types].xml', data: '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>A synthetic book paragraph.</w:t></w:r></w:p><w:sectPr/></w:body></w:document>' },
  ]);
  fs.writeFileSync(source, beforeDocx);
  book.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
  const contentPreview = await book.ok('cmd.project.docx.previewLocalFile', { requestId: 'synthetic-docx-content-preview' });
  assert.equal(contentPreview.contentPreviewOk, true, JSON.stringify(contentPreview));
  const preview = await book.ok('cmd.project.docx.previewImportPlan', {
    requestId: 'synthetic-docx-content-preview', docxContentPreviewRef: contentPreview.docxContentPreviewRef,
  });
  assert.equal(preview.importPreviewOk, true, JSON.stringify(preview));
  const plan = preview.docxImportPreviewPlan;
  const { ok: valid, value } = validateDocxImportPreviewPlan(plan);
  assert.equal(valid, true);
  assert.notEqual(plan.candidateCreatePlan.sceneStrategy, 'word-novel-root-partitions');
  const accepted = await book.ok('cmd.project.docx.importSafeCreate', {
    requestId: 'synthetic-docx-ordinary-create', docxImportPreviewRef: preview.docxImportPreviewRef,
  });
  assert.equal(accepted.created, true, JSON.stringify(accepted));
  const manifest = JSON.parse(fs.readFileSync(book.manifestPath));
  const createdNode = accepted.publicSceneLocator.nodeId;
  const createdRelative = manifest.treeIdentity.nodes[createdNode].bindingKey.slice(5);
  const acceptedSuffix = accepted.importOperationId.replace(/^docx-import-op-/u, '').slice(0, 8);
  assert.ok(createdRelative.endsWith(' ' + acceptedSuffix + '.txt'), createdRelative);
  const requestId = 'synthetic-docx-reserved-create';
  const refusedOperation = buildImportOperationId({
    projectId: book.projectId, operationNonce: requestId, previewHash: value.previewHash,
    sourceArtifactSha256: value.sourceArtifactSha256,
    candidateContentSha256: value.entry.candidateContentSha256, sceneId: value.entry.sceneId,
  });
  const refusedSuffix = refusedOperation.replace(/^docx-import-op-/u, '').slice(0, 8);
  const reserved = createdRelative.slice(0, -12) + refusedSuffix + '.txt';
  const retired = 'tree-node-' + sha('synthetic prior retired DOCX scene').slice(0, 32);
  manifest.treeIdentity.nodes[retired] = {
    present: false, kind: 'scene', bindingKey: 'virtual:trashed:' + retired,
    trashReservation: { schemaVersion: 'PROJECT_TREE_SCENE_PATH_RESERVATION_V1', relativePath: reserved },
  };
  fs.writeFileSync(book.manifestPath, sourceBytes(manifest));
  const raw = bookBytes(book);
  const denied = await book.invoke('cmd.project.docx.importSafeCreate', {
    requestId, docxImportPreviewRef: preview.docxImportPreviewRef,
  });
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.match(JSON.stringify(denied), /E_TREE_SCENE_PATH_RESERVED/);
  assert.equal(fs.existsSync(path.join(book.book, reserved)), false);
  assert.deepEqual(bookBytes(book), raw);
  assert.deepEqual(fs.readFileSync(source), beforeDocx);
});

test('Native File and Save As recognize reserved paths under both managed library containers', async t => {
  const book = await openedBook(t, 3);
  const source = fs.readFileSync(book.scenePath);
  const { forward } = await modeledTrash(book, 3);
  installModeledTerminal(book, forward);
  const active = await book.ok('cmd.project.lifecycle.create', { projectName: 'Healthy active book' });
  const parent = path.dirname(book.book);
  let location = book.book;
  const editor = book.host.editor;

  for (const [container, libraryStatus] of [['archived', 'archived'], ['trash', 'trashed']]) {
    const containerRoot = path.join(parent, container);
    fs.mkdirSync(containerRoot, { recursive: true });
    const relocated = path.join(containerRoot, path.basename(book.book));
    // Exercise a synthetic book already at a supported nested library location.
    fs.renameSync(location, relocated);
    location = relocated;
    const library = await book.host.invoke('ui:workspace-query-bridge', 'query.projectLibrary', {});
    assert.equal(library.ok, true, JSON.stringify(library));
    const rows = library.entries ?? library.projects;
    assert.ok(rows.some(row => row.projectId === book.projectId && row.status === libraryStatus), JSON.stringify(rows));
    const target = path.join(location, book.relativePath);
    const bytesBefore = bookBytes({ book: location });
    book.host.dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
    const deniedSave = await book.invoke('cmd.project.saveAs');
    assert.equal(deniedSave.ok, false, JSON.stringify(deniedSave));
    assert.deepEqual(bookBytes({ book: location }), bytesBefore);
    fs.writeFileSync(target, source, { flag: 'wx' });
    book.host.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [target] });
    const deniedOpen = await book.host.handlers.get('file:open')(book.host.event(), { intent: 'open' });
    assert.equal(deniedOpen.ok, false, JSON.stringify(deniedOpen));
    assert.match(JSON.stringify(deniedOpen), /E_TREE_SCENE_PATH_RESERVED/);
    assert.deepEqual(fs.readFileSync(target), source);
    assert.equal(book.host.editor.projectId, active.projectId);
    assert.deepEqual(book.host.editor, editor);
    fs.unlinkSync(target);
  }
});

function retainedDelete(book) {
  return book.ok('cmd.project.tree.deleteNode', { projectId:book.projectId, nodeId:book.nodeId });
}

function retainedUndo(book, result) {
  return book.invoke('cmd.project.tree.undoLastMutation', { projectId:book.projectId,
    expectedTreeRevision:result.treeRevision, mutationId:result.lastMutation.id });
}

async function currentProjectAuthority(book) {
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const { durableSaveTransaction } = require('../../src/core/save-coordinator-v1.cjs');
  return createMainProjectManifestAuthority({anchorRoot:path.join(book.root,'userData','stage10-integrity-anchors'),
    writeFileAtomic:(filePath,content) => durableSaveTransaction({filePath,content,revision:0})});
}

async function seedRetainedAuthorSources(book) {
  const { projectId,nodeId } = book;
  await book.ok('cmd.project.document.open',{projectId,nodeId});
  for (const [entityId,name] of [['source','Ада'],['target','Борис']]) {
    const entity = await book.ok('atlas.entity.create',{projectId,editorMode:'tiptap',entityId,name,entityKind:'character'});
    assert.equal(entity.receipt.status,'APPLIED');
  }
  const {note} = await book.ok('cmd.project.notes.create',{projectId,title:'Retained note',body:'Сохранить владельца.'});
  await book.ok('cmd.project.notes.attachToScene',{projectId,noteId:note.id,nodeId});
  const {reviewSurface} = await book.host.invoke('ui:workspace-query-bridge','query.reviewSurface',{});
  const commentState = reviewSurface.commentAuthoring;
  assert.equal(commentState.available,true);
  const {sceneId,subjectId,expectedStateSha256,expectedSceneSha256} = commentState;
  const comment = await book.ok('cmd.project.review.editComment',{
    projectId,sceneId,subjectId,expectedStateSha256,expectedSceneSha256,action:'create',requestId:'retained-scene-comment',
    anchor:{paragraphIndex:0,startUtf16:0,selectedText:'Original'},
    richBodyJson:JSON.stringify({schemaVersion:'yalken.word.comment-body.v1',document:{type:'doc',content:[
      {type:'paragraph',content:[{type:'text',text:'Исходный комментарий.'}]},
    ]}}),
  });
  assert.equal(comment.ok,true);
  const {hashCanonicalValue} = await import('../../src/core/browser-safe-hash.mjs');
  const {parseObservablePayload} = require('../../src/core/document-content-envelope-v1.cjs');
  const bytes = fs.readFileSync(book.scenePath);
  const association = await book.ok('atlas.association.record',{
    editorMode:'tiptap',projectId,operation:'record',associationId:'retained-link',associationKind:'contrasts',
    direction:'UNDIRECTED',sourceEntityId:'source',targetEntityId:'target',scopeKind:'BOOK',expectedAssociationHash:'',
    expectedManifestRevision:'sha256:'+sha(fs.readFileSync(book.manifestPath)),expectedSceneRevision:'sha256:'+sha(bytes),
    source:{sceneId:nodeId,startOffset:0,endOffset:8,sceneTextHash:hashCanonicalValue(parseObservablePayload(bytes.toString('utf8')).text)},
  });
  assert.equal(association.receipt.status,'APPLIED');
}

test('Registered retained Delete and latest Undo conserve both saved scenes, notes, comments and Atlas, then Save and cold Open', async t => {
  const book = await openedBook(t,2);
  await book.save('Сохранённый сосед 🖋️',2);
  await seedRetainedAuthorSources(book);
  const initialTree = await book.tree();
  const chapterOf = tree => tree.root.children.find(row=>row.kind==='roman-root').children
    .find(row=>row.nodeId===book.chapter.nodeId);
  const rows = tree => chapterOf(tree).children.map(row=>[row.nodeId,row.kind,row.label]);
  const m0 = fs.readFileSync(book.manifestPath,'utf8');
  const notesPath = path.join(book.book,'notes.craftsman.json');
  const commentsPath = path.join(book.book,'.yalken/word-review/non-text-return-state.v1.json');
  const owned = [book.scenePath,book.markerPath,book.neighborPath,commitPathFor(book.neighborPath),notesPath,commentsPath];
  const baseline = owned.map(file=>fs.readFileSync(file));
  const assertOriginalBytes = () => assert.deepEqual(owned.map(file=>fs.readFileSync(file)),baseline);
  const deletion = await retainedDelete(book);
  assert.deepEqual([deletion.nodeId,deletion.treeRevision,deletion.lastMutation.canUndo],
    [book.nodeId,initialTree.treeRevision+1,true]);
  const current = await book.tree();
  assert.equal(current.lastMutation.id,deletion.transactionId);
  assert.deepEqual(rows(current),rows(initialTree).filter(row=>row[0]!==book.nodeId));
  assertOriginalBytes();
  const mdel = fs.readFileSync(book.manifestPath,'utf8'), state = await readVerifiedProjectTreeMutation(book);
  assert.equal(state.retainedPacket.plan.beforeManifestText,m0);
  assert.deepEqual(JSON.parse(mdel).treeIdentity.nodes[book.nodeId].trashReservation.relativePath,book.relativePath);
  const beforeRefusal = bookBytes(book);
  const libraryRoot = path.dirname(book.book);
  const libraryBefore = bookBytes({ book: libraryRoot });
  const rosterBefore = fs.readdirSync(libraryRoot, { recursive: true }).sort();
  const liveEditor = { ...book.host.editor };
  const duplicate = await book.invoke('cmd.project.lifecycle.duplicate', {
    projectId: book.projectId, projectName: 'Retained history cannot move to a new ID',
  });
  assert.equal(lifecycleError(duplicate), 'E_PROJECT_RETAINED_DUPLICATE_UNAVAILABLE');
  assert.deepEqual(bookBytes({ book: libraryRoot }), libraryBefore);
  assert.deepEqual(fs.readdirSync(libraryRoot, { recursive: true }).sort(), rosterBefore);
  assert.deepEqual(book.host.editor, liveEditor);
  assert.equal(libraryStatus(book, await book.host.invoke('ui:workspace-query-bridge','query.projectLibrary',{})), 'available');
  assert.equal((await book.tree()).lastMutation.id, deletion.transactionId);
  assert.equal((await book.invoke('cmd.project.document.open',{projectId:book.projectId,nodeId:book.nodeId})).ok,false);
  assert.equal((await retainedUndo(book,{...deletion,lastMutation:{id:'f'.repeat(64)}})).ok,false);
  assert.deepEqual(bookBytes(book),beforeRefusal);

  const backup = await book.ok('cmd.project.lifecycle.createBackup', { projectId: book.projectId });
  assert.deepEqual([backup.backupCreated, backup.projectId], [true, book.projectId]);
  const backupRoot = path.join(libraryRoot, 'backups', 'manual-project-backups', backup.backupId);
  const copied = bookBytes({ book: backupRoot });
  assert.ok(copied['project-backup-receipt.v1.json']);
  delete copied['project-backup-receipt.v1.json'];
  assert.deepEqual(copied, beforeRefusal);
  const library = await book.host.invoke('ui:workspace-query-bridge','query.projectLibrary',{});
  assert.equal(library.entries.filter(row => row.projectId === book.projectId).length, 1);
  assert.equal(libraryStatus(book, library), 'available');
  assert.deepEqual(bookBytes(book), beforeRefusal);

  const inverse = await retainedUndo(book,deletion);
  assert.equal(inverse.ok,true,JSON.stringify(inverse));
  assert.equal(inverse.value.treeRevision,deletion.treeRevision+1);
  assertOriginalBytes();
  const mund = fs.readFileSync(book.manifestPath,'utf8');
  const restored = JSON.parse(mund), head = restored.retainedSceneHeadV1;
  delete restored.retainedSceneHeadV1;
  assert.deepEqual(restored,JSON.parse(m0));
  assert.deepEqual(head,{operationId:inverse.value.transactionId,phase:'retained-scene-undo',treeRevision:deletion.treeRevision+1});
  assert.deepEqual(rows(await book.tree()),rows(initialTree));
  const authority = await currentProjectAuthority(book);
  for (const [from,to] of [[m0,mdel],[mdel,mund]]) {
    const proof = await authority.verifyManifestContinuation({projectId:book.projectId,manifestPath:book.manifestPath,
      fromDigest:sha(from),toDigest:sha(to),captureCurrent:true});
    assert.equal(proof.ok && proof.isCurrent(),true);
  }
  const open = await book.ok('cmd.project.document.open',{projectId:book.projectId,nodeId:book.nodeId});
  assert.equal(open.documentId,book.nodeId);
  const verified = await readVerifiedProjectTransaction({manifestPath:book.manifestPath,scenePath:book.scenePath,
    verifyManifestContinuation:proof => authority.verifyManifestContinuation({...proof,projectId:book.projectId})});
  assert.equal(verified.sceneDigest,sha(baseline[0]));
  const edited = await book.save('Original scene 📚 Café\nОтличимая правка после Undo.',book.host.editor.generation + 1);
  const cold = runColdMain({...book,neighborId:book.nodeId});
  assert.equal(cold.ok,true,JSON.stringify(cold));
  assert.equal(cold.documentId,book.nodeId);
  assert.equal(cold.mutation.id,inverse.value.transactionId);
  assert.equal(cold.sceneContent,edited);
  assert.deepEqual(rows(await book.tree()),rows(initialTree));
  assert.deepEqual(fs.readFileSync(book.neighborPath),baseline[2]);
  assert.deepEqual(fs.readFileSync(notesPath),baseline[4]);
  const comments = JSON.parse(fs.readFileSync(commentsPath,'utf8'));
  assert.match(JSON.stringify(comments),/Исходный комментарий\./u);
  const finalManifest = JSON.parse(fs.readFileSync(book.manifestPath,'utf8'));
  assert.deepEqual(finalManifest.atlas.authoredAssociations['retained-link'],restored.atlas.authoredAssociations['retained-link']);
  assert.equal(fs.existsSync(journalPathFor(book.manifestPath)),false);
});

test('A later ordinary neighbor Save expires retained Undo and a second Delete can be read through the established history', async t => {
  const book = await openedBook(t,2);
  await book.save('Первая сохранённая версия соседа',2);
  const deletion = await retainedDelete(book);
  const undo = await retainedUndo(book,deletion);
  assert.equal(undo.ok,true,JSON.stringify(undo));
  const next = await retainedDelete(book);
  assert.equal(next.treeRevision,deletion.treeRevision+2);
  const original = fs.readFileSync(book.scenePath), marker = fs.readFileSync(book.markerPath);
  const latest = await book.save('Сосед сохранён после Delete',3);
  const before = bookBytes(book);
  const refused = await retainedUndo(book,next);
  assert.equal(refused.ok,false,JSON.stringify(refused));
  assert.match(JSON.stringify(refused),/E_TREE_RETAINED_UNDO_STALE/);
  const tree = await book.tree();
  assert.equal(tree.lastMutation.canUndo,false);
  assert.equal(tree.treeRevision,next.treeRevision);
  assert.deepEqual(bookBytes(book),before);
  assert.deepEqual(fs.readFileSync(book.scenePath),original);
  assert.deepEqual(fs.readFileSync(book.markerPath),marker);
  assert.equal(fs.readFileSync(book.neighborPath,'utf8'),latest);
});

test('Retained readers refuse byte-equal foreign identity and a lost terminal receipt without adopting or changing the book', async t => {
  const book = await openedBook(t,2);
  const result = await retainedDelete(book);
  const original = fs.readFileSync(book.scenePath);
  const savedElsewhere = path.join(book.root,'own-original-for-identity-check');
  fs.renameSync(book.scenePath,savedElsewhere);
  fs.writeFileSync(book.scenePath,original,{flag:'wx'});
  const foreign = bookBytes(book);
  const undo = await retainedUndo(book,result);
  assert.equal(undo.ok,false,JSON.stringify(undo));
  assert.match(JSON.stringify(undo),/E_TREE_RETAINED_PHYSICAL_STALE/);
  assert.equal((await book.tree()).ok,false);
  assert.deepEqual(bookBytes(book),foreign);
  assert.deepEqual(fs.readFileSync(savedElsewhere),original);

  const aba = await openedBook(t,2);
  const abaToken = await retainedDelete(aba);
  const bytes = fs.readFileSync(aba.scenePath);
  const ino = fs.lstatSync(aba.scenePath,{bigint:true}).ino;
  fs.appendFileSync(aba.scenePath,'временное изменение');
  fs.writeFileSync(aba.scenePath,bytes);
  assert.equal(fs.lstatSync(aba.scenePath,{bigint:true}).ino,ino);
  assert.deepEqual(fs.readFileSync(aba.scenePath),bytes);
  const beforeABA = bookBytes(aba);
  const stale = await retainedUndo(aba,abaToken);
  assert.equal(stale.ok,false,JSON.stringify(stale));
  assert.match(JSON.stringify(stale),/E_TREE_RETAINED_PHYSICAL_STALE/);
  assert.deepEqual(bookBytes(aba),beforeABA);

  const other = await openedBook(t,2);
  const next = await retainedDelete(other);
  assert.equal((await retainedUndo(other,next)).ok,true);
  const marker = fs.readFileSync(other.markerPath);
  const receiptPath = treeCommitPathFor(other.manifestPath);
  const receipt = fs.readFileSync(receiptPath,'utf8');
  fs.writeFileSync(receiptPath,sourceBytes({...JSON.parse(receipt),schemaVersion:'unsupported-retained-receipt'}));
  const unknown = bookBytes(other);
  assert.equal((await other.invoke('cmd.project.document.open',{projectId:other.projectId,nodeId:other.nodeId})).ok,false);
  assert.deepEqual(bookBytes(other),unknown);
  fs.unlinkSync(receiptPath);
  const lost = bookBytes(other);
  await assert.rejects(readVerifiedProjectTreeMutation({manifestPath:other.manifestPath,projectId:other.projectId}),
    {code:'E_TREE_RETAINED_RECEIPT_MISSING'});
  const denied = await other.invoke('cmd.project.document.open',{projectId:other.projectId,nodeId:other.nodeId});
  assert.equal(denied.ok,false,JSON.stringify(denied));
  const libraryRoot = path.dirname(other.book);
  const priorRoster = fs.readdirSync(libraryRoot, { recursive: true }).sort();
  const duplicate = () => other.invoke('cmd.project.lifecycle.duplicate', {
    projectId: other.projectId, projectName: 'Missing source receipt',
  });
  assert.equal(lifecycleError(await duplicate()), 'E_TREE_RETAINED_RECEIPT_MISSING');
  assert.deepEqual(bookBytes(other),lost);
  assert.deepEqual(fs.readdirSync(libraryRoot, { recursive: true }).sort(), priorRoster);

  const actualReceipt = path.join(other.root, 'same-bytes-foreign-receipt.json');
  fs.writeFileSync(actualReceipt, receipt, { flag: 'wx' });
  fs.symlinkSync(actualReceipt, receiptPath);
  assert.equal(lifecycleError(await duplicate()), 'E_RECOVERY_PATH');
  assert.equal(fs.readlinkSync(receiptPath), actualReceipt);
  assert.equal(fs.readFileSync(actualReceipt, 'utf8'), receipt);
  assert.deepEqual(bookBytes(other), lost);
  assert.deepEqual(fs.readdirSync(libraryRoot, { recursive: true }).sort(), [...priorRoster, path.relative(libraryRoot, receiptPath)].sort());
  assert.deepEqual(fs.readFileSync(other.markerPath),marker);
});

for (const cut of ['before-manifest-cas', 'after-manifest-cas', 'after-receipt']) {
  test('Retained recovery closes the ' + cut + ' cut and keeps the original cohort byte-exact', async t => {
    const book = await openedBook(t,2);
    await book.save('Сохранённый сосед для recovery',2);
    const original = [book.scenePath,book.markerPath,book.neighborPath,commitPathFor(book.neighborPath)]
      .map(file=>[file,fs.readFileSync(file),fs.lstatSync(file,{bigint:true}).ino]);
    const journalFile = journalPathFor(book.manifestPath), receiptFile = treeCommitPathFor(book.manifestPath);
    const authority = await currentProjectAuthority(book);
    const m0 = fs.readFileSync(book.manifestPath,'utf8');
    const before = await book.tree();
    const manifestPort = verify => authority.verifyManifestContinuation({...verify,projectId:book.projectId});
    const bind = lease => ({
      manifestPath:book.manifestPath,revalidate:()=>lease.assertOwned(),verifyManifestContinuation:manifestPort,
      publishManifest:({manifestPath:targetPath,expectedText,nextText,reason}) =>
        authority.commitManifestText({projectId:book.projectId,lease,targetPath,expectedText,nextText,label:reason}),
    });
    let plan;
    await authority.withProjectLease(book.projectId,async lease => {
      const options = bind(lease);
      plan = await captureRetainedSceneDelete({
        manifestPath:book.manifestPath,projectId:book.projectId,beforeManifestText:m0,
        expectedTreeRevision:before.treeRevision,operationId:sha(cut + book.projectId),verifyManifestContinuation:manifestPort,
        source:{nodeId:book.nodeId,relativePath:book.relativePath,parentNodeId:book.chapter.nodeId},
      });
      const stop = new Error('test cut: ' + cut);
      let reached = 0;
      const request = {...options,revision:3,treeCohort:plan};
      if (cut === 'after-receipt') {
        request.fsAdapter = {...fs.promises,async unlink(file) {
          if (file === journalFile) { ++reached; throw stop; }
          return fs.promises.unlink(file);
        }};
        const result = await commitProjectTransaction(request);
        assert.equal(result.cleanupPending,true);
        assert.equal(result.treeRevision,before.treeRevision+1);
      } else {
        request.publishManifest = async change => {
          ++reached;
          if (cut === 'after-manifest-cas') await options.publishManifest(change);
          throw stop;
        };
        await assert.rejects(commitProjectTransaction(request),error=>
          error.code==='E_PROJECT_TRANSACTION_MANIFEST_PUBLISH' && error.message.endsWith(stop.message));
      }
      assert.equal(reached,1);
    });
    const onDisk = fs.readFileSync(book.manifestPath,'utf8');
    assert.equal(onDisk,cut==='before-manifest-cas' ? m0 : plan.manifestText);
    assert.equal(fs.existsSync(receiptFile),cut==='after-receipt');
    const pending = await readPendingProjectTransactionBinding({manifestPath:book.manifestPath,includeDigest:true});
    assert.deepEqual([pending.retainedScene,pending.transactionId],[true,plan.operationId]);
    const frozen = bookBytes(book), lastEditor = {...book.host.editor};
    assert.equal((await book.tree()).ok,false);
    const refused = await book.invoke('cmd.project.document.open',{projectId:book.projectId,nodeId:book.nodeId});
    assert.equal(refused.ok,false,JSON.stringify(refused));
    assert.deepEqual(book.host.editor,lastEditor);
    assert.deepEqual(bookBytes(book),frozen);
    const libraryRoot = path.dirname(book.book);
    const roster = fs.readdirSync(libraryRoot, { recursive: true }).sort();
    const duplicate = await book.invoke('cmd.project.lifecycle.duplicate', {
      projectId: book.projectId, projectName: 'Unresolved retained transaction',
    });
    assert.equal(lifecycleError(duplicate), 'E_PROJECT_TRANSACTION_RECOVERY_REQUIRED');
    assert.deepEqual(book.host.editor, lastEditor);
    assert.deepEqual(bookBytes(book), frozen);
    assert.deepEqual(fs.readdirSync(libraryRoot, { recursive: true }).sort(), roster);
    const recovered = await authority.withProjectLease(book.projectId,lease=>recoverProjectTransaction(bind(lease)));
    const committed = cut==='after-receipt';
    assert.deepEqual([recovered.transactionId,recovered.outcome],
      [plan.operationId,committed?'COMMITTED_ROLLED_FORWARD':'UNCOMMITTED_ROLLED_BACK']);
    assert.equal(fs.existsSync(journalFile),false);
    assert.equal(fs.readFileSync(book.manifestPath,'utf8'),committed?plan.manifestText:m0);
    for (const [file,originalBytes,ino] of original) {
      assert.deepEqual(fs.readFileSync(file),originalBytes,file);
      assert.equal(fs.lstatSync(file,{bigint:true}).ino,ino,file);
    }
    const after = await book.tree();
    assert.equal(after.ok,true,JSON.stringify(after));
    assert.equal(after.treeRevision,before.treeRevision+(committed?1:0));
    if (committed) assert.equal(after.lastMutation.id,plan.operationId);
    else assert.equal(after.lastMutation,before.lastMutation);
  });
}

test('Retained archive export preserves the raw cohort and relocated Copy and Restore refuse before publication', async t => {
  const book = await openedBook(t,2);
  await book.save('Соседняя сохранённая сцена из архива',2);
  const result = await retainedDelete(book);
  const receiptFile = treeCommitPathFor(book.manifestPath);
  const packet = recoveryPacketPathFor(book.manifestPath,result.transactionId);
  const original = bookBytes(book);
  const file = path.join(book.root,'Retained author cohort.zip');
  book.host.dialog.showSaveDialog = async () => ({canceled:false,filePath:file});
  const exported = await book.ok('cmd.project.exportFullArchiveV1',{requestId:'export-retained',confirmed:true});
  assert.equal(exported.exported,true);
  const {readProjectArchivePayload} = require('../../src/export/archive/projectArchiveExportHandler');
  const payload = readProjectArchivePayload(fs.readFileSync(file));
  for (const included of [book.manifestPath,book.scenePath,book.markerPath,receiptFile,packet,book.neighborPath]) {
    const relative = path.relative(book.book,included);
    const row = payload.entries.find(entry=>entry.relativePath===relative);
    assert.deepEqual(row?.buffer,fs.readFileSync(included),relative);
  }
  const exact = await verifyArchivedRetainedScenes(payload);
  assert.deepEqual([exact.projectId,exact.head.transactionId],[book.projectId,result.transactionId]);
  const incomplete = payload.entries.filter(row=>row.relativePath!==path.relative(book.book,packet));
  await assert.rejects(verifyArchivedRetainedScenes({entries:incomplete}),{code:'E_TREE_RETAINED_ARCHIVE_MEMBER'});
  await assert.rejects(verifyArchivedRetainedScenes({entries:[...payload.entries,payload.entries[0]]}),
    {code:'E_TREE_RETAINED_ARCHIVE_MEMBER'});
  const extra = {...payload.entries.find(row=>row.relativePath===book.relativePath),
    relativePath:book.relativePath+'.commit.json'};
  await assert.rejects(verifyArchivedRetainedScenes({entries:[...payload.entries,extra]}),{code:'E_TREE_RETAINED_ARCHIVE_MEMBER'});
  book.host.dialog.showOpenDialog = async () => ({canceled:false,filePaths:[file]});
  const settings = bookBytes({book:path.join(book.root,'userData')});
  const children = fs.readdirSync(path.dirname(book.book)).sort();
  for (const mode of ['copy','restore']) {
    const refused = await book.invoke('cmd.project.importFullArchiveV1',{requestId:'retained-'+mode,mode});
    assert.equal(refused.ok,false,JSON.stringify(refused));
    assert.match(JSON.stringify(refused),/E_PROJECT_ARCHIVE_RETAINED_LOCATION_UNVERIFIED/);
    assert.deepEqual(bookBytes(book),original);
    assert.deepEqual(bookBytes({book:path.join(book.root,'userData')}),settings);
    assert.deepEqual(fs.readdirSync(path.dirname(book.book)).sort(),children);
  }
});

test('The retained cohort reserves its parent and allows a registered unrelated Move', async t => {
  const book = await openedBook(t,2);
  await book.save('Сохранённая для обычного перемещения',2);
  const initial = await book.tree();
  const roman = initial.root.children.find(node=>node.kind==='roman-root');
  const destination = await book.ok('cmd.project.tree.createNode',{
    projectId:book.projectId,parentNodeId:roman.nodeId,kind:'chapter-folder',name:'Другая глава',
  });
  const result = await retainedDelete(book);
  const original = [book.scenePath,book.markerPath].map(file=>fs.readFileSync(file));
  const beforeDenied = bookBytes(book);
  const denied = await book.invoke('cmd.project.tree.deleteNode',{projectId:book.projectId,nodeId:book.chapter.nodeId});
  assert.equal(denied.ok,false,JSON.stringify(denied));
  assert.match(JSON.stringify(denied),/E_TREE_SCENE_PATH_RESERVED/);
  assert.deepEqual(bookBytes(book),beforeDenied);
  const neighbor = fs.readFileSync(book.neighborPath);
  const moved = await book.ok('cmd.project.tree.moveNode',{projectId:book.projectId,nodeId:book.neighborId,
    targetParentNodeId:destination.nodeId,targetIndex:0,expectedTreeRevision:result.treeRevision});
  assert.deepEqual([moved.nodeId,moved.treeRevision],[book.neighborId,result.treeRevision+1]);
  const m = JSON.parse(fs.readFileSync(book.manifestPath,'utf8'));
  const leaf = m.treeIdentity.nodes[book.neighborId].bindingKey.slice(5);
  assert.ok(leaf !== path.relative(book.book,book.neighborPath));
  assert.equal(path.dirname(leaf),m.treeIdentity.nodes[destination.nodeId].bindingKey.slice(5));
  assert.deepEqual(fs.readFileSync(path.join(book.book,leaf)),neighbor);
  assert.deepEqual([book.scenePath,book.markerPath].map(file=>fs.readFileSync(file)),original);
  const tree = await book.tree();
  assert.equal(tree.ok,true,JSON.stringify(tree));
  assert.equal(tree.lastMutation.kind,'move');
  assert.equal(tree.lastMutation.canUndo,true);
  assert.equal((await retainedUndo(book,result)).ok,false);
  const second = await book.ok('cmd.project.tree.deleteNode',{projectId:book.projectId,nodeId:book.neighborId});
  assert.equal(second.treeRevision,moved.treeRevision+1);
  assert.equal((await book.tree()).lastMutation.id,second.transactionId);
});

function lifecycleError(reply) {
  assert.equal(reply.ok,false,JSON.stringify(reply));
  return reply.value?.code ?? reply.code;
}

function libraryStatus(book, library) {
  assert.equal(library.ok,true,JSON.stringify(library));
  return library.entries.find(row=>row.projectId===book.projectId)?.status;
}


test('Ordinary Library Duplicate publishes an independent project with available status and tree revision zero', async t => {
  const book = await openedBook(t, 2);
  await book.save('Сохранённый сосед контрольной копии 📚', 2);
  const projectName = 'Ordinary Library Duplicate';
  const libraryRoot = path.dirname(book.book);
  const manifestPath = path.join(libraryRoot, projectName, path.basename(book.manifestPath));
  const watched = [book.manifestPath, book.scenePath, book.markerPath, book.neighborPath, commitPathFor(book.neighborPath)];
  const sourceBytesBefore = watched.map(file => fs.readFileSync(file));

  const copy = await book.ok('cmd.project.lifecycle.duplicate', { projectId: book.projectId, projectName });
  assert.equal(copy.duplicated, true);
  assert.notEqual(copy.projectId, book.projectId);
  assert.equal(copy.sourceProjectId, book.projectId);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.projectId, copy.projectId);
  assert.equal(manifest.duplicatedFromProjectId, book.projectId);
  assert.equal(Object.hasOwn(manifest, 'retainedSceneHeadV1'), false);
  assert.deepEqual(watched.map(file => fs.readFileSync(file)), sourceBytesBefore);
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(manifestPath), book.relativePath)), sourceBytesBefore[1]);
  const tree = await readVerifiedProjectTreeMutation({ manifestPath, projectId: copy.projectId });
  assert.deepEqual([tree.treeRevision, tree.lastMutation], [0, null]);
  const library = await book.host.invoke('ui:workspace-query-bridge', 'query.projectLibrary', {});
  assert.equal(libraryStatus(book, library), 'available');
  assert.equal(libraryStatus(copy, library), 'available');
  assert.equal(fs.existsSync(path.join(libraryRoot, '.project-lifecycle-journal.v1.json')), false);
});

test('Duplicate holds a changed physical source after its WAL and preserves the pending operation', async t => {
  const book = await openedBook(t, 2);
  await book.save('Книга для проверки подмены', 2);
  const projectName = 'Duplicate with replaced source';
  const libraryRoot = path.dirname(book.book);
  const journalPath = path.join(libraryRoot, '.project-lifecycle-journal.v1.json');
  const original = path.join(book.root, 'original-physical-manifest');
  const manifestBytes = fs.readFileSync(book.manifestPath);
  let checkpoint;
  const result = await book.host.main.handleProjectLifecycleDuplicateCommand({ projectId: book.projectId, projectName }, {
    beforeCopy({ sourceRoot, tempRoot, targetRoot }) {
      assert.equal(sourceRoot, book.book);
      assert.equal(fs.existsSync(tempRoot), false);
      assert.equal(fs.existsSync(targetRoot), false);
      const journalBytes = fs.readFileSync(journalPath, 'utf8');
      const journal = JSON.parse(journalBytes);
      assert.deepEqual([journal.projectId, journal.sourceRoot, journal.tempRoot, journal.targetRoot],
        [book.projectId, sourceRoot, tempRoot, targetRoot]);
      fs.renameSync(book.manifestPath, original);
      fs.writeFileSync(book.manifestPath, manifestBytes, { flag: 'wx' });
      assert.notEqual(fs.lstatSync(book.manifestPath, { bigint: true }).ino, fs.lstatSync(original, { bigint: true }).ino);
      checkpoint = { tempRoot, targetRoot, journalBytes, saved: bookBytes({ book: libraryRoot }), editor: { ...book.host.editor } };
    },
  });
  assert.ok(checkpoint, JSON.stringify(result));
  assert.equal(lifecycleError(result), 'E_PROJECT_LOCATION_RECOVERY_REQUIRED');
  assert.equal(result.details.objectsPreserved, true);
  const retry = await book.host.main.recoverProjectLifecycleJournal();
  assert.equal(lifecycleError(retry), 'E_PROJECT_LOCATION_RECOVERY_REQUIRED');
  assert.equal(fs.existsSync(checkpoint.tempRoot), false);
  assert.equal(fs.existsSync(checkpoint.targetRoot), false);
  assert.equal(fs.readFileSync(journalPath, 'utf8'), checkpoint.journalBytes);
  assert.deepEqual(fs.readFileSync(original), manifestBytes);
  assert.deepEqual(bookBytes({ book: libraryRoot }), checkpoint.saved);
  assert.deepEqual(book.host.editor, checkpoint.editor);
});

test('Duplicate rechecks the staged retained receipt before exposing a new project ID', async t => {
  const donor = await openedBook(t, 2);
  await retainedDelete(donor);
  const receipt = fs.readFileSync(treeCommitPathFor(donor.manifestPath));
  const book = await openedBook(t, 2);
  const libraryRoot = path.dirname(book.book);
  const journalPath = path.join(libraryRoot, '.project-lifecycle-journal.v1.json');
  let staged;
  const result = await book.host.main.handleProjectLifecycleDuplicateCommand({
    projectId: book.projectId, projectName: 'Copy with unrelated retained receipt',
  }, {
    afterManifestBeforeFinalMove({ tempRoot, targetRoot }) {
      const file = treeCommitPathFor(path.join(tempRoot, path.basename(book.manifestPath)));
      fs.writeFileSync(file, receipt, { flag: 'wx' });
      staged = { file, targetRoot, journal: fs.readFileSync(journalPath), book: bookBytes(book) };
    },
  });
  assert.ok(staged, JSON.stringify(result));
  assert.equal(lifecycleError(result), 'E_PROJECT_LOCATION_RECOVERY_REQUIRED');
  assert.equal(result.details.objectsPreserved, true);
  assert.equal(fs.existsSync(staged.targetRoot), false);
  assert.deepEqual(fs.readFileSync(staged.file), receipt);
  assert.deepEqual(fs.readFileSync(journalPath), staged.journal);
  assert.deepEqual(bookBytes(book), staged.book);
});

for (const phase of ['staged', 'already published']) {
  test('Library Duplicate preserves a previous ' + phase + ' copy with source-bound retained history', async t => {
    const book = await openedBook(t, 2);
    await book.save('Исходник незавершённой копии', 2);
    const deletion = await retainedDelete(book);
    const libraryRoot = path.dirname(book.book);
    const journalPath = path.join(libraryRoot, '.project-lifecycle-journal.v1.json');
    const targetRoot = path.join(libraryRoot, 'Previously attempted Duplicate');
    const tempRoot = targetRoot + '.project-lifecycle-duplicate-1-aaaaaaaa.tmp';
    const targetProjectId = 'project-7f6d2e8e-6cae-4678-9dbb-2e60a3c78c21';
    const oldRoot = phase === 'staged' ? tempRoot : targetRoot;
    fs.cpSync(book.book, oldRoot, { recursive: true, errorOnExist: true, force: false });
    const copiedManifestPath = path.join(oldRoot, path.basename(book.manifestPath));
    const copiedManifest = JSON.parse(fs.readFileSync(copiedManifestPath, 'utf8'));
    copiedManifest.projectId = targetProjectId;
    copiedManifest.duplicatedFromProjectId = book.projectId;
    delete copiedManifest.treeIdentity;
    fs.writeFileSync(copiedManifestPath, sourceBytes(copiedManifest));
    await assert.rejects(readVerifiedProjectTreeMutation({ manifestPath: copiedManifestPath, projectId: targetProjectId }),
      { code: 'E_TREE_COHORT_RECEIPT' });
    const journal = sourceBytes({ schemaVersion: 'project-lifecycle-journal.v1', commandId: 'cmd.project.lifecycle.duplicate',
      projectId: book.projectId, targetProjectId, phase: 'copying-to-temp', sourceRoot: book.book, targetRoot, tempRoot });
    fs.writeFileSync(journalPath, journal, { flag: 'wx' });
    const previous = bookBytes({ book: libraryRoot });
    const roster = fs.readdirSync(libraryRoot, { recursive: true }).sort();
    const identities = roster.map(file => fs.lstatSync(path.join(libraryRoot, file), { bigint: true }).ino);
    const liveEditor = { ...book.host.editor };

    const blocked = await book.invoke('cmd.project.lifecycle.duplicate', {
      projectId: book.projectId, projectName: 'Another new copy',
    });
    assert.equal(lifecycleError(blocked), 'E_PROJECT_LOCATION_RECOVERY_REQUIRED');
    assert.equal(blocked.value?.details?.objectsPreserved, true);
    assert.deepEqual(fs.readdirSync(libraryRoot, { recursive: true }).sort(), roster);
    assert.deepEqual(roster.map(file => fs.lstatSync(path.join(libraryRoot, file), { bigint: true }).ino), identities);
    assert.deepEqual(bookBytes({ book: libraryRoot }), previous);
    assert.equal(fs.readFileSync(journalPath, 'utf8'), journal);
    assert.deepEqual(book.host.editor, liveEditor);
    assert.equal((await book.tree()).lastMutation.id, deletion.transactionId);
  });
}

test('Project relocation keeps ordinary Library Trash and Restore available without retained history', async t => {
  const book=await openedBook(t,2);
  const neighbor=await book.save('Сохранённый сосед контрольной книги',2);
  const sources=[book.scenePath,book.markerPath,book.neighborPath,commitPathFor(book.neighborPath)]
    .map(file=>[path.relative(book.book,file),fs.readFileSync(file),fs.lstatSync(file,{bigint:true}).ino]);
  const checkAt=root=>{
    for (const [member,bytes,ino] of sources) {
      const file=path.join(root,member);
      assert.deepEqual(fs.readFileSync(file),bytes);
      assert.equal(fs.lstatSync(file,{bigint:true}).ino,ino);
    }
  };
  const trashed=await book.ok('cmd.project.lifecycle.trash',{projectId:book.projectId});
  const moved=path.join(path.dirname(book.book),'trash',path.basename(book.book));
  assert.deepEqual([trashed.moved,trashed.trashed],[true,true]);
  assert.equal(fs.existsSync(book.book),false);
  checkAt(moved);
  assert.equal(libraryStatus(book,await book.host.invoke('ui:workspace-query-bridge','query.projectLibrary',{})),'trashed');

  const restored=await book.ok('cmd.project.lifecycle.restore',{projectId:book.projectId});
  assert.deepEqual([restored.moved,restored.restored],[true,true]);
  assert.equal(fs.existsSync(moved),false);
  checkAt(book.book);
  assert.equal(libraryStatus(book,await book.host.invoke('ui:workspace-query-bridge','query.projectLibrary',{})),'available');
  assert.equal((await book.ok('cmd.project.lifecycle.open',{projectId:book.projectId})).projectId,book.projectId);
  const cold=runColdMain(book);
  assert.deepEqual([cold.ok,cold.documentId,cold.sceneContent],[true,book.neighborId,neighbor],JSON.stringify(cold));
});

test('Retained project relocation refuses before effects and leaves Library, the original project and Undo usable', async t => {
  const book=await openedBook(t,2);
  await book.save('Сохранённый сосед с доступным Undo',2);
  const deletion=await retainedDelete(book);
  const library=path.dirname(book.book);
  const before=bookBytes({book:library});
  const roster=fs.readdirSync(library,{recursive:true}).sort();
  const lastEditor={...book.host.editor};
  let chooser=0;
  book.host.dialog.showOpenDialog=async()=>{
    chooser++;
    return {canceled:false,filePaths:[path.join(library,'new relocation parent')]};
  };
  const payload={projectId:book.projectId};
  const guardCode='E_PROJECT_RETAINED_RELOCATION_UNAVAILABLE';
  for (const [command,extra] of [
    ['trash',{}], ['rename',{projectName:'Новый адрес книги'}], ['moveLocation',{}],
  ]) {
    const reply=await book.invoke('cmd.project.lifecycle.'+command,{...payload,...extra});
    assert.equal(lifecycleError(reply),guardCode,command);
    assert.deepEqual(bookBytes({book:library}),before);
    assert.deepEqual(fs.readdirSync(library,{recursive:true}).sort(),roster);
    assert.deepEqual(book.host.editor,lastEditor);
  }
  assert.equal(chooser,0);
  assert.equal(fs.existsSync(path.join(library,'trash')),false);
  assert.equal(libraryStatus(book,await book.host.invoke('ui:workspace-query-bridge','query.projectLibrary',{})),'available');
  const authored=bookBytes(book);
  const archived=await book.ok('cmd.project.lifecycle.archive',payload);
  assert.equal(archived.receipt.indexOnly,true);
  assert.equal((await book.ok('cmd.project.lifecycle.restore',payload)).restored,true);
  assert.deepEqual(bookBytes(book),authored);
  assert.equal((await book.ok('cmd.project.lifecycle.open',payload)).projectId,book.projectId);
  assert.equal((await book.tree()).lastMutation.id,deletion.transactionId);
  const restored=await retainedUndo(book,deletion);
  assert.equal(restored.ok,true,JSON.stringify(restored));
  assert.equal((await book.ok('cmd.project.document.open',{...payload,nodeId:book.nodeId})).documentId,book.nodeId);
  assert.equal(book.host.editor.content,fs.readFileSync(book.scenePath,'utf8'));
});

test('Retained project relocation refuses before auto-saving a neighboring author draft', async t => {
  const book=await openedBook(t,2);
  await book.save('Последняя сохранённая версия соседа',2);
  await retainedDelete(book);
  const plainText='Черновик соседа 📚 должен остаться в редакторе.';
  const content=composeObservablePayload({doc:buildParagraphDocumentFromText(plainText)});
  book.host.editor={...book.host.editor,content,plainText,generation:3};
  const dirty=await book.host.invoke('ui:save-lifecycle-signal-bridge','signal.localDirty.set',{state:true,generation:3});
  assert.equal(dirty.ok,true,JSON.stringify(dirty));
  const live={...book.host.editor};
  const library=path.dirname(book.book);
  const before=bookBytes({book:library});
  const roster=fs.readdirSync(library,{recursive:true}).sort();
  for (const [command,extra] of [
    ['trash',{}], ['rename',{projectName:'Книга с черновиком'}], ['moveLocation',{}],
    ['duplicate', {projectName:'Копия книги с черновиком'}],
  ]) {
    const refused=await book.invoke('cmd.project.lifecycle.'+command,{projectId:book.projectId,...extra});
    const expected = command === 'duplicate' ? 'E_PROJECT_RETAINED_DUPLICATE_UNAVAILABLE'
      : 'E_PROJECT_RETAINED_RELOCATION_UNAVAILABLE';
    assert.equal(lifecycleError(refused), expected);
    assert.deepEqual(book.host.editor,live);
    assert.deepEqual(bookBytes({book:library}),before);
    assert.deepEqual(fs.readdirSync(library,{recursive:true}).sort(),roster);
  }
});

test('Project relocation rechecks a retained Delete that becomes current during the native picker', async t => {
  const book=await openedBook(t,2);
  await book.save('Сохранённое тело после выбора папки',2);
  const library=path.dirname(book.book), newParent=path.join(library,'Новая папка перемещения');
  let deletion,before,roster,calls=0;
  book.host.dialog.showOpenDialog=async()=>{
    calls++;
    deletion=await retainedDelete(book);
    before=bookBytes({book:library});
    roster=fs.readdirSync(library,{recursive:true}).sort();
    return {canceled:false,filePaths:[newParent]};
  };
  const result=await book.invoke('cmd.project.lifecycle.moveLocation',{projectId:book.projectId});
  assert.equal(calls,1);
  assert.equal(lifecycleError(result),'E_PROJECT_RETAINED_RELOCATION_UNAVAILABLE');
  assert.equal((await book.tree()).lastMutation.id,deletion.transactionId);
  assert.equal(fs.existsSync(newParent),false);
  assert.deepEqual(bookBytes({book:library}),before);
  assert.deepEqual(fs.readdirSync(library,{recursive:true}).sort(),roster);
});

test('Retained project relocation preserves missing or mismatched location lineage and old relocation WAL', async t => {
  const book=await openedBook(t,2);
  await book.save('Сохранённый сосед для проверки привязки',2);
  await retainedDelete(book);
  const library=path.dirname(book.book);
  const receipt=treeCommitPathFor(book.manifestPath);
  const incoming=path.join(book.root,'missing-receipt-original');
  const rootBefore=fs.lstatSync(book.book,{bigint:true});
  const original=bookBytes({book:library});
  const move=()=>book.invoke('cmd.project.lifecycle.rename',{projectId:book.projectId,projectName:'Пробный новый адрес'});
  fs.renameSync(receipt,incoming);
  const withoutReceipt=bookBytes({book:library});
  assert.equal(lifecycleError(await move()),'E_TREE_RETAINED_RECEIPT_MISSING');
  assert.deepEqual(bookBytes({book:library}),withoutReceipt);
  fs.renameSync(incoming,receipt);
  assert.deepEqual(bookBytes({book:library}),original);

  const trash=path.join(library,'trash');
  fs.mkdirSync(trash);
  const targetRoot=path.join(trash,path.basename(book.book));
  const targetManifest=path.join(targetRoot,path.basename(book.manifestPath));
  const locationName='.yalken-location.v1.json';
  const afterLocation=sourceBytes({schemaVersion:'yalken.project-location.v1',projectId:book.projectId,
    logicalManifestPath:book.manifestPath,physicalManifestPath:targetManifest});
  const foreign=sourceBytes({schemaVersion:'yalken.project-location.v1',projectId:book.projectId,
    logicalManifestPath:book.manifestPath,physicalManifestPath:book.manifestPath});
  const location=path.join(book.book,locationName);
  fs.writeFileSync(location,foreign,{flag:'wx'});
  const wrong=bookBytes({book:library});
  assert.equal(lifecycleError(await move()),'E_TREE_RETAINED_LOCATION');
  assert.deepEqual(bookBytes({book:library}),wrong);
  fs.unlinkSync(location);

  // The old layout can survive a crash after the directory rename. Only the
  // owned synthetic fixture is moved here. A report of recovery cannot adopt it.
  const text=fs.readFileSync(book.manifestPath,'utf8');
  const stamp=stat=>({dev:String(stat.dev),ino:String(stat.ino)});
  const journal=path.join(library,'.project-lifecycle-journal.v1.json');
  const record={schemaVersion:'project-lifecycle-journal.v2',commandId:'cmd.project.lifecycle.trash',
    projectId:book.projectId,phase:'prepared',sourceRoot:book.book,targetRoot,
    tempRoot:book.book+'.project-lifecycle-move-test.tmp',location:{beforeManifestText:text,afterManifestText:text,
      beforeLocationText:null,afterLocationText:afterLocation,sourceIdentity:stamp(rootBefore),
      targetParentIdentity:stamp(fs.lstatSync(trash,{bigint:true}))}};
  for (const phase of ['prepared','final-moved']) {
    record.phase=phase;
    if (phase==='final-moved') {
      fs.writeFileSync(location,afterLocation,{flag:'wx'});
      fs.renameSync(book.book,targetRoot);
    }
    fs.writeFileSync(journal,sourceBytes(record));
    const atCut=bookBytes({book:library});
    const held=await book.host.main.recoverProjectLifecycleJournal();
    assert.deepEqual([held.ok,held.code,held.details.code,held.details.objectsPreserved],
      [false,'E_PROJECT_LOCATION_RECOVERY_REQUIRED','E_PROJECT_RETAINED_RELOCATION_UNAVAILABLE',true]);
    assert.deepEqual(bookBytes({book:library}),atCut);
    assert.deepEqual(JSON.parse(fs.readFileSync(journal,'utf8')),record);
  }
  fs.unlinkSync(journal);
  const beforeRestore=bookBytes({book:library});
  const restored=await book.invoke('cmd.project.lifecycle.restore',{projectId:book.projectId});
  assert.equal(lifecycleError(restored),'E_PROJECT_MISSING');
  assert.deepEqual(bookBytes({book:library}),beforeRestore);
  assert.equal(fs.existsSync(book.book),false);
  assert.equal(fs.lstatSync(targetRoot,{bigint:true}).ino,rootBefore.ino);
});

test('Retained project relocation uses the established logical namespace of an already renamed book', async t => {
  const book=await openedBook(t,2);
  await book.save('Сохранённый сосед переименованной книги',2);
  const projectName='Already renamed book';
  const renamed=await book.ok('cmd.project.lifecycle.rename',{projectId:book.projectId,projectName});
  assert.equal(renamed.moved,true);
  const old=book.book;
  const root=path.join(path.dirname(old),projectName);
  const moved=file=>path.join(root,path.relative(old,file));
  const manifestPath=moved(book.manifestPath), scenePath=moved(book.scenePath), markerPath=moved(book.markerPath);
  const qualified={...book,book:root,manifestPath,scenePath,markerPath,neighborPath:moved(book.neighborPath)};
  const location=path.join(root,'.yalken-location.v1.json');
  const original=fs.readFileSync(location);
  const {logicalManifestPath,physicalManifestPath}=JSON.parse(original);
  assert.deepEqual([logicalManifestPath,physicalManifestPath],[book.manifestPath,manifestPath]);
  const m0=fs.readFileSync(manifestPath,'utf8');
  const deletion=await retainedDelete(qualified);
  const mdel=fs.readFileSync(manifestPath,'utf8');
  const restored=await retainedUndo(qualified,deletion);
  assert.equal(restored.ok,true,JSON.stringify(restored));
  const mund=fs.readFileSync(manifestPath,'utf8');
  assert.deepEqual(fs.readFileSync(location),original);
  const authority=await currentProjectAuthority(qualified);
  for (const [from,to] of [[m0,mdel],[mdel,mund]]) {
    const linked=await authority.verifyManifestContinuation({projectId:book.projectId,manifestPath:logicalManifestPath,
      fromDigest:sha(from),toDigest:sha(to),captureCurrent:true});
    assert.equal(linked.ok && linked.isCurrent(),true);
  }
  const outcome=await book.ok('cmd.project.document.open',{projectId:book.projectId,nodeId:book.nodeId});
  assert.equal(outcome.documentId,book.nodeId);
  const denied=await book.invoke('cmd.project.lifecycle.rename',{projectId:book.projectId,projectName:'Новый неподтверждённый адрес'});
  assert.equal(lifecycleError(denied),'E_PROJECT_RETAINED_RELOCATION_UNAVAILABLE');
  assert.deepEqual(fs.readFileSync(location),original);
  assert.equal(fs.readFileSync(manifestPath,'utf8'),mund);
});
