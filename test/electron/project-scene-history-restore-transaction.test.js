'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');

const archived = 'Archived scene text.';
const working = 'Working scene text before restore.';
const newer = 'Newer saved scene text.';
const draft = 'Newer unsaved scene text.';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function snapshotBook(book) {
  return Object.fromEntries(fs.readdirSync(book, { recursive: true }).sort().map(relative => {
    const file = path.join(book, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isDirectory() ? null : [hash(fs.readFileSync(file)), stat.mtimeNs]];
  }));
}

function assertCommit(file, content, generation) {
  const scene = fs.readFileSync(file);
  assert.deepEqual(scene, Buffer.from(content));
  const marker = fs.readFileSync(commitPathFor(file));
  const record = JSON.parse(marker);
  assert.equal(record.sceneDigest, hash(scene));
  assert.equal(record.revision, generation);
  const manifest = fs.readFileSync(record.manifestPath);
  assert.equal(record.manifestDigest, hash(manifest));
  const book = JSON.parse(manifest);
  delete book.proDataInvalidation;
  assert.equal(fs.existsSync(journalPathFor(record.manifestPath)), false);
  assert.equal(fs.existsSync(path.join(path.dirname(file), `.${path.basename(file)}.tx.intent.json`)), false);
  return { marker, book };
}

async function fixture(t, { inactiveHistory = false } = {}) {
  const host = await openMain(t, { completeStartup: inactiveHistory });
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  if (inactiveHistory) await host.startup.ready;
  const command = async (name, payload) => {
    const result = await host.invoke('ui:command-bridge', `cmd.project.${name}`, payload);
    assert.ok(result.value !== undefined || result.ok, JSON.stringify(result));
    return result.value;
  };
  const project = await command('lifecycle.create', { projectName: 'Synthetic Scene Restore' });
  assert.equal(project.created, true);
  const { projectId } = project;
  const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { projectId, tab: 'roman' });
  assert.equal(tree.ok, true);
  const chapter = tree.root.children.find(node => node.kind === 'roman-root')
    .children.find(node => node.kind === 'chapter-folder');
  const active = { projectId, nodeId: chapter.children.find(node => node.kind === 'scene').nodeId };
  assert.equal(host.editor.projectId, active.projectId);
  assert.equal(host.editor.documentId, active.nodeId);

  const createdSibling = await command('tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Synthetic Sibling',
  });
  assert.equal(createdSibling.ok, true);
  const sibling = { projectId, nodeId: createdSibling.nodeId };
  const book = path.join(host.documents, 'craftsman');
  const paths = () => fs.readdirSync(book, { recursive: true })
    .filter(file => file.endsWith('.txt')).map(file => path.join(book, file));
  const siblingFile = paths().find(file => file.endsWith('Synthetic Sibling.txt'));
  assert.ok(siblingFile);
  const siblingBytes = Buffer.from('Unrelated scene sentinel.');
  if (!inactiveHistory) fs.writeFileSync(siblingFile, siblingBytes);
  let generation = 0;
  async function edit(content) {
    generation += 1;
    host.editor = { ...host.editor, content, generation };
    const result = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
      state: true, generation,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  async function save(content) {
    await edit(content);
    const result = await command('save', {});
    assert.notEqual(result?.ok, false, JSON.stringify(result));
    return result;
  }
  async function checkpoint(binding) {
    const result = await command('history.createCheckpoint', binding);
    assert.equal(result.receipt?.snapshotCreated, true, JSON.stringify(result));
    return result.receipt.snapshotId;
  }

  await save(archived);
  const file = paths().find(candidate => fs.readFileSync(candidate, 'utf8') === archived);
  assert.ok(file, 'registered Save must write the active scene');
  const snapshotId = await checkpoint(active);
  await save(working);
  assertCommit(file, working, 2);
  const publications = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = (channel, message) => {
    if (channel === 'editor:set-text' || (channel === 'set-dirty' && message.state === false)) {
      publications.push(channel);
    }
    return send(channel, message);
  };
  async function preview(binding = active, id = snapshotId) {
    const result = await command('history.restorePreview', { ...binding, snapshotId: id });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.previewPlan;
  }
  return {
    host, book, file, active, sibling, siblingFile, siblingBytes, publications, checkpoint, edit, save,
    open: binding => command('document.open', binding),
    preview,
    apply: previewPlan => command('history.restoreApply', { confirmed: true, previewPlan }),
    undo: receipt => command('history.restoreUndo', { receiptId: receipt.receiptId }),
    snapshot: () => ({ book: snapshotBook(book), editor: structuredClone(host.editor), publications: publications.length }),
  };
}

async function applyArchived(f, plan) {
  const applied = await f.apply(plan ?? await f.preview());
  assert.equal(applied.applied, true, JSON.stringify(applied));
  assert.equal(applied.receipt.preRestoreSnapshotCreated, true);
  assert.equal(applied.receipt.undoAvailable, true);
  assert.equal(applied.receipt.contentHashBefore, hash(working));
  assert.equal(applied.receipt.contentHashAfter, hash(archived));
  return applied.receipt;
}

function assertActiveEditor(f, content) {
  assert.equal(f.host.editor.content, content);
  assert.equal(f.host.editor.projectId, f.active.projectId);
  assert.equal(f.host.editor.documentId, f.active.nodeId);
  assert.deepEqual(fs.readFileSync(f.siblingFile), f.siblingBytes);
}

function assertRefused(result, reason, f, before) {
  assert.equal(result?.ok, false, JSON.stringify(result));
  assert.equal(result.reason, reason);
  assert.deepEqual(f.snapshot(), before);
}

test('successive ordinary Saves advance the same scene and commit record', async t => {
  const f = await fixture(t);
  const before = assertCommit(f.file, working, 2);
  await f.save(newer);
  const after = assertCommit(f.file, newer, 3);
  assert.notDeepEqual(after.marker, before.marker);
  assert.deepEqual(after.book, before.book);
  assertActiveEditor(f, newer);
});

test('Restore commits the archived scene and allows a subsequent Save that makes Undo stale', async t => {
  const f = await fixture(t);
  const before = assertCommit(f.file, working, 2);
  f.host.editor.bookProfile = { ...before.book.bookProfile, chapterStartRule: 'continuous' };
  assert.notDeepEqual(f.host.editor.bookProfile, before.book.bookProfile);
  const state = f.snapshot();
  const plan = await f.preview();
  assert.equal(plan.currentHash, hash(working));
  assert.equal(plan.snapshotHash, hash(archived));
  assert.deepEqual(f.snapshot(), state);
  const receipt = await applyArchived(f, plan);
  assertActiveEditor(f, archived);

  await f.save(newer);
  assert.deepEqual(assertCommit(f.file, newer, 3).book, before.book);
  const saved = f.snapshot();
  assertRefused(await f.undo(receipt), 'HISTORY_RESTORE_UNDO_STALE_TARGET', f, saved);
  assertActiveEditor(f, newer);
});

test('Undo refuses a newer saved transaction even when the restored bytes are saved again', async t => {
  const f = await fixture(t);
  const receipt = await applyArchived(f);
  const restored = JSON.parse(assertCommit(f.file, archived, 2).marker);
  await f.save(newer);
  assertCommit(f.file, newer, 3);
  await f.save(archived);
  const savedAgain = JSON.parse(assertCommit(f.file, archived, 4).marker);
  assert.equal(savedAgain.sceneDigest, restored.sceneDigest);
  assert.notEqual(savedAgain.transactionId, restored.transactionId);
  const saved = f.snapshot();

  assertRefused(await f.undo(receipt), 'HISTORY_RESTORE_UNDO_STALE_TARGET', f, saved);
  assertActiveEditor(f, archived);
});

test('Undo commits the pre-restore scene and the next ordinary Save still works', async t => {
  const f = await fixture(t);
  const before = assertCommit(f.file, working, 2);
  const receipt = await applyArchived(f);
  const restored = assertCommit(f.file, archived, 2);
  assert.notDeepEqual(restored.marker, before.marker);
  assert.deepEqual(restored.book, before.book);
  const undone = await f.undo(receipt);
  assert.equal(undone.undone, true, JSON.stringify(undone));
  assert.equal(undone.receipt.contentHashAfterUndo, hash(working));
  const undoneCommit = assertCommit(f.file, working, 2);
  assert.notDeepEqual(undoneCommit.marker, restored.marker);
  assert.deepEqual(undoneCommit.book, before.book);
  assertActiveEditor(f, working);
  await f.save(newer);
  assertCommit(f.file, newer, 3);
});

test('Apply refuses a saved edit after preview and preserves a new unsaved edit', async t => {
  const f = await fixture(t);
  const oldPlan = await f.preview();
  await f.save(newer);
  const saved = f.snapshot();
  assertRefused(await f.apply(oldPlan), 'HISTORY_RESTORE_PREVIEW_MISMATCH', f, saved);
  const fresh = await f.preview();
  await f.edit(draft);
  const dirty = f.snapshot();
  assertRefused(await f.apply(fresh), 'HISTORY_RESTORE_DIRTY_EDITOR_BLOCKED', f, dirty);
  assertCommit(f.file, newer, 3);
  assertActiveEditor(f, draft);
});

test('Undo refuses a draft arriving while its pre-restore snapshot is read', async t => {
  const f = await fixture(t);
  const receipt = await applyArchived(f);
  const preimage = fs.readdirSync(path.dirname(f.file))
    .filter(name => name.startsWith(`.${path.basename(f.file)}.bak.`))
    .map(name => path.join(path.dirname(f.file), name))
    .find(file => fs.readFileSync(file, 'utf8') === working);
  assert.ok(preimage);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const readFile = fs.promises.readFile;
  let stopped = false;
  t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
    if (file === preimage && !stopped) {
      stopped = true;
      entered.resolve();
      await resume.promise;
    }
    return readFile(file, ...args);
  });
  const pending = f.undo(receipt);
  let dirty;
  try {
    await Promise.race([
      entered.promise,
      pending.then(result => assert.fail(`Undo did not read its preimage: ${JSON.stringify(result)}`)),
    ]);
    await f.edit(draft);
    dirty = f.snapshot();
  } finally {
    resume.resolve();
  }
  assertRefused(await pending, 'HISTORY_RESTORE_DIRTY_EDITOR_BLOCKED', f, dirty);
  assertActiveEditor(f, draft);
  assertCommit(f.file, archived, 2);
});

test('Restore and Undo can target an inactive scene without publishing into the active editor', async t => {
  const f = await fixture(t, { inactiveHistory: true });
  const activeBefore = assertCommit(f.file, working, 2);
  assert.equal((await f.open(f.sibling)).documentId, f.sibling.nodeId);
  assert.equal((await f.save(f.siblingBytes.toString('utf8'))).ok, true);
  const siblingRevision = f.host.editor.generation;
  assertCommit(f.siblingFile, f.siblingBytes.toString('utf8'), siblingRevision);
  const snapshotId = await f.checkpoint(f.sibling);
  const siblingWorking = 'Working revision in the inactive scene.';
  assert.equal((await f.save(siblingWorking)).ok, true);
  const workingRevision = siblingRevision + 1;
  assertCommit(f.siblingFile, siblingWorking, workingRevision);
  assert.equal((await f.open(f.active)).documentId, f.active.nodeId);
  f.publications.length = 0;
  const editorBefore = structuredClone(f.host.editor);
  const plan = await f.preview(f.sibling, snapshotId);
  const restored = await f.apply(plan);
  assert.equal(restored.applied, true, JSON.stringify(restored));
  assert.deepEqual(fs.readFileSync(f.siblingFile), f.siblingBytes);
  assertCommit(f.siblingFile, f.siblingBytes.toString('utf8'), editorBefore.generation);
  const undone = await f.undo(restored.receipt);
  assert.equal(undone.undone, true, JSON.stringify(undone));
  assert.deepEqual(assertCommit(f.siblingFile, siblingWorking, editorBefore.generation).book, activeBefore.book);
  assert.deepEqual(f.host.editor, editorBefore);
  assert.deepEqual(f.publications, []);
  assert.deepEqual(fs.readFileSync(f.file), Buffer.from(working));
  assert.deepEqual(fs.readFileSync(commitPathFor(f.file)), activeBefore.marker);
  await f.save(newer);
  assertCommit(f.file, newer, editorBefore.generation + 1);
  assert.deepEqual(fs.readFileSync(f.siblingFile), Buffer.from(siblingWorking));

  const again = await f.apply(await f.preview(f.sibling, snapshotId));
  assert.equal(again.applied, true, JSON.stringify(again));
  await f.save('Another saved revision of the active scene.');
  const editorAfterSave = structuredClone(f.host.editor);
  const publicationsAfterSave = [...f.publications];
  const undoAfterSiblingSave = await f.undo(again.receipt);
  assert.equal(undoAfterSiblingSave.undone, true, JSON.stringify(undoAfterSiblingSave));
  assertCommit(f.siblingFile, siblingWorking, editorAfterSave.generation);
  assert.deepEqual(f.host.editor, editorAfterSave);
  assert.deepEqual(f.publications, publicationsAfterSave);
});
