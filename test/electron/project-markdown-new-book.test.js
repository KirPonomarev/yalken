'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { composeObservablePayload, parseObservablePayload } = require('../../src/core/document-content-envelope-v1.cjs');
const { bindLedger, readLedger } = require('../../src/core/word-pending-text-revisions-v1.cjs');
const openMain = require('../support/atlas-reader-main.cjs');
const { commitPathFor, commitProjectTransaction, journalPathFor, readVerifiedProjectTransaction, readVerifiedProjectTreeMutation,
  readPendingProjectTransactionBinding, recoverProjectTransaction, treeCommitPathFor, verifyArchivedLegacySceneCreate } =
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

async function openMarkdownHost(t, options) {
  const originalRequire = Module.prototype.require;
  let host;
  let dialog;
  try {
    Module.prototype.require = function (id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) dialog = value.dialog;
      return value;
    };
    host = await openMain(t, options);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  if (options?.completeStartup) await host.startup.ready;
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

test('Markdown discloses omitted pending Review before choosing an export file', async t => {
  const { host, dialog, call, command } = await openMarkdownHost(t);
  const { projectId, projectName, documentId } = await command('cmd.project.lifecycle.create', {
    projectName: 'Synthetic Markdown Pending Review',
  });
  const book = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = JSON.parse(manifestText);
  assert.equal(manifest.projectId, projectId);
  const binding = manifest.treeIdentity.nodes[documentId];
  assert.equal(binding.kind, 'scene');
  assert.equal(binding.present, true);
  assert.match(binding.bindingKey, /^file:roman\/Imported\//u);
  const scenePath = path.join(book, binding.bindingKey.slice('file:'.length));

  const insertion = ' — маяк 🪶';
  const paragraphs = [
    'Одинаковая фраза: повтор 🧭.',
    'До ВСТАВКА😀 после.',
    'До УДАЛЕНИЕ🧭 после.',
    'Одинаковая фраза: повтор 🧭.',
    'Перед сноской.',
    'Кавычки «точно», Café, Ελληνικά, 中文 и семья 👨‍👩‍👧‍👦.' + insertion,
  ];
  const pendingDoc = bindLedger({
    schemaVersion: 2,
    source: {
      type: 'doc',
      content: paragraphs.map((text, index) => ({
        type: 'paragraph',
        attrs: { textAlign: 'center' },
        content: [{
          type: 'text',
          text,
          ...(index < 4 ? { marks: [{ type: 'highlight', attrs: { color: '#ffff00' } }] } : {}),
        }],
      })),
    },
    revisions: [{
      id: 'revision-1', nativeId: '1', operation: 'insert', author: 'Reviewer',
      date: '', dateUtc: '', paragraphIndex: 5, from: 56, to: 66, state: 'pending', groupId: null,
    }],
    undo: [], redo: [], roundUndo: [], roundRedo: [], returnReceipts: [],
  });
  const sceneContent = composeObservablePayload({ doc: pendingDoc });
  const parsed = parseObservablePayload(sceneContent);
  assert.equal(parsed.issue, null);
  assert.equal(parsed.text, paragraphs.join('\n'));
  assert.equal(paragraphs[5].slice(56, 66), insertion);
  assert.deepEqual(readLedger(parsed.doc).revisions.map(({ operation, state, paragraphIndex, from, to }) =>
    [operation, state, paragraphIndex, from, to]), [['insert', 'pending', 5, 56, 66]]);

  // Seed the test-owned saved scene; ordinary Save is not a Review authoring command.
  assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);
  const committed = await commitProjectTransaction({
    scenePath,
    sceneContent,
    expectedSceneContent: fs.readFileSync(scenePath, 'utf8'),
    manifestPath,
    manifestContent: manifestText,
    expectedManifestContent: manifestText,
    revision: 1,
    publishManifest: () => assert.fail('fixture transaction must not publish the unchanged manifest'),
  });
  const opened = await command('cmd.project.lifecycle.open', { projectId });
  assert.equal(opened.opened, true);
  assert.equal(opened.projectId, projectId);
  assert.equal(opened.documentId, documentId);
  assert.equal(host.editor.projectId, projectId);
  assert.equal(host.editor.documentId, documentId);
  assert.equal(host.editor.content, sceneContent);
  const receipt = await readVerifiedProjectTransaction({ manifestPath, scenePath });
  assert.equal(receipt.transactionId, committed.transactionId);
  assert.equal(receipt.sceneDigest, sha256(fs.readFileSync(scenePath)));
  assert.equal(fs.readFileSync(manifestPath, 'utf8'), manifestText);
  assert.equal(fs.existsSync(journalPathFor(manifestPath)), false);

  const external = path.join(host.root, 'external');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'neighbor.md'), 'Keep these bytes.\n', { flag: 'wx' });
  const output = path.join(external, 'pending-review.md');
  const expected = Buffer.from(paragraphs.join('\n\n') + '\n', 'utf8');
  const bookBefore = snapshot(book);
  const externalBefore = snapshot(external);
  const editorBefore = JSON.stringify(host.editor);
  const publications = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'editor:set-text' || (channel === 'set-dirty' && value?.ack)) publications.push(channel);
    return send.call(this, channel, value);
  };

  const dialogs = [];
  const picks = [];
  let response = 1;
  dialog.showMessageBox = async (window, options) => {
    dialogs.push({ sameWindow: window === host.window, pickerCount: picks.length, options });
    return { response };
  };
  dialog.showSaveDialog = async (_window, options) => {
    picks.push(options.defaultPath);
    return { canceled: false, filePath: output };
  };

  const exportCommand = 'cmd.project.markdown.exportLocalFile';
  const canceledWire = await call(exportCommand, { requestId: 'pending-review-cancel' });
  t.diagnostic(JSON.stringify({ canceledWire, dialogs, picks, publications, outputExists: fs.existsSync(output) }));
  assert.equal(canceledWire.ok, true, JSON.stringify(canceledWire));
  const canceled = canceledWire.value;
  assert.deepEqual(
    [canceled.canceled, canceled.exported, canceled.bytesWritten, canceled.snapshotCreated, canceled.canonicalSavedSceneSource],
    [true, false, 0, false, true],
  );
  assert.equal(dialogs.length, 1);
  assert.deepEqual(picks, []);
  assert.equal(fs.existsSync(output), false);
  assert.deepEqual(snapshot(book), bookBefore);
  assert.deepEqual(snapshot(external), externalBefore);
  assert.equal(JSON.stringify(host.editor), editorBefore);
  assert.deepEqual(publications, []);

  const reviewCode = 'MDV1_DOCUMENT_PENDING_REVIEW_OMITTED';
  const message = 'Markdown is based on the current version. Pending review information is omitted.';
  const { count, items } = canceled.lossReport;
  assert.equal(count, 11);
  assert.deepEqual(items.map(item => item.code), [
    ...Array(6).fill('MDV1_DOCUMENT_BLOCK_ATTRIBUTES_DOWNGRADED'),
    reviewCode,
    ...Array(4).fill('MDV1_DOCUMENT_UNSUPPORTED_MARK_DOWNGRADED'),
  ]);
  assert.deepEqual(items[6], {
    kind: 'DOCUMENT_IR_DOWNGRADE', reasonCode: reviewCode, code: reviewCode, severity: 'WARN',
    action: 'DROP', path: 'document.attrs.wordPendingRevisions', note: message, message,
    evidence: 'wordPendingRevisions',
  });
  const { sameWindow, pickerCount, options } = dialogs[0];
  assert.equal(sameWindow, true);
  assert.equal(pickerCount, 0);
  assert.equal(options.type, 'warning');
  assert.equal(options.title, 'Markdown export warnings');
  assert.equal(options.message, 'Markdown export has 11 conversion warnings.');
  assert.deepEqual(options.buttons, ['Export anyway', 'Cancel']);
  assert.equal(options.defaultId, 1);
  assert.equal(options.cancelId, 1);
  assert.deepEqual(options.detail.split('\n'), [
    ...items.slice(0, 5).map(item => item.code + ': ' + item.message),
    reviewCode + ': ' + message,
  ]);

  response = 0;
  const continuedWire = await call(exportCommand, { requestId: 'pending-review-continue' });
  const bytes = fs.existsSync(output) ? fs.readFileSync(output) : null;
  t.diagnostic(JSON.stringify({
    continuedWire, dialogs, picks, publications, outputSha256: bytes && sha256(bytes),
  }));
  assert.equal(continuedWire.ok, true, JSON.stringify(continuedWire));
  const continued = continuedWire.value;
  assert.deepEqual(
    [continued.canceled, continued.exported, continued.bytesWritten, continued.snapshotCreated, continued.canonicalSavedSceneSource],
    [false, true, 332, false, true],
  );
  assert.deepEqual(continued.lossReport, canceled.lossReport);
  assert.deepEqual(dialogs, [dialogs[0], dialogs[0]]);
  assert.deepEqual(picks, [scenePath.slice(0, -path.extname(scenePath).length) + '.md']);
  assert.deepEqual(bytes, expected);
  assert.equal(sha256(bytes), 'be008f66edd6ed2c62369e064cce31d20ffaf4a175afbc2e31d34e4fcf972ded');
  assert.equal(bytes.toString('utf8').split(insertion).length, 2);
  assert.deepEqual(snapshot(book), bookBefore);
  assert.deepEqual(snapshot(external).filter(([relative]) => relative !== path.basename(output)), externalBefore);
  assert.equal(JSON.stringify(host.editor), editorBefore);
  assert.deepEqual(publications, []);
});

test('ordinary New Scene keeps the legacy initial scene first and reopens its saved owner', async t => {
  const h = await openMarkdownHost(t);
  const { host } = h;
  const projectName = 'Legacy ordered create';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const root = path.join(host.documents, 'craftsman', projectName);
  const manifestPath = path.join(root, 'project.craftsman.json');
  const legacy = path.join(root, 'roman/Imported/01 Начало.txt');
  const tree = () => host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const chapterOf = projection => projection.root.children.find(node => node.kind === 'roman-root')
    .children.find(chapter => chapter.children?.some(scene => scene.nodeId === documentId));
  const before = await tree();
  const chapter = chapterOf(before);
  assert.ok(chapter && fs.existsSync(legacy));
  const notesPath = path.join(root, 'notes.craftsman.json');
  const commentsPath = path.join(root, '.yalken/word-review/non-text-return-state.v1.json');
  const entity = await h.command('atlas.entity.create', { projectId, editorMode: 'tiptap', entityId: 'legacy-create-owner',
    name: 'Лена', entityKind: 'character' });
  assert.equal(entity.receipt.status, 'APPLIED');
  const text = 'Сохранённое начало 🧭';
  await h.save(text);
  const { note } = await h.command('cmd.project.notes.create', { projectId, title: 'Keep', body: 'Owned note' });
  await h.command('cmd.project.notes.attachToScene', { projectId, noteId: note.id, nodeId: documentId });
  const { reviewSurface } = await host.invoke('ui:workspace-query-bridge', 'query.reviewSurface', {});
  const { available, sceneId, subjectId, expectedStateSha256, expectedSceneSha256 } = reviewSurface.commentAuthoring;
  assert.equal(available, true);
  const comment = await h.command('cmd.project.review.editComment', {
    projectId, sceneId, subjectId, expectedStateSha256, expectedSceneSha256,
    action: 'create', requestId: 'legacy-create-comment',
    anchor: { paragraphIndex: 0, startUtf16: 0, selectedText: 'Сохранённое' },
    richBodyJson: JSON.stringify({ schemaVersion: 'yalken.word.comment-body.v1', document: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Сохранить привязку.' }] },
    ] } }),
  });
  assert.deepEqual([comment.ok, comment.replay, comment.revision], [true, false, 1]);
  const commentsBefore = JSON.parse(fs.readFileSync(commentsPath));
  const atlasBefore = JSON.parse(fs.readFileSync(manifestPath)).atlas;
  const savedBefore = fs.readFileSync(legacy);
  assert.equal((await readVerifiedProjectTransaction({ manifestPath, scenePath: legacy })).sceneDigest, sha256(savedBefore));
  const opened = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(opened.documentId, documentId);
  assert.deepEqual(fs.readFileSync(legacy), savedBefore, 'Open and Save do not rename the legacy path');
  const generation = host.editor.generation + 1;
  const draft = text + '\nПродолжение';
  host.editor = { ...host.editor, content: draft, plainText: draft, generation };
  assert.equal((await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
  const acknowledgements = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'set-dirty' && value?.ack?.kind === 'SAVED') acknowledgements.push(value.ack.savedGeneration);
    return send.call(this, channel, value);
  };
  const created = await h.command('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Следующая сцена',
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(created.nodeId && created.nodeId !== documentId);
  assert.deepEqual(acknowledgements, [generation], 'ordinary dirty Save finishes before Create');
  assert.equal(host.editor.documentId, documentId);
  const after = await tree();
  assert.deepEqual(chapterOf(after).children.map(node => node.nodeId), [documentId, created.nodeId]);
  assert.equal(chapterOf(after).children[0].label, chapter.children[0].label);
  assert.equal(after.treeRevision, before.treeRevision + 1);
  assert.equal(fs.existsSync(legacy), false);
  const manifest = JSON.parse(fs.readFileSync(manifestPath));
  const scenePath = id => path.join(root, manifest.treeIdentity.nodes[id].bindingKey.slice(5));
  assert.equal(fs.readFileSync(scenePath(documentId), 'utf8'), draft);
  assert.equal(fs.readFileSync(scenePath(created.nodeId), 'utf8'), '');
  const movedScene = manifest.treeIdentity.nodes[documentId].bindingKey.slice(5);
  const linkedNote = JSON.parse(fs.readFileSync(notesPath)).notes.find(row => row.id === note.id);
  assert.deepEqual([linkedNote.body, linkedNote.attachment.sceneId], [note.body, movedScene]);
  const comments = JSON.parse(fs.readFileSync(commentsPath));
  assert.deepEqual(comments.events, commentsBefore.events);
  const thread = comments.threads.find(row => row.threadId === comment.threadId);
  assert.deepEqual([thread.sceneId, thread.anchor.sceneId, thread.anchor.selectedText], [movedScene, movedScene, 'Сохранённое']);
  assert.deepEqual(manifest.atlas, atlasBefore);
  const receipt = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(receipt.receipt.transactionId, created.transactionId);
  assert.deepEqual([receipt.lastMutation.kind, receipt.lastMutation.canUndo], ['legacy-create-and-order-scene', false]);
  const beforeUndo = snapshot(root);
  const undo = await h.call('cmd.project.tree.undoLastMutation', {
    projectId, expectedTreeRevision: receipt.treeRevision, mutationId: created.transactionId,
  });
  assert.equal(undo.value?.code ?? undo.error?.code, 'E_TREE_UNDO_UNAVAILABLE');
  assert.deepEqual(snapshot(root), beforeUndo);
  const currentSave = await readVerifiedProjectTransaction({ manifestPath, scenePath: scenePath(documentId) });
  assert.equal(currentSave.sceneDigest, sha256(Buffer.from(draft)));
  const again = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(again.documentId, documentId);
  assert.equal(host.editor.content, draft);
  const third = await h.command('cmd.project.tree.createNode', { projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Третья' });
  assert.deepEqual(chapterOf(await tree()).children.map(node => node.nodeId), [documentId, created.nodeId, third.nodeId]);
  // The ordinary numbered route leaves the structural receipt unchanged.
  assert.equal((await readVerifiedProjectTreeMutation({ manifestPath, projectId })).receipt.transactionId, created.transactionId);
  const reordered = await h.command('cmd.project.tree.moveNode', { projectId, nodeId: third.nodeId,
    targetParentNodeId: chapter.nodeId, targetIndex: 0, expectedTreeRevision: (await tree()).treeRevision });
  assert.equal(reordered.ok, true, JSON.stringify(reordered));
  assert.deepEqual(chapterOf(await tree()).children.map(node => node.nodeId), [third.nodeId, documentId, created.nodeId]);
  const afterReorder = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(afterReorder.lastMutation.canUndo, true);
});

async function orderedCreateTransaction(t) {
  const { planLegacySceneCreate } = await import('../../src/core/project-tree-cohort-v1.mjs');
  const { createDeterministicTreeNodeId } = await import('../../src/core/projectTreeIdentity.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-order-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifestPath = path.join(root, 'project.craftsman.json');
  const chapter = 'roman/Imported';
  const original = chapter + '/01 Начало.txt';
  const projectId = 'legacy-create-test-project';
  const parentNodeId = createDeterministicTreeNodeId(projectId, 'file:' + chapter);
  const sceneId = createDeterministicTreeNodeId(projectId, 'file:' + original);
  const manifest = { projectId, treeIdentity: { nodes: {
    [parentNodeId]: { bindingKey: 'file:' + chapter, kind: 'chapter-folder', present: true },
    [sceneId]: { bindingKey: 'file:' + original, kind: 'scene', present: true },
  } } };
  const beforeManifestText = JSON.stringify(manifest);
  const content = Buffer.from('Прежняя сцена 🧭');
  fs.mkdirSync(path.join(root, chapter), { recursive: true });
  fs.writeFileSync(manifestPath, beforeManifestText);
  fs.writeFileSync(path.join(root, original), content);
  const inventory = [
    { relativePath: 'roman', role: 'directory', contentBase64: null },
    { relativePath: chapter, role: 'directory', contentBase64: null },
    { relativePath: original, role: 'scene', contentBase64: content.toString('base64') },
  ];
  const plan = planLegacySceneCreate({ projectId, parentNodeId, name: 'Новая', operationId: 'legacy-create-test',
    manifestPath, beforeManifestText, expectedTreeRevision: 0, inventory, notesText: null, commentsText: null });
  const next = JSON.parse(plan.manifestText);
  const bound = id => path.join(root, next.treeIdentity.nodes[id].bindingKey.slice(5));
  const created = bound(plan.createdNodeIds[0]);
  const journal = journalPathFor(manifestPath);
  const receiptPath = treeCommitPathFor(manifestPath);
  const request = { manifestPath, revision: 1, treeCohort: plan,
    revalidate() {},
    publishManifest({ manifestPath: target, expectedText, nextText }) {
      assert.equal(target, manifestPath);
      assert.equal(fs.readFileSync(target, 'utf8'), expectedText);
      fs.writeFileSync(target, nextText);
    },
  };
  return { request, plan, projectId, manifestPath, beforeManifestText, content, created,
    original: path.join(root, original), moved: bound(sceneId), journal, receiptPath };
}

test('ordered New Scene leaves a registered chapter file and its saved marker untouched', async t => {
  const h = await openMarkdownHost(t, { completeStartup: true });
  const projectName = 'Legacy ordered create with chapter file';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(h.host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const nodes = () => JSON.parse(fs.readFileSync(manifestPath, 'utf8')).treeIdentity.nodes;
  const relative = id => nodes()[id].bindingKey.slice(5);
  const tree = () => h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const chapterOf = reply => reply.root.children.find(node => node.kind === 'roman-root').children
    .find(chapter => chapter.children?.some(scene => scene.nodeId === documentId));
  const original = 'Сохранённое начало 🧭';
  const noteText = 'Самостоятельный файл главы 🪶';
  await h.save(original);
  const before = await tree();
  const { nodeId: parentNodeId } = chapterOf(before);
  const create = (kind, name) => h.command('cmd.project.tree.createNode', { projectId, parentNodeId, kind, name });
  const { nodeId: chapterFileId } = await create('chapter-file', 'Материалы главы');
  const chapterFile = nodes()[chapterFileId];
  assert.deepEqual([chapterFile.kind, chapterFile.present], ['chapter-file', true]);
  assert.match(chapterFile.bindingKey, /^file:roman\/Imported\/\d+_Материалы главы\.txt$/u);
  const chapterPath = path.join(book, relative(chapterFileId));
  const markerPath = commitPathFor(chapterPath);
  const { nodeId: blankChapterId } = await create('chapter-file', 'Пустой файл главы');
  const blankChapterPath = path.join(book, relative(blankChapterId));
  assert.equal(nodes()[blankChapterId].kind, 'chapter-file');
  assert.equal(fs.existsSync(commitPathFor(blankChapterPath)), false);
  const open = async nodeId => {
    const result = await h.command('cmd.project.document.open', { projectId, nodeId });
    assert.equal(result.documentId, nodeId);
    assert.equal(h.host.editor.documentId, nodeId);
  };
  await open(chapterFileId);
  await h.save(noteText);
  const originalChapterMarker = await readVerifiedProjectTransaction({ scenePath: chapterPath, manifestPath });
  assert.equal(originalChapterMarker.sceneDigest, sha256(Buffer.from(noteText)));
  const chapterBytes = fs.readFileSync(chapterPath);
  const chapterMarker = fs.readFileSync(markerPath);
  const heldRoles = () => snapshot(book).filter(row => [chapterPath, markerPath, blankChapterPath].includes(path.join(book, row[0])));
  await open(documentId);

  const refused = async (name, code) => {
    const files = snapshot(book);
    const reply = await h.call('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
    assert.equal(reply.value?.code ?? reply.error?.code, code, JSON.stringify(reply));
    assert.deepEqual(snapshot(book), files);
    assert.equal(h.host.editor.documentId, documentId);
  };
  const foreignPath = path.join(path.dirname(chapterPath), '93_Чужой.txt');
  fs.writeFileSync(foreignPath, 'Чужой текст', { flag: 'wx' });
  try { await refused('Сцена', 'E_TREE_LEGACY_CREATE_SOURCE'); }
  finally { fs.unlinkSync(foreignPath); }
  fs.symlinkSync(chapterPath, foreignPath);
  try { await refused('Сцена', 'E_TREE_COHORT_PATH_UNSAFE'); }
  finally { fs.unlinkSync(foreignPath); }
  const displaced = path.join(h.host.root, 'chapter-file-held');
  fs.renameSync(blankChapterPath, displaced);
  fs.mkdirSync(blankChapterPath);
  try { await refused('Сцена', 'E_TREE_LEGACY_CREATE_SOURCE'); }
  finally {
    fs.rmdirSync(blankChapterPath);
    fs.renameSync(displaced, blankChapterPath);
  }

  const unchanged = heldRoles();
  const chapterFileIds = [chapterFileId, blankChapterId];
  const chapterFileRows = children => children.filter(node => chapterFileIds.includes(node.nodeId));
  const priorFileRows = chapterFileRows(chapterOf(await tree()).children);
  assert.equal(priorFileRows.length, chapterFileIds.length);
  assert.ok(priorFileRows.every(node => node.kind === 'chapter-file'));
  let created;
  try {
    created = await create('scene', 'Следующая сцена');
  } catch (error) {
    assert.deepEqual(heldRoles(), unchanged);
    throw error;
  }
  const output = await tree();
  const children = chapterOf(output).children;
  const registry = nodes();
  assert.deepEqual(children.filter(node => registry[node.nodeId].kind === 'scene').map(node => node.nodeId),
    [documentId, created.nodeId]);
  assert.deepEqual(chapterFileRows(children), priorFileRows);
  assert.equal(output.treeRevision, before.treeRevision + 1);
  assert.equal(relative(documentId), 'roman/Imported/01_01 Начало.txt');
  assert.equal(relative(created.nodeId), 'roman/Imported/02_Следующая сцена.txt');
  const receipt = await readVerifiedProjectTreeMutation({ manifestPath, projectId });
  assert.equal(receipt.receipt.transactionId, created.transactionId);
  assert.deepEqual(receipt.retainedPacket.plan.pathBindings.map(binding => binding.nodeId), [documentId]);
  for (const relativePath of [relative(chapterFileId), path.relative(book, markerPath)]) {
    const entry = receipt.retainedPacket.entries.find(candidate => candidate.relativePath === relativePath);
    assert.ok(entry?.beforeBase64);
    assert.equal(entry.afterBase64, entry.beforeBase64);
  }
  assert.deepEqual(nodes()[chapterFileId], chapterFile);
  assert.deepEqual(heldRoles(), unchanged);
  assert.deepEqual(fs.readFileSync(chapterPath), chapterBytes);
  assert.deepEqual(fs.readFileSync(markerPath), chapterMarker);
  await open(chapterFileId);
  assert.equal(h.host.editor.kind, 'chapter-file');
  assert.equal(h.host.editor.content, noteText);
  await open(created.nodeId);
  await h.save('Текст второй сцены');
  const saved = await readVerifiedProjectTransaction({ scenePath: path.join(book, relative(created.nodeId)), manifestPath });
  assert.equal(saved.sceneDigest, sha256(Buffer.from('Текст второй сцены')));
  const reopened = await h.command('cmd.project.lifecycle.open', { projectId });
  assert.equal(reopened.documentId, created.nodeId);
  assert.equal(h.host.editor.content, 'Текст второй сцены');
  assert.deepEqual(nodes()[chapterFileId], chapterFile);
  assert.equal(nodes()[blankChapterId].kind, 'chapter-file');
  assert.deepEqual(heldRoles(), unchanged);
  assert.equal(fs.existsSync(commitPathFor(blankChapterPath)), false);
  const archived = await verifyArchivedLegacySceneCreate({ manifestPath, projectId, fsAdapter: fs.promises });
  assert.equal(archived.receipt, path.relative(book, treeCommitPathFor(manifestPath)));
  assert.ok(!archived.treeMarkers.includes(path.relative(book, markerPath)));
});

test('ordered New Scene refuses a destination owned by a registered chapter file', async t => {
  const h = await openMarkdownHost(t);
  const projectName = 'Legacy chapter file collision';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const book = path.join(h.host.documents, 'craftsman', projectName);
  const manifestPath = path.join(book, 'project.craftsman.json');
  const tree = await h.host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const { nodeId: parentNodeId } = tree.root.children.find(node => node.kind === 'roman-root').children
    .find(chapter => chapter.children?.some(scene => scene.nodeId === documentId));
  const name = 'Занято файлом главы';
  const { nodeId } = await h.command('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'chapter-file', name });
  const binding = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).treeIdentity.nodes[nodeId];
  assert.deepEqual([binding.kind, binding.bindingKey], ['chapter-file', `file:roman/Imported/02_${name}.txt`]);
  const before = snapshot(book);
  const refused = await h.call('cmd.project.tree.createNode', { projectId, parentNodeId, kind: 'scene', name });
  assert.equal(refused.value?.code ?? refused.error?.code, 'E_TREE_COHORT_COLLISION', JSON.stringify(refused));
  assert.deepEqual(snapshot(book), before);
  assert.equal(h.host.editor.documentId, documentId);
  assert.equal(fs.existsSync(treeCommitPathFor(manifestPath)), false);
});

test('ordered New Scene recovery rolls back before the receipt and rolls forward after it', async t => {
  for (const committed of [false, true]) {
    await t.test(committed ? 'receipt durable, journal remains' : 'files published, no receipt', async t => {
      const f = await orderedCreateTransaction(t);
      const interruption = new Error('test cut');
      let witnessedTransaction;
      const request = { ...f.request, afterTreeFilesPublish({ transactionId }) {
        witnessedTransaction = transactionId;
        if (!committed) throw interruption;
      } };
      if (committed) request.fsAdapter = { ...fs.promises, async unlink(target) {
        if (target === f.journal) throw interruption;
        return fs.promises.unlink(target);
      } };
      await assert.rejects(commitProjectTransaction(request));
      assert.ok(witnessedTransaction);
      assert.equal(fs.existsSync(f.journal), true);
      assert.equal(fs.existsSync(f.receiptPath), committed);
      assert.deepEqual(fs.readFileSync(f.moved), f.content);
      assert.equal(fs.readFileSync(f.created).length, 0);
      const recovered = await recoverProjectTransaction(f.request);
      assert.equal(recovered.transactionId, witnessedTransaction);
      assert.equal(recovered.outcome, committed ? 'COMMITTED_ROLLED_FORWARD' : 'UNCOMMITTED_ROLLED_BACK');
      assert.equal(fs.existsSync(f.journal), false);
      assert.equal(fs.readFileSync(f.manifestPath, 'utf8'), committed ? f.plan.manifestText : f.beforeManifestText);
      const receipt = await readVerifiedProjectTreeMutation({ manifestPath: f.manifestPath, projectId: f.projectId });
      if (committed) {
        assert.equal(receipt.receipt.transactionId, witnessedTransaction);
        assert.equal(receipt.lastMutation.unavailableReason, 'TREE_CREATE_INVERSE_UNPROVEN');
        assert.equal(fs.existsSync(f.original), false);
        assert.equal(fs.statSync(f.created).nlink, 1);
        assert.equal((await readVerifiedProjectTransaction({ manifestPath: f.manifestPath, scenePath: f.created })).sceneDigest, sha256(Buffer.alloc(0)));
      } else {
        assert.deepEqual(fs.readFileSync(f.original), f.content);
        assert.equal(fs.existsSync(f.created), false);
        assert.equal(fs.existsSync(f.moved), false);
        assert.equal(receipt.treeRevision, 0);
      }
    });
  }
});

test('ordered New Scene leaves a foreign equal-byte destination and a readable recovery packet', async t => {
  const f = await orderedCreateTransaction(t);
  let foreign;
  const request = { ...f.request, fsAdapter: { ...fs.promises, async link(from, to) {
    if (to === f.created) {
      fs.writeFileSync(to, '', { flag: 'wx' });
      foreign = fs.lstatSync(to);
    }
    return fs.promises.link(from, to);
  } } };
  await assert.rejects(commitProjectTransaction(request), { code: 'EEXIST' });
  assert.ok(foreign);
  await assert.rejects(recoverProjectTransaction(f.request), error => {
    assert.equal(error.code, 'E_PROJECT_TRANSACTION_RESOURCE_OWNERSHIP');
    assert.equal(error.automaticRepairForbidden, true);
    assert.ok(fs.existsSync(error.recoveryPacketPath));
    return true;
  });
  assert.equal(fs.lstatSync(f.created).ino, foreign.ino);
  assert.equal(fs.statSync(f.created).nlink, 1);
  assert.equal(fs.readFileSync(f.created).length, 0);
  assert.deepEqual(fs.readFileSync(f.original), f.content);
  assert.equal(fs.readFileSync(f.manifestPath, 'utf8'), f.beforeManifestText);
  assert.equal(fs.existsSync(f.journal), true);
  assert.equal(fs.existsSync(f.receiptPath), false);
});

test('ordered New Scene refuses a replacement physical parent before publication', async t => {
  const h = await openMarkdownHost(t), { host } = h;
  const projectName = 'Legacy foreign parent';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children
    .find(node => node.children.some(scene => scene.nodeId === documentId));
  const book = path.join(host.documents, 'craftsman', projectName);
  const parent = path.join(book, 'roman/Imported');
  const displaced = path.join(host.root, 'owned-original-parent');
  let replacement;
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'editor:snapshot-request' && !replacement) {
      fs.renameSync(parent, displaced);
      fs.cpSync(displaced, parent, { recursive: true, errorOnExist: true });
      replacement = snapshot(book);
    }
    return send.call(this, channel, value);
  };
  const refused = await h.call('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Refused',
  });
  assert.ok(replacement, 'the parent must change after the command captured it');
  assert.equal(refused.value?.code ?? refused.error?.code, 'E_TREE_COHORT_CONTEXT_STALE');
  assert.deepEqual(snapshot(book), replacement);
  assert.equal(host.editor.documentId, documentId);
});

test('ordered New Scene refuses when the ordinary dirty Save cannot write its temporary file', async t => {
  const h = await openMarkdownHost(t), { host } = h;
  const projectName = 'Legacy Save refusal';
  const { projectId, documentId } = await h.command('cmd.project.lifecycle.create', { projectName });
  const tree = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', { tab: 'roman' });
  const chapter = tree.root.children.find(node => node.kind === 'roman-root').children
    .find(node => node.children.some(scene => scene.nodeId === documentId));
  const book = path.join(host.documents, 'craftsman', projectName);
  const scenePath = path.join(book, 'roman/Imported/01 Начало.txt');
  const manifestPath = path.join(book, 'project.craftsman.json');
  const saveJournal = journalPathFor(manifestPath);
  await h.save('Сохранённый текст');
  const before = snapshot(book);
  const manifestBefore = fs.readFileSync(manifestPath, 'utf8');
  const savedBefore = fs.readFileSync(scenePath, 'utf8');
  const generation = host.editor.generation + 1;
  const draft = 'Новый черновик 🧭';
  host.editor = { ...host.editor, generation, content: draft, plainText: draft };
  assert.equal((await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation })).ok, true);
  let refusedWrites = 0;
  const acknowledgements = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function(channel, value) {
    if (channel === 'set-dirty' && value?.ack?.kind === 'SAVED') acknowledgements.push(value.ack);
    return send.call(this, channel, value);
  };
  const open = fs.promises.open;
  fs.promises.open = function(file, ...args) {
    if (typeof file === 'string' && file.startsWith(scenePath + '.p2-') && file.endsWith('.tmp')) {
      refusedWrites++;
      return Promise.reject(Object.assign(new Error('test-owned Save refusal'), { code: 'EACCES' }));
    }
    return open.call(this, file, ...args);
  };
  let refused;
  try {
    refused = await h.call('cmd.project.tree.createNode', {
      projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Refused',
    });
  } finally { fs.promises.open = open; host.window.webContents.send = send; }
  assert.equal(refusedWrites, 1);
  assert.equal(refused.value?.code ?? refused.error?.code, 'E_TREE_CREATE_ORDER_RECOVERY_REQUIRED');
  assert.deepEqual([host.editor.documentId, host.editor.content], [documentId, draft]);
  assert.deepEqual(acknowledgements, []);
  const pending = await readPendingProjectTransactionBinding({ manifestPath });
  assert.deepEqual([pending.pending, pending.scenePath, pending.manifestPath], [true, scenePath, manifestPath]);
  assert.match(pending.transactionId, /^[0-9a-f]{64}$/u);
  const journalBytes = fs.readFileSync(saveJournal);
  const journal = JSON.parse(journalBytes);
  assert.equal(journal.transactionId, pending.transactionId);
  assert.deepEqual([journal.before.sceneBase64, journal.after.sceneBase64, journal.before.manifestBase64]
    .map(value => Buffer.from(value, 'base64').toString('utf8')), [savedBefore, draft, manifestBefore]);
  const manifestAfter = fs.readFileSync(manifestPath, 'utf8');
  assert.equal(manifestAfter, Buffer.from(journal.after.manifestBase64, 'base64').toString('utf8'));
  assert.deepEqual(JSON.parse(manifestAfter).treeIdentity, JSON.parse(manifestBefore).treeIdentity);
  assert.equal(fs.readFileSync(scenePath, 'utf8'), savedBefore);
  assert.equal(fs.existsSync(treeCommitPathFor(manifestPath)), false);
  const saveRoles = new Set([path.basename(manifestPath), path.basename(saveJournal)]);
  const unchanged = rows => rows.filter(([name]) => !saveRoles.has(name)).map(([name, hash, inode]) => [name, hash, inode]);
  assert.deepEqual(unchanged(snapshot(book)), unchanged(before));
  const afterRefusal = snapshot(book);
  const blocked = await h.call('cmd.project.tree.createNode', {
    projectId, parentNodeId: chapter.nodeId, kind: 'scene', name: 'Blocked pending recovery',
  });
  assert.equal(blocked.value?.code ?? blocked.error?.code, 'E_TREE_CREATE_ORDER_RECOVERY_REQUIRED');
  assert.deepEqual(snapshot(book), afterRefusal);
  assert.deepEqual(fs.readFileSync(saveJournal), journalBytes);
  assert.deepEqual([host.editor.documentId, host.editor.content], [documentId, draft]);
});

test('packaged Review requires its exact ordered New Scene receipt before the first Move', async () => {
  const source = fs.readFileSync(path.resolve('test/support/packaged-scene-review-docx.mjs'), 'utf8');
  const start = source.indexOf('async function readMoveTreeRevision(');
  const end = source.indexOf('\nasync function exercise(', start);
  assert.ok(start >= 0 && end > start);
  const bindReadMoveTreeRevision = new Function('assert', 'readFreshTree', 'requireTreeChild', 'return (' + source.slice(start, end).trim() + ')');
  const readMoveTreeRevision = bindReadMoveTreeRevision(assert, read => read(), (parent, id, kind) => {
    const current = parent.children.find(row => row.nodeId === id);
    assert.equal(current?.kind, kind);
    return current;
  });
  const row = (nodeId, kind, children = []) => ({ nodeId, kind, children });
  const root = row('tab', 'roman-tab-root', [row('roman', 'roman-root', [
    row('initial-chapter', 'chapter-folder', [row('initial-scene', 'scene'), row('new-scene', 'scene')]),
    row('target-chapter', 'chapter-folder'),
  ])]);
  const lastMutation = { id: 'a'.repeat(64), kind: 'legacy-create-and-order-scene', canUndo: false };
  const createdTree = { treeRevision: 1, lastMutation, root };
  const fresh = { ...createdTree, projectId: 'test-book', ok: true };
  const input = { projectId: fresh.projectId, createdTree, originId: 'roman', chapterId: 'initial-chapter',
    firstId: 'initial-scene', secondId: 'new-scene', destination: 'target-chapter' };
  assert.equal(await readMoveTreeRevision(async () => fresh, input), 1);
  await assert.rejects(readMoveTreeRevision(async () => fresh, {
    ...input, createdTree: { treeRevision: 0, lastMutation: null, root },
  }), /tree revision changed between Create and the first Move/);
  await assert.rejects(readMoveTreeRevision(async () => ({ ...fresh, lastMutation: { ...lastMutation, id: 'b'.repeat(64) } }), input),
    /Create receipt changed before the first Move/);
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
