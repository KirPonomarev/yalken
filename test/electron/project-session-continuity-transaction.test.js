'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const openMain = require('../support/atlas-reader-main.cjs');
const { commitPathFor } = require('../../src/core/project-transaction-v1.cjs');

const archived = 'Archive-only line works here.';
const working = 'Working sentence includes anchor.';
const position = { start: 8, end: 14 };
const continuityKey = 'sessionContinuityV1';
const witnessKey = 'sessionSelectionWitnessV1';
const pointerKeys = ['documentRelativePath', 'projectId', 'revision', 'schemaVersion', 'selectionRange'];

// Resolve the real app.whenReady callback in a fresh process. The shim only
// supplies Electron host services and observes the first editor publication.
async function startMain(root) {
  const ready = Promise.withResolvers();
  const published = Promise.withResolvers();
  let window;
  class Window {
    constructor() {
      window = this;
      this.webContents = {
        id: 713,
        session: {},
        isDestroyed: () => false,
        on() {},
        setWindowOpenHandler() {},
        setZoomFactor() {},
        getURL: () => '',
        send(channel, payload) {
          if (channel === 'editor:set-text') published.resolve(payload);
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
    static getAllWindows() { return window ? [window] : []; }
    static getFocusedWindow() { return window; }
  }
  const electron = {
    app: {
      isPackaged: true,
      whenReady: () => ready.promise,
      on() {},
      setPath() {},
      setName() {},
      requestSingleInstanceLock: () => true,
      getPath: key => key === 'documents' ? path.join(root, 'Documents')
        : key === 'userData' ? path.join(root, 'userData') : root,
      quit() { published.reject(new Error('Main quit before publishing the scene')); },
      exit(code) { published.reject(new Error(`Main exited with ${code}`)); },
    },
    BrowserWindow: Window,
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    dialog: {
      showMessageBox: async () => ({ response: 0 }),
      showErrorBox(title, message) { published.reject(new Error(`${title}: ${message}`)); },
    },
    ipcMain: { handle() {}, on() {} },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
  };
  const load = Module._load;
  Module._load = function(id, ...args) {
    return id === 'electron' ? electron : load.call(this, id, ...args);
  };
  let timeout;
  try {
    require(path.resolve('src/main.js'));
    ready.resolve();
    const editor = await Promise.race([
      published.promise,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('Initial startup did not publish an editor document')), 5000);
      }),
    ]);
    return { pid: process.pid, editor };
  } finally {
    clearTimeout(timeout);
    Module._load = load;
  }
}

function firstStartupPublication(root) {
  const child = spawnSync(process.execPath, [__filename, '--startup', root], {
    encoding: 'utf8', timeout: 10000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr + child.stdout);
  const { pid, editor } = JSON.parse(child.stdout);
  assert.notEqual(pid, process.pid);
  return editor;
}

async function fixture(t) {
  const host = await openMain(t);
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  const command = async (name, payload) => {
    const result = await host.invoke('ui:command-bridge', `cmd.project.${name}`, payload);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  };
  const created = await command('lifecycle.create', { projectName: 'Synthetic Restart Continuity' });
  const { projectId, documentId } = host.editor;
  assert.equal(created.projectId, projectId);
  assert.match(documentId, /^tree-node-[a-f0-9]{32}$/u);
  const binding = { projectId, nodeId: documentId };
  async function save(content, generation, selectionRange) {
    host.editor = { ...host.editor, content, generation, selectionRange };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    await command('save', {});
  }
  await save(archived, 1, { start: 0, end: 0 });
  const checkpoint = await command('history.createCheckpoint', binding);
  assert.equal(checkpoint.receipt.snapshotCreated, true);
  await save(working, 2, position);
  const book = path.join(host.documents, 'craftsman');
  const scenePath = fs.readdirSync(book, { recursive: true }).filter(name => name.endsWith('.txt'))
    .map(file => path.join(book, file)).find(file => fs.readFileSync(file, 'utf8') === working);
  assert.ok(scenePath);
  const settingsPath = path.join(host.root, 'userData', 'settings.json');
  const settings = () => JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const sceneAndMarker = () => [fs.readFileSync(scenePath), fs.readFileSync(commitPathFor(scenePath))];

  async function restoreArchived() {
    const capsule = settings()[continuityKey];
    const previous = JSON.parse(fs.readFileSync(commitPathFor(scenePath), 'utf8'));
    const result = await command('history.restorePreview', { ...binding, snapshotId: checkpoint.receipt.snapshotId });
    const restored = await command('history.restoreApply', { confirmed: true, previewPlan: result.previewPlan });
    assert.equal(restored.receipt.undoAvailable, true);
    const current = JSON.parse(fs.readFileSync(commitPathFor(scenePath), 'utf8'));
    assert.equal(current.revision, previous.revision);
    assert.notEqual(current.transactionId, previous.transactionId);
    assert.notEqual(current.sceneDigest, previous.sceneDigest);
    assert.deepEqual(settings()[continuityKey], capsule);
  }
  function assertEditor(editor, content, selectionRange) {
    assert.equal(editor.kind, 'scene');
    assert.equal(editor.projectId, projectId);
    assert.equal(editor.documentId, documentId);
    assert.equal(editor.content, content);
    assert.deepEqual(editor.selectionRange, selectionRange);
  }
  return {
    host, scenePath, settings, settingsPath, restoreArchived, assertEditor, sceneAndMarker,
    requestLibraryOpen: () => host.invoke('ui:command-bridge', 'cmd.project.lifecycle.open', { projectId }),
    startup: () => firstStartupPublication(host.root),
    async saveWithWrongSelectionIdentity() {
      host.editor = { ...host.editor, documentId: 'tree-node-' + '0'.repeat(32) };
      await save(working, 3, { start: 18, end: 21 });
    },
    async reopenFromLibrary() {
      const opened = await command('lifecycle.open', { projectId });
      assert.equal(opened.projectId, projectId);
      return host.editor;
    },
  };
}

function registerTests() {
  test('startup and library reopen keep the position for the same committed scene', async t => {
    const f = await fixture(t);
    const capsule = f.settings()[continuityKey];
    assert.deepEqual(Object.keys(capsule).sort(), pointerKeys);
    assert.deepEqual(capsule.selectionRange, position);
    const before = f.sceneAndMarker();
    f.assertEditor(f.startup(), working, position);
    f.assertEditor(await f.reopenFromLibrary(), working, position);
    assert.deepEqual(f.sceneAndMarker(), before);
    const witness = f.settings()[witnessKey];
    assert.ok(witness);
    assert.equal(witness.transactionId, JSON.parse(before[1]).transactionId);
    assert.equal(witness.sceneDigest, JSON.parse(before[1]).sceneDigest);
    assert.equal(JSON.stringify(witness).includes(working), false);
  });

  test('initial startup opens restored bytes without reusing position from the prior transaction', async t => {
    const f = await fixture(t);
    await f.restoreArchived();
    const before = f.sceneAndMarker();
    f.assertEditor(f.startup(), archived, undefined);
    assert.deepEqual(f.sceneAndMarker(), before);
    assert.equal(f.settings()[witnessKey], undefined);
  });

  test('library last-active opens the restored scene without relabelling the old position', async t => {
    const f = await fixture(t);
    await f.restoreArchived();
    const before = f.sceneAndMarker();
    f.assertEditor(await f.reopenFromLibrary(), archived, undefined);
    f.assertEditor(f.startup(), archived, undefined);
    assert.deepEqual(f.sceneAndMarker(), before);
    assert.equal(f.settings()[witnessKey], undefined);
  });

  test('library reopen cannot publish scene bytes that changed during selection verification', async t => {
    const f = await fixture(t);
    const beforeEditor = structuredClone(f.host.editor);
    const beforePointer = f.settings()[continuityKey];
    const manager = require('../../src/utils/fileManager.js');
    const readScene = manager.readFile;
    let loadedScene = false;
    t.mock.method(manager, 'readFile', async (file, ...args) => {
      const result = await readScene(file, ...args);
      if (file === f.scenePath && result.content === working) loadedScene = true;
      return result;
    });
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const markerPath = commitPathFor(f.scenePath);
    const previousMarker = fs.readFileSync(markerPath);
    const readFile = fs.promises.readFile;
    let held = false;
    t.mock.method(fs.promises, 'readFile', async (file, ...args) => {
      if (loadedScene && !held && file === markerPath) {
        held = true;
        entered.resolve();
        await resume.promise;
      }
      return readFile(file, ...args);
    });
    const publications = [];
    const send = f.host.window.webContents.send;
    f.host.window.webContents.send = (channel, payload) => {
      if (channel === 'editor:set-text') publications.push(payload);
      return send(channel, payload);
    };

    const pending = f.requestLibraryOpen();
    const newer = 'A newer saved scene replaces the loaded bytes.';
    try {
      await Promise.race([
        entered.promise,
        pending.then(result => assert.fail(`Library open did not reach the held witness: ${JSON.stringify(result)}`)),
      ]);
      fs.writeFileSync(f.scenePath, newer);
    } finally {
      resume.resolve();
    }
    const refused = await pending;
    assert.equal(refused.ok, false, JSON.stringify({ refused, publications }));
    assert.equal(refused.value?.code, 'E_RECOVERY_SOURCE_CHANGED', JSON.stringify(refused));
    assert.deepEqual(publications, []);
    assert.deepEqual(f.host.editor, beforeEditor);
    assert.deepEqual(f.settings()[continuityKey], beforePointer);
    assert.equal(fs.readFileSync(f.scenePath, 'utf8'), newer);
    assert.deepEqual(fs.readFileSync(markerPath), previousMarker);
  });

  test('a V1 profile without a witness remembers the book and scene but cannot restore the old position', async t => {
    const f = await fixture(t);
    const legacy = f.settings();
    delete legacy[witnessKey];
    fs.writeFileSync(f.settingsPath, JSON.stringify(legacy));
    const before = f.sceneAndMarker();
    f.assertEditor(f.startup(), working, undefined);
    f.assertEditor(await f.reopenFromLibrary(), working, undefined);
    assert.deepEqual(f.sceneAndMarker(), before);
    assert.deepEqual(Object.keys(f.settings()[continuityKey]).sort(), pointerKeys);
    assert.equal(f.settings()[witnessKey], undefined);
  });

  test('a malformed witness cannot block opening the remembered scene', async t => {
    const f = await fixture(t);
    const invalid = f.settings();
    const before = f.sceneAndMarker();
    const commit = JSON.parse(before[1]);
    invalid[witnessKey] = {
      contextDigest: createHash('sha256').update(JSON.stringify(invalid[continuityKey])).digest('hex'),
      documentId: { toString: 0 },
      transactionId: commit.transactionId,
      sceneDigest: commit.sceneDigest,
    };
    fs.writeFileSync(f.settingsPath, JSON.stringify(invalid));
    f.assertEditor(await f.reopenFromLibrary(), working, undefined);
    f.assertEditor(f.startup(), working, undefined);
    assert.deepEqual(f.sceneAndMarker(), before);
  });

  test('ordinary Save cannot adopt the selection of another document', async t => {
    const f = await fixture(t);
    await f.saveWithWrongSelectionIdentity();
    const before = f.sceneAndMarker();
    assert.equal(JSON.parse(before[1]).revision, 3);
    assert.equal(f.settings()[witnessKey], undefined);
    f.assertEditor(f.startup(), working, undefined);
    assert.deepEqual(f.sceneAndMarker(), before);
  });
}

if (process.argv[2] === '--startup') {
  startMain(process.argv[3]).then(result => {
    process.stdout.write(JSON.stringify(result), () => process.exit(0));
  }, error => {
    process.stderr.write(String(error.stack || error), () => process.exit(1));
  });
} else {
  registerTests();
}
