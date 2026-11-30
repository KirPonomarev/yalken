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
  commitPathFor, commitProjectTransaction, journalPathFor, readVerifiedProjectTransaction, readVerifiedProjectTreeMutation,
  recoverProjectTransaction, recoveryPacketPathFor, treeCommitPathFor,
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
shim._compile(harness.replace(pendingLoad, 'h.url = url.href; return Promise.resolve();'), harnessPath);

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
  const { projectId, documentId: nodeId } = await ok('cmd.project.lifecycle.create', { projectName });
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const tree = () => host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const originalTree = await tree();
  assert.equal(originalTree.ok, true, JSON.stringify(originalTree));
  const chapter = originalTree.root.children.find(node => node.kind === 'roman-root').children
    .find(node => node.kind === 'chapter-folder' && node.children.some(child => child.nodeId === nodeId));
  assert.ok(chapter);
  const createNeighbor = () => ok('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Neighbor',
  });
  let neighbor;
  if (version === 1) neighbor = await createNeighbor();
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
  if (version === 2) {
    beforeSibling = fs.readFileSync(manifestPath, 'utf8');
    neighbor = await createNeighbor();
  }
  const neighborId = neighbor.nodeId;
  await ok('cmd.project.lifecycle.open', { projectId });
  await ok('cmd.project.document.open', { projectId, nodeId: neighborId });
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  const relativePath = manifest.treeIdentity.nodes[nodeId].bindingKey.slice(5);
  const neighborPath = path.join(book, manifest.treeIdentity.nodes[neighborId].bindingKey.slice(5));
  const scenePath = path.join(book, relativePath);
  const markerPath = commitPathFor(scenePath);
  if (version === 2) {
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
  return { root: host.root, invoke, ok, tree, projectId, nodeId, chapter, book, manifestPath, manifestText,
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
    present: false, bindingKey: `virtual:trashed:${nodeId}` };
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
    input: { schemaVersion: version === 1 ? 'PROJECT_TREE_SCENE_TRASH_V1' : 'PROJECT_TREE_SCENE_TRASH_V2', projectId, operationId, manifestPath,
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
          openCode: open.ok ? undefined : open, treeError: tree.error, treeProject: tree.projectId };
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

for (const [version, kind] of [[1, 'forward'], [1, 'inverse'], [2, 'forward'], [2, 'inverse']]) {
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
    if (version === 2) {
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
    if (kind === 'inverse' && version === 2) {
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
      if (version === 2) assert.deepEqual(fs.readFileSync(book.markerPath), originalMarker);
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

for (const version of [1, 2]) {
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
  unknownVersion.input.schemaVersion = 'PROJECT_TREE_SCENE_TRASH_V3';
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
