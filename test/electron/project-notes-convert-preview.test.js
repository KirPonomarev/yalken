'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const convertId = 'cmd.project.notes.convertToScene';
const commandChannel = 'ui:command-bridge';
const queryChannel = 'ui:workspace-query-bridge';
const originalBody = 'Старая строка 👩‍💻\nCafe\u0301 у окна.';
const freshBody = 'Новая строка 🧭\n家 и Cafe\u0301.';
const sceneTitle = 'Synthetic note scene';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const load = relative => import(pathToFileURL(path.resolve(relative)).href);

function snapshot(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    const stat = fs.lstatSync(file, { bigint: true });
    return [relative, stat.isDirectory() ? null : [sha(fs.readFileSync(file)), stat.mtimeNs]];
  }));
}

function sourceBetween(source, first, next) {
  const from = source.indexOf(first);
  const to = source.indexOf(next, from);
  assert.ok(from >= 0 && to > from, first);
  return source.slice(from, to);
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const invoke = (commandId, payload) => host.invoke(commandChannel, commandId, payload);
  const success = async (commandId, payload) => {
    const result = await invoke(commandId, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  };
  const created = await success('cmd.project.lifecycle.create', { projectName: 'Роман' });
  const { projectId } = created;
  assert.equal(host.editor.documentId, created.documentId);
  const add = (title, body) => success('cmd.project.notes.create', { projectId, scope: 'inbox', title, body });
  const { note } = await add('Synthetic Unicode note', originalBody);
  const { note: unrelated } = await add('Unrelated note', 'Unrelated text.');
  const root = path.join(host.documents, 'craftsman', 'Роман');
  const { computeNotesHash, getNotesStoragePath } = await load('src/product/notesStoragePersistence.mjs');
  const notesPath = getNotesStoragePath(root);
  const recoveryDir = path.join(root, 'backups', 'notes-recovery');
  const rawNotes = () => fs.readFileSync(notesPath);
  const readNote = id => JSON.parse(rawNotes()).notes.find(entry => entry.id === id);
  const queryNotes = async selectedProject => {
    const result = await host.invoke(queryChannel, 'query.projectNotes', { projectId: selectedProject, scope: 'inbox' });
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.notes;
  };
  return {
    host, invoke, success, projectId, note, unrelated, root, notesPath, rawNotes, readNote, recoveryDir, queryNotes, computeNotesHash,
    key: { projectId, noteId: note.id, title: sceneTitle },
    update: (id, body) => success('cmd.project.notes.update', { projectId, noteId: id, body }),
    scenes: () => fs.readdirSync(path.join(root, 'roman', 'Imported')).filter(name => name.endsWith('.txt')).sort(),
  };
}

async function renderer(f, { hold = false, holdRefresh = false, accept = true, onConfirm } = {}) {
  const [
    { createCommandRegistry }, { createCommandRunner }, { runCommandThroughBus }, { registerProjectCommands, EXTRA_COMMAND_IDS },
  ] = await Promise.all([
    'src/renderer/commands/registry.mjs', 'src/renderer/commands/runCommand.mjs',
    'src/renderer/commands/commandBusGuard.mjs', 'src/renderer/commands/projectCommands.mjs',
  ].map(load));
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const calls = [];
  const statuses = [];
  let confirms = 0;
  let treeReads = 0;
  const registry = createCommandRegistry();
  registerProjectCommands(registry, {
    electronAPI: {
      async invokeUiCommandBridge({ commandId, payload }) {
        const response = await f.invoke(commandId, payload);
        if (commandId === convertId) {
          calls.push({ payload: structuredClone(payload), response });
          if (hold && calls.length === 1 && payload.confirmed !== true) {
            entered.resolve(response);
            await resume.promise;
          }
        }
        return response;
      },
    },
  });
  const runCommand = createCommandRunner(registry, {
    capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' },
  });
  let notes = await f.queryNotes(f.projectId);
  const context = vm.createContext({
    currentProjectId: f.projectId, isTiptapMode: true, notesMutationPending: 0,
    notesWorkspaceState: { selectedId: f.note.id }, notesDetailTitle: { value: sceneTitle },
    getSelectedNotesWorkspaceNote: () => notes.find(note => note.id === context.notesWorkspaceState.selectedId),
    window: { confirm() { confirms += 1; onConfirm?.(context); return accept; } },
    EXTRA_COMMAND_IDS, runCommandThroughBus, runCommand, COMMAND_BUS_ROUTE: 'command.bus',
    updateStatusText() {},
    mapCommandErrorToUi(error) { return { code: error?.code, severity: 'INFO', userMessage: '' }; },
    setNotesWorkspaceStatus(value) { statuses.push(value); },
    async refreshNotesWorkspace() {
      const projectId = context.currentProjectId;
      const refreshed = await f.queryNotes(projectId);
      if (holdRefresh && calls.length === 1) {
        entered.resolve(calls[0].response);
        await resume.promise;
      }
      if (projectId === context.currentProjectId) notes = refreshed;
    },
    async refreshManuscriptNoteReferences() {},
    async loadTree() {
      treeReads += 1;
      const result = await f.host.invoke(queryChannel, 'query.projectTree', { projectId: context.currentProjectId, tab: 'roman' });
      assert.equal(result.ok, true, JSON.stringify(result));
    },
  });
  const editor = fs.readFileSync('src/renderer/editor.js', 'utf8');
  for (const [start, end] of [
    ['function withEditorModeCommandPayload(', 'async function invokePreloadUiCommandBridge('],
    ['function getNotesCommandResult(', 'async function refreshNotesWorkspace('],
    ['async function runNotesMutation(', 'async function createInboxNoteFromCapture('],
    ['async function convertSelectedNoteToScene(', 'function renderOutlineList('],
  ]) vm.runInContext(sourceBetween(editor, start, end), context);
  return {
    context, calls, statuses, resume: resume.resolve, preview: entered.promise,
    run: () => context.convertSelectedNoteToScene(), confirms: () => confirms, treeReads: () => treeReads,
  };
}

function waitForPreview(view, running) {
  return Promise.race([view.preview, running.then(() => assert.fail('Renderer did not reach the registered preview'))]);
}

function assertRefusal(response, code) {
  assert.equal(response.ok, false, JSON.stringify(response));
  assert.equal(response.value?.code, code, JSON.stringify(response));
}

function assertConversion(f, value, expectedBody, originalScenes) {
  assert.equal(value.converted, true, JSON.stringify(value));
  assert.equal(value.note.id, f.note.id);
  assert.equal(value.note.deleted, false);
  assert.equal(value.note.body, expectedBody);
  assert.equal(value.scene.contentHash, sha(expectedBody));
  assert.deepEqual(fs.readFileSync(path.join(f.root, value.scene.sceneId)), Buffer.from(expectedBody));
  assert.equal(f.scenes().length, originalScenes.length + 1);
  const retained = f.readNote(f.note.id);
  assert.equal(retained.body, expectedBody);
  assert.equal(retained.conversions.length, 1);
  assert.equal(retained.conversions[0].sceneId, value.scene.sceneId);
}

test('stale Unicode note refused through renderer and registered Main; fresh preview can then convert', async t => {
  const f = await fixture(t);
  const view = await renderer(f, { hold: true });
  const originalNotes = f.rawNotes();
  const originalScenes = f.scenes();
  const active = structuredClone(f.host.editor);
  const beforePreview = snapshot(f.host.root);
  const running = view.run();
  let afterUpdate;
  let unrelated;
  try {
    const preview = await waitForPreview(view, running);
    assert.equal(preview.ok, true);
    assert.equal(preview.value.bodyHash, f.computeNotesHash({ body: originalBody }));
    assert.deepEqual(snapshot(f.host.root), beforePreview);
    const changed = await f.update(f.note.id, freshBody);
    assert.equal(changed.note.body, freshBody);
    assert.equal(changed.receipt.recovery.sourceHash, sha(originalNotes));
    await f.update(f.unrelated.id, 'Unrelated newer note.');
    unrelated = f.readNote(f.unrelated.id);
    assert.equal(f.readNote(f.note.id).body, freshBody);
    assert.deepEqual(f.scenes(), originalScenes);
    afterUpdate = snapshot(f.host.root);
  } finally {
    view.resume();
  }
  await running;
  assert.equal(view.confirms(), 1);
  assert.equal(view.calls.length, 2);
  assertRefusal(view.calls[1].response, 'E_NOTES_CONVERT_PREVIEW_STALE');
  assert.equal(view.treeReads(), 0);
  assert.match(view.statuses.at(-1), /предпросмотр/u);
  assert.deepEqual(snapshot(f.host.root), afterUpdate);
  assert.deepEqual(f.host.editor, active);
  assert.ok(fs.readdirSync(f.recoveryDir).some(file => fs.readFileSync(path.join(f.recoveryDir, file)).equals(originalNotes)));

  const fresh = await renderer(f);
  await fresh.run();
  assert.equal(fresh.calls.length, 2);
  assert.equal(fresh.calls[0].response.value.bodyHash, f.computeNotesHash({ body: freshBody }));
  assert.deepEqual(fresh.calls[1].payload.previewBinding, fresh.calls[0].response.value.previewBinding);
  assertConversion(f, fresh.calls[1].response.value, freshBody, originalScenes);
  assert.deepEqual(f.readNote(f.unrelated.id), unrelated);
  assert.deepEqual(f.host.editor, active);
});

test('direct Confirm requires a valid preview binding for the exact project, note and chosen title', async t => {
  const f = await fixture(t);
  const before = snapshot(f.host.root);
  const originalScenes = f.scenes();
  const confirm = { ...f.key, confirmed: true };
  assertRefusal(await f.invoke(convertId, confirm), 'E_NOTES_CONVERT_PREVIEW_REQUIRED');
  assertRefusal(await f.invoke(convertId, { ...confirm, previewBinding: { bodyHash: 'invalid' } }), 'E_NOTES_CONVERT_PREVIEW_INVALID');
  const preview = await f.success(convertId, f.key);
  const token = preview.previewBinding;
  assert.equal(token.bodyHash, preview.bodyHash);
  for (const changed of [
    { projectId: 'different-project' }, { noteId: f.unrelated.id }, { title: 'Different chosen title' },
  ]) {
    assertRefusal(await f.invoke(convertId, { ...confirm, previewBinding: { ...token, ...changed } }), 'E_NOTES_CONVERT_PREVIEW_STALE');
  }
  assert.deepEqual(snapshot(f.host.root), before);
  const result = await f.success(convertId, { ...confirm, previewBinding: token });
  assertConversion(f, result, originalBody, originalScenes);
});

test('cancel and a changed Notes selection do not dispatch Confirm', async t => {
  const f = await fixture(t);
  const before = snapshot(f.host.root);
  const cancelled = await renderer(f, { accept: false });
  await cancelled.run();
  assert.equal(cancelled.confirms(), 1);
  assert.equal(cancelled.calls.length, 1);
  const switched = await renderer(f, { hold: true });
  const running = switched.run();
  try {
    await waitForPreview(switched, running);
    switched.context.notesWorkspaceState.selectedId = f.unrelated.id;
  } finally {
    switched.resume();
  }
  await running;
  assert.equal(switched.confirms(), 0);
  assert.equal(switched.calls.length, 1);
  const changedInDialog = await renderer(f, {
    onConfirm: context => { context.notesWorkspaceState.selectedId = f.unrelated.id; },
  });
  await changedInDialog.run();
  assert.equal(changedInDialog.confirms(), 1);
  assert.equal(changedInDialog.calls.length, 1);
  assert.deepEqual(snapshot(f.host.root), before);
});

test('a book switch during the post-preview refresh neither confirms nor writes into either book', async t => {
  const f = await fixture(t);
  const view = await renderer(f, { holdRefresh: true });
  const running = view.run();
  const oldBook = snapshot(f.root);
  let bothBooks;
  try {
    await waitForPreview(view, running);
    const second = await f.success('cmd.project.lifecycle.create', { projectName: 'Other synthetic book' });
    view.context.currentProjectId = second.projectId;
    bothBooks = snapshot(path.join(f.host.documents, 'craftsman'));
  } finally {
    view.resume();
  }
  await running;
  assert.equal(view.confirms(), 0);
  assert.equal(view.calls.length, 1);
  assert.deepEqual(snapshot(f.root), oldBook);
  assert.deepEqual(snapshot(path.join(f.host.documents, 'craftsman')), bothBooks);
});

test('a note changed during path allocation leaves an absent Imported directory and the profile untouched', async t => {
  const f = await fixture(t);
  const imported = path.join(f.root, 'roman', 'Imported');
  if (fs.existsSync(imported)) fs.renameSync(imported, path.join(f.root, 'roman', 'Retained Synthetic'));
  const preview = await f.success(convertId, f.key);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', async (directory, options) => {
    if (directory === imported) {
      entered.resolve();
      await resume.promise;
    }
    return readdir(directory, options);
  });

  const running = f.invoke(convertId, { ...f.key, confirmed: true, previewBinding: preview.previewBinding });
  let afterUpdate;
  let directoryExistedWhileHeld;
  try {
    await Promise.race([entered.promise, running.then(response => assert.fail(JSON.stringify(response)))]);
    directoryExistedWhileHeld = fs.existsSync(imported);
    // Simulate an external update while the Main disk queue owns the allocation.
    const current = JSON.parse(f.rawNotes());
    current.notes.find(note => note.id === f.note.id).body = freshBody;
    fs.writeFileSync(f.notesPath, JSON.stringify(current, null, 2) + '\n');
    afterUpdate = snapshot(f.host.root);
  } finally {
    resume.resolve();
  }
  const response = await running;
  assert.equal(directoryExistedWhileHeld, false);
  assertRefusal(response, 'E_NOTES_CONVERT_PREVIEW_STALE');
  assert.equal(f.readNote(f.note.id).body, freshBody);
  assert.deepEqual(snapshot(f.host.root), afterUpdate);
});

test('a failed provenance write reports the scene already on disk and refreshes the tree', async t => {
  const f = await fixture(t);
  const view = await renderer(f);
  const originalScenes = f.scenes();
  const originalNotes = f.rawNotes();
  const fileManager = require(path.resolve('src/utils/fileManager.js'));
  const write = fileManager.writeFileAtomic;
  t.mock.method(fileManager, 'writeFileAtomic', (file, ...args) => file === f.notesPath
    ? Promise.resolve({ success: false, error: 'Synthetic provenance write refusal' })
    : write(file, ...args));

  await view.run();
  assert.equal(view.calls.length, 2);
  const { response } = view.calls[1];
  assertRefusal(response, 'E_NOTES_STORAGE_WRITE_FAILED');
  const { sceneCreated, scene } = response.value.details;
  assert.equal(sceneCreated, true);
  assert.equal(scene.title, sceneTitle);
  assert.equal(scene.contentHash, sha(originalBody));
  assert.deepEqual(fs.readFileSync(path.join(f.root, scene.sceneId)), Buffer.from(originalBody));
  assert.equal(f.scenes().length, originalScenes.length + 1);
  assert.deepEqual(f.rawNotes(), originalNotes);
  assert.equal(view.treeReads(), 1);
  assert.equal(view.statuses.at(-1), 'Сцена создана, но связь с заметкой не сохранена.');
});
