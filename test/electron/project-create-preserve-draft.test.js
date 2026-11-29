'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const openMain = require('../support/atlas-reader-main.cjs');

const editorSource = fs.readFileSync(path.join(__dirname, '../../src/renderer/editor.js'), 'utf8');
const draftText = 'Synthetic MR-03 draft.\nSecond line.';
const projectName = 'Synthetic MR-03 book';
const signalChannel = 'ui:save-lifecycle-signal-bridge';

function sourceBetween(start, end) {
  const first = editorSource.indexOf(start);
  const last = editorSource.indexOf(end, first);
  assert.ok(first >= 0 && last > first, start);
  return editorSource.slice(first, last);
}

async function runCreateForm(host, name = projectName) {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { registerProjectCommands, EXTRA_COMMAND_IDS } = await import('../../src/renderer/commands/projectCommands.mjs');
  const registry = createCommandRegistry();
  let wireResult;
  registerProjectCommands(registry, {
    electronAPI: {
      async invokeUiCommandBridge({ commandId, payload }) {
        wireResult = await host.invoke('ui:command-bridge', commandId, payload);
        return wireResult;
      },
    },
  });
  const runCommand = createCommandRunner(registry, {
    capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' },
  });
  const form = { input: { value: name }, status: {}, button: {}, closed: 0, refreshed: 0, feedback: [] };
  let commandResult;
  const sandbox = {
    EXTRA_COMMAND_IDS,
    projectLibraryNameInput: form.input,
    projectLibraryStatus: form.status,
    projectLibraryState: {},
    projectLibraryCreateButton: form.button,
    projectLibraryReturnFocusTarget: {},
    projectLibraryModal: {},
    closeSimpleModal() { form.closed += 1; },
    updateStatusText(message) { form.feedback.push(message); },
    async loadTree() { form.refreshed += 1; },
    async dispatchUiCommand(id, payload) {
      commandResult = await runCommandThroughBus(runCommand, id, { ...payload, editorMode: 'tiptap' }, { route: 'command.bus' });
      return commandResult;
    },
  };
  vm.createContext(sandbox);
  for (const source of [
    sourceBetween('function unwrapBridgeResult(', 'function normalizeProjectLibraryEntry('),
    sourceBetween('function setProjectLibraryStatus(', 'function getSelectedProjectLibraryEntry('),
    sourceBetween('async function runProjectLifecycleAndRefresh(', 'async function openSelectedProjectFromLibraryModal('),
  ]) {
    vm.runInContext(source, sandbox);
  }
  await sandbox.createProjectFromLibraryModal();
  return { form, wireResult, commandResult };
}

function captureState(host) {
  const library = path.join(host.root, 'userData', 'project-library-index.v1.json');
  const documents = path.join(host.documents, 'craftsman');
  const inventory = fs.readdirSync(documents, { recursive: true }).map(String).sort();
  const manifests = inventory.filter(name => path.basename(name) === 'project.craftsman.json')
    .map(name => [name, fs.readFileSync(path.join(documents, name))]);
  const autosave = path.join(documents, '.autosave', 'autosave.txt');
  return {
    editor: { ...host.editor },
    inventory,
    manifests,
    library: fs.existsSync(library) ? fs.readFileSync(library) : null,
    recovery: fs.existsSync(autosave) ? fs.readFileSync(autosave) : null,
  };
}

function reopenInNewProcess(host, mode, projectId = '') {
  const result = spawnSync(process.execPath, [__filename, '--startup', host.root, mode, projectId], {
    cwd: path.resolve(__dirname, '../..'),
    encoding: 'utf8',
    timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const observed = JSON.parse(result.stdout);
  assert.notEqual(observed.pid, process.pid);
  return observed;
}

// Use a fresh Main process and settle the real createWindow startup chain.
// The public Main harness keeps loadFile pending for in-process bridge tests.
async function recordStartup(root, mode, projectId) {
  const documents = path.join(root, 'Documents');
  const notices = [];
  const handlers = new Map();
  const listeners = new Map();
  let snapshot = { content: '', generation: 0 };
  const event = () => ({
    sender: activeWindow.webContents,
    senderFrame: { url: activeWindow.webContents.getURL() },
  });
  let finish;
  const finished = new Promise(resolve => { finish = resolve; });
  let activeWindow;
  class Window {
    constructor() {
      activeWindow = this;
      this.webContents = {
        id: 713,
        session: {},
        isDestroyed: () => false,
        on() {},
        setWindowOpenHandler() {},
        setZoomFactor() {},
        send(channel, payload) {
          if (channel === 'editor:set-text') snapshot = { ...payload, generation: 0 };
          if (channel === 'editor:snapshot-request') queueMicrotask(() => {
            listeners.get('editor:snapshot-response')(event(), { requestId: payload.requestId, snapshot });
          });
          if (['editor:set-text', 'set-dirty', 'ui:recovery-restored'].includes(channel)) {
            notices.push({ channel, payload });
            if (mode === 'draft' && channel === 'ui:recovery-restored') finish();
            if (mode === 'book' && channel === 'editor:set-text') finish();
          }
        },
      };
    }
    on() {}
    isDestroyed() { return false; }
    async loadFile(file, { query }) {
      const url = pathToFileURL(file);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      this.webContents.getURL = () => url.href;
    }
    static getAllWindows() { return [activeWindow]; }
    static getFocusedWindow() { return activeWindow; }
  }
  const electron = {
    app: {
      isPackaged: true,
      whenReady: () => new Promise(() => {}),
      on() {},
      setPath() {},
      setName() {},
      quit() {},
      exit() {},
      requestSingleInstanceLock: () => true,
      getPath(key) {
        if (key === 'documents') return documents;
        if (key === 'userData') return path.join(root, 'userData');
        return root;
      },
    },
    BrowserWindow: Window,
    ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: (id, fn) => listeners.set(id, fn) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
  };
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'electron' ? electron : load.call(this, id, ...args);
    };
    const main = require('../../src/main.js');
    const files = require('../../src/utils/fileManager.js');
    files.getDocumentsPath = () => path.join(documents, 'craftsman');
    main.createWindow();
  } finally {
    Module._load = load;
  }
  let deadline;
  try {
    await Promise.race([
      finished,
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('Startup did not publish the expected document')), 5000);
      }),
    ]);
    if (mode === 'book') {
      const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
      const channel = 'ui:command-bridge';
      const result = await handlers.get(channel)(event(), createEnvelope(channel, 'cmd.project.lifecycle.open', { projectId }));
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.value.projectId, projectId);
    }
    return { pid: process.pid, notices };
  } finally {
    clearTimeout(deadline);
  }
}

function registerTests() {
  test('Create explains pending recovery and preserves the unnamed draft', async t => {
    const host = await openMain(t);
    t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
    host.editor = { content: draftText, generation: 1, documentId: '', projectId: '' };
    assert.equal((await host.invoke(signalChannel, 'signal.localDirty.set', { state: true, generation: 1 })).ok, true);
    const autosaved = await host.invoke(signalChannel, 'signal.autoSave.request', {});
    assert.equal(autosaved.ok, true, JSON.stringify(autosaved));
    const before = captureState(host);
    assert.ok(before.recovery?.length);
    assert.equal(before.recovery.toString(), draftText);
    const { form, wireResult, commandResult } = await runCreateForm(host);
    assert.equal(wireResult?.value?.code, 'E_PROJECT_RECOVERY_PENDING', JSON.stringify(wireResult));
    assert.equal(commandResult?.error?.reason, 'PROJECT_RECOVERY_PENDING', JSON.stringify(commandResult));
    assert.deepEqual(captureState(host), before);
    assert.equal(form.closed, 0);
    assert.equal(form.refreshed, 0);
    assert.equal(form.input.value, projectName);
    assert.equal(form.button.disabled, false);
    t.diagnostic(JSON.stringify({ main: wireResult.value.code, renderer: commandResult.error.reason, status: form.status.textContent }));
    assert.equal(form.status.textContent, 'Есть автосохранённый черновик. Вернитесь к нему или восстановите его, затем сохраните перед созданием книги.');

    const { notices } = reopenInNewProcess(host, 'draft');
    const published = notices.findIndex(event => event.channel === 'editor:set-text' && event.payload.kind === 'autosave');
    const dirty = notices.findIndex((event, index) => index > published
      && event.channel === 'set-dirty' && event.payload.state === true && event.payload.ack === null);
    const restored = notices.findIndex((event, index) => index > dirty
      && event.channel === 'ui:recovery-restored' && event.payload.source === 'autosave');
    assert.ok(published >= 0 && dirty > published && restored > dirty, JSON.stringify(notices));
    assert.equal(notices[published].payload.documentId, 'autosave-document');
    assert.equal(notices[published].payload.content, draftText);
    assert.deepEqual(captureState(host), before);
  });

  test('Create cancellation keeps the draft and the form without reporting success', async t => {
    const host = await openMain(t);
    t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
    host.editor = { content: draftText, generation: 1, documentId: '', projectId: '', commentAuthoringPending: true };
    assert.equal((await host.invoke(signalChannel, 'signal.localDirty.set', { state: true, generation: 1 })).ok, true);
    const before = captureState(host);
    assert.equal(before.recovery, null);
    const { form, wireResult, commandResult } = await runCreateForm(host);
    assert.equal(wireResult?.ok, false, JSON.stringify(wireResult));
    assert.equal(wireResult.value?.cancelled, true, JSON.stringify(wireResult));
    assert.equal(commandResult?.value?.created, false, JSON.stringify(commandResult));
    assert.equal(commandResult.value.cancelled, true);
    const after = captureState(host);
    assert.deepEqual(after.editor, before.editor);
    assert.deepEqual(after.inventory.filter(name => name !== '.autosave' && !name.startsWith('.autosave' + path.sep)), before.inventory);
    assert.deepEqual(after.manifests, before.manifests);
    assert.deepEqual(after.library, before.library);
    assert.equal(after.recovery?.toString(), draftText);
    t.diagnostic(JSON.stringify({ reason: wireResult.reason, cancelled: true, status: form.status.textContent, feedback: form.feedback }));
    assert.equal(form.closed, 0);
    assert.equal(form.refreshed, 0);
    assert.equal(form.input.value, projectName);
    assert.equal(form.button.disabled, false);
    assert.equal(form.status.textContent, 'Создание книги отменено');
    assert.ok(!form.feedback.includes('Проект создан'));
  });


  test('Create and Save produce a book that opens in a fresh Main process', async t => {
    const host = await openMain(t);
    t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
    const created = await runCreateForm(host);
    assert.equal(created.commandResult?.value?.created, true, JSON.stringify(created));
    assert.equal(created.form.closed, 1);
    assert.equal(created.form.refreshed, 1);
    assert.equal(created.form.input.value, '');
    assert.deepEqual(created.form.feedback, ['Проект создан']);
    assert.equal(captureState(host).manifests.length, 1);

    const beforeCollision = captureState(host);
    const collision = await runCreateForm(host);
    assert.equal(collision.wireResult?.value?.code, 'E_PROJECT_ALREADY_EXISTS', JSON.stringify(collision.wireResult));
    assert.equal(collision.form.closed, 0);
    assert.equal(collision.form.refreshed, 0);
    assert.equal(collision.form.input.value, projectName);
    assert.doesNotMatch(collision.form.status.textContent, /автосохранённый черновик/u);
    assert.deepEqual(captureState(host), beforeCollision);

    const savedText = 'Synthetic text in the new book.';
    host.editor = { ...host.editor, content: savedText, generation: 1 };
    const messages = [];
    const send = host.window.webContents.send;
    host.window.webContents.send = (channel, payload) => {
      if (channel === 'set-dirty') messages.push(payload);
      return send(channel, payload);
    };
    assert.equal((await host.invoke(signalChannel, 'signal.localDirty.set', { state: true, generation: 1 })).ok, true);
    const saved = await host.invoke('ui:command-bridge', 'cmd.project.save', {});
    assert.equal(saved.ok, true, JSON.stringify(saved));
    assert.ok(messages.some(message => message.state === false && message.ack?.kind === 'SAVED'
      && message.ack.savedGeneration === 1), JSON.stringify(messages));
    const persisted = captureState(host);
    const projectDirectory = path.join(host.documents, 'craftsman');
    assert.ok(persisted.library?.length);
    const scene = persisted.inventory.find(name => name.endsWith('.txt') &&
      fs.readFileSync(path.join(projectDirectory, name), 'utf8') === savedText);
    assert.ok(scene, JSON.stringify(persisted.inventory));
    const { projectId } = created.commandResult.value;
    const { notices } = reopenInNewProcess(host, 'book', projectId);
    const document = notices.find(event => event.channel === 'editor:set-text' && event.payload.projectId === projectId)?.payload;
    assert.equal(document?.projectId, created.commandResult.value.projectId, JSON.stringify(notices));
    assert.equal(document.content, savedText);
  });
}

if (process.argv[2] === '--startup') {
  recordStartup(process.argv[3], process.argv[4], process.argv[5]).then(result => {
    process.stdout.write(JSON.stringify(result), () => process.exit(0));
  }, error => {
    process.stderr.write(String(error.stack || error), () => process.exit(1));
  });
} else {
  registerTests();
}
