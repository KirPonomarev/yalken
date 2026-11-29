'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { gunzipSync } = require('node:zlib');
const test = require('node:test');

const name = 'Книга с передачами';
const copyName = 'Копия передач';
const laterText = 'Лена спрятала ключ.';
const quotes = ['Лена нашла ключ.', 'Лена отдала ключ Мире.'];
const factIds = ['transfer-0', 'transfer-1'];
const manifestName = 'project.craftsman.json';
const sessionName = '.stage10-local/product-session.v2.json';
const storeName = '.stage10-local/command-receipt-authority-store.v2.json';
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const readFixture = () => JSON.parse(gunzipSync(Buffer.from(frozenBook, 'base64')));
const productRoot = path.resolve(__dirname, '../..');

function writeFixture(root, data) {
  const book = path.join(root, 'Documents', 'craftsman', name);
  const profile = path.join(root, 'userData');
  for (const [base, entries] of [[book, data.book], [profile, data.profile]]) {
    for (const [relative, content] of Object.entries(entries)) {
      const target = path.join(base, relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, content, { flag: 'wx' });
    }
  }
  const index = data.libraryEntry;
  fs.writeFileSync(path.join(profile, 'project-library-index.v1.json'), JSON.stringify({
    schemaVersion: 'project-library-index.v1', updatedAtUtc: index.lastOpenedAtUtc,
    entries: [{ ...index, projectRoot: book, manifestPath: path.join(book, manifestName) }],
  }));
}

function removeTestRoot(root) {
  // Archive COPY deliberately seals its source history directories read-only.
  function allowRemoval(directory) {
    fs.chmodSync(directory, 0o700);
    for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
      if (item.isDirectory()) allowRemoval(path.join(directory, item.name));
    }
  }
  allowRemoval(root);
  fs.rmSync(root, { recursive: true });
}

function readTree(root) {
  const entries = {};
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      else entries[path.relative(root, file)] = digest(fs.readFileSync(file));
    }
  }
  visit(root);
  return entries;
}

async function checkDirectDispatch() {
  const data = readFixture();
  const session = JSON.parse(data.book[sessionName]);
  const authorityStore = JSON.parse(data.book[storeName]);
  const anchorAt = ending => JSON.parse(Object.entries(data.profile).find(([name]) => name.endsWith(ending))[1]);
  const bundle = { session, authorityStore, integrityAnchor: anchorAt('/integrity-anchor.v1.json'),
    previousIntegrityAnchor: anchorAt('/integrity-anchor.recovery.v1.json') };
  const writes = [];
  const wiring = await import('../../src/product/stage10ProductWiring.mjs');
  const reopen = () => wiring.reopenStage10ProductRuntime({
    projectId: session.projectId,
    persistencePort: {
      readStage10State: () => structuredClone(bundle),
      commitStage10State: () => { writes.push('commit'); throw Error('unexpected commit'); },
      writeRecoverySnapshot: () => { writes.push('recovery'); throw Error('unexpected snapshot'); },
      readRecoverySnapshot: () => null,
    },
  });
  const runtime = await reopen();
  const before = runtime.getSession();
  assert.deepEqual(before.eventLog.events.map(event => event.postStateHash), data.originalPostStates);
  const authorityBefore = runtime.getCommandReceiptAuthorityHead();
  const integrityBefore = runtime.getIntegrityAnchor();
  const result = await runtime.dispatchVisibleCommand('atlas.continuityFact.record', data.validNextTransfer, {
    mode: wiring.STAGE10_ACTIVATION_MODES.DOM_VISIBLE_CONTROL_LISTENER_FALLBACK, controlId: 'continuity-fact',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'E_OBJECT_CUSTODY_READER_ONLY');
  assert.deepEqual(runtime.getSession(), before);

  const { hashCoreState } = await import('../../src/core/runtime.mjs');
  const collab = await runtime.dispatchVisibleCommand(wiring.STAGE10_PRODUCT_COMMAND_IDS.COLLAB_EVENT_LOG_APPLY, {
    events: [{
      eventId: 'reader-policy-event',
      actorId: 'synthetic-collaborator',
      ts: '2026-01-01T00:00:00.000Z',
      opId: 'reader-policy-op',
      commandId: 'atlas.continuityFact.record',
      payload: { objectCustody: null },
      prevHash: hashCoreState(before.coreState),
    }],
  }, {
    mode: wiring.STAGE10_ACTIVATION_MODES.DOM_VISIBLE_CONTROL_LISTENER_FALLBACK,
    controlId: 'stage10-collab-apply-event-log',
  });
  assert.equal(collab.ok, false);
  assert.equal(collab.error.code, 'E_STAGE10_COLLAB_APPLY_REJECTED');
  assert.equal(collab.report.appliedCount, 0);
  assert.deepEqual(collab.report.rejected.map(item => item.details.innerCode), ['E_OBJECT_CUSTODY_READER_ONLY']);
  assert.deepEqual(runtime.getSession(), before);
  assert.deepEqual(runtime.getCommandReceiptAuthorityHead(), authorityBefore);
  assert.deepEqual(runtime.getIntegrityAnchor(), integrityBefore);

  bundle.session.eventLog.events[4].postStateHash = '0'.repeat(64);
  await assert.rejects(reopen, error => error.reason === 'COMMAND_KERNEL_RECEIPT_AUTHORITY_EVENT_LOG_DIGEST_MISMATCH');
  assert.deepEqual(writes, []);
}

// Use the actual Main registration and project/storage adapters. Only Electron window,
// menu and dialog effects are supplied by this process-local synthetic host.
function openHost(root, archivePlatform) {
  const Module = require('node:module');
  const handlers = new Map();
  const listeners = new Map();
  const documents = path.join(root, 'Documents');
  const host = { editor: { content: '', generation: 0 } };
  class Window {
    constructor() {
      host.window = this;
      this.webContents = {
        id: 713, session: {}, isDestroyed: () => false, on() {}, setWindowOpenHandler() {}, setZoomFactor() {},
        getURL: () => host.url,
        send(channel, payload) {
          if (channel === 'editor:set-text') host.editor = { ...payload, generation: host.editor.generation };
          if (channel === 'set-dirty' && payload?.ack) host.ack = payload.ack;
          if (channel === 'editor:snapshot-request') queueMicrotask(() => {
            listeners.get('editor:snapshot-response')(host.event(), { requestId: payload.requestId, snapshot: host.editor });
          });
        },
      };
    }
    on() {}
    isDestroyed() { return false; }
    async loadFile(file, { query }) {
      const url = pathToFileURL(file);
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
      host.url = url.href;
    }
    static getAllWindows() { return [host.window]; }
    static getFocusedWindow() { return host.window; }
  }
  const electron = {
    app: { isPackaged: true, whenReady: () => new Promise(() => {}), on() {}, setPath() {}, quit() {}, exit() {},
      setName() {}, requestSingleInstanceLock: () => true,
      getPath(key) { return key === 'documents' ? documents : key === 'userData' ? path.join(root, 'userData') : root; } },
    BrowserWindow: Window, ipcMain: { handle: (id, fn) => handlers.set(id, fn), on: (id, fn) => listeners.set(id, fn) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true }), showSaveDialog: async () => ({ canceled: true }) },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
  };
  const native = require('../../src/main/projectArchiveDarwinPublication.cjs');
  const helperPath = path.join(path.dirname(root), 'project-archive-fs');
  const nativePorts = {
    ...native,
    createProjectArchiveDarwinPublisher: () => native.createProjectArchiveDarwinPublisher({ helperPath, platform: archivePlatform }),
    createDarwinExclusiveFilePublisher: () => native.createDarwinExclusiveFilePublisher({ helperPath }),
  };
  const loader = Module._load;
  try {
    Module._load = function(id, ...args) {
      if (id === 'electron') return electron;
      if (id === './main/projectArchiveDarwinPublication.cjs') return nativePorts;
      return loader.call(this, id, ...args);
    };
    host.main = require('../../src/main.js');
    host.main.createWindow();
    require('../../src/utils/fileManager.js').getDocumentsPath = () => path.join(documents, 'craftsman');
  } finally { Module._load = loader; }
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  host.event = () => ({ sender: host.window.webContents, senderFrame: { url: host.url } });
  host.invoke = (channel, id, payload) => handlers.get(channel)(host.event(), createEnvelope(channel, id, payload));
  return host;
}

function ok(result) {
  assert.equal(result?.ok, true, JSON.stringify(result));
  return result;
}

// Check the R1 citation resolver with exact text read from the two manuscript
// files. The public reader intentionally exposes no verified holder.
async function checkCitations(projectId, manifest, records, texts) {
  const { buildAtlasProductRevisionBridge } = await import('../../src/product/atlasProductRevisionBridge.mjs');
  const { projectObjectCustody } = await import('../../src/core/atlas-object-custody-v1.mjs');
  const { isGraphemeBoundaryAligned } = await import('../../src/core/runtime.mjs');
  const sceneOrder = factIds.map(id => records[id].sceneId);
  const scenesById = Object.fromEntries(sceneOrder.map((id, i) => [id, {
    sceneId: id, text: texts[i], title: id, sceneRevision: 'sha256:' + digest(texts[i]),
  }]));
  const bridge = ok(buildAtlasProductRevisionBridge({ projectId, revisionScope: 'WHOLE_PROJECT',
    manifestRevision: 'sha256:' + digest(JSON.stringify(manifest)), sceneOrder, scenesById })).value;
  const scenes = Object.fromEntries(sceneOrder.map(id => [id, { ...scenesById[id], id }]));
  const project = { ...bridge, revisionBridgeSchemaVersion: bridge.schemaVersion, id: projectId,
    sceneOrder, scenes, atlas: manifest.atlas };
  const events = projectObjectCustody(project, projectId, isGraphemeBoundaryAligned);
  return events.map(event => [event.eventId, event.evidenceAnchor.quote, event.evidenceAnchor.evidenceState]);
}

async function exerciseBook(root, phase) {
  const host = openHost(root, phase === 'refuse-copy' && process.platform === 'darwin' ? 'unsupported' : process.platform);
  const data = readFixture();
  const copied = phase === 'reopen-copy';
  const book = path.join(root, 'Documents', 'craftsman', copied ? copyName : name);
  const manifest = () => json(path.join(book, manifestName));
  const journal = () => json(path.join(book, sessionName));
  const projectId = manifest().projectId;
  const initialTree = readTree(book);
  const opened = await host.main.handleProjectLifecycleOpenCommand({ projectId });
  if (phase === 'corrupt') {
    assert.equal(opened.ok, false);
    assert.equal(opened.code, 'E_STAGE10_APPLICATION_BOOTSTRAP_FAILED_CLOSED');
    assert.equal(opened.reason, 'COMMAND_KERNEL_RECEIPT_AUTHORITY_EVENT_LOG_DIGEST_MISMATCH');
    assert.deepEqual(readTree(book), initialTree);
    return;
  }
  ok(opened);
  const command = (id, payload) => host.invoke('ui:command-bridge', id, { projectId, editorMode: 'tiptap', ...payload });
  const records = manifest().atlas.objectCustody.recordsByFactId;
  const sceneIds = factIds.map(id => records[id].sceneId);
  const files = [];
  for (const nodeId of sceneIds) files.push((await host.main.resolveProjectTreeNodeIdentity(nodeId, projectId)).nodePath);
  const { parseObservablePayload, composeDocumentContentFromBase } = require('../../src/core/document-content-envelope-v1.cjs');
  const manuscripts = () => files.map(file => parseObservablePayload(fs.readFileSync(file, 'utf8')).text);
  assert.deepEqual(manuscripts(), phase === 'save' ? quotes : [quotes[0], laterText]);
  assert.deepEqual(await checkCitations(projectId, manifest(), records, manuscripts()), [
    ['transfer-0', quotes[0], 'current'],
    ['transfer-1', quotes[1], phase === 'save' ? 'current' : 'stale'],
  ]);
  if (!copied) assert.deepEqual(journal().eventLog.events.slice(0, 7).map(event => event.postStateHash), data.originalPostStates);
  for (const [i, id] of factIds.entries()) {
    const record = records[id], fact = manifest().atlas.continuityFactLedgers.object[id];
    assert.equal(record.sourceProjectId, projectId);
    assert.equal(record.factSourceHash, fact.sourceHash);
    assert.equal(record.anchor.quote, quotes[i]);
    assert.equal(record.toEntityId, ['lena', 'mira'][i]);
    assert.equal(record.fromEntityId, ['', 'lena'][i]);
    assert.equal(record.storyOrdinal, [0, 2][i]);
  }
  if (phase === 'save') {
    const unchanged = readTree(book);
    const trustRoot = path.join(root, 'userData', 'stage10-integrity-anchors');
    const trustBefore = readTree(trustRoot);
    const rejected = await command('atlas.continuityFact.record', data.validNextTransfer);
    assert.equal(rejected.ok, false);
    assert.match(JSON.stringify(rejected), /E_OBJECT_CUSTODY_READER_ONLY/);
    assert.deepEqual(readTree(book), unchanged);
    assert.deepEqual(readTree(trustRoot), trustBefore);
    const prefix = journal().eventLog.events;
    ok(await command('atlas.entity.create', { entityId: 'reader-ordinary', entityKind: 'character', name: 'Саша' }));
    const { objectCustody, ...ordinaryFact } = data.validNextTransfer;
    ok(await command('atlas.continuityFact.record', { ...ordinaryFact, factId: 'reader-ordinary-fact' }));
    assert.ok(manifest().atlas.continuityFactLedgers.object['reader-ordinary-fact']);
    assert.deepEqual(Object.keys(manifest().atlas.objectCustody.recordsByFactId).sort(), factIds);
    assert.deepEqual(journal().eventLog.events.slice(0, prefix.length), prefix);
    ok(await host.main.handleUiOpenDocumentCommand({ projectId, nodeId: sceneIds[1] }));
    assert.equal(host.editor.documentId, sceneIds[1]);
    const edit = ok(composeDocumentContentFromBase({ baseContent: host.editor.content, nextVisibleText: laterText }));
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content: edit.content, plainText: laterText, generation };
    ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
    ok(await command('cmd.project.save', {}));
    assert.equal(host.ack?.kind, 'SAVED');
    assert.equal(host.ack.savedGeneration, generation);
    assert.deepEqual(manuscripts(), [quotes[0], laterText]);
    assert.deepEqual(journal().eventLog.events.slice(0, prefix.length), prefix);
    return;
  }
  assert.equal(manifest().atlas.entities['reader-ordinary'].name, 'Саша');
  // R1 exposes no live custody surface. Its public projection must never name
  // the old holder after the manuscript was edited.
  const query = ok(await host.invoke('ui:workspace-query-bridge', 'query.atlasContinuityLedgerSurface',
    { projectId, explicitOpen: true, selectedSceneId: sceneIds[1], rowLimit: 32 }));
  const custody = query.atlasContinuityLedgerSurface.wseRevisionTimeObject.views.objectCustody;
  assert.equal(custody.state, 'unknown');
  assert.deepEqual(custody.rows, []);
  if (copied) {
    assert.notEqual(projectId, data.validNextTransfer.projectId);
    const sourceHistory = path.join(book, '.stage10-local/recovery/import-copy-source');
    const forks = fs.readdirSync(sourceHistory);
    assert.equal(forks.length, 1);
    const preserved = path.join(sourceHistory, forks[0]);
    const provenance = json(path.join(preserved, 'provenance.v1.json'));
    assert.equal(provenance.role, 'HISTORICAL_ONLY');
    assert.equal(provenance.sourceProjectId, data.validNextTransfer.projectId);
    assert.equal(provenance.projectId, projectId);
    const donor = path.join(path.dirname(book), name);
    for (const relative of [sessionName, storeName]) {
      const bytes = fs.readFileSync(path.join(donor, relative));
      assert.deepEqual(fs.readFileSync(path.join(preserved, path.basename(relative))), bytes);
      assert.equal(provenance.files.find(item => item.relativePath === relative)?.sha256, digest(bytes));
    }
    return;
  }
  const beforeCopy = readTree(book);
  const archivePath = path.join(root, phase + '.craftsman.zip');
  for (const confirmed of [false, true]) {
    const exported = await host.main.handleExportProjectArchive({ requestId: 'reader-export', outPath: archivePath, confirmed });
    if (confirmed) {
      ok(exported);
      assert.equal(exported.exported, true);
      assert.equal(exported.archiveSha256, digest(fs.readFileSync(archivePath)));
    } else {
      assert.equal(exported.ok, 1, JSON.stringify(exported));
      assert.equal(exported.preview, true);
    }
  }
  const request = { requestId: 'reader-import', archivePath, projectName: copyName, mode: 'copy', openAfterImport: true };
  ok(await host.main.handleImportProjectArchive(request));
  const imported = await host.main.handleImportProjectArchive({ ...request, confirmed: true });
  if (phase === 'refuse-copy') {
    assert.equal(imported.ok, false, JSON.stringify(imported));
    assert.equal(imported.error.code, 'E_PROJECT_ARCHIVE_DIRECTORY_PRIMITIVE_UNAVAILABLE', JSON.stringify(imported));
    assert.equal(imported.error.details.publication.namePublished, false);
    assert.equal(imported.error.details.cleanup, 'OWNED_STAGING_REMOVED');
    assert.equal(fs.existsSync(path.join(path.dirname(book), copyName)), false);
    assert.deepEqual(readTree(book), beforeCopy);
    return;
  }
  const result = ok(imported);
  assert.notEqual(result.projectId, projectId);
  assert.deepEqual(readTree(book), beforeCopy);
}

function child(root, phase) {
  const result = spawnSync(process.execPath, [__filename, '--reader-phase', phase, root], {
    cwd: productRoot, encoding: 'utf8', timeout: 45000, maxBuffer: 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, phase + '\n' + result.stderr + '\n' + result.stdout);
  return result.pid;
}

function registerTests() {
  test('R1 replays recorded state hashes and refuses typed custody writes from direct and collaborator commands', checkDirectDispatch);
  test('Main preserves the recorded book across ordinary save, cold open, archive capability checks and corrupt replay refusal',
    async t => {
      const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'custody-reader-'));
      t.after(() => removeTestRoot(root));
      if (process.platform === 'darwin') {
        require('../../scripts/build-project-archive-native.cjs').buildProjectArchiveNative({
          outputPath: path.join(root, 'project-archive-fs'),
        });
      }
      const valid = path.join(root, 'valid');
      const corrupt = path.join(root, 'corrupt');
      const data = readFixture();
      writeFixture(valid, data);
      writeFixture(corrupt, data);
      const journalPath = path.join(corrupt, 'Documents', 'craftsman', name, sessionName);
      const broken = json(journalPath);
      broken.eventLog.events[4].postStateHash = '0'.repeat(64);
      fs.writeFileSync(journalPath, JSON.stringify(broken));
      const runs = { save: child(valid, 'save'), corrupt: child(corrupt, 'corrupt'), refuseCopy: child(valid, 'refuse-copy') };
      if (process.platform === 'darwin') {
        runs.reopen = child(valid, 'reopen');
        runs.reopenCopy = child(valid, 'reopen-copy');
      }
      assert.equal(new Set(Object.values(runs)).size, Object.keys(runs).length);
      t.diagnostic('Cold registered Main processes ' + JSON.stringify(runs));
    });
}

// Synthetic project with two recorded transfers, matching integrity anchors,
// and one valid follow-up transfer for the Reader refusal check.
const frozenBook = [
  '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',
].join('');

if (process.argv[2] === '--reader-phase') {
  exerciseBook(process.argv[4], process.argv[3]).then(() => process.exit(0), error => {
    console.error(error);
    process.exit(1);
  });
} else {
  registerTests();
}
