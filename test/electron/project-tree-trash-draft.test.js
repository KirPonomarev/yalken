'use strict';
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildParagraphDocumentFromText, composeObservablePayload, parseObservablePayload } =
  require('../../src/core/document-content-envelope-v1.cjs');

const vm = require('node:vm');
const { commitPathFor, treeCommitPathFor } = require('../../src/core/project-transaction-v1.cjs');

const harnessPath = require.resolve('../support/atlas-reader-main.cjs');
const harness = fs.readFileSync(harnessPath, 'utf8');
const pendingLoad = 'h.url = url.href; return new Promise(() => {});';
assert.equal(harness.split(pendingLoad).length, 2);
const shim = new Module(harnessPath, module);
shim.filename = harnessPath;
shim.paths = Module._nodeModulePaths(path.dirname(harnessPath));
shim._compile(harness.replace(pendingLoad, 'h.url = url.href; return Promise.resolve();'), harnessPath);

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function roster(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file);
    assert.ok(stat.isDirectory() || stat.isFile(), relative);
    return [relative, stat.isDirectory() ? 'directory' : hash(fs.readFileSync(file))];
  }));
}

function paragraphs(raw) {
  const parsed = parseObservablePayload(raw);
  assert.ok(!parsed.issue && parsed.doc, JSON.stringify(parsed.issue));
  return parsed.doc.content.map(block => {
    assert.equal(block.type, 'paragraph');
    return (block.content || []).map(child => {
      assert.equal(child.type, 'text');
      return child.text;
    }).join('');
  });
}

async function openTrashCase(t) {
  let dialog;
  const requireOriginal = Module.prototype.require;
  Module.prototype.require = function (id, ...args) {
    const value = requireOriginal.call(this, id, ...args);
    if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
    return value;
  };
  let host;
  try {
    host = await shim.exports(t);
  } finally {
    Module.prototype.require = requireOriginal;
  }
  assert.ok(dialog);

  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (id, payload = {}) => host.invoke('ui:command-bridge', id, payload);
  const ok = async (id, payload) => {
    const result = await invoke(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  };
  const name = 'Synthetic trash no-loss';
  const { projectId, documentId: leftId } = await ok('cmd.project.lifecycle.create', { projectName: name });
  assert.equal(host.editor.documentId, leftId);
  const book = path.join(host.documents, 'craftsman', name);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const binding = id => {
    const record = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).treeIdentity.nodes[id];
    assert.ok(record?.present && record.bindingKey.startsWith('file:'), JSON.stringify(record));
    return path.join(book, record.bindingKey.slice('file:'.length));
  };
  const tree = async () => {
    const reply = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.projectId, projectId);
    return reply;
  };
  const edit = async (text, generation) => {
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(text) });
    host.editor = { ...host.editor, content, plainText: text, generation };
    const reply = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set',
      { state: true, generation });
    assert.equal(reply.ok, true, JSON.stringify(reply));
  };

  const initialTree = await tree();
  const chapter = initialTree.root.children.find(node => node.kind === 'roman-root')
    .children.find(node => node.kind === 'chapter-folder' && node.children.some(child => child.nodeId === leftId));
  assert.ok(chapter);
  const original = binding(leftId);
  const destination = path.join(book, 'trash', path.basename(original));
  const remove = nodeId => invoke('cmd.project.tree.deleteNode', { projectId, nodeId });
  return { host, dialog, projectId, leftId, chapter, book, original, destination, binding, tree, edit, invoke, ok, remove };
}

async function rebindAfterCreate(fixture, siblingId) {
  const current = await fixture.tree();
  const chapter = current.root.children.find(node => node.kind === 'roman-root')
    .children.find(node => node.nodeId === fixture.chapter.nodeId);
  assert.deepEqual(chapter.children.filter(node => node.kind === 'scene').map(node => node.nodeId),
    [fixture.leftId, siblingId]);
  const original = fixture.binding(fixture.leftId);
  assert.deepEqual(paragraphs(fs.readFileSync(original, 'utf8')), [retainedText]);
  return { ...fixture, chapter, original, destination: path.join(fixture.book, 'trash', path.basename(original)) };
}

async function trashRenderer(fixture) {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { registerProjectCommands, EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const registry = createCommandRegistry();
  registerProjectCommands(registry, {
    electronAPI: { invokeUiCommandBridge: ({ commandId, payload }) => fixture.invoke(commandId, payload) },
  });
  const run = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const observed = { refreshes: 0, collapsed: 0, messages: [] };
  const sandbox = {
    EXTRA_COMMAND_IDS,
    window: { confirm: () => true },
    currentProjectId: fixture.projectId,
    currentDocumentId: fixture.leftId,
    localDirty: false,
    treeMutationPending: false,
    getEffectiveDocumentId: node => node.nodeId,
    updateStatusText: message => observed.messages.push(message),
    async loadTree() { ++observed.refreshes; },
    collapseSelection() { ++observed.collapsed; },
    updateInspectorSnapshot() {},
    async dispatchUiCommand(id, payload) {
      observed.result = await runCommandThroughBus(run, id, { ...payload, editorMode: 'tiptap' }, { route: 'command.bus' });
      return observed.result;
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
  const start = source.indexOf('async function handleDeleteNode(');
  const end = source.indexOf('function collectSceneMoveDestinations(', start);
  assert.ok(start >= 0 && end > start);
  vm.runInNewContext(source.slice(start, end), sandbox);
  return { sandbox, observed };
}

const retainedText = 'Сохранённая сцена до перемещения в корзину.';
const newText = 'Свежий несохранённый черновик 📚 — Cafe\u0301.';
async function saveInitial(fixture) {
  await fixture.edit(retainedText, 1);
  assert.equal((await fixture.ok('cmd.project.save')).ok, true);
}
function assertDraft(fixture) {
  assert.equal(fixture.host.editor.documentId, fixture.leftId);
  assert.deepEqual(paragraphs(fixture.host.editor.content), [newText]);
}
function assertRetainedBytes(fixture) {
  assert.equal(fs.existsSync(fixture.destination), false);
  assert.deepEqual(paragraphs(fs.readFileSync(fixture.original, 'utf8')), [retainedText]);
}
function assertRefused(result) {
  assert.equal(result.ok, false, JSON.stringify(result));
}
function holdFileOperation(t, method, matches, performBeforeHold = false) {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const original = fs.promises[method];
  t.mock.method(fs.promises, method, async function (...args) {
    if (!matches(...args)) return original.call(this, ...args);
    const result = performBeforeHold ? await original.call(this, ...args) : undefined;
    entered.resolve();
    await release.promise;
    return performBeforeHold ? result : original.call(this, ...args);
  });
  return { entered: entered.promise, release: release.resolve };
}
async function waitUntilHeld(request, held) {
  return Promise.race([held.entered, request.then(result => {
    assert.fail('Trash returned before the intended hold: ' + JSON.stringify(result));
  })]);
}

test('Trash refuses a dirty active scene or its chapter without moving either saved scene', async t => {
  const initial = await openTrashCase(t);
  await saveInitial(initial);
  const sibling = await initial.ok('cmd.project.tree.createNode', {
    projectId: initial.projectId, parentNodeId: initial.chapter.nodeId, kind: 'scene', name: 'Соседняя сцена',
  });
  const fixture = await rebindAfterCreate(initial, sibling.nodeId);
  await fixture.edit(newText, 2);
  const before = roster(fixture.book);
  assertRefused(await fixture.remove(fixture.leftId));
  assertRefused(await fixture.remove(fixture.chapter.nodeId));
  assertDraft(fixture);
  assert.deepEqual(roster(fixture.book), before);
  const help = await fixture.remove(sibling.nodeId);
  assert.equal(help.ok, true, JSON.stringify(help));
  assertDraft(fixture);
  assert.equal(fs.existsSync(fixture.original), true);
  assert.equal((await fixture.ok('cmd.project.save')).ok, true);
  const retry = await fixture.remove(fixture.leftId);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.deepEqual(paragraphs(fs.readFileSync(fixture.original, 'utf8')), [newText]);
  assert.equal(fs.existsSync(fixture.destination), false);
});

test('Retained Delete guards a new draft that arrives during the saved marker read', async t => {
  const fixture = await openTrashCase(t);
  await saveInitial(fixture);
  const held = holdFileOperation(t, 'readFile', file => file === commitPathFor(fixture.original));
  const request = fixture.remove(fixture.leftId);
  await waitUntilHeld(request, held);
  try {
    await fixture.edit(newText, 2);
    assertDraft(fixture);
  } finally {
    held.release();
  }
  assertRefused(await request);
  assertDraft(fixture);
  assert.deepEqual(paragraphs(fs.readFileSync(fixture.original, 'utf8')), [retainedText]);
  assert.equal(fs.existsSync(fixture.destination), false);
});

test('A committed retained Delete keeps a late draft and Save As writes it only to the chosen path', async t => {
  const fixture = await openTrashCase(t);
  await saveInitial(fixture);
  const receiptPath = treeCommitPathFor(path.join(fixture.book,'project.craftsman.json'));
  const originalMarker = fs.readFileSync(commitPathFor(fixture.original));
  const held = holdFileOperation(t, 'unlink', target =>
    target.startsWith(receiptPath + '.p2-') && fs.existsSync(receiptPath), true);
  const publications = [];
  const send = fixture.host.window.webContents.send.bind(fixture.host.window.webContents);
  fixture.host.window.webContents.send = (channel, payload) => {
    if (channel === 'editor:set-text' || channel === 'set-dirty') publications.push({ channel, payload });
    send(channel, payload);
  };
  const renderer = await trashRenderer(fixture);
  const node = fixture.chapter.children.find(child => child.nodeId === fixture.leftId);
  const request = renderer.sandbox.handleDeleteNode(node);
  await waitUntilHeld(request, held);
  try {
    assertRetainedBytes(fixture);
    await fixture.edit(newText, 2);
    renderer.sandbox.localDirty = true;
    assertDraft(fixture);
  } finally {
    held.release();
  }
  await request;
  const result = renderer.observed.result;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.deleted, true);
  assert.equal(result.value.draftRetained, true);
  assert.equal(renderer.observed.refreshes, 1);
  assert.equal(renderer.observed.collapsed, 0);
  assert.match(renderer.observed.messages.at(-1), /Черновик.*Сохранить как/u);
  assert.equal(publications.some(({ channel, payload }) =>
    (channel === 'editor:set-text' && payload?.content === '')
    || (channel === 'set-dirty' && payload?.state === false)), false);
  assertRetainedBytes(fixture);
  assertDraft(fixture);
  const exact = Buffer.from(fixture.host.editor.content);
  const recovery = path.join(path.dirname(fixture.original), '99 Восстановлённый черновик.txt');
  let pickerOpened = false;
  fixture.dialog.showSaveDialog = async (_window, options) => {
    pickerOpened = true;
    assert.notEqual(options.defaultPath, fixture.original);
    return { canceled: true };
  };
  assertRefused(await fixture.invoke('cmd.project.save', {}));
  assert.equal(pickerOpened, true);
  assertRetainedBytes(fixture);
  assert.deepEqual(fs.readFileSync(commitPathFor(fixture.original)),originalMarker);
  assert.deepEqual(Buffer.from(fixture.host.editor.content), exact);
  fixture.dialog.showSaveDialog = async () => ({ canceled: false, filePath: recovery });
  const resultSave = await fixture.invoke('cmd.project.saveAs', {});
  assert.equal(resultSave.ok, true, JSON.stringify(resultSave));
  assert.deepEqual(fs.readFileSync(recovery), exact);
  assertRetainedBytes(fixture);
  fixture.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [recovery] });
  assert.equal((await fixture.invoke('cmd.project.open', {})).ok, true);
  assert.deepEqual(Buffer.from(fixture.host.editor.content), exact);
  assert.notEqual(fixture.host.editor.documentId, fixture.leftId);
});

test('Clean retained Delete clears its old selection without a later unscoped publication', async t => {
  const fixture = await openTrashCase(t);
  await saveInitial(fixture);
  const publications = [];
  const send = fixture.host.window.webContents.send.bind(fixture.host.window.webContents);
  fixture.host.window.webContents.send = (channel, payload) => {
    publications.push({ channel, payload });
    send(channel, payload);
  };
  const prior = await fixture.tree();
  const originalMarker = fs.readFileSync(commitPathFor(fixture.original));
  const result = await fixture.remove(fixture.leftId);
  assert.equal(result.ok, true, JSON.stringify(result));
  const current = await fixture.tree();
  assert.deepEqual([current.treeRevision,current.lastMutation.kind,current.lastMutation.canUndo],
    [prior.treeRevision + 1,'retained-scene-delete',true]);
  assert.equal(result.value.lastMutation.id,current.lastMutation.id);
  assertRetainedBytes(fixture);
  assert.deepEqual(fs.readFileSync(commitPathFor(fixture.original)),originalMarker);
  assert.equal(fixture.host.editor.documentId, '');
  assert.equal(fixture.host.editor.content, '');
  const clear = publications.findIndex(({ channel, payload }) => channel === 'editor:set-text' && payload?.treeTrashClear);
  assert.ok(clear >= 0);
  assert.equal(publications.slice(clear + 1).some(({ channel }) => channel === 'status-update'), false);
});


async function openSiblingDuringTrash(t, wholeChapter) {
  const initial = await openTrashCase(t);
  await saveInitial(initial);
  const sibling = await initial.ok('cmd.project.tree.createNode', {
    projectId: initial.projectId, parentNodeId: initial.chapter.nodeId, kind: 'scene', name: 'Вторая сцена',
  });
  const fixture = await rebindAfterCreate(initial, sibling.nodeId);
  const siblingPath = fixture.binding(sibling.nodeId);
  const dir = path.dirname(fixture.original);
  const source = wholeChapter ? dir : fixture.original;
  const target = path.join(fixture.book, 'trash', path.basename(source));
  const siblingBefore = fs.readFileSync(siblingPath);
  const manifestPath = path.join(fixture.book, 'project.craftsman.json');
  let resolutions = 0;
  const finalLookup = holdFileOperation(t, 'readFile', file => file === manifestPath
    && new Error().stack.includes('resolveProjectTreeNodeIdentity') && ++resolutions === 3);
  const beforeRename = holdFileOperation(t, 'rename', (from, to) => from === source && to === target);
  const renderer = await trashRenderer(fixture);
  const opened = fixture.invoke('cmd.project.document.open', { projectId: fixture.projectId, nodeId: sibling.nodeId });
  await waitUntilHeld(opened, finalLookup);
  const selected = wholeChapter ? fixture.chapter : fixture.chapter.children.find(node => node.nodeId === fixture.leftId);
  const removal = renderer.sandbox.handleDeleteNode(selected);
  await waitUntilHeld(removal, beforeRename);
  try {
    finalLookup.release();
    const openedResult = await opened;
    assert.equal(openedResult.ok, true, JSON.stringify(openedResult));
    assert.equal(fixture.host.editor.documentId, sibling.nodeId);
    assert.equal(fs.existsSync(siblingPath), true);
    renderer.sandbox.currentDocumentId = sibling.nodeId;
    renderer.sandbox.localDirty = true;
    await fixture.edit(newText, 2);
  } finally {
    finalLookup.release();
    beforeRename.release();
  }
  await removal;
  assert.equal(renderer.observed.result.ok, true);
  assert.equal(renderer.observed.refreshes, 1);
  assert.equal(renderer.observed.collapsed, 0);
  assert.equal(fixture.host.editor.documentId, sibling.nodeId);
  assert.deepEqual(paragraphs(fixture.host.editor.content), [newText]);
  return { fixture, renderer, dir, target, sibling, siblingPath, siblingBefore };
}

test('A new child opened before a chapter rename finishes keeps its draft and loses only the removed save path', async t => {
  const { fixture, renderer, dir, target, sibling, siblingPath, siblingBefore } = await openSiblingDuringTrash(t, true);
  assert.equal(renderer.observed.result.value.draftRetained, true);
  assert.equal(renderer.observed.result.value.retainedDocumentId, sibling.nodeId);
  assert.match(renderer.observed.messages.at(-1), /Сохранить как/u);
  assert.equal(fs.existsSync(siblingPath), false);
  assert.deepEqual(fs.readFileSync(path.join(target, path.basename(siblingPath))), siblingBefore);
  let pickerInvoked = false;
  fixture.dialog.showSaveDialog = async (_window, options) => {
    pickerInvoked = true;
    assert.notEqual(options.defaultPath, siblingPath);
    return { canceled: true };
  };
  assertRefused(await fixture.invoke('cmd.project.save'));
  assert.equal(pickerInvoked, true);
  assert.equal(fs.existsSync(dir), false);
});

test('A newer open and draft revoke a retained Delete before its WAL and keep the sibling Save path', async t => {
  const initial = await openTrashCase(t);
  await saveInitial(initial);
  const sibling = await initial.ok('cmd.project.tree.createNode', {
    projectId: initial.projectId, parentNodeId: initial.chapter.nodeId, kind: 'scene', name: 'Вторая сцена',
  });
  const fixture = await rebindAfterCreate(initial, sibling.nodeId);
  const siblingPath = fixture.binding(sibling.nodeId);
  const siblingBefore = fs.readFileSync(siblingPath);
  const prior = await fixture.tree();
  const held = holdFileOperation(t, 'readFile', file => file === fixture.original);
  const pending = fixture.remove(fixture.leftId);
  await waitUntilHeld(pending, held);
  try {
    assert.equal((await fixture.ok('cmd.project.document.open', {projectId:fixture.projectId,nodeId:sibling.nodeId})).documentId,sibling.nodeId);
    await fixture.edit(newText,2);
  } finally { held.release(); }
  assertRefused(await pending);
  assert.equal((await fixture.tree()).treeRevision,prior.treeRevision);
  assert.equal(fixture.host.editor.documentId,sibling.nodeId);
  assert.deepEqual(paragraphs(fixture.host.editor.content),[newText]);
  assert.deepEqual(fs.readFileSync(siblingPath),siblingBefore);
  assertRetainedBytes(fixture);
  assert.equal((await fixture.ok('cmd.project.save')).ok,true);
  assert.deepEqual(paragraphs(fs.readFileSync(siblingPath,'utf8')),[newText]);
  assertRetainedBytes(fixture);
});

test('The renderer accepts a clean Trash clear only for the current local authoring scope', () => {
  const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
  const start = source.indexOf('    if (payload?.treeTrashClear) {');
  const end = source.indexOf('    if (payload?.recordingPublicationRequestId) {', start);
  assert.ok(start >= 0 && end > start);
  const messages = [];
  const sandbox = {
    currentProjectId: 'book', currentDocumentId: 'first', localDirty: false,
    generation: 1,
    composeEditorSnapshot() { return { generation: sandbox.generation }; },
    updateStatusText: message => messages.push(message),
  };
  const deliver = vm.runInNewContext('(payload) => {\n' + source.slice(start, end) + '\nreturn true;\n}', sandbox);
  const payload = { treeTrashClear: { projectId: 'book', documentId: 'first', expectedGeneration: 1 } };
  assert.equal(deliver(payload), true);
  sandbox.generation = 2;
  assert.equal(deliver(payload), undefined);
  assert.match(messages.at(-1), /Сохранить как/u);
  sandbox.currentDocumentId = 'other-scene';
  sandbox.generation = 1;
  assert.equal(deliver(payload), undefined);
  sandbox.currentDocumentId = 'first';
  sandbox.currentProjectId = 'other-book';
  assert.equal(deliver(payload), undefined);
  assert.equal(messages.length, 1);
});
