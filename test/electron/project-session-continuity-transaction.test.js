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
const { commitPathFor, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');

const reopenProbeKey = Symbol.for('yalken.test.stage10-clean-reopen');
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

function cleanReopenProbe(root, projectId, fault) {
  const child = spawnSync(process.execPath, [__filename, '--clean-reopen-probe', root, projectId, fault], {
    encoding: 'utf8', timeout: 10000,
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr + child.stdout);
  return JSON.parse(child.stdout);
}

async function observeCleanReopen(root, projectId, fault) {
  const events = [];
  let active;
  let replayed = false;
  const heldLease = path.join(root, 'held-test-lease');
  const heldSession = path.join(root, 'held-test-session');
  const sameBytesStage = path.join(root, 'test-session-replacement');
  globalThis[reopenProbeKey] = {
    reportStarted(project) {
      if (project === projectId) events.push({ phase: 'engine', generation: active?.fencingGeneration ?? null });
    },
    acquired(lease) {
      if (lease.projectId !== projectId) return;
      assert.equal(active, undefined);
      active = lease;
    },
    beforeRelease(lease) {
      if (active !== lease || !replayed || fault !== 'release-false') return;
      const owner = JSON.parse(fs.readFileSync(lease.paths.metadata, 'utf8'));
      assert.equal(owner.ownerPid, process.pid);
      assert.equal(owner.ownerTokenDigest, lease.ownerTokenDigest);
      assert.equal(owner.fencingGeneration, lease.fencingGeneration);
      assert.ok(lease.paths.leaseDirectory.startsWith(path.join(root, 'userData') + path.sep));
      fs.renameSync(lease.paths.leaseDirectory, heldLease);
    },
    released(lease, released) {
      if (active !== lease) return;
      events.push({ phase: 'release', generation: lease.fencingGeneration, released });
      active = undefined;
    },
    afterReplay(project, replay) {
      if (project !== projectId) return;
      events.push({ phase: 'replay', generation: active?.fencingGeneration ?? null, hash: replay.replayHash });
      replayed = true;
      if (fault !== 'inode') return;
      assert.ok(active);
      const book = path.join(root, 'Documents', 'craftsman');
      const files = fs.readdirSync(book, { recursive: true }).filter(file => file.endsWith('/product-session.v2.json'));
      assert.equal(files.length, 1);
      const session = path.join(book, files[0]);
      assert.equal(fs.realpathSync(session), session);
      const prior = fs.lstatSync(session);
      assert.ok(prior.isFile() && prior.nlink === 1);
      const raw = fs.readFileSync(session);
      assert.equal(JSON.parse(raw).projectId, projectId);
      fs.writeFileSync(sameBytesStage, raw, { flag: 'wx', mode: prior.mode & 0o777 });
      fs.chmodSync(sameBytesStage, prior.mode & 0o777);
      fs.linkSync(session, heldSession);
      fs.renameSync(sameBytesStage, session);
      const current = fs.lstatSync(session);
      assert.notEqual(current.ino, prior.ino);
      assert.equal(fs.lstatSync(heldSession).ino, prior.ino);
      assert.deepEqual(fs.readFileSync(session), raw);
      events.push({ phase: 'replace-session-inode', before: prior.ino, after: current.ino });
    },
  };
  const probe = 'globalThis[Symbol.for("yalken.test.stage10-clean-reopen")]';
  const sourceEdit = (source, oldLine, newLine) => {
    assert.equal(source.split(oldLine).length, 2, oldLine);
    return source.replace(oldLine, () => newLine);
  };
  const leasePath = path.resolve('src/product/projectLease.mjs');
  let leaseSource = fs.readFileSync(leasePath, 'utf8');
  leaseSource = sourceEdit(leaseSource, '    const lease = await acquire(projectId);',
    '    const lease = await acquire(projectId);\n    ' + probe + '.acquired(lease);');
  const start = leaseSource.indexOf('  async function release(lease) {');
  const end = leaseSource.indexOf('\n  async function ', start + 1);
  assert.ok(start >= 0 && end > start);
  let releaseSource = leaseSource.slice(start, end);
  releaseSource = sourceEdit(releaseSource, '  async function release(lease) {',
    '  async function release(lease) {\n    ' + probe + '.beforeRelease(lease);');
  for (const result of [true, false]) {
    releaseSource = sourceEdit(releaseSource, 'return ' + result + ';',
      probe + '.released(lease, ' + result + ');\n    return ' + result + ';');
  }
  leaseSource = leaseSource.slice(0, start) + releaseSource + leaseSource.slice(end);
  const wiringPath = path.resolve('src/product/stage10ProductWiring.mjs');
  const call = '  const replay = replayPersistedSession(session, verified.store);';
  const wiringSource = sourceEdit(fs.readFileSync(wiringPath, 'utf8'), call,
    call + '\n  ' + probe + '.afterReplay(projectId, replay);');
  const replayPath = path.resolve('src/collab/eventLog.mjs');
  const entry = 'export function buildOperationReplayReport(input = {}) {';
  const replaySource = sourceEdit(fs.readFileSync(replayPath, 'utf8'), entry,
    entry + '\n  ' + probe + '.reportStarted(input.projectId);');
  const loader = [
    'let sources;',
    'export function initialize(data) { sources = data; }',
    'export async function load(url, context, next) {',
    '  const result = await next(url, context);',
    '  return Object.hasOwn(sources, url) ? { ...result, source: sources[url] } : result;',
    '}',
  ].join('\n');
  Module.register('data:text/javascript;base64,' + Buffer.from(loader).toString('base64'), {
    parentURL: pathToFileURL(__filename).href,
    data: {
      [pathToFileURL(leasePath).href]: leaseSource,
      [pathToFileURL(wiringPath).href]: wiringSource,
      [pathToFileURL(replayPath).href]: replaySource,
    },
  });
  try {
    const { editor } = await startMain(root);
    return { events, editor };
  } catch (error) {
    return { events, refusal: error.message };
  }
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
  const protectedReopenFiles = () => {
    const anchors = path.join(host.root, 'userData', 'stage10-integrity-anchors');
    const roles = [
      [book, 'project.craftsman.json'],
      [book, 'product-session.v2.json'],
      [book, 'command-receipt-authority-store.v2.json'],
      [anchors, 'integrity-anchor.v1.json'],
      [anchors, 'integrity-anchor.recovery.v1.json'],
    ];
    for (const [directory, pending] of [[book, 'pending-transaction.v1.json'], [anchors, 'pending-transaction.v1.json'],
      [anchors, 'import-copy-intent.v1.json']]) {
      assert.equal(fs.readdirSync(directory, { recursive: true }).some(file => path.basename(file) === pending), false);
    }
    return roles.map(([directory, basename]) => {
      const entries = fs.readdirSync(directory, { recursive: true }).filter(file => path.basename(file) === basename);
      assert.equal(entries.length, 1, basename);
      const file = path.join(directory, entries[0]);
      const stat = fs.lstatSync(file);
      assert.ok(stat.isFile() && stat.nlink === 1);
      return { file, identity: [stat.dev, stat.ino, stat.uid, stat.mode], bytes: fs.readFileSync(file) };
    });
  };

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
    host, scenePath, settings, settingsPath, restoreArchived, assertEditor, sceneAndMarker, protectedReopenFiles,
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
  test('clean Library Open refuses a foreign canonical anchor before writing the fence', async t => {
    const f = await fixture(t);
    const projectId = f.host.editor.projectId;
    const members = f.protectedReopenFiles();
    const pathFor = basename => members.find(member => path.basename(member.file) === basename).file;
    const manifest = pathFor('project.craftsman.json');
    const anchor = pathFor('integrity-anchor.v1.json');
    const anchorRoot = path.join(f.host.root, 'userData', 'stage10-integrity-anchors');
    const { stage10ProjectPathIdentity } = await import('../../src/product/stage10ProjectIdentityKey.mjs');
    assert.equal(path.dirname(anchor), path.join(anchorRoot, stage10ProjectPathIdentity(projectId).canonicalKey));
    const fence = path.join(path.dirname(anchor), 'fencing-generation.v1.json');
    const markerBefore = f.sceneAndMarker();
    assert.equal(fs.existsSync(journalPathFor(manifest)), false);
    assert.equal(JSON.parse(fs.readFileSync(anchor)).projectId, projectId);

    const other = await f.host.invoke('ui:command-bridge', 'cmd.project.lifecycle.create', {
      projectName: 'Synthetic Foreign Anchor',
    });
    assert.equal(other.ok, true, JSON.stringify(other));
    const otherId = other.value.projectId;
    assert.notEqual(otherId, projectId);
    assert.equal(f.host.editor.projectId, otherId);
    const foreign = fs.readFileSync(path.join(anchorRoot, stage10ProjectPathIdentity(otherId).canonicalKey, path.basename(anchor)));
    assert.equal(JSON.parse(foreign).projectId, otherId);
    fs.writeFileSync(anchor, foreign);
    const protectedBefore = members.map(({ file }) => fs.readFileSync(file));

    const readFence = () => ({
      raw: fs.readFileSync(fence, 'utf8'),
      identity: fs.lstatSync(fence).ino,
    });
    const before = readFence();
    assert.equal(JSON.parse(before.raw).projectId, projectId);
    const { createStage10MainPersistenceAdapter } = await import('../../src/product/stage10MainPersistenceAdapter.mjs');
    const stock = createStage10MainPersistenceAdapter({ projectRoot: path.dirname(manifest), anchorRoot });
    await assert.rejects(stock.readStage10State(projectId), { code: 'E_STAGE10_PROJECT_KEY_MIGRATION_IDENTITY_CONFLICT' });
    assert.deepEqual(readFence(), before);

    const editor = f.host.editor;
    const sends = [];
    const contents = f.host.window.webContents;
    const send = contents.send;
    contents.send = function(channel, ...args) {
      if (channel === 'editor:set-text') sends.push(args[0]);
      return send.call(this, channel, ...args);
    };
    let reply;
    try { reply = await f.requestLibraryOpen(); }
    finally { contents.send = send; }
    const after = readFence();
    t.diagnostic(JSON.stringify({ projectId, foreignAnchorProjectId: otherId, before, after, reply, publications: sends.length }));
    assert.deepEqual(after, before);
    assert.equal(reply.ok, false);
    assert.equal(reply.code, 'PROJECT_KEY_MIGRATION_IDENTITY_CONFLICT');
    assert.equal(reply.value.code, 'E_STAGE10_APPLICATION_BOOTSTRAP_FAILED_CLOSED');
    assert.equal(reply.value.reason, 'PROJECT_KEY_MIGRATION_IDENTITY_CONFLICT');
    assert.deepEqual(sends, []);
    assert.equal(f.host.editor, editor);
    assert.deepEqual(f.sceneAndMarker(), markerBefore);
    assert.deepEqual(members.map(({ file }) => fs.readFileSync(file)), protectedBefore);
    assert.equal(fs.existsSync(journalPathFor(manifest)), false);
    for (const pending of ['pending-transaction.v1.json', 'import-copy-intent.v1.json']) {
      assert.equal(fs.existsSync(path.join(path.dirname(anchor), pending)), false);
    }
  });

  test('clean startup validates replay within its successful project lease', async t => {
    const f = await fixture(t);
    const before = f.sceneAndMarker();
    const protectedBefore = f.protectedReopenFiles();
    const projectId = f.settings()[continuityKey].projectId;
    const result = cleanReopenProbe(f.host.root, projectId, 'none');
    assert.equal(result.refusal, undefined);
    const replay = result.events.filter(event => event.phase === 'replay');
    assert.equal(replay.length, 1);
    assert.ok(Number.isSafeInteger(replay[0].generation), JSON.stringify(result.events));
    assert.deepEqual(result.events.filter(event => event.phase === 'engine'),
      [{ phase: 'engine', generation: replay[0].generation }]);
    const release = result.events.find(event => event.phase === 'release' && event.generation === replay[0].generation);
    assert.deepEqual(release, { phase: 'release', generation: replay[0].generation, released: true });
    assert.ok(result.events.indexOf(release) > result.events.indexOf(replay[0]));
    f.assertEditor(result.editor, working, position);
    assert.deepEqual(f.sceneAndMarker(), before);
    assert.deepEqual(f.protectedReopenFiles(), protectedBefore);
  });

  for (const [fault, code] of [
    ['inode', 'E_STAGE10_PERSISTENCE_REOPEN_SOURCE_CHANGED'],
    ['release-false', 'E_PROJECT_LEASE_OWNERSHIP_LOST'],
  ]) {
    test('clean startup rejects ' + fault + ' after successful replay', async t => {
      const f = await fixture(t);
      const before = f.sceneAndMarker();
      const protectedBefore = f.protectedReopenFiles();
      const pointer = f.settings()[continuityKey];
      const result = cleanReopenProbe(f.host.root, pointer.projectId, fault);
      assert.equal(result.editor, undefined);
      assert.equal(result.refusal, 'Yalken recovery required: Project recovery failed safely: ' + code);
      const replay = result.events.filter(event => event.phase === 'replay');
      assert.equal(replay.length, 1);
      assert.deepEqual(result.events.filter(event => event.phase === 'engine'),
        [{ phase: 'engine', generation: replay[0].generation }]);
      assert.ok(Number.isSafeInteger(replay[0].generation), JSON.stringify(result.events));
      const release = result.events.find(event => event.phase === 'release' && event.generation === replay[0].generation);
      assert.deepEqual(release, { phase: 'release', generation: replay[0].generation, released: fault !== 'release-false' });
      assert.ok(result.events.indexOf(release) > result.events.indexOf(replay[0]));
      if (fault === 'inode') {
        const [replacement] = result.events.filter(event => event.phase === 'replace-session-inode');
        assert.ok(replacement);
        assert.ok(result.events.indexOf(replacement) > result.events.indexOf(replay[0]));
        assert.ok(result.events.indexOf(replacement) < result.events.indexOf(release));
        const session = protectedBefore.find(member => path.basename(member.file) === 'product-session.v2.json');
        assert.equal(session.identity[1], replacement.before);
        assert.deepEqual(fs.readFileSync(path.join(f.host.root, 'held-test-session')), session.bytes);
        session.identity[1] = replacement.after;
      }
      assert.deepEqual(f.sceneAndMarker(), before);
      assert.deepEqual(f.protectedReopenFiles(), protectedBefore);
      assert.deepEqual(f.settings()[continuityKey], pointer);
    });
  }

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

if (process.argv[2] === '--clean-reopen-probe') {
  observeCleanReopen(process.argv[3], process.argv[4], process.argv[5]).then(result => {
    process.stdout.write(JSON.stringify(result), () => process.exit(0));
  }, error => {
    process.stderr.write(String(error.stack || error), () => process.exit(1));
  });
} else if (process.argv[2] === '--startup') {
  startMain(process.argv[3]).then(result => {
    process.stdout.write(JSON.stringify(result), () => process.exit(0));
  }, error => {
    process.stderr.write(String(error.stack || error), () => process.exit(1));
  });
} else {
  registerTests();
}
