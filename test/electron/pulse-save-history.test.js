'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const sourceRoot = path.join(__dirname, '../../src');
const planFlowSave = 'cmd.project.plan.flowSave';
const flowSave = 'cmd.project.flowSaveV1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function ok(result) {
  assert.equal(result?.ok, true, JSON.stringify(result));
  return result;
}

function findMenuItem(items, id) {
  for (const item of items) {
    if (item.id === id) return item;
    const child = findMenuItem(item.submenu ?? [], id);
    if (child) return child;
  }
  return null;
}

function snapshotFiles(root) {
  const files = {};
  function visit(directory) {
    for (const name of fs.readdirSync(directory)) {
      const file = path.join(directory, name), stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        files[path.relative(root, file)] = 'directory';
        visit(file);
      } else {
        assert.ok(stat.isFile(), 'unexpected artifact type');
        files[path.relative(root, file)] = digest(fs.readFileSync(file));
      }
    }
  }
  visit(root);
  return files;
}

function openSyntheticMain(t, root) {
  const documents = path.join(root, 'Documents'), userData = path.join(root, 'userData');
  fs.mkdirSync(path.join(documents, 'craftsman'), { recursive: true });
  fs.mkdirSync(userData);
  const host = { userData, editor: { content: '', generation: 0 }, packets: [], acks: [] };
  const ipc = new Map(), listeners = new Map();
  const event = () => ({ sender: host.window.webContents, senderFrame: { url: host.url } });
  class Window {
    constructor() {
      host.window = this;
      this.webContents = {
        id: 713, session: {}, isDestroyed: () => false, on() {}, setWindowOpenHandler() {}, setZoomFactor() {},
        getURL: () => host.url,
        send(channel, payload) {
          if (channel === 'editor:set-text') host.editor = { ...payload, generation: host.editor.generation };
          if (channel === 'editor:snapshot-request') {
            queueMicrotask(() => listeners.get('editor:snapshot-response')(event(), {
              requestId: payload.requestId, snapshot: structuredClone(host.editor),
            }));
          }
          if (channel === 'set-dirty' && payload?.ack) host.acks.push(structuredClone(payload.ack));
          if (channel === 'ui:runtime-command' && payload?.commandId === planFlowSave) {
            host.packets.push(structuredClone(payload));
          }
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
    app: {
      isPackaged: true, whenReady: () => new Promise(() => {}), on() {}, setPath() {}, quit() {}, exit() {},
      setName() {}, requestSingleInstanceLock: () => true,
      getPath(key) { return key === 'documents' ? documents : key === 'userData' ? userData : root; },
    },
    BrowserWindow: Window,
    ipcMain: { handle: (id, fn) => ipc.set(id, fn), on: (id, fn) => listeners.set(id, fn) },
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
    Menu: { buildFromTemplate: template => template, setApplicationMenu: template => { host.menu = template; } },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true }),
      showSaveDialog: async () => ({ canceled: true }) },
    session: { defaultSession: { webRequest: { onHeadersReceived() {} } } },
  };
  const mainPath = path.join(sourceRoot, 'main.js');
  const managerPath = path.join(sourceRoot, 'utils/fileManager.js');
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'electron' ? electron : load.call(this, id, ...args);
    };
    const main = new Module(mainPath, module);
    main.filename = mainPath;
    main.paths = Module._nodeModulePaths(sourceRoot);
    // Expose menu registration to the synthetic host without changing its implementation.
    main._compile(fs.readFileSync(mainPath, 'utf8') + '\nmodule.exports.createMenu = createMenu;\n', mainPath);
    host.main = main.exports;
    const manager = require(managerPath), getDocumentsPath = manager.getDocumentsPath;
    manager.getDocumentsPath = () => path.join(documents, 'craftsman');
    t.after(() => { manager.getDocumentsPath = getDocumentsPath; });
    host.main.createWindow();
    host.main.createMenu();
  } finally {
    Module._load = load;
  }

  const menuSave = findMenuItem(host.menu, 'file-save');
  assert.equal(typeof menuSave?.click, 'function', 'the configured Save menu must be registered');
  host.clickSave = () => menuSave.click();
  const { createEnvelope } = require('../../src/core/ipc-envelope-v1.cjs');
  host.invoke = (channel, id, payload) => ipc.get(channel)(event(), createEnvelope(channel, id, payload));
  host.command = (id, payload) => host.invoke('ui:command-bridge', id, payload);
  return host;
}

async function nextEvent(events, from, label) {
  for (let i = 0; i < 250 && events.length === from; i++) await delay(20);
  assert.equal(events.length, from + 1, label);
  return events[from];
}

function rendererFunction(source, name) {
  const start = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(source);
  assert.ok(start, name);
  const end = source.indexOf('\n}', start.index);
  assert.ok(end > start.index, name);
  return source.slice(start.index, end + 2);
}

async function connectFlowRenderer(host, flowState) {
  const { createCommandRegistry } = await import('../../src/renderer/commands/registry.mjs');
  const { createCommandRunner } = await import('../../src/renderer/commands/runCommand.mjs');
  const { COMMAND_IDS, EXTRA_COMMAND_IDS, registerProjectCommands } = await import('../../src/renderer/commands/projectCommands.mjs');
  const { COMMAND_BUS_ROUTE, runCommandThroughBus } = await import('../../src/renderer/commands/commandBusGuard.mjs');
  const { createCoreDomainEventProductPort } = await import('../../src/product/domainEventPort.mjs');
  const flow = await import('../../src/renderer/commands/flowMode.mjs');
  const editor = fs.readFileSync(path.join(sourceRoot, 'renderer/editor.js'), 'utf8');
  const sourceStart = editor.indexOf('const commandRegistry = createCommandRegistry();');
  const sourceEnd = editor.indexOf('\nconst PREVIEW_FORMAT_COMMAND_IDS', sourceStart);
  assert.ok(sourceStart >= 0 && sourceEnd > sourceStart);
  let receive;
  const context = vm.createContext({
    ...flow, ...flowState, COMMAND_IDS, EXTRA_COMMAND_IDS, COMMAND_BUS_ROUTE,
    createCommandRegistry, createCommandRunner, registerProjectCommands, runCommandThroughBus, createCoreDomainEventProductPort,
    isTiptapMode: true, localDirty: false, flowModeSaveRequest: null, statuses: [],
    console: { error: () => {} },
    syncFlowViewModeButtons() {}, updateSaveStateText() {}, updateInspectorSnapshot() {},
    window: { electronAPI: {
      invokeUiCommandBridge({ route, commandId, payload }) {
        assert.equal(route, 'command.bus');
        return host.command(commandId, JSON.parse(JSON.stringify(payload)));
      },
      onRuntimeCommand(callback) { receive = callback; },
    } },
  });
  const productionFunctions = [
    'mapCommandErrorToUi', 'withEditorModeCommandPayload', 'dispatchUiCommand',
    'runFlowSaveCommand', 'normalizeFlowSceneRefs', 'handleFlowModeSaveUiPath',
    'handlePlanFlowSave', 'handleNativeFlowSaveIntent',
  ];
  vm.runInContext(productionFunctions.map(name => rendererFunction(editor, name)).join('\n'), context);
  vm.runInContext('function getPlainText() { return flowText; }\nfunction updateStatusText(text) { statuses.push(text); }\n'
    + editor.slice(sourceStart, sourceEnd), context);
  const registration = 'window.electronAPI?.onRuntimeCommand?.(handleNativeFlowSaveIntent);';
  assert.ok(editor.includes(registration));
  vm.runInContext(registration, context);
  assert.equal(typeof receive, 'function');

  const run = context.dispatchUiCommand;
  const commands = [];
  context.dispatchUiCommand = (id, ...args) => {
    const command = { id };
    commands.push(command);
    command.result = run(id, ...args);
    return command.result;
  };
  async function deliver(packet) {
    const start = commands.length, accepted = receive(packet);
    for (let index = start; index < commands.length; index++) ok(await commands[index].result);
    return { accepted, commands: commands.slice(start) };
  }
  return { context, deliver, flow };
}

test('Save records one local edit while Flow Save keeps history and rejects a stale intent', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'pulse-save-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = openSyntheticMain(t, root);
  const { composeObservablePayload, parseObservablePayload, buildParagraphDocumentFromText } =
    require('../../src/core/document-content-envelope-v1.cjs');
  const { readPulsePrivacyStateSnapshot } = await import('../../src/core/pulse-privacy-v1.mjs');
  const { readPulseLedgerSnapshot } = await import('../../src/core/pulse-ledger-v1.mjs');
  const { readPulseClaimProjection } = await import('../../src/core/pulse-claim-v1.mjs');

  const { projectId, documentId } = ok(await host.main.handleProjectLifecycleCreateCommand({ projectName: 'Sample book' }));
  const { nodePath: firstScene } = await host.main.resolveProjectTreeNodeIdentity(documentId, projectId);
  const secondScene = path.join(path.dirname(firstScene), '02 Second scene.txt');
  const secondText = 'The window is open.';
  fs.writeFileSync(secondScene, secondText, { flag: 'wx' });
  // Flow also presents the seven built-in book sections. Materialize those
  // placeholders in this synthetic book so a whole-book Save is possible.
  const sectionTitles = ['обложка', 'черновик', 'карта идей', 'чистовой текст', 'поток сознания', 'сны', 'статистика'];
  const sectionTexts = new Map(sectionTitles.map((title, index) => [
    path.join(path.dirname(path.dirname(firstScene)), title + '.txt'), 'Book section ' + (index + 1) + '.',
  ]));
  for (const [file, text] of sectionTexts) fs.writeFileSync(file, text, { flag: 'wx' });
  assert.equal((await host.main.buildProjectTreeRootsWithIdentities()).projectId, projectId);

  const pulse = path.join(host.userData, 'pulse');
  const privacy = readPulsePrivacyStateSnapshot(pulse);
  ok(await host.command('cmd.project.pulse.optIn', {
    projectId, expectedPrivacyRevision: privacy.revision, expectedPrivacyStateDigest: privacy.stateDigest,
  }));
  assert.equal((await readPulseLedgerSnapshot(pulse)).sequence, 0);

  async function type(generation, plainText, content, flowModeActive) {
    host.editor = { ...host.editor, projectId, documentId, generation, plainText, content, flowModeActive };
    ok(await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation }));
  }
  const seed = 'The lamp is on.';
  await type(1, seed, seed, false);
  const ordinaryAcks = host.acks.length;
  host.clickSave();
  const ordinaryAck = await nextEvent(host.acks, ordinaryAcks, 'ordinary Save needs a new ACK');
  assert.equal(ordinaryAck.kind, 'SAVED');
  assert.equal(ordinaryAck.savedGeneration, 1);
  assert.equal(fs.readFileSync(firstScene, 'utf8'), seed);
  const ordinaryReceipt = JSON.parse(fs.readFileSync(firstScene + '.wp201-commit.json', 'utf8'));
  assert.equal(ordinaryReceipt.sceneDigest, digest(seed));
  assert.equal(ordinaryReceipt.revision, 1);
  const history = await readPulseLedgerSnapshot(pulse);
  assert.equal(history.sequence, 1);
  const observed = history.entries[0].receipt;
  assert.equal(observed.sourceRevisionOrdinal, ordinaryReceipt.revision);
  assert.equal(observed.generation, ordinaryAck.savedGeneration);
  assert.deepEqual(observed.aggregates, [{ metricId: 'SCENES_EDITED_COUNT', value: 1 }]);
  const pulseFiles = snapshotFiles(pulse);
  assert.deepEqual(Object.keys(pulseFiles).sort(), [
    'pulse-ledger-intents.v1.jsonl', 'pulse-ledger-outbox.v1.jsonl', 'pulse-ledger.v1.jsonl', 'pulse-privacy-state.v1.json',
  ]);
  const serializedHistory = fs.readFileSync(path.join(pulse, 'pulse-ledger.v1.jsonl'), 'utf8');
  for (const privateValue of [seed, projectId, documentId, firstScene, ordinaryReceipt.sceneDigest]) {
    assert.ok(!serializedHistory.includes(privateValue), 'history contains source data');
  }

  const opened = ok(await host.command('cmd.project.flowOpenV1', { projectId, editorMode: 'tiptap' }));
  const scenes = opened.value?.scenes ?? opened.scenes;
  assert.equal(scenes.length, sectionTexts.size + 2);
  assert.deepEqual(new Set(scenes.map(scene => scene.path)), new Set([...sectionTexts.keys(), firstScene, secondScene]));
  assert.ok(scenes.every(scene => !scene.missing && scene.nodeId));
  const { treeContentPublicationId = '' } = host.editor;
  const renderer = await connectFlowRenderer(host, {
    currentProjectId: projectId, currentDocumentId: documentId, currentTreeContentPublicationId: treeContentPublicationId,
    localEditGeneration: 1, lastAckedGeneration: 1, flowModeState: { active: true, scenes, projection: null, dirty: false },
  });
  const { context, deliver, flow } = renderer;
  context.flowModeState.projection = flow.composeFlowReadProjection(scenes);
  const afterEdit = 'The lamp is off.';
  const edited = context.flowModeState.projection.text.replace(seed, afterEdit);
  assert.notEqual(edited, context.flowModeState.projection.text);
  async function typeInFlow(generation, text) {
    context.flowText = text;
    context.localDirty = context.flowModeState.dirty = true;
    context.localEditGeneration = generation;
    const active = parseObservablePayload(fs.readFileSync(firstScene, 'utf8'));
    const content = composeObservablePayload({ doc: buildParagraphDocumentFromText(text),
      metaEnabled: active.hasMetaBlock, meta: active.meta, cards: active.cards });
    await type(generation, text, content, true);
  }
  async function menuIntent() {
    const files = snapshotFiles(root), acks = host.acks.length, from = host.packets.length;
    host.clickSave();
    const packet = await nextEvent(host.packets, from, 'the actual Save menu must emit a Flow intent');
    assert.equal(host.acks.length, acks);
    assert.deepEqual(snapshotFiles(root), files, 'the menu must await the renderer before committing');
    return packet;
  }

  await typeInFlow(2, edited);
  const beforeBatchAckCount = host.acks.length;
  const changed = await deliver(await menuIntent());
  assert.equal(changed.accepted, true);
  assert.deepEqual(changed.commands.map(command => command.id), [planFlowSave, flowSave]);
  const result = ok(await changed.commands[1].result);
  const { receipt } = result.value;
  assert.equal(receipt.committed, true);
  assert.equal(receipt.markerCleared, true);
  assert.equal(receipt.durable.revision, 2);
  assert.equal(receipt.durable.entries.length, scenes.length);
  assert.equal(receipt.ack.kind, 'SAVED');
  assert.equal(receipt.ack.receiptKind, 'FLOW_BATCH_DURABLE_V2');
  assert.equal(receipt.ack.savedGeneration, 2);
  assert.equal(receipt.ack.latestEditGeneration, 2);
  assert.equal(host.acks.length, beforeBatchAckCount + 1);
  assert.deepEqual(host.acks.at(-1), receipt.ack);
  assert.equal(context.lastAckedGeneration, 2);
  assert.equal(context.flowModeState.dirty, false);
  const expectedTexts = new Map([...sectionTexts, [firstScene, afterEdit], [secondScene, secondText]]);
  for (const [index, scene] of scenes.entries()) {
    const entry = receipt.durable.entries[index], bytes = fs.readFileSync(scene.path);
    assert.equal(entry.sceneId, scene.sceneId);
    assert.equal(entry.nodeId, scene.nodeId);
    assert.equal(entry.baselineHashBefore, scene.baselineHash);
    assert.equal(entry.contentHashAfter, digest(bytes));
    assert.equal(entry.bytesWritten, bytes.length);
    assert.equal(parseObservablePayload(bytes.toString('utf8')).text, expectedTexts.get(scene.path));
  }
  const savedFiles = snapshotFiles(root), savedAcks = structuredClone(host.acks);
  assert.deepEqual(snapshotFiles(pulse), pulseFiles);
  assert.deepEqual(await readPulseLedgerSnapshot(pulse), history);
  const claim = await readPulseClaimProjection(pulse);
  assert.equal(claim.rows.length, 1);
  assert.equal(claim.rows[0].sceneEdits.value, 1);
  assert.equal(claim.rows[0].generation, 1);

  const repeated = await deliver(await menuIntent());
  assert.equal(repeated.accepted, true);
  assert.deepEqual(repeated.commands.map(command => command.id), [planFlowSave]);
  assert.equal(context.statuses.at(-1), flow.buildFlowModeM9NextNoopSaveStatus(scenes.length));
  assert.deepEqual(host.acks, savedAcks);
  assert.deepEqual(snapshotFiles(root), savedFiles);

  const held = await menuIntent();
  assert.equal(held.payload.generation, 2);
  await typeInFlow(3, edited.replace(afterEdit, 'The lamp flickers.'));
  const working = structuredClone(host.editor);
  const beforeStale = snapshotFiles(root);
  assert.deepEqual(beforeStale, savedFiles);
  const stale = await deliver(held);
  assert.equal(stale.accepted, false);
  assert.deepEqual(stale.commands, []);
  assert.deepEqual(host.editor, working);
  assert.equal(context.localDirty, true);
  assert.equal(context.flowModeState.dirty, true);
  assert.equal(context.lastAckedGeneration, 2);
  assert.deepEqual(host.acks, savedAcks);
  assert.deepEqual(snapshotFiles(root), beforeStale);
  assert.deepEqual(await readPulseLedgerSnapshot(pulse), history);
  t.diagnostic('Ordinary Save: generation 1, one history row. Flow Save: generation 2, nine files verified. ' +
    'Clean repeat and stale intent: no additional batch, ACK or history row.');
});
