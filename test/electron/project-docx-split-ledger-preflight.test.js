'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { Schema } = require('@tiptap/pm/model');
const { EditorState, TextSelection } = require('@tiptap/pm/state');
const {
  composeObservablePayload, parseObservablePayload,
} = require('../../src/core/document-content-envelope-v1.cjs');
const { decide, projection, readLedger, noteProjection } = require('../../src/core/word-pending-text-revisions-v1.cjs');
const {
  commitPathFor, journalPathFor, readVerifiedProjectTransaction,
  readVerifiedProjectTreeMutation, treeCommitPathFor,
} = require('../../src/core/project-transaction-v1.cjs');

const sha = input => createHash('sha256').update(input).digest('hex');
const fixture = path.resolve('test/fixtures/docx-pending-deleted-comment-import.docx');
const manifestName = 'project.craftsman.json';

function settledMainLoader() {
  const filename = require.resolve('../support/atlas-reader-main.cjs');
  const loader = new Module(filename, module);
  loader.filename = filename;
  loader.paths = Module._nodeModulePaths(path.dirname(filename));
  let source = fs.readFileSync(filename, 'utf8');
  for (const [original, replacement] of [
    ['h.url = url.href; return new Promise(() => {});', 'h.url = url.href; return Promise.resolve();'],
    ["if (channel === 'editor:snapshot-request')",
      "if (channel === 'set-dirty') { h.startupNotice = true; h.notifyStartup?.(); } if (channel === 'editor:snapshot-request')"],
  ]) {
    assert.equal(source.split(original).length, 2);
    source = source.replace(original, replacement);
  }
  loader._compile(source, filename);
  return loader.exports;
}

async function openMain(t) {
  const open = settledMainLoader(), originalRequire = Module.prototype.require;
  let host, dialog;
  try {
    Module.prototype.require = function(id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
      return value;
    };
    host = await open(t);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const contentEvents = [], acks = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'set-dirty' && value?.ack) acks.push(value.ack);
    if (channel === 'editor:set-text' && value?.treeContentReplacement === true) contentEvents.push(value);
    return send.call(this, channel, value);
  };
  if (!host.startupNotice) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Main did not settle its synthetic editor')), 5000);
      host.notifyStartup = () => { clearTimeout(timer); resolve(); };
    });
  }
  return {
    host, dialog, acks, contentEvents,
    call: (id, input) => host.invoke('ui:command-bridge', id, input),
    query: (id, input) => host.invoke('ui:workspace-query-bridge', id, input),
  };
}

async function command(h, id, input = {}) {
  const result = await h.call(id, input);
  assert.equal(result.ok, true, JSON.stringify({ id, result }));
  assert.notEqual(result.value?.ok, false, JSON.stringify({ id, result }));
  return result.value;
}

const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));

function bookById(h, projectId) {
  const library = path.join(h.host.documents, 'craftsman');
  const books = fs.readdirSync(library).map(name => path.join(library, name));
  const matched = books.find(book => {
    const file = path.join(book, manifestName);
    return fs.existsSync(file) && readJSON(file).projectId === projectId;
  });
  assert.ok(matched);
  return matched;
}

function sceneFor(book, nodeId) {
  const relative = readJSON(path.join(book, manifestName)).treeIdentity.nodes[nodeId].bindingKey;
  assert.match(relative, /^file:roman\//u);
  return path.join(book, relative.slice('file:'.length));
}

function roster(book) {
  return Object.fromEntries(fs.readdirSync(book, { recursive: true }).sort().map(relative => {
    const file = path.join(book, relative);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isDirectory() || stat.isFile(), relative);
    return [relative, stat.isDirectory() ? 'directory' : sha(fs.readFileSync(file))];
  }));
}

const schema = new Schema({
  nodes: {
    doc: { content: 'block+', attrs: { wordPendingRevisions: { default: null }, wordUserBookmarks: { default: null } } },
    paragraph: { content: 'inline*', group: 'block', attrs: { textAlign: { default: null } } },
    heading: { content: 'inline*', group: 'block', attrs: { level: { default: 1 }, textAlign: { default: null } } },
    text: { group: 'inline' },
  },
  marks: {
    highlight: { attrs: { color: { default: null } } },
    bold: {},
  },
});

const tiptapSource = fs.readFileSync(path.resolve('src/renderer/tiptap/index.js'), 'utf8');

async function splitIntent(h, tree, rootIndex) {
  const editor = h.host.editor;
  assert.equal(editor.projectId, tree.projectId);
  assert.equal(typeof editor.documentId, 'string');
  const parsed = parseObservablePayload(editor.content);
  assert.equal(parsed.issue, null);
  const initial = EditorState.create({ doc: schema.nodeFromJSON(parsed.doc) });
  let caret = 1;
  for (let i = 0; i < rootIndex; i++) caret += initial.doc.child(i).nodeSize;
  const state = initial.apply(initial.tr.setSelection(TextSelection.create(initial.doc, caret)));
  assert.strictEqual(state.doc, initial.doc);
  const start = tiptapSource.indexOf('export function getTiptapRootSplitBoundary()');
  const end = tiptapSource.indexOf('\n}', start);
  assert.ok(start >= 0 && end > start);
  const context = { currentEditorInstance: { state }, document: {}, getFocusedManuscriptBodyEditor: () => null };
  const boundary = structuredClone(vm.runInNewContext(
    tiptapSource.slice(start, end + 2).replace('export ', '') + '\ngetTiptapRootSplitBoundary()', context,
  ));
  assert.deepEqual(boundary, { boundaryRootIndex: rootIndex, position: caret });
  const { textOffsetForPosition } = await import('../../src/renderer/tiptap/textCoordinates.mjs');
  const offset = textOffsetForPosition(state.doc, caret);
  const live = composeObservablePayload({
    doc: state.doc.toJSON(), metaEnabled: editor.metaEnabled, meta: parsed.meta, cards: parsed.cards,
  });
  h.host.editor = {
    ...editor, content: live, plainText: parseObservablePayload(live).text,
    selectionRange: { start: offset, end: offset }, rootSplitBoundary: boundary,
    treeContentPublicationId: editor.treeContentPublicationId || '',
  };
  return {
    projectId: editor.projectId, nodeId: editor.documentId, expectedDocumentId: editor.documentId,
    expectedGeneration: editor.generation, expectedTreeRevision: tree.treeRevision,
    expectedTreeContentPublicationId: h.host.editor.treeContentPublicationId,
    boundaryRootIndex: rootIndex, name: 'Right section',
  };
}

async function treeFor(h, projectId) {
  const tree = await h.query('query.projectTree', { tab: 'roman' });
  assert.equal(tree.ok, true, JSON.stringify(tree));
  assert.equal(tree.projectId, projectId);
  return tree;
}

async function openScene(h, projectId, nodeId) {
  const opened = await command(h, 'cmd.project.document.open', { projectId, nodeId });
  assert.equal(opened.documentId, nodeId);
  assert.equal(h.host.editor.documentId, nodeId);
  assert.equal(h.host.editor.projectId, projectId);
}

async function createImportedBook(h) {
  const [{ createCommandRegistry }, { createCommandRunner }, { runCommandThroughBus }, { registerProjectCommands, COMMAND_IDS }] =
    await Promise.all(['registry.mjs', 'runCommand.mjs', 'commandBusGuard.mjs', 'projectCommands.mjs']
      .map(name => import('../../src/renderer/commands/' + name)));
  const input = { requestId: 'import-reviewed-split', target: 'new-project', editorMode: 'tiptap' };
  h.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] });
  const registry = createCommandRegistry();
  registerProjectCommands(registry, { electronAPI: { invokeUiCommandBridge: ({ commandId, payload }) => h.call(commandId, payload) } });
  const runner = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const run = payload => runCommandThroughBus(runner, COMMAND_IDS.PROJECT_IMPORT_DOCX_V1, payload, { route: 'command.bus' });
  const preview = await run(input);
  assert.ok(preview.value?.newProjectPreview?.ok, JSON.stringify(preview));
  const imported = await run({ ...input, accept: true, docxImportPreviewRef: preview.value.docxImportPreviewRef });
  assert.ok(imported.value?.projectCreated, JSON.stringify(imported));
  const { projectId } = imported.value;
  return { projectId, book: bookById(h, projectId) };
}

async function importReviewedBook(h) {
  const { projectId, book } = await createImportedBook(h);
  const { documentId } = await command(h, 'cmd.project.lifecycle.open', { projectId });
  const scene = sceneFor(book, documentId);
  const sceneId = path.relative(book, scene).split(path.sep).join('/');
  for (const [operation, action] of [['insert', 'accept'], ['delete', 'reject']]) {
    const { reviewSurface } = await h.query('query.reviewSurface', {});
    const pending = reviewSurface.pendingRevisions;
    const item = pending.revisions.find(row => row.operation === operation);
    assert.equal(item.state, 'pending');
    const decision = await command(h, 'cmd.project.review.decidePendingRevision', {
      projectId, sceneId, subjectId: pending.subjectId, expectedSceneSha256: pending.expectedSceneSha256,
      action, revisionId: item.id,
    });
    assert.equal(decision.receipt?.success, true, JSON.stringify(decision));
  }
  await openScene(h, projectId, documentId);
  return { projectId, documentId, book, scene };
}

test('Clean imported DOCX with decided revisions refuses Split before Save or Backup', async t => {
  const h = await openMain(t);
  const { projectId, documentId, book, scene } = await importReviewedBook(h);
  const manifestPath = path.join(book, manifestName);
  const original = fs.readFileSync(scene);
  const saved = parseObservablePayload(original.toString('utf8'));
  const ledger = readLedger(saved.doc);
  assert.deepEqual(ledger.revisions.map(item => [item.operation, item.state]), [['insert', 'accepted'], ['delete', 'rejected']]);
  const pre = await treeFor(h, projectId);
  const beforeTree = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  const marker = fs.readFileSync(commitPathFor(scene));
  const before = roster(book), beforeAckCount = h.acks.length;
  const intent = await splitIntent(h, pre, 3);
  const live = parseObservablePayload(h.host.editor.content);
  assert.equal(saved.hasMetaBlock, false);
  assert.equal(live.hasMetaBlock, true);
  assert.deepEqual(live.meta, saved.meta);
  assert.deepEqual(readLedger(live.doc), ledger);
  assert.equal(h.host.editor.generation, intent.expectedGeneration);
  const result = await h.call('cmd.project.tree.splitScene', intent);
  const after = roster(book), acks = h.acks.slice(beforeAckCount);
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter(name => before[name] !== after[name]);
  t.diagnostic(JSON.stringify({ code: result.value?.code, acks, changed, journal: fs.existsSync(journalPathFor(manifestPath)) }));
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.value?.code, 'E_TREE_TOPOLOGY_PENDING_UNSUPPORTED');
  assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);
  assert.deepEqual(await readVerifiedProjectTreeMutation({ manifestPath, projectId }), beforeTree);
  await openScene(h, projectId, documentId);
  const reopened = parseObservablePayload(h.host.editor.content);
  assert.deepEqual(projection(reopened.doc), projection(saved.doc));
  assert.deepEqual(noteProjection(reopened.doc), noteProjection(saved.doc));
  const { reviewSurface } = await h.query('query.reviewSurface', {});
  assert.equal(reviewSurface.commentAuthoring.threads.find(thread => thread.anchor.selectedText === 'повтор 🧭').anchor.paragraphIndex, 3);
  const notes = await h.query('query.projectNotes', { projectId, scope: 'manuscript' });
  assert.equal(notes.notes[0].manuscript.reference.offsetUtf16, 105);
  assert.deepEqual(roster(book), after, 'ordinary reopen also remains read-only in the project');
  assert.deepEqual({ acks, changed }, { acks: [], changed: [] });
  assert.deepEqual(fs.readFileSync(scene), original);
  assert.deepEqual(fs.readFileSync(commitPathFor(scene)), marker);
  assert.deepEqual(h.contentEvents, []);

  const originalIntent = await splitIntent(h, pre, 3);
  const selected = h.host.editor;
  await splitIntent(h, pre, 4);
  const moved = h.host.editor;
  h.host.editor = selected;
  const web = h.host.window.webContents, send = web.send;
  let snapshots = 0;
  web.send = function(channel, value) {
    if (channel === 'editor:snapshot-request' && ++snapshots === 2) h.host.editor = moved;
    return send.call(this, channel, value);
  };
  try {
    const stale = await h.call('cmd.project.tree.splitScene', originalIntent);
    assert.equal(stale.value?.code, 'E_TREE_TOPOLOGY_SELECTION_STALE');
  } finally {
    web.send = send;
  }
  assert.equal(snapshots, 2);
  assert.deepEqual(h.acks.slice(beforeAckCount), []);
  assert.deepEqual(roster(book), before);
});

test('Ordinary rich scene Split still commits and rebinds the authored footnote', async t => {
  const h = await openMain(t);
  const { projectId, documentId } = await command(h, 'cmd.project.lifecycle.create', { projectName: 'Synthetic rich scene split' });
  const book = bookById(h, projectId), manifestPath = path.join(book, manifestName);
  const left = 'Cafe\u0301 🧭.', lead = 'Тихая e\u0301 🐦', initialRight = lead + ' река.';
  const right = initialRight + ' Светло.';
  const doc = { type: 'doc', content: [
    { type: 'paragraph', attrs: { textAlign: 'center' }, content: [{ type: 'text', text: left, marks: [{ type: 'bold' }] }] },
    { type: 'paragraph', content: [{ type: 'text', text: initialRight }] },
  ] };
  const generation = h.host.editor.generation + 1;
  h.host.editor = { ...h.host.editor, content: composeObservablePayload({ doc, metaEnabled: h.host.editor.metaEnabled }),
    plainText: left + '\n' + initialRight, generation };
  const dirty = await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.equal(dirty.ok, true);
  await command(h, 'cmd.project.save');
  assert.ok(h.acks.some(ack => ack.kind === 'SAVED' && ack.savedGeneration === generation));
  const beforeNotes = await h.query('query.projectNotes', { projectId, scope: 'manuscript' });
  const authority = beforeNotes.manuscriptAuthoring;
  assert.equal(authority.available, true);
  const body = 'Сноска в правом абзаце 📎';
  const note = await command(h, 'cmd.project.notes.create', {
    projectId, subjectId: authority.subjectId, expectedSceneSha256: authority.expectedSceneSha256,
    expectedDocumentHash: beforeNotes.documentHash,
    manuscript: { kind: 'footnote', offsetUtf16: left.length + 1 + lead.length, bodyJson: JSON.stringify({
      type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: body }] }],
    }) },
  });
  await openScene(h, projectId, documentId);
  const editor = h.host.editor;
  const authored = parseObservablePayload(editor.content);
  authored.doc.content[1].content[0].text = right;
  h.host.editor = { ...editor, content: composeObservablePayload({
    doc: authored.doc, metaEnabled: editor.metaEnabled, meta: authored.meta, cards: authored.cards,
  }), plainText: left + '\n' + right, generation: generation + 1 };
  assert.equal((await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: generation + 1,
  })).ok, true);
  const beforeSplitAcks = h.acks.length;
  const oldTree = await treeFor(h, projectId);
  const original = Object.keys(readJSON(manifestPath).treeIdentity.nodes);
  const intent = await splitIntent(h, oldTree, 1);
  const result = await command(h, 'cmd.project.tree.splitScene', intent);
  assert.equal(result.changed, true);
  assert.ok(h.acks.slice(beforeSplitAcks).some(ack => ack.kind === 'SAVED' && ack.savedGeneration === generation + 1));
  assert.equal(result.treeRevision, oldTree.treeRevision + 1);
  assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);
  const { receipt } = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(receipt.kind, 'split');
  assert.equal(receipt.treeRevision, result.treeRevision);
  const nodes = readJSON(manifestPath).treeIdentity.nodes;
  const added = Object.keys(nodes).filter(id => !original.includes(id) && nodes[id].present && nodes[id].kind === 'scene');
  assert.equal(added.length, 1);
  const [rightId] = added, rightPath = sceneFor(book, rightId);
  const leftPath = sceneFor(book, documentId);
  const leftDoc = parseObservablePayload(fs.readFileSync(leftPath, 'utf8')).doc;
  assert.equal(leftDoc.content[0].attrs.textAlign, 'center');
  assert.deepEqual(leftDoc.content[0].content[0].marks, [{ type: 'bold' }]);
  assert.equal(leftDoc.content[0].content[0].text, left);
  assert.equal(h.contentEvents.length, 1);
  assert.equal(h.contentEvents[0].documentId, documentId);
  assert.ok(h.contentEvents[0].treeContentPublicationId);
  assert.ok(fs.existsSync(treeCommitPathFor(manifestPath)));
  assert.ok(await readVerifiedProjectTransaction({ manifestPath, scenePath: rightPath }));
  await openScene(h, projectId, rightId);
  assert.equal(parseObservablePayload(h.host.editor.content).text, right);
  const notes = await h.query('query.projectNotes', { projectId, scope: 'manuscript' });
  const current = notes.notes.find(item => item.id === note.note.id);
  assert.equal(current.body, body);
  assert.deepEqual(current.manuscript.reference, {
    sceneId: path.relative(book, rightPath).split(path.sep).join('/'),
    offsetUtf16: lead.length, sourceTextSha256: sha(right), affinity: 'after',
  });
});

test('first Library Open and ordinary Review Accept preserve private imported file modes',
  { skip: process.platform === 'win32' }, async t => {
    const sourceDigest = sha(fs.readFileSync(fixture));
    const h = await openMain(t);
    const { projectId, book } = await createImportedBook(h);
    const manifestPath = path.join(book, manifestName);
    const chapter = path.join(book, 'roman', 'Imported');
    const scenes = fs.readdirSync(chapter).filter(name => name.endsWith('.txt'));
    assert.equal(scenes.length, 1);
    const scene = path.join(chapter, scenes[0]);
    const sceneId = path.relative(book, scene).split(path.sep).join('/');
    const manifestBefore = fs.readFileSync(manifestPath);
    const sceneBefore = fs.readFileSync(scene);
    const originalManifest = fs.lstatSync(manifestPath);
    const originalScene = fs.lstatSync(scene);
    assert.equal(originalManifest.mode & 0o777, 0o600);
    assert.equal(originalScene.mode & 0o777, 0o600);
    assert.equal(fs.existsSync(commitPathFor(scene)), false);

    const opened = await command(h, 'cmd.project.lifecycle.open', { projectId });
    assert.deepEqual([opened.opened, opened.continuationSource, opened.projectId], [true, 'first-scene', projectId]);
    assert.equal(sceneFor(book, opened.documentId), scene);
    const openedManifest = fs.readFileSync(manifestPath);
    const manifestAfterOpen = fs.lstatSync(manifestPath);
    assert.equal(manifestAfterOpen.mode & 0o777, 0o600);
    assert.notEqual(manifestAfterOpen.ino, originalManifest.ino);
    assert.notDeepEqual(openedManifest, manifestBefore);
    const older = JSON.parse(manifestBefore);
    const newer = JSON.parse(openedManifest);
    assert.ok(Object.keys(newer.treeIdentity.nodes).length > Object.keys(older.treeIdentity.nodes).length);
    for (const [id, record] of Object.entries(older.treeIdentity.nodes)) {
      assert.deepEqual(newer.treeIdentity.nodes[id], record);
    }
    assert.deepEqual({ ...newer, treeIdentity: older.treeIdentity }, older);
    const backups = fs.readdirSync(path.join(book, 'backups'), { recursive: true });
    assert.ok(backups.some(name => /\d{13}_project\.craftsman\.json$/u.test(name)
      && fs.readFileSync(path.join(book, 'backups', name)).equals(manifestBefore)));
    assert.deepEqual(fs.readFileSync(scene), sceneBefore);
    assert.equal(fs.lstatSync(scene).ino, originalScene.ino);
    assert.equal(fs.lstatSync(scene).mode & 0o777, 0o600);

    const baseline = roster(book);
    const { reviewSurface } = await h.query('query.reviewSurface', {});
    const pending = reviewSurface.pendingRevisions;
    assert.equal(pending.available, true);
    assert.deepEqual([pending.projectId, pending.sceneId, pending.expectedSceneSha256], [projectId, sceneId, sha(sceneBefore)]);
    const insertion = pending.revisions.find(revision => revision.operation === 'insert');
    assert.equal(insertion.state, 'pending');
    const parsed = parseObservablePayload(sceneBefore.toString('utf8'));
    const expected = decide(parsed.doc, { action: 'accept', revisionId: insertion.id });
    assert.equal(expected.changed, true);
    const expectedBytes = Buffer.from(composeObservablePayload({ ...parsed, doc: expected.doc }));
    const result = await command(h, 'cmd.project.review.decidePendingRevision', {
      projectId, sceneId, subjectId: pending.subjectId, expectedSceneSha256: pending.expectedSceneSha256,
      action: 'accept', revisionId: insertion.id,
    });
    assert.deepEqual([result.changed, result.writerCalled, result.receipt.success, result.receipt.projectTransaction],
      [true, true, true, true]);
    const sceneAfter = fs.readFileSync(scene);
    const finalScene = fs.lstatSync(scene);
    assert.equal(finalScene.mode & 0o777, 0o600);
    assert.notEqual(finalScene.ino, originalScene.ino);
    assert.deepEqual(sceneAfter, expectedBytes);
    assert.deepEqual(Buffer.from(h.host.editor.content), sceneAfter);
    assert.equal(h.host.editor.projectId, projectId);
    assert.equal(h.host.editor.documentId, opened.documentId);
    assert.equal(fs.lstatSync(manifestPath).mode & 0o777, 0o600);
    const record = await readVerifiedProjectTransaction({ scenePath: scene, manifestPath });
    assert.deepEqual([record.transactionId, record.revision, record.sceneDigest, record.manifestDigest],
      [result.receipt.transactionId, 0, sha(sceneAfter), sha(fs.readFileSync(manifestPath))]);
    const reviewed = projection(parseObservablePayload(sceneAfter.toString('utf8')).doc);
    assert.deepEqual([reviewed.current, reviewed.original], [pending.current, pending.original]);
    assert.deepEqual(reviewed.revisions.map(revision => [revision.operation, revision.state]),
      [['insert', 'accepted'], ['delete', 'pending']]);
    const allowed = new Set([manifestName, sceneId, `${sceneId}.wp201-commit.json`]);
    const keep = state => Object.fromEntries(Object.entries(state).filter(([name]) => !allowed.has(name)));
    assert.deepEqual(keep(roster(book)), keep(baseline));
    assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);
    assert.equal(sha(fs.readFileSync(fixture)), sourceDigest);
    assert.deepEqual(h.acks, []);
  });
