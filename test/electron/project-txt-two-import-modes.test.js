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

async function fixture(t, inputName = sourceName, interceptPreview = null, interceptConfirm = null) {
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
  fs.writeFileSync(sourceFile, externalBytes, { flag: 'wx' });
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
    assert.deepEqual(fs.readFileSync(sourceFile), externalBytes);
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
      if (reply.ok && reply.value?.opened) {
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
    ['function getTxtImportPreviewPlanFromValue(', 'function summarizeDocxImportPreview('],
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
    { format: 'txt', target: undefined, preparing: 'Preparing TXT import preview', cancelled: 'TXT import preview ready',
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
      if (target) {
        const shown = await h.dom.showDuring(run, () => JSON.stringify(h.messages));
        confirmations++;
        atConfirmation = status();
        shown.dialog.listeners.cancel({ preventDefault() {} });
        await shown.run;
      } else {
        await run();
      }
      assert.ok(atConfirmation, format);
      const roundTrip = h.trace.at(-1);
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
  assert.deepEqual(h.trace.slice(traceStart).map(row => row.id), Array(10).fill(previewId));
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
