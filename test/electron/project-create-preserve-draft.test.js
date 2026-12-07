'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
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


function initialLeaseGuardFixture({ indeterminate = false, lateCollision = false } = {}) {
  const source = fs.readFileSync(path.join(__dirname, '../../src/product/projectLease.mjs'), 'utf8');
  const declarations = source.indexOf('export const PROJECT_LEASE_SCHEMA_VERSION');
  const workerStart = source.indexOf('  async function startWorkerHeartbeat(');
  const workerEnd = source.indexOf('  async function startHeartbeat(', workerStart);
  assert.ok(declarations >= 0 && workerStart > declarations && workerEnd > workerStart);
  const leaseSource = (source.slice(declarations, workerStart) + source.slice(workerEnd)).replace(/^export /gmu, '');
  const records = new Map();
  const effects = [];
  const writes = [];
  const publishedPaths = [];
  const book = { scene: 'saved scene', manifest: 'saved manifest', wp201: 'saved commit' };
  const error = code => Object.assign(new Error(code), { code });
  let nextInode = 1;
  let nextToken = 1;
  let lateObject;

  function record(key, kind, bytes = '') {
    const entry = Object.freeze({ kind, bytes, dev: 1, ino: nextInode++, uid: 501, mode: 0o700 });
    records.set(key, entry);
    return entry;
  }

  function read(key) {
    if (!records.has(key)) throw error('ENOENT');
    return records.get(key);
  }

  const virtualPath = {
    resolve: key => 'memory:' + key,
    parse: () => ({ root: 'memory:' }),
    join: (base, ...segments) => [base.startsWith('memory:') ? base : 'memory:' + base, ...segments].join('|'),
  };
  const fileEffects = {
    async mkdir(key, { recursive = false } = {}) {
      if (!records.has(key)) record(key, 'directory');
      else if (!recursive) throw error('EEXIST');
    },
    async readFile(key) { return read(key).bytes; },
    async writeFile(key, bytes, { flag } = {}) {
      writes.push(key);
      if (flag === 'wx' && records.has(key)) throw error('EEXIST');
      record(key, 'file', bytes);
    },
    async rename(from, to) {
      records.set(to, read(from));
      records.delete(from);
      publishedPaths.push(to);
    },
    async unlink(key) {
      effects.push(['unlink', key]);
      if (!records.delete(key)) throw error('ENOENT');
    },
    async rm(key) {
      for (const name of records.keys()) {
        if (name === key || name.startsWith(key + '|')) records.delete(name);
      }
    },
    async lstat(key) {
      effects.push(['lstat', key]);
      if (indeterminate) throw error('EACCES');
      return read(key);
    },
  };
  const networkEffects = {
    createConnection() { assert.fail('initial acquisition must not probe the endpoint'); },
    createServer() {
      effects.push(['createServer', endpoint]);
      const server = new EventEmitter();
      server.listen = key => {
        effects.push(['listen', key]);
        if (lateCollision) lateObject = record(key, 'socket', 'late guard bytes');
        if (records.has(key)) {
          queueMicrotask(() => server.emit('error', error('EADDRINUSE')));
          return;
        }
        record(key, 'socket');
        queueMicrotask(() => server.emit('listening'));
      };
      server.unref = () => effects.push(['unref', endpoint]);
      server.close = () => assert.fail('guard close is outside the initial acquisition fixture');
      return server;
    },
  };

  const sandbox = vm.createContext({
    fs: fileEffects,
    net: networkEffects,
    path: virtualPath,
    Buffer,
    createHash,
    randomUUID: () => 'synthetic-token-' + nextToken++,
    process: { platform: 'darwin', pid: 1, hrtime: { bigint: () => 10_000_000_000n } },
    Date: { now: () => 10_000 },
    stage10ProjectPathIdentity: id => ({ ok: true, projectId: id, canonicalKey: id, legacyKey: id }),
  });
  const stock = vm.runInContext(
    leaseSource + '\n({ createProjectLeaseManager, processInstanceGuardEndpoint, tokenDigest })', sandbox,
  );
  const projectId = 'synthetic-book';
  const owner = stock.createProjectLeaseManager({
    leaseRoot: 'lease-fixture', processInstanceId: 'candidate', useHeartbeatWorker: false,
  });
  const endpoint = stock.processInstanceGuardEndpoint(stock.tokenDigest('synthetic-token-1'));
  return {
    projectId, owner, endpoint, record, book, writes, publishedPaths,
    entry: key => records.get(key),
    lateObject: () => lateObject,
    leaseRecords: () => [...records].filter(([key]) => key !== endpoint),
    endpointEffects: () => effects.filter(([, key]) => key === endpoint).map(([effect]) => effect),
  };
}

function registerTests() {
  test('project lease guard preserves unowned object', async () => {
    const collision = { code: 'E_PROJECT_LEASE_PROCESS_GUARD_COLLISION', op: 'project.lease',
      reason: 'PROJECT_LEASE_PROCESS_GUARD_COLLISION' };
    const cases = [
      { name: 'occupied', outcome: collision, effects: ['lstat'] },
      { name: 'unknown', indeterminate: true, outcome: collision, effects: ['lstat'] },
      { name: 'late EADDRINUSE', lateCollision: true, outcome: { code: 'EADDRINUSE' },
        effects: ['lstat', 'createServer', 'listen'] },
    ];
    for (const { name, outcome, effects, ...options } of cases) {
      const fixture = initialLeaseGuardFixture(options);
      const { projectId, owner, endpoint, book } = fixture;
      const paths = owner.paths(projectId);
      fixture.record(paths.root, 'directory');
      fixture.record(paths.fence, 'file', 'prior fence bytes');
      const incumbent = options.lateCollision ? null : fixture.record(endpoint, 'socket', 'unowned guard bytes');
      const previous = fixture.leaseRecords();
      const savedBook = { ...book };

      await assert.rejects(owner.withLease(projectId, () => {
        book.scene = 'unexpected publication';
        assert.fail('publication must not run when guard acquisition fails');
      }), outcome, name);

      const preserved = incumbent ?? fixture.lateObject();
      assert.ok(preserved, name);
      assert.strictEqual(fixture.entry(endpoint), preserved, name);
      assert.equal(preserved.bytes, incumbent ? 'unowned guard bytes' : 'late guard bytes', name);
      assert.deepEqual(fixture.endpointEffects(), effects, name);
      assert.deepEqual(fixture.leaseRecords(), previous, name);
      assert.deepEqual(fixture.writes, [], name);
      assert.deepEqual(fixture.publishedPaths, [], name);
      assert.deepEqual(book, savedBook, name);
    }
  });

  test('project lease guard acquires an absent endpoint', async () => {
    const fixture = initialLeaseGuardFixture();
    const { projectId, owner, endpoint, book } = fixture;
    const savedBook = { ...book };
    assert.equal(fixture.entry(endpoint), undefined);
    const lease = await owner.acquire(projectId);

    assert.equal(lease.processInstanceGuard.endpoint, endpoint);
    assert.equal(fixture.entry(endpoint).kind, 'socket');
    assert.deepEqual(fixture.endpointEffects(), ['lstat', 'createServer', 'listen', 'unref']);
    const { fence, metadata, heartbeat } = lease.paths;
    assert.deepEqual(fixture.publishedPaths, [fence, metadata, heartbeat]);
    const owned = await owner.assertOwned(lease);
    const fenceRecord = JSON.parse(fixture.entry(fence).bytes);
    const ownerRecord = JSON.parse(fixture.entry(metadata).bytes);
    const heartbeatRecord = JSON.parse(fixture.entry(heartbeat).bytes);
    for (const record of [owned, fenceRecord, ownerRecord, heartbeatRecord]) {
      assert.equal(record.projectId, projectId);
      assert.equal(record.processInstanceId, owner.processInstanceId);
      assert.equal(record.ownerTokenDigest, lease.ownerTokenDigest);
      assert.equal(record.fencingGeneration, 1);
    }
    assert.equal(owned.ownerToken, lease.ownerToken);
    assert.deepEqual(book, savedBook);
  });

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
