'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { composeObservablePayload, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const openMain = require('../support/atlas-reader-main.cjs');
const { journalPathFor, readVerifiedProjectTransaction, readVerifiedProjectTreeMutation } =
  require('../../src/core/project-transaction-v1.cjs');

const input = '## Cafe\u0301 🧭\n\nМаршрут **שלום**.\n';
const requestId = 'markdown-existing-project-regression';
const previewCommand = 'cmd.project.markdown.previewLocalFile';
const acceptCommand = 'cmd.project.markdown.acceptLocalPreview';
const importCommand = 'cmd.project.importMarkdownV1';
const importChannel = 'm:cmd:project:import:markdownV1:v1';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isFile() ? sha256(fs.readFileSync(file)) : 'directory',
      stat.ino, stat.mtimeNs, stat.ctimeNs];
  });
}

async function openMarkdownHost(t) {
  const originalRequire = Module.prototype.require;
  let host;
  let dialog;
  try {
    Module.prototype.require = function (id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
      return value;
    };
    host = await openMain(t);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  assert.ok(dialog);

  const call = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  async function command(id, payload) {
    const result = await call(id, payload);
    assert.equal(result.ok, true, JSON.stringify({ id, result }));
    return result.value;
  }
  async function save(content, doc) {
    const generation = host.editor.generation + 1;
    const plainText = doc ? parseObservablePayload(content).text : content;
    host.editor = { ...host.editor, content, plainText, doc, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
      state: true, generation,
    });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await command('cmd.project.save', {});
  }

  return { host, dialog, call, command, save };
}

async function fixture(t) {
  const { host, dialog, call, command, save } = await openMarkdownHost(t);
  const library = path.join(host.documents, 'craftsman');
  await command('cmd.project.lifecycle.create', { projectName: 'Synthetic Markdown Neighbor' });
  await save('Соседний текст 🪶');
  const current = await command('cmd.project.lifecycle.create', { projectName: 'Synthetic Markdown Current' });
  await save('Открытая рукопись 🧭');
  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  const source = path.join(external, 'incoming.md');
  fs.writeFileSync(source, input, { flag: 'wx' });
  let picked = 0;
  dialog.showOpenDialog = async (_window, options) => {
    picked++;
    assert.deepEqual(options.properties, ['openFile']);
    assert.deepEqual(options.filters[0].extensions, ['md', 'markdown']);
    return { canceled: false, filePaths: [source] };
  };
  return { host, dialog, call, command, save, current, library, external, picks: () => picked };
}

async function expectNoLegacyWrite(t, h, effect, op) {
  const before = snapshot(h.host.root);
  const libraryBefore = fs.readdirSync(h.library).sort();
  const editorBefore = structuredClone(h.host.editor);
  const response = await effect();
  const libraryAfter = fs.readdirSync(h.library).sort();
  const error = response.error || response.value?.error;
  if (error?.reason !== 'markdown_existing_project_create_not_allowed') {
    t.diagnostic(JSON.stringify({ op, response, libraryBefore, libraryAfter }));
  }
  assert.deepEqual(libraryAfter, libraryBefore, 'legacy mutation changed the project library');
  assert.deepEqual(snapshot(h.host.root), before, 'legacy mutation wrote to the fixture');
  assert.deepEqual(h.host.editor, editorBefore);
  assert.ok(response.ok === false || response.ok === 0, JSON.stringify(response));
  assert.deepEqual(error, {
    code: 'MDV1_SECURITY_VIOLATION', op, reason: 'markdown_existing_project_create_not_allowed',
  });
}

test('oversize Markdown Preview shows a visible actionable refusal and allows a smaller-file retry', async t => {
  const { COMMAND_BUS_ROUTE } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const h = await fixture(t);
  const { host } = h;
  host.editor = { ...host.editor, content: 'Несохранённая строка 🧭',
    plainText: 'Несохранённая строка 🧭', generation: host.editor.generation + 1 };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: host.editor.generation,
  });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  const editorBefore = structuredClone(host.editor);
  const filesBefore = snapshot(host.root);

  const source = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  const between = (start, end) => {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from + start.length);
    assert.ok(from >= 0 && to > from, start);
    return source.slice(from, to);
  };
  // Literal normalized reply from the registered Preview of a 1,048,577-byte Markdown file.
  const oversize = {
    ok: false,
    reason: 'EXTERNAL_SOURCE_TOO_LARGE',
    value: { ok: 0, error: {
      code: 'MDV1_INTERNAL_ERROR', op: previewCommand, reason: 'EXTERNAL_SOURCE_TOO_LARGE',
    } },
    code: 'EXTERNAL_SOURCE_TOO_LARGE',
  };
  const statusElement = { textContent: 'Готово', style: { visibility: '' } };
  const status = () => [statusElement.textContent, statusElement.style.visibility];
  const requests = [];
  const confirmations = [];
  const effects = [];
  let preview = () => structuredClone(oversize);
  const renderer = vm.createContext({
    crypto: { randomUUID }, COMMAND_BUS_ROUTE,
    MARKDOWN_IMPORT_LOCAL_FILE_PREVIEW_COMMAND_ID: previewCommand,
    currentProjectId: h.current.projectId, currentDocumentId: host.editor.documentId,
    pendingMarkdownImportAttempt: null,
    statusElement, initialDocumentFailureStatus: null, heldCommandStatusMessage: false,
    window: {
      electronAPI: { invokeUiCommandBridge({ route, commandId, payload }) {
        requests.push({ route, commandId, payload: structuredClone(payload) });
        assert.equal(route, COMMAND_BUS_ROUTE);
        assert.equal(commandId, previewCommand);
        assert.match(payload?.requestId, /^markdown-import-/u);
        return preview(structuredClone(payload));
      } },
      confirm(message) { confirmations.push(message); return false; },
    },
    EXTRA_COMMAND_IDS: {
      PROJECT_LIFECYCLE_CREATE: 'cmd.project.lifecycle.create', PROJECT_LIFECYCLE_OPEN: 'cmd.project.lifecycle.open',
    },
    async dispatchUiCommand(id) { effects.push(id); return { ok: false }; },
    loadTree() { effects.push('loadTree'); },
  });
  vm.runInContext([
    between('async function invokePreloadUiCommandBridge(', 'async function invokeWorkspaceQueryBridge('),
    between('function resolveMarkdownLocalFileBridgeValue(', 'function getProjectArchiveImportBridgeValue('),
    between('async function handleMarkdownImportUiPath(', 'async function handleMarkdownExportUiPath('),
    between('function updateStatusText(', 'function holdInitialDocumentFailure('),
  ].join('\n'), renderer);
  assert.ok(renderer.currentProjectId && renderer.currentDocumentId);

  await renderer.handleMarkdownImportUiPath();
  const refused = status();
  renderer.updateStatusText('An ordinary command status');
  const held = status();
  assert.equal(confirmations.length, 0);
  assert.equal(h.picks(), 0);
  assert.deepEqual(effects, []);

  let preparing;
  preview = payload => {
    preparing = status();
    return h.call(previewCommand, payload);
  };
  await renderer.handleMarkdownImportUiPath();
  assert.equal(h.picks(), 1);
  assert.equal(confirmations.length, 1);
  assert.match(confirmations[0], /incoming\.md.*Scenes ready: 1\. Losses: 0\./u);
  assert.deepEqual(status(), ['Markdown import preview ready', '']);

  let cancelledPicks = 0;
  h.dialog.showOpenDialog = async () => {
    cancelledPicks++;
    return { canceled: true, filePaths: [] };
  };
  await renderer.handleMarkdownImportUiPath();
  assert.equal(cancelledPicks, 1);
  assert.equal(confirmations.length, 1);
  assert.deepEqual(status(), ['Import Markdown cancelled', '']);

  preview = () => ({ ...structuredClone(oversize), reason: 'EXTERNAL_SOURCE_DENIED' });
  await renderer.handleMarkdownImportUiPath();
  assert.deepEqual(status(), ['Import Markdown preview unavailable', '']);

  const late = Promise.withResolvers();
  preview = () => late.promise;
  const staleAttempt = renderer.handleMarkdownImportUiPath();
  assert.equal(requests.length, 5);
  renderer.currentDocumentId = 'another-scene';
  renderer.updateStatusText('New scene status', { visible: true });
  late.resolve(structuredClone(oversize));
  await staleAttempt;
  assert.deepEqual(status(), ['New scene status', 'visible']);
  assert.equal(renderer.pendingMarkdownImportAttempt, null);
  preview = () => ({ ok: false, reason: 'EXTERNAL_SOURCE_DENIED' });
  await renderer.handleMarkdownImportUiPath();
  assert.deepEqual(status(), ['New scene status', 'visible']);
  assert.equal(requests.length, 6);
  assert.equal(confirmations.length, 1);
  assert.deepEqual(effects, []);
  assert.deepEqual(host.editor, editorBefore);
  assert.deepEqual(snapshot(host.root), filesBefore);
  assert.deepEqual({ refused, held, preparing }, {
    refused: ['Markdown file exceeds 1 MiB. Choose a smaller file.', 'visible'],
    held: ['Markdown file exceeds 1 MiB. Choose a smaller file.', 'visible'],
    preparing: ['Preparing Markdown import preview', ''],
  });
});

test('Markdown exports the saved scene after it moves across chapters and reopens by stable identity', async t => {
  const h = await openMarkdownHost(t);
  const { host, dialog } = h;
  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  const source = path.join(external, 'incoming.md');
  fs.writeFileSync(source, input, { flag: 'wx' });
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
  const acks = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'set-dirty' && value?.ack) acks.push(value.ack);
    return send.call(this, channel, value);
  };

  const requestId = 'import-markdown-to-move';
  const preview = await h.command(previewCommand, { requestId });
  assert.equal(preview.previewResult.writeEffects, false);
  assert.equal(preview.lossReport.count, 0);
  const created = await h.command('cmd.project.lifecycle.create', {
    requestId, markdownImportPreviewRef: preview.previewId, action: 'create',
  });
  assert.equal(created.created, true);
  const { projectId } = created;
  const { documentId } = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(host.editor.documentId, documentId);
  assert.equal(host.editor.projectId, projectId);
  const book = path.join(host.documents, 'craftsman', 'Markdown-' + projectId);
  const manifestPath = path.join(book, 'project.craftsman.json');
  function binding(id, kind) {
    const node = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).treeIdentity.nodes[id];
    assert.equal(node.kind, kind);
    assert.equal(node.present, true);
    assert.ok(node.bindingKey.startsWith('file:'), node.bindingKey);
    return path.join(book, node.bindingKey.slice('file:'.length));
  }
  async function tree() {
    const projection = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
    assert.equal(projection.ok, true, JSON.stringify(projection));
    assert.equal(projection.projectId, projectId);
    return projection;
  }

  const beforePath = binding(documentId, 'scene');
  const initial = await tree();
  const roman = initial.root.children.find(node => node.kind === 'roman-root');
  const imported = roman.children.find(node => node.children?.some(scene => scene.nodeId === documentId));
  assert.ok(imported);
  assert.equal(path.dirname(beforePath), binding(imported.nodeId, 'chapter-folder'));
  const { nodeId: chapterId } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: roman.nodeId, kind: 'chapter-folder', name: 'Другой берег',
  });
  const { nodeId: siblingId } = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: imported.nodeId, kind: 'scene', name: 'Сцена на месте',
  });
  const siblingBefore = fs.readFileSync(binding(siblingId, 'scene'));
  assert.equal(host.editor.documentId, documentId);
  const { doc } = parseObservablePayload(fs.readFileSync(beforePath, 'utf8'));
  const added = 'Перенесённая сцена сохранена 🪶';
  const edited = { ...doc, content: [...doc.content, {
    type: 'paragraph', content: [{ type: 'text', text: added }],
  }] };
  const draft = composeObservablePayload({ doc: edited });
  await h.save(draft, edited);
  assert.deepEqual(acks.map(ack => [ack.kind, ack.savedGeneration]), [['SAVED', host.editor.generation]]);
  const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath: beforePath });
  const saved = fs.readFileSync(beforePath);
  assert.equal(receipt.sceneDigest, sha256(saved));
  assert.equal(saved.toString('utf8'), draft);

  const expectedTreeRevision = (await tree()).treeRevision;
  const moved = await h.command('cmd.project.tree.moveNode', {
    projectId, nodeId: documentId, targetParentNodeId: chapterId, targetIndex: 0, expectedTreeRevision,
  });
  assert.equal(moved.nodeId, documentId);
  assert.equal(moved.treeRevision, expectedTreeRevision + 1);
  const movedPath = binding(documentId, 'scene');
  assert.equal(path.dirname(movedPath), binding(chapterId, 'chapter-folder'));
  assert.notEqual(path.dirname(movedPath), path.dirname(beforePath));
  assert.equal(fs.existsSync(beforePath), false);
  assert.deepEqual(fs.readFileSync(movedPath), saved);
  assert.deepEqual(fs.readFileSync(binding(siblingId, 'scene')), siblingBefore);
  const terminal = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(terminal.treeRevision, moved.treeRevision);
  assert.equal(terminal.receipt.kind, 'move');

  const opened = await h.command('cmd.project.lifecycle.open', { projectId });
  t.diagnostic(JSON.stringify({ documentId: opened.documentId, source: opened.continuationSource }));
  assert.equal(opened.projectId, projectId);
  assert.equal(opened.documentId, documentId);
  assert.equal(host.editor.projectId, projectId);
  assert.equal(host.editor.documentId, documentId);
  assert.equal(host.editor.content, saved.toString('utf8'));
  const beforeExport = snapshot(book);
  const output = path.join(external, 'moved-selected.md');
  const exportCommand = 'cmd.project.markdown.exportLocalFile';
  const expectedDefault = movedPath.slice(0, -path.extname(movedPath).length) + '.md';
  const ackCount = acks.length;
  const defaultPaths = [];
  dialog.showSaveDialog = async (_window, options) => {
    defaultPaths.push(options.defaultPath);
    return { canceled: false, filePath: output };
  };
  const wire = await h.call(exportCommand, { requestId: 'export-moved-scene' });
  const exported = wire.value;
  t.diagnostic(JSON.stringify({ export: wire, picks: defaultPaths.length, partial: fs.existsSync(output) }));
  assert.deepEqual(snapshot(book), beforeExport);
  if (!wire.ok) {
    assert.deepEqual(defaultPaths, []);
    assert.equal(fs.existsSync(output), false);
  }
  assert.equal(wire.ok, true, JSON.stringify(wire));
  assert.equal(exported.exported, true);
  assert.equal(exported.canonicalSavedSceneSource, true);
  assert.equal(exported.lossReport.count, 0);
  const bytes = fs.readFileSync(output);
  assert.equal(exported.bytesWritten, bytes.length);
  assert.deepEqual(bytes, Buffer.from(input + '\n' + added + '\n', 'utf8'));
  assert.deepEqual(defaultPaths, [expectedDefault]);

  const staleOutput = path.join(external, 'stale-moved-scene.md');
  let held;
  dialog.showSaveDialog = async (_window, options) => {
    defaultPaths.push(options.defaultPath);
    // Stand in for a tree mutation that has started after the source capture.
    fs.writeFileSync(journalPathFor(manifestPath), '{}', { flag: 'wx' });
    held = snapshot(book);
    return { canceled: false, filePath: staleOutput };
  };
  const stale = await h.call(exportCommand, { requestId: 'export-with-new-tree-journal' });
  assert.equal(stale.ok, false, JSON.stringify(stale));
  assert.equal(stale.value?.error?.reason, 'markdown_context_stale');
  assert.deepEqual(defaultPaths, [expectedDefault, expectedDefault]);
  assert.equal(fs.existsSync(staleOutput), false);
  assert.deepEqual(snapshot(book), held);
  assert.deepEqual(fs.readFileSync(output), bytes);
  assert.equal(fs.readFileSync(source, 'utf8'), input);
  assert.equal(acks.length, ackCount);
  assert.equal(host.editor.documentId, documentId);
});

for (const [route, invoke] of [
  ['command bridge', (h, payload) => h.call(importCommand, payload)],
  ['direct channel', (h, payload) => h.host.handlers.get(importChannel)(h.host.event(), payload)],
]) {
  test('existing-book Markdown safe create refuses before writing through the ' + route, async t => {
    const h = await fixture(t);
    const before = snapshot(h.host.root);
    const preview = await h.command(importCommand, { text: input, sourceName: 'incoming.md', preview: true });
    assert.equal(preview.previewResult.writeEffects, false);
    assert.deepEqual(snapshot(h.host.root), before);
    const payload = { safeCreate: true, previewPayload: preview.previewResult };
    await expectNoLegacyWrite(t, h, () => invoke(h, payload), importChannel);
  });
}

test('valid local preview survives legacy Accept refusal and creates one writable new Markdown book', async t => {
  const h = await fixture(t);
  const before = snapshot(h.host.root);
  const libraryBefore = fs.readdirSync(h.library).sort();
  const currentBook = path.join(h.library, 'Synthetic Markdown Current');
  const neighborBook = path.join(h.library, 'Synthetic Markdown Neighbor');
  const protectedBefore = [snapshot(currentBook), snapshot(neighborBook), snapshot(h.external)];
  const preview = await h.command(previewCommand, { requestId });
  assert.equal(h.picks(), 1);
  assert.equal(preview.previewResult.writeEffects, false);
  assert.equal(preview.lossReport.count, 0);
  assert.deepEqual(snapshot(h.host.root), before);
  await expectNoLegacyWrite(t, h, () => h.call(acceptCommand, {
    requestId, previewId: preview.previewId,
  }), acceptCommand);

  const created = await h.command('cmd.project.lifecycle.create', {
    requestId, markdownImportPreviewRef: preview.previewId, action: 'create',
  });
  assert.equal(created.created, true);
  assert.equal(created.target, 'new-project');
  assert.notEqual(created.projectId, h.current.projectId);
  const folder = 'Markdown-' + created.projectId;
  const libraryExpected = [...libraryBefore, folder].sort();
  assert.deepEqual(fs.readdirSync(h.library).sort(), libraryExpected);
  const opened = await h.command('cmd.project.lifecycle.open', { projectId: created.projectId });
  assert.equal(opened.projectId, created.projectId);
  const book = path.join(h.library, folder);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const binding = manifest.treeIdentity.nodes[opened.documentId];
  assert.equal(binding.kind, 'scene');
  assert.match(binding.bindingKey, /^file:roman\/Imported\//u);
  const scene = path.join(book, binding.bindingKey.slice('file:'.length));
  const raw = fs.readFileSync(scene, 'utf8');
  const [plan] = preview.previewResult.safeCreatePlan.entries;
  assert.equal(raw, plan.content);
  assert.equal(h.host.editor.content, raw);
  const parsed = parseObservablePayload(raw);
  assert.equal(parsed.issue, null);
  assert.deepEqual(parsed.doc.content, [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Cafe\u0301 🧭' }] },
    { type: 'paragraph', content: [
      { type: 'text', text: 'Маршрут ' },
      { type: 'text', text: 'שלום', marks: [{ type: 'bold' }] },
      { type: 'text', text: '.' },
    ] },
  ]);
  const added = 'Сцена сохранена 🧭';
  const edited = { ...parsed.doc, content: [...parsed.doc.content,
    { type: 'paragraph', content: [{ type: 'text', text: added }] }] };
  const next = composeObservablePayload({ doc: edited });
  await h.save(next, edited);
  const savedBytes = fs.readFileSync(scene);
  assert.equal(savedBytes.toString('utf8'), next);
  const receipt = JSON.parse(fs.readFileSync(scene + '.wp201-commit.json', 'utf8'));
  assert.equal(receipt.sceneDigest, sha256(savedBytes));
  assert.equal(receipt.manifestDigest, sha256(fs.readFileSync(manifestPath)));
  const reopened = await h.command('cmd.project.lifecycle.open', { projectId: created.projectId });
  assert.equal(reopened.projectId, created.projectId);
  assert.equal(reopened.documentId, opened.documentId);
  assert.equal(h.host.editor.content, next);

  const output = path.join(h.host.root, 'roundtrip.md');
  h.dialog.showSaveDialog = async () => ({ canceled: false, filePath: output });
  const exported = await h.command('cmd.project.markdown.exportLocalFile', { requestId: 'export-new-markdown' });
  const exportedBytes = fs.readFileSync(output);
  assert.equal(exported.exported, true);
  assert.equal(exported.canonicalSavedSceneSource, true);
  assert.equal(exported.bytesWritten, exportedBytes.length);
  assert.equal(exported.lossReport.count, 0);
  assert.equal(exportedBytes.toString('utf8'), input + '\n' + added + '\n');
  assert.deepEqual(fs.readdirSync(h.library).sort(), libraryExpected);
  assert.deepEqual([snapshot(currentBook), snapshot(neighborBook), snapshot(h.external)], protectedBefore);
});
