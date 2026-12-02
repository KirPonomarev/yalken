'use strict';

const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { createTxtImportLocalFilePreview } = require('../../src/utils/txtImportLocalFilePreview.js');

const plaintext = 'Cafe\u0301 🧭\nעברית · العربية · Кириллица\n最後 🪶';
const externalBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from(plaintext.replaceAll('\n', '\r\n'), 'utf8')]);
const sourceName = 'Synthetic Unicode.txt';
const currentName = 'Synthetic TXT Current Book';
const neighbourName = 'Synthetic TXT Neighbour';
const manifestName = 'project.craftsman.json';
const previewId = 'cmd.project.txt.previewLocalFile';
const confirmId = 'cmd.project.txt.importSafeCreate';
const createId = 'cmd.project.lifecycle.create';
const openId = 'cmd.project.lifecycle.open';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const plain = value => JSON.parse(JSON.stringify(value));

const hostFile = require.resolve('../support/atlas-reader-main.cjs');
const shim = new Module(hostFile, module);
shim.filename = hostFile;
shim.paths = Module._nodeModulePaths(path.dirname(hostFile));
let harness = fs.readFileSync(hostFile, 'utf8');
for (const [before, after] of [
  ['h.url = url.href; return new Promise(() => {});', 'h.url = url.href; return Promise.resolve();'],
  ["if (channel === 'editor:snapshot-request')",
    "if (channel === 'set-dirty' && h.editor.kind === 'empty') h.ready?.();\n        if (channel === 'editor:snapshot-request')"],
]) {
  assert.equal(harness.split(before).length, 2, before);
  harness = harness.replace(before, after);
}
shim._compile(harness, hostFile);

function inventory(root) {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) return [name, 'directory'];
    assert.ok(stat.isFile(), name);
    return [name, sha(fs.readFileSync(file))];
  }));
}

function fakeDialogDocument() {
  let show;
  const document = { activeElement: null, createElement: tag => new Element(tag) };
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = {};
      this.listeners = {};
      this.style = {};
      this.open = false;
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    append(...items) { this.children.push(...items); }
    appendChild(item) { this.append(item); return item; }
    addEventListener(event, listener) { this.listeners[event] = listener; }
    focus() { document.activeElement = this; }
    showModal() { this.open = true; show(this); }
    close() { this.open = false; this.listeners.close?.(); }
    remove() { this.removed = true; }
    walk() { return [this, ...this.children.flatMap(element => element.walk())]; }
  }
  document.body = new Element('body');
  document.querySelector = () => null;
  return { document, Element, async showDuring(start, diagnostic) {
    const opened = new Promise(resolve => { show = resolve; });
    const run = start();
    const dialog = await Promise.race([opened, Promise.resolve(run).then(() => null)]);
    assert.ok(dialog, 'the explicit new-book TXT action must show a confirmation after the actual picker: ' + diagnostic());
    return { dialog, run };
  } };
}

function sourceBetween(source, start, end) {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}

async function fixture(t, inputName = sourceName, interceptPreview = null, interceptConfirm = null, inputBytes = externalBytes) {
  let electron;
  const originalRequire = Module.prototype.require;
  let host;
  try {
    Module.prototype.require = function (id, ...args) {
      const value = originalRequire.call(this, id, ...args);
      if (id === 'electron' && this.filename === path.resolve('src/main.js')) electron = value;
      return value;
    };
    host = await shim.exports(t);
  } finally {
    Module.prototype.require = originalRequire;
  }
  t.after(() => fs.rmSync(host.root, { recursive: true, force: true }));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Main startup was not observed')), 3500);
    host.ready = () => { clearTimeout(timer); resolve(); };
    if (host.editor.kind === 'empty') host.ready();
  });
  const trace = [];
  const call = async (id, payload) => {
    const packet = plain(payload ?? {});
    let intercepted;
    if (id === previewId) intercepted = await interceptPreview?.(packet);
    if (id === confirmId) intercepted = await interceptConfirm?.(packet);
    const wire = intercepted ?? await host.invoke('ui:command-bridge', id, packet);
    trace.push({ id, payload: packet, wire });
    return wire;
  };
  const ok = async (id, payload) => {
    const wire = await call(id, payload);
    assert.equal(wire.ok, true, JSON.stringify({ id, wire }));
    return wire.value;
  };
  async function save(content) {
    const generation = host.editor.generation + 1;
    host.editor = { ...host.editor, content, plainText: content, generation };
    const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
      state: true, generation,
    });
    assert.equal(dirty.ok, true, JSON.stringify(dirty));
    return ok('cmd.project.save', {});
  }
  await ok(createId, { projectName: neighbourName });
  await save('Текст соседней книги 🌱');
  const current = await ok(createId, { projectName: currentName });
  await save('Текст открытой книги 🧭');

  const library = path.join(host.documents, 'craftsman');
  const book = path.join(library, currentName);
  const neighbour = path.join(library, neighbourName);
  const sourceFile = path.join(host.root, inputName);
  fs.writeFileSync(sourceFile, inputBytes, { flag: 'wx' });
  let pickerCount = 0;
  electron.dialog.showOpenDialog = async () => {
    pickerCount++;
    return { canceled: false, filePaths: [sourceFile] };
  };
  const state = () => inventory(library);
  const sceneAt = (directory, nodeId) => {
    const binding = readJson(path.join(directory, manifestName)).treeIdentity.nodes[nodeId];
    assert.equal(binding.kind, 'scene');
    return path.join(directory, binding.bindingKey.slice('file:'.length));
  };
  const checkPhysical = (directory, nodeId, expected) => {
    const file = sceneAt(directory, nodeId);
    const bytes = fs.readFileSync(file);
    assert.deepEqual(bytes, Buffer.from(expected, 'utf8'));
    return file;
  };
  const checkExport = async expected => {
    const output = path.join(host.root, 'Exported current scene.txt');
    let savePicks = 0;
    electron.dialog.showSaveDialog = async () => { savePicks++; return { canceled: false, filePath: output }; };
    const exported = await ok('cmd.project.exportCurrentSceneTxtV1', {});
    assert.equal(savePicks, 1);
    assert.equal(exported.exported, true);
    const fd = fs.openSync(output, 'r');
    try {
      const bytes = fs.readFileSync(fd);
      assert.equal(exported.bytesWritten, bytes.length);
      assert.deepEqual(bytes, Buffer.from(expected, 'utf8'));
      assert.equal(fs.readSync(fd, Buffer.alloc(1), 0, 1, null), 0);
    } finally {
      fs.closeSync(fd);
    }
    assert.deepEqual(fs.readFileSync(sourceFile), inputBytes);
  };

  const moduleAt = name => import(pathToFileURL(path.resolve('src/renderer/commands', name)).href);
  const [{ createCommandRegistry }, { createCommandRunner }, { COMMAND_BUS_ROUTE, runCommandThroughBus },
    { registerProjectCommands, COMMAND_IDS, EXTRA_COMMAND_IDS }] = await Promise.all([
    moduleAt('registry.mjs'), moduleAt('runCommand.mjs'), moduleAt('commandBusGuard.mjs'), moduleAt('projectCommands.mjs'),
  ]);
  const registry = createCommandRegistry();
  registerProjectCommands(registry, { electronAPI: { invokeUiCommandBridge: packet => call(packet.commandId, packet.payload) } });
  const runner = createCommandRunner(registry, { capability: { defaultPlatformId: 'node', defaultEntitlementTier: 'free' } });
  const tree = async () => {
    const wire = await host.invoke('ui:workspace-query-bridge', 'query.projectTree', {
      tab: 'roman', projectId: host.editor.projectId,
    });
    assert.equal(wire.ok, true, JSON.stringify(wire));
    return wire.root;
  };
  const dom = fakeDialogDocument(), messages = [];
  const context = vm.createContext({
    COMMAND_IDS, EXTRA_COMMAND_IDS, currentProjectId: current.projectId, currentDocumentId: current.documentId,
    localEditGeneration: host.editor.generation, treeRoot: await tree(), atlasPublicationEpoch: 0,
    crypto: { randomUUID }, document: dom.document, HTMLElement: dom.Element, editor: null,
    activeNumberingDialog: null, isLinkDialogOpen: () => false, focusEditorSurface() {},
    COMMAND_BUS_ROUTE, runCommand: runner, runCommandThroughBus, isTiptapMode: true,
    window: { confirm: () => true, electronAPI: { invokeUiCommandBridge: packet => call(packet.commandId, packet.payload) } },
    closeImportSurfaceModal() {}, renderTree() {},
    statusElement: { textContent: 'Готово', style: { visibility: '' } },
    heldCommandStatusMessage: false, initialDocumentFailureStatus: null,
    uiErrorMapDoc: require('../../src/runtime-governance/renderer/ui-errors.json'),
    async loadTree() { context.treeRoot = await tree(); },
    async openDocumentNode(node) {
      const reply = await call('cmd.project.document.open', { projectId: context.currentProjectId, nodeId: node.nodeId });
      if (reply.ok && reply.value?.documentId === node.nodeId) {
        context.currentDocumentId = node.nodeId; context.atlasPublicationEpoch++;
        return true;
      }
      return false;
    },
  });
  const renderer = fs.readFileSync(path.resolve('src/renderer/editor.js'), 'utf8');
  for (const [start, end] of [
    ['function getEffectiveDocumentId(', 'const NAVIGATOR_SELECTABLE_KINDS'],
    ['function getEffectiveDocumentKind(', 'function getTreeNodeExpandKey('],
    ['function unwrapBridgeResult(', 'function normalizeProjectLibraryEntry('],
    ['function runImportSurfaceFormat(', 'function setExportSurfaceStatus('],
    ['async function openImportedTxtSceneAfterAccept(', 'function summarizeDocxImportPreview('],
    ['function summarizeTxtImportPreview(', 'function applyCollabGate('],
    ['const UI_ERROR_MAP_SCHEMA_VERSION =', 'const ZOOM_DEFAULT ='],
    ['function sanitizeUiErrorMap(', 'async function invokeWorkspaceQueryBridge('],
    ['function updateStatusText(', 'function holdInitialDocumentFailure('],
  ]) vm.runInContext(sourceBetween(renderer, start, end), context);
  const updateStatusText = context.updateStatusText;
  context.updateStatusText = (message, options) => {
    messages.push(message);
    updateStatusText(message, options);
  };
  const dispatchUiCommand = context.dispatchUiCommand;
  context.dispatchUiCommand = async (id, payload, options) => {
    const reply = await dispatchUiCommand(id, payload, options);
    if (id === openId && reply.ok && reply.value?.opened) {
      context.currentProjectId = host.editor.projectId; context.currentDocumentId = host.editor.documentId;
      context.atlasPublicationEpoch++;
    }
    return reply;
  };
  return { host, call, ok, save, current, library, book, neighbour, sourceFile, sceneAt, state, checkPhysical, checkExport,
    context, dom, trace, messages, pickerCount: () => pickerCount };
}

async function checkTxtPreviewNotice(t, { reason, details, notice }) {
  const wire = { ok: false, reason, value: { ok: false, error: {
    code: 'E_' + reason, op: previewId, reason, details,
  } }, code: reason };
  let respond = null;
  const h = await fixture(t, sourceName, payload => respond ? respond(payload) : undefined);
  const { context: ui, host } = h;
  const draft = 'Несохранённая сцена о маяке 🪶';
  host.editor = { ...host.editor, content: draft, plainText: draft, generation: host.editor.generation + 1,
    selectionRange: { start: 4, end: 9 } };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: host.editor.generation,
  });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  ui.localEditGeneration = host.editor.generation;
  const before = h.state();
  const editorBefore = structuredClone(host.editor);
  const traceStart = h.trace.length;
  const status = () => [ui.statusElement.textContent, ui.statusElement.style.visibility];
  const foreign = 'Сохранён статус другой операции';
  const latest = 'Отображается другая сцена';
  const cases = [
    { format: 'txt', target: 'existing-project', preparing: 'Preparing TXT import preview', cancelled: 'TXT import preview ready',
      generic: ['Операция не выполнена', 'visible'] },
    { format: 'txt-new-project', target: 'new-project', preparing: 'Подготовка предпросмотра TXT', cancelled: 'Импорт TXT отменён',
      generic: ['Предпросмотр TXT недоступен', ''] },
  ];
  const observed = {};
  const expected = {};
  let confirmations = 0;
  for (const { format, target, preparing, cancelled, generic } of cases) {
    const run = () => ui.runImportSurfaceFormat(format);
    async function readyAndCancel() {
      respond = null;
      let atConfirmation;
      ui.window.confirm = () => { confirmations++; atConfirmation = status(); return false; };
      if (format === 'txt-new-project') {
        const shown = await h.dom.showDuring(run, () => JSON.stringify(h.messages));
        confirmations++;
        atConfirmation = status();
        shown.dialog.listeners.cancel({ preventDefault() {} });
        await shown.run;
      } else {
        await run();
      }
      assert.ok(atConfirmation, format);
      const roundTrip = h.trace.at(format === 'txt' ? -2 : -1);
      if (format === 'txt') {
        const cancel = h.trace.at(-1);
        assert.equal(cancel.id, confirmId);
        assert.deepEqual(cancel.payload, { action: 'cancel', requestId: roundTrip.wire.value.requestId,
          txtImportPreviewRef: roundTrip.wire.value.txtImportPreviewRef });
        assert.equal(cancel.wire.value?.cancelled, true);
      }
      assert.equal(roundTrip.id, previewId);
      assert.equal(roundTrip.payload.target, target);
      assert.equal(roundTrip.wire.ok, true, JSON.stringify(roundTrip.wire));
      assert.equal(roundTrip.wire.value.sourceSummary.hasUtf8Bom, true);
      return { atConfirmation, afterCancel: status() };
    }

    ui.updateStatusText('Готово', { clear: true });
    respond = payload => {
      assert.equal(payload.target, target);
      return structuredClone(wire);
    };
    const confirmationsBefore = confirmations;
    await run();
    assert.equal(confirmations, confirmationsBefore);
    assert.equal(h.trace.at(-1).id, previewId);
    assert.deepEqual(h.trace.at(-1).wire, wire);
    const refused = status();
    const retry = await readyAndCancel();

    ui.updateStatusText(foreign, { visible: true });
    const protectedRetry = await readyAndCancel();

    ui.updateStatusText('Готово', { clear: true });
    const other = 'TXT_IMPORT_LOCAL_FILE_PREVIEW_FAILED';
    respond = () => ({ ok: false, reason: other, value: { ok: false, error: {
      code: 'E_' + other, op: previewId, reason: other,
    } }, code: other });
    await run();
    assert.deepEqual(status(), generic);

    const pending = Promise.withResolvers();
    const entered = Promise.withResolvers();
    respond = () => { entered.resolve(); return pending.promise; };
    const delayed = run();
    await Promise.race([entered.promise, delayed.then(() => assert.fail('Preview did not reach deferred reply'))]);
    ui.currentDocumentId = 'newer-scene';
    ui.atlasPublicationEpoch++;
    ui.updateStatusText(latest, { clear: true });
    pending.resolve(structuredClone(wire));
    await delayed;
    const afterLate = status();
    ui.currentDocumentId = h.current.documentId;
    ui.atlasPublicationEpoch++;

    observed[format] = { refused, retry, protectedRetry, afterLate };
    expected[format] = { refused: [notice, 'visible'],
      retry: { atConfirmation: [preparing, ''], afterCancel: [cancelled, ''] },
      protectedRetry: { atConfirmation: [foreign, 'visible'], afterCancel: [foreign, 'visible'] },
      afterLate: [latest, ''] };
  }
  assert.equal(confirmations, 4);
  assert.deepEqual(h.trace.slice(traceStart).map(row => row.id), [
    previewId, previewId, confirmId, previewId, confirmId, previewId, previewId,
    previewId, previewId, previewId, previewId, previewId,
  ]);
  assert.equal(h.pickerCount(), 4);
  assert.deepEqual(host.editor, editorBefore);
  assert.deepEqual(h.state(), before);
  t.diagnostic(JSON.stringify({ observed, registeredUtf8BomPreviews: h.pickerCount(), noPublication: true }));
  assert.deepEqual(observed, expected);
}

test('both TXT previews explain the input size limit without clearing another status', t =>
  checkTxtPreviewNotice(t, {
    // The registered stable file-size refusal, captured with a 10 MiB + 1 byte input.
    reason: 'TXT_IMPORT_LOCAL_FILE_PREVIEW_FILE_TOO_LARGE',
    details: { maxBytes: 10485760 },
    notice: 'Файл TXT превышает 10 МиБ. Выберите файл меньшего размера.',
  }));

test('both TXT previews explain unsupported encoding and keep a newer status on retry or late refusal', t =>
  checkTxtPreviewNotice(t, {
    // The registered UTF-16LE new-book refusal uses the shared TXT decoder.
    reason: 'TXT_IMPORT_LOCAL_FILE_PREVIEW_ENCODING_UNSUPPORTED',
    details: { encoding: 'utf16le' },
    notice: 'Сохраните файл в UTF‑8 и выберите его снова.',
  }));

test('TXT Confirm explains a book binding refusal only while it owns the status', async t => {
  const reason = 'TXT_IMPORT_SAFE_CREATE_PROJECT_BINDING_FAILED';
  const notice = 'Не удалось подтвердить книгу для импорта TXT. Откройте нужную книгу и повторите импорт.';
  // Case 238 verifies the real Main refusal. This response models the direct bridge envelope.
  const wire = { ok: false, reason, value: { ok: false, error: {
    code: 'E_' + reason, op: confirmId, reason,
  } } };
  let reply = () => structuredClone(wire);
  const h = await fixture(t, sourceName, null, () => reply());
  const { context: ui, host } = h;
  const draft = 'Несохранённая сцена о маяке 🪶';
  host.editor = { ...host.editor, content: draft, plainText: draft, generation: host.editor.generation + 1,
    selectionRange: { start: 4, end: 9 } };
  const dirty = await host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', {
    state: true, generation: host.editor.generation,
  });
  assert.equal(dirty.ok, true, JSON.stringify(dirty));
  ui.localDirty = true;
  ui.localEditGeneration = host.editor.generation;

  const events = [];
  const send = host.window.webContents.send;
  host.window.webContents.send = function (channel, payload) {
    if (channel === 'editor:set-text' || payload?.ack) events.push(plain({ channel, payload }));
    return send.call(this, channel, payload);
  };
  const status = () => [ui.statusElement.textContent, ui.statusElement.style.visibility, ui.heldCommandStatusMessage];
  const editorState = () => plain({ editor: host.editor, dirty: ui.localDirty, generation: ui.localEditGeneration,
    projectId: ui.currentProjectId, documentId: ui.currentDocumentId, epoch: ui.atlasPublicationEpoch });
  const dialogs = [];
  ui.window.confirm = () => { dialogs.push(status()); return true; };
  const run = () => ui.runImportSurfaceFormat('txt');
  async function deferConfirm() {
    const entered = Promise.withResolvers();
    const pending = Promise.withResolvers();
    reply = () => { entered.resolve(); return pending.promise; };
    const running = run();
    await Promise.race([entered.promise, running.then(() => assert.fail('Confirm did not reach the deferred reply'))]);
    return async () => {
      pending.resolve(structuredClone(wire));
      await running;
      reply = () => structuredClone(wire);
    };
  }

  const before = { editor: editorState(), disk: h.state(), source: sha(fs.readFileSync(h.sourceFile)) };
  const traceStart = h.trace.length;
  await run();
  const refused = { status: status(), editor: editorState() };

  const releaseRetry = await deferConfirm();
  const retryProgress = status();
  ui.updateStatusText('');
  await releaseRetry();
  const retry = { status: status(), editor: editorState() };

  const genericReason = 'TXT_IMPORT_SAFE_CREATE_FAILED';
  const genericWire = { ok: false, reason: genericReason, value: { ok: false, error: {
    code: 'E_' + genericReason, op: confirmId, reason: genericReason,
  } } };
  reply = () => structuredClone(genericWire);
  await run();
  const generic = { status: status(), editor: editorState() };

  const releaseCleared = await deferConfirm();
  const beforeClear = { status: status(), editor: editorState() };
  ui.updateStatusText('', { clear: true });
  const afterClear = { status: status(), editor: editorState() };
  const clearedMessageCount = h.messages.length;
  await releaseCleared();
  const afterClearedResult = { status: status(), editor: editorState(),
    lateStatusWrites: h.messages.length - clearedMessageCount };

  const releasePriorScene = await deferConfirm();
  // Change the renderer owner without dispatching a product Open in this presentation check.
  const neighbour = readJson(path.join(h.neighbour, manifestName));
  const [nextDocumentId] = Object.entries(neighbour.treeIdentity.nodes).find(([, node]) => node.kind === 'scene' && node.present);
  const nextDraft = 'Несохранённый текст соседней сцены 🌱';
  ui.currentProjectId = neighbour.projectId;
  ui.currentDocumentId = nextDocumentId;
  ui.atlasPublicationEpoch++;
  ui.localEditGeneration++;
  host.editor = { ...host.editor, projectId: neighbour.projectId, documentId: nextDocumentId,
    content: nextDraft, plainText: nextDraft, generation: ui.localEditGeneration, selectionRange: { start: 6, end: 11 } };
  ui.updateStatusText('Статус новой сцены', { visible: true });
  const newer = { status: status(), editor: editorState() };
  const newerMessageCount = h.messages.length;
  await releasePriorScene();
  const afterPriorSceneResult = { status: status(), editor: editorState(),
    lateStatusWrites: h.messages.length - newerMessageCount };
  const after = { disk: h.state(), source: sha(fs.readFileSync(h.sourceFile)) };
  const trace = h.trace.slice(traceStart);
  const sides = { before, refused, retryProgress, retry, generic, beforeClear, afterClear, afterClearedResult,
    newer, afterPriorSceneResult, after, dialogs, commands: trace.map(row => row.id),
    refusedReplies: trace.filter(row => row.id === confirmId).map(row => row.wire), events, picks: h.pickerCount() };
  t.diagnostic('TXT_CONFIRM_PRESENTATION ' + JSON.stringify(sides));

  assert.deepEqual(refused, { status: [notice, 'visible', true], editor: before.editor });
  assert.deepEqual(dialogs[1], refused.status);
  assert.deepEqual(retryProgress, ['Importing TXT', '', false]);
  assert.deepEqual(retry, refused);
  assert.deepEqual(generic, { status: ['Операция не выполнена', 'visible', true], editor: before.editor });
  assert.deepEqual(beforeClear.status, ['Importing TXT', '', false]);
  assert.deepEqual(afterClear, beforeClear);
  assert.deepEqual(afterClearedResult, { ...afterClear, lateStatusWrites: 0 });
  assert.deepEqual(afterPriorSceneResult, { ...newer, lateStatusWrites: 0 });
  assert.deepEqual(after, { disk: before.disk, source: before.source });
  assert.deepEqual(sides.commands, Array.from({ length: 5 }, () => [previewId, confirmId]).flat());
  assert.deepEqual(sides.refusedReplies, [wire, wire, genericWire, wire, wire]);
  assert.equal(dialogs.length, 5);
  assert.deepEqual(events, []);
  assert.equal(sides.picks, 5);
});

test('TXT into an open named book adds one scene and auto-opens it without a default book', async t => {
  const h = await fixture(t);
  const beforeNames = fs.readdirSync(h.library).sort();
  const priorFiles = inventory(h.book), neighbour = inventory(h.neighbour);
  const oldScene = h.sceneAt(h.book, h.current.documentId);
  const oldBytes = fs.readFileSync(oldScene), oldMarker = fs.readFileSync(oldScene + '.wp201-commit.json');
  const before = h.state();
  let confirmed = false;
  h.context.window.confirm = () => {
    confirmed = true;
    assert.deepEqual(h.state(), before);
    assert.deepEqual(fs.readFileSync(h.sourceFile), externalBytes);
    return true;
  };
  await h.context.runImportSurfaceFormat('txt');
  assert.equal(confirmed, true);
  const names = fs.readdirSync(h.library).sort();
  assert.deepEqual(names, beforeNames, 'adding a scene must not create a default project');
  assert.equal(h.host.editor.projectId, h.current.projectId);
  const sceneId = h.host.editor.documentId;
  assert.notEqual(sceneId, h.current.documentId);
  assert.equal(h.host.editor.content, plaintext);
  const newScene = h.checkPhysical(h.book, sceneId, plaintext);
  assert.deepEqual(Object.keys(inventory(h.book)).filter(n => n.startsWith('roman/') && n.endsWith('.txt') && !Object.hasOwn(priorFiles, n)),
    [path.relative(h.book, newScene)]);
  assert.deepEqual(fs.readFileSync(oldScene), oldBytes);
  assert.deepEqual(fs.readFileSync(oldScene + '.wp201-commit.json'), oldMarker);
  assert.deepEqual(inventory(h.neighbour), neighbour);
  assert.equal(h.pickerCount(), 1);
  await h.checkExport(plaintext);
});

test('TXT at the 10 MiB limit confirms one scene by compact reference and opens its exact locator', async t => {
  const raw = Buffer.alloc(10 * 1024 * 1024, 'a');
  const prefix = Buffer.from('\uFEFFSynthèse 📘\r\n', 'utf8');
  prefix.copy(raw);
  assert.equal(sha(raw), '23f5e2c946d0e2b0c8abd01893836d53107e55bfdf06499f98325ca9b3df200e');
  const expected = Buffer.concat([Buffer.from('Synthèse 📘\n', 'utf8'), raw.subarray(prefix.length)]);
  assert.deepEqual([expected.length, sha(expected)], [
    10485756, 'a768c0ec93cc0f2bad9f1aff486d72737cfe8429e4bf8210a49023b4e68bbd03',
  ]);

  const h = await fixture(t, 'at-bound-with-bom.txt', null, null, raw);
  const oldScene = h.sceneAt(h.book, h.current.documentId);
  const marker = oldScene + '.wp201-commit.json';
  const manifest = path.join(h.book, manifestName);
  const original = { scene: sha(fs.readFileSync(oldScene)), marker: sha(fs.readFileSync(marker)),
    manifest: readJson(manifest), book: inventory(h.book), neighbour: inventory(h.neighbour), names: fs.readdirSync(h.library).sort() };
  const initial = h.state();
  const start = h.trace.length;
  let prompts = 0;
  h.context.window.confirm = text => {
    prompts++;
    assert.match(text, /Text chars: 10485753[.] Lines: 2[.]/u);
    assert.deepEqual(h.state(), initial);
    return true;
  };

  await h.context.runImportSurfaceFormat('txt');
  assert.equal(prompts, 1);
  assert.equal(h.pickerCount(), 1);
  const [preview, confirm, opened] = h.trace.slice(start);
  assert.deepEqual(h.trace.slice(start).map(row => row.id), [previewId, confirmId, 'cmd.project.document.open']);
  assert.deepEqual([preview.wire.value.target, preview.wire.value.writeEffects, preview.wire.value.txtImportPreviewPlan],
    ['existing-project', false, null]);
  assert.match(preview.wire.value.txtImportPreviewRef, /^txp_[a-f0-9]{24}$/u);
  assert.deepEqual(confirm.payload, { requestId: preview.payload.requestId, txtImportPreviewRef: preview.wire.value.txtImportPreviewRef });
  assert.ok(Buffer.byteLength(JSON.stringify(confirm.payload)) < 512);
  assert.equal(confirm.wire.ok, true, JSON.stringify(confirm.wire));
  const { receipt, publicSceneLocator } = confirm.wire.value;
  assert.equal(receipt.projectId, h.current.projectId);
  assert.equal(publicSceneLocator.projectId, h.current.projectId);
  assert.equal(receipt.createdScenes.length, 1);
  assert.notEqual(receipt.createdSceneIds[0], publicSceneLocator.nodeId);
  assert.deepEqual([receipt.createdScenes[0].bytesWritten, receipt.createdScenes[0].outputHash], [expected.length, sha(expected)]);
  assert.deepEqual(opened.payload, { projectId: h.current.projectId, nodeId: publicSceneLocator.nodeId });
  assert.equal(opened.wire.ok, true, JSON.stringify(opened.wire));
  assert.equal(opened.wire.value.documentId, publicSceneLocator.nodeId);
  assert.equal(h.host.editor.projectId, h.current.projectId);
  assert.equal(h.host.editor.documentId, publicSceneLocator.nodeId);
  assert.equal(h.host.editor.content.length, 10485753);
  assert.equal(sha(h.host.editor.content), sha(expected));
  const newPath = h.sceneAt(h.book, publicSceneLocator.nodeId);
  assert.ok(fs.readFileSync(newPath).equals(expected));
  const newFiles = Object.keys(inventory(h.book)).filter(name => name.startsWith('roman/') && name.endsWith('.txt')
    && !Object.hasOwn(original.book, name));
  assert.deepEqual(newFiles, [path.relative(h.book, newPath)]);
  const nextManifest = readJson(manifest);
  assert.deepEqual([nextManifest.projectId, nextManifest.projectName], [original.manifest.projectId, original.manifest.projectName]);
  for (const [id, binding] of Object.entries(original.manifest.treeIdentity.nodes)) {
    assert.deepEqual(nextManifest.treeIdentity.nodes[id], binding);
  }
  assert.equal(sha(fs.readFileSync(oldScene)), original.scene);
  assert.equal(sha(fs.readFileSync(marker)), original.marker);
  const { readVerifiedProjectTransaction, journalPathFor } = require('../../src/core/project-transaction-v1.cjs');
  const { createMainProjectManifestAuthority } = await import('../../src/product/mainProjectManifestAuthority.mjs');
  const authority = createMainProjectManifestAuthority({ anchorRoot: path.join(h.host.root, 'userData', 'stage10-integrity-anchors') });
  const retained = await readVerifiedProjectTransaction({ scenePath: oldScene, manifestPath: manifest,
    verifyManifestContinuation: request => authority.verifyManifestContinuation({ ...request, projectId: h.current.projectId }) });
  assert.equal(retained.sceneDigest, original.scene);
  assert.ok(!fs.existsSync(journalPathFor(manifest)));
  assert.deepEqual(inventory(h.neighbour), original.neighbour);
  assert.deepEqual(fs.readdirSync(h.library).sort(), original.names);
  assert.equal(sha(fs.readFileSync(h.sourceFile)), sha(raw));
});

test('TXT current-book references are owned, cancellable, expiring and consumed once', async t => {
  const h = await fixture(t);
  const before = h.state();
  const compact = requestId => h.ok(previewId, { requestId, target: 'existing-project' });
  const bind = preview => ({ requestId: preview.requestId, txtImportPreviewRef: preview.txtImportPreviewRef });
  const refuse = async (target, payload) => {
    const reply = await h.call(target, payload);
    assert.equal(reply.ok, false, JSON.stringify(reply));
    return reply;
  };

  const originalPicker = h.host.dialog.showOpenDialog;
  const pickerEntered = Promise.withResolvers();
  const releasePicker = Promise.withResolvers();
  h.host.dialog.showOpenDialog = async (window, options) => {
    h.host.dialog.showOpenDialog = originalPicker;
    pickerEntered.resolve();
    await releasePicker.promise;
    return originalPicker(window, options);
  };
  const delayed = h.call(previewId, { requestId: 'late-picker', target: 'existing-project' });
  await Promise.race([pickerEntered.promise, delayed.then(() => assert.fail('The older picker was not opened'))]);
  const first = bind(await compact('current-first'));
  releasePicker.resolve();
  assert.equal((await delayed).ok, false);
  const second = bind(await compact('current-second'));
  await refuse(confirmId, { ...first, action: 'cancel' });
  await refuse(confirmId, { ...second, requestId: 'unknown-owner', action: 'cancel' });
  await refuse(confirmId, { ...second, txtImportPreviewPlan: {} });
  await refuse(createId, { ...second, action: 'create' });
  assert.equal((await h.ok(confirmId, { ...second, action: 'cancel' })).cancelled, true);
  await refuse(confirmId, second);
  assert.deepEqual(h.state(), before);

  const clock = t.mock.method(Date, 'now', () => 1800000000000);
  try {
    const expired = bind(await compact('current-expired'));
    clock.mock.mockImplementation(() => 1800000600001);
    await refuse(confirmId, expired);
  } finally {
    clock.mock.restore();
  }

  const oldView = bind(await compact('current-reopen'));
  const reopened = await h.ok(openId, { projectId: h.current.projectId });
  assert.equal(reopened.documentId, h.current.documentId);
  await refuse(confirmId, oldView);
  const oldGeneration = bind(await compact('current-old-generation'));
  const generation = h.host.editor.generation + 1;
  h.host.editor = { ...h.host.editor, generation };
  const dirty = await h.host.invoke('ui:save-lifecycle-signal-bridge', 'signal.localDirty.set', { state: true, generation });
  assert.ok(dirty.ok);
  await refuse(confirmId, oldGeneration);
  assert.deepEqual(h.state(), before);

  const latest = bind(await compact('current-consume'));
  const [accepted, replay] = await Promise.all([h.call(confirmId, latest), h.call(confirmId, latest)]);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(replay.ok, false, JSON.stringify(replay));
  await refuse(confirmId, { ...latest, action: 'cancel' });
  const node = accepted.value.publicSceneLocator;
  assert.equal(node.projectId, h.current.projectId);
  h.checkPhysical(h.book, node.nodeId, plaintext);
});

test('TXT new-book confirmation uses only the opaque preview and publishes one verified book', async t => {
  const h = await fixture(t, 'New book Unicode.txt');
  const before = h.state(), names = fs.readdirSync(h.library).sort();
  const initialPreview = await h.call(previewId, { requestId: 'new-txt-preflight', target: 'new-project' });
  assert.equal(initialPreview.ok, true, JSON.stringify(initialPreview));
  assert.equal(initialPreview.value.target, 'new-project');
  assert.equal(initialPreview.value.writeEffects, false);
  assert.match(initialPreview.value.txtImportPreviewRef, /^txp_[a-f0-9]{24}$/u);
  assert.equal(initialPreview.value.txtImportPreviewPlan ?? null, null);
  assert.deepEqual(h.state(), before);

  const isolatedPlan = await createTxtImportLocalFilePreview({ requestId: 'legacy-observer' }, {
    pickLocalFile: async () => ({ path: h.sourceFile, name: path.basename(h.sourceFile), size: externalBytes.length }),
    readLocalFileBytes: async () => externalBytes,
    admitScenePlan: false,
  });
  assert.equal(isolatedPlan.ok, true);
  const wrongMode = await h.call('cmd.project.txt.importSafeCreate', {
    requestId: 'legacy-observer', txtImportPreviewPlan: isolatedPlan.txtImportPreviewPlan,
  });
  assert.equal(wrongMode.ok, false, JSON.stringify(wrongMode));
  assert.equal((wrongMode.value?.error || wrongMode.error)?.code, 'E_TXT_SAFE_CREATE_PREVIEW_NOT_ADMITTED');
  assert.deepEqual(h.state(), before);

  const dialogDiagnostic = () => JSON.stringify({ messages: h.messages, last: h.trace.at(-1) });
  const cancel = await h.dom.showDuring(() => h.context.runImportSurfaceFormat('txt-new-project'), dialogDiagnostic);
  assert.equal(h.dom.document.activeElement?.textContent, 'Отмена');
  assert.deepEqual(h.state(), before);
  cancel.dialog.listeners.cancel({ preventDefault() {} });
  await cancel.run;
  assert.equal(h.trace.filter(row => row.payload.action === 'create').length, 0);
  assert.deepEqual(h.state(), before);

  const candidate = await h.dom.showDuring(() => h.context.runImportSurfaceFormat('txt-new-project'), dialogDiagnostic);
  const newPreview = h.trace.filter(row => row.id === previewId).at(-1).wire.value;
  assert.equal(newPreview.sourceSummary.hasUtf8Bom, true);
  assert.equal(newPreview.sourceSummary.byteLength, externalBytes.length);
  assert.equal(newPreview.sourceSummary.lineCount, 3);
  const intent = { requestId: newPreview.requestId, txtImportPreviewRef: newPreview.txtImportPreviewRef, action: 'create' };
  for (const invalid of [
    { ...intent, requestId: 'not-the-preview-owner' },
    { ...intent, docxImportPreviewRef: 'foreign-preview' },
    { ...intent, txtImportPreviewRef: initialPreview.value.txtImportPreviewRef, requestId: initialPreview.value.requestId },
  ]) {
    const refusal = await h.call(createId, invalid);
    assert.equal(refusal.ok, false, JSON.stringify(refusal));
    assert.deepEqual(h.state(), before);
  }
  const button = candidate.dialog.walk().find(node => node.textContent === 'Создать новую книгу из TXT');
  assert.equal(button?.tagName, 'BUTTON');
  button.listeners.click();
  await candidate.run;
  const creates = h.trace.filter(row => row.id === createId && row.payload.action === 'create' && row.wire.ok);
  assert.equal(creates.length, 1);
  assert.deepEqual(creates[0].payload, intent);
  const { projectId } = creates[0].wire.value;
  assert.notEqual(projectId, h.current.projectId);
  assert.equal(h.host.editor.projectId, projectId);
  const stableId = h.host.editor.documentId;
  assert.match(stableId, /^tree-node-[a-f0-9]{32}$/u);
  assert.equal(h.host.editor.content, plaintext);
  assert.deepEqual(fs.readdirSync(h.library).sort(), [...names, 'TXT-' + projectId].sort());
  const book = path.join(h.library, 'TXT-' + projectId);
  assert.equal(readJson(path.join(book, manifestName)).projectId, projectId);
  const openedScene = h.checkPhysical(book, stableId, plaintext);
  const after = h.state();
  const repeat = await h.call(createId, intent);
  if (repeat.ok) {
    assert.equal(repeat.value.idempotent, true);
    assert.equal(repeat.value.projectId, projectId);
  } else {
    assert.match(repeat.value?.reason || repeat.error?.reason || '', /PREVIEW_(?:STALE|INVALID)/u);
  }
  assert.deepEqual(h.state(), after);
  for (const [file, digest] of Object.entries(before)) assert.equal(after[file], digest, file);
  assert.equal(h.pickerCount(), 3);
  const edited = plaintext + '\nСохранено ✍️';
  await h.save(edited);
  h.checkPhysical(book, stableId, edited);
  const marker = readJson(openedScene + '.wp201-commit.json');
  assert.equal(marker.sceneDigest, sha(fs.readFileSync(openedScene)));
  const reopened = await h.ok(openId, { projectId });
  assert.equal(reopened.documentId, stableId);
  await h.checkExport(edited);
});

test('TXT legacy inline Confirm still uses its own exact recent Preview only', async t => {
  const h = await fixture(t);
  const first = await h.ok(previewId, { requestId: 'legacy-first' });
  const replyTo = (preview, extras = {}) => h.call(confirmId, { requestId: preview.requestId,
    txtImportPreviewPlan: preview.txtImportPreviewPlan, ...extras });
  const before = h.state();
  const newest = await h.ok(previewId, {});
  const rejected = await replyTo(first);
  assert.equal(rejected.value?.error?.code, 'E_TXT_SAFE_CREATE_PREVIEW_NOT_ADMITTED');
  const tampered = structuredClone(newest.txtImportPreviewPlan);
  tampered.candidateCreatePlan.entries[0].content += 'modified';
  const altered = await replyTo(newest, { txtImportPreviewPlan: tampered });
  assert.equal(altered.value?.error?.code, 'E_TXT_SAFE_CREATE_PREVIEW_NOT_ADMITTED');
  assert.deepEqual(h.state(), before);
  const ui = h.context;
  const confirmed = await ui.dispatchUiCommand(ui.EXTRA_COMMAND_IDS.PROJECT_TXT_IMPORT_SAFE_CREATE, {
    txtImportPreviewPlan: newest.txtImportPreviewPlan,
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  const direct = h.trace.at(-1);
  assert.equal(direct.id, confirmId);
  assert.deepEqual(Object.keys(direct.payload), ['txtImportPreviewPlan']);
  assert.equal(direct.wire.value.requestId, 'txt-import-safe-create-request');
  assert.equal(confirmed.value.publicSceneLocator.projectId, h.current.projectId);
  h.checkPhysical(h.book, confirmed.value.publicSceneLocator.nodeId, plaintext);
  assert.equal((await replyTo(newest)).ok, false);

  const changed = 'A different legacy scene Ω';
  fs.writeFileSync(h.sourceFile, changed, 'utf8');
  const next = await h.ok(previewId, {});
  const generic = await ui.dispatchUiCommand(ui.COMMAND_IDS.PROJECT_IMPORT_TXT_V1, {
    accept: true, txtImportPreviewPlan: next.txtImportPreviewPlan,
  });
  assert.equal(generic.ok, true, JSON.stringify(generic));
  const genericConfirm = h.trace.at(-1);
  assert.equal(genericConfirm.id, confirmId);
  assert.deepEqual(Object.keys(genericConfirm.payload), ['txtImportPreviewPlan']);
  assert.equal(genericConfirm.wire.value.requestId, 'txt-import-safe-create-request');
  assert.equal(generic.value.publicSceneLocator.projectId, h.current.projectId);
  h.checkPhysical(h.book, generic.value.publicSceneLocator.nodeId, changed);
});

test('TXT scene confirmation refuses a disappeared open book before writing', async t => {
  const h = await fixture(t);
  const requestId = 'held-txt-scene-preview';
  const preview = await h.ok(previewId, { requestId });
  assert.ok(preview.txtImportPreviewPlan);
  const parked = path.join(h.host.root, 'Parked current book');
  fs.renameSync(h.book, parked);
  const library = h.state(), original = inventory(parked);

  const refused = await h.call('cmd.project.txt.importSafeCreate', { requestId, txtImportPreviewPlan: preview.txtImportPreviewPlan });
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal((refused.value?.error || refused.error)?.code, 'E_TXT_IMPORT_SAFE_CREATE_PROJECT_BINDING_FAILED');
  assert.equal(fs.existsSync(h.book), false);
  assert.deepEqual(h.state(), library);
  assert.deepEqual(inventory(parked), original);
  assert.deepEqual(fs.readFileSync(h.sourceFile), externalBytes);
});
